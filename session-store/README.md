# Session store

`@mongodb/openai-agents-js/session-store` provides `MongoDBSession`, an
implementation of the OpenAI Agents SDK's `Session` interface. It adds a MongoDB
memory layer to agent runs so conversation history persists across processes,
hosts, and restarts.

## Usage

```ts
import { Agent, run } from "@openai/agents";
import { MongoClient } from "mongodb";
import { MongoDBSession } from "@mongodb/openai-agents-js/session-store";

const client = new MongoClient(process.env.MONGODB_URI!);
const session = new MongoDBSession({
  client,
  sessionId: "user-123",
});

const agent = new Agent({ name: "Assistant" });
await run(agent, "What city is the Golden Gate Bridge in?", { session });
await run(agent, "What state is it in?", { session });
```

The caller owns this client and is responsible for connecting and closing it. To
let the session own the client, use
`MongoDBSession.fromUri(uri, { sessionId })` and call `session.close()` when
finished.

| Option               | Default          | Purpose                       |
| -------------------- | ---------------- | ----------------------------- |
| `sessionId`          | Random UUID      | Identifies the conversation   |
| `database`           | `agents`         | Holds the session collections |
| `sessionsCollection` | `agent_sessions` | Stores per-session metadata   |
| `messagesCollection` | `agent_messages` | Stores conversation item data |

## Client configuration

The store always reads its collections from the primary and uses
`readConcern: "majority"` by default. An older server can fall back to `local`
when majority reads are unavailable. If the client uses write concern `w: 1`,
a majority read may not immediately observe an acknowledged write; configure the
client with `readConcern: { level: "local" }` when that tradeoff is acceptable.

Use an authenticated, TLS-protected connection in production. Atlas
`mongodb+srv://` URIs enable TLS by default. A typical caller-owned client can
set explicit timeouts and durability:

```ts
const client = new MongoClient(process.env.MONGODB_URI!, {
  writeConcern: { w: "majority" },
  serverSelectionTimeoutMS: 10_000,
  socketTimeoutMS: 20_000,
});
```

## Storage behavior

- Small history appends use one document. Larger batches are split into chunks
  and require a replica set or sharded cluster so they can be published in one
  transaction.
- A single item cannot exceed MongoDB's 16 MiB document limit. Store images and
  files by ID or URL instead of inline base64.
- The session metadata document reserves monotonically increasing sequence
  numbers and tracks the active history generation.
- History reads, pops, clears, and concurrent writers follow the same
  cross-process ordering rules.
- With the SDK runner's compaction hook, replica sets and sharded clusters
  replace history transactionally. On standalone MongoDB, the retained
  compaction window is appended because rollback across multiple documents is
  unavailable.

**Warning:** On standalone MongoDB, avoid `OpenAIResponsesCompactionSession` for
sessions that may exceed 16 MiB. In `@openai/agents-openai` 0.23.2, that
wrapper clears history before adding its replacement and does not call this
store's compaction hook.

## Security

**Conversation history is sensitive.** Stored items can contain user prompts,
model replies, tool arguments, tool output, source files, and credentials. Treat
both session collections as private conversation data.

- Connect with TLS and authentication. The store never reads or manages
  credentials.
- Give the application a dedicated database user with access only to the
  configured database and the two session collections. Index creation requires
  `createIndex`; the standard `readWrite` database role includes it.
- Keep `database`, `sessionsCollection`, and `messagesCollection` in trusted
  deployment configuration. Never populate them from end-user, model, or other
  request input. Alternate names deliberately redirect all reads and writes.
  The store rejects malformed, reserved, system, and colliding namespace values
  before accessing the client.
- `sessionId` is a namespace, not authorization. The `Session` interface does
  not authenticate callers. Enforce identity and tenant isolation before
  constructing a session, and derive IDs from authenticated context rather than
  raw request data.
- Restrict write access. A principal that can modify the collections can change
  what a resumed agent believes is conversation history.
- Enable encryption at rest for the baseline protection of stored data.

If plaintext history must not reach MongoDB, consider
[Client-Side Field Level Encryption (CSFLE)](https://www.mongodb.com/docs/manual/core/csfle/),
but note that it is not a drop-in setting for this store today. `popItem`
performs an atomic server-side `$slice` update on `message_data`; encrypting the
whole field prevents MongoDB from applying that operation to the plaintext
array. A CSFLE integration would need an encryption-aware pop operation or
explicit per-item encryption before the store writes to MongoDB. Do not enable
whole-field encryption without testing `addItems`, `getItems`, `popItem`,
`clearSession`, and compaction against the actual schema.

Keep identifiers and indexing metadata such as `session_id`, `_seq`,
`_generation`, and `seq` unencrypted because the store uses them for lookup and
ordering. Configure a caller-owned `MongoClient` with a protected key vault,
KMS-backed key material, and the required encryption library. Never bundle
customer master keys in the application or repository. Review MongoDB's
[CSFLE security considerations and best practices](https://www.mongodb.com/docs/manual/core/queryable-encryption/best-practices/)
before designing this extension.

For hard tenant isolation, use a separate database and database principal per
tenant or, after implementing client-side encryption, a separate data encryption
key per tenant. Session IDs alone do not provide an access-control boundary.

The store redacts the exact session ID from propagated errors when a MongoDB
error message or structured payload contains it. Do not rely on redaction as
the only control; MongoDB query filters and application logs can still contain
sensitive identifiers.

## Development and live tests

The unit tests use an in-memory MongoDB driver and need no server:

```sh
npm install
npm run check
```

The live suite runs the same session contract against a real MongoDB deployment:

```sh
export AGENTS_MONGODB_TEST_URL="mongodb://127.0.0.1:27017/?directConnection=true"
npm run test:live
```

Live tests create uniquely named databases and drop only those databases. In
GitHub Actions, CI runs them against MongoDB 8.0 in both standalone and
single-node replica-set containers. Both topology jobs are required.

### Local Atlas development

For a local Atlas deployment, use the Atlas CLI:

```sh
atlas deployments setup agents-test --type local --port 27019 --skipSampleData --skipMongosh --force
export AGENTS_MONGODB_TEST_URL="mongodb://localhost:27019/?directConnection=true"
npm run test:live
atlas deployments delete agents-test --type local --force
```

For a hosted Atlas cluster, create a dedicated test database user and set
`AGENTS_MONGODB_TEST_URL` to its `mongodb+srv://` connection string. Never
commit the URI or credentials.

## Troubleshooting

- `MongoServerSelectionError`: verify network access, deployment availability,
  and the connection string.
- `Authentication failed`: verify the database user and URL-encode special
  characters in its password.
- A live test is skipped locally when `AGENTS_MONGODB_TEST_URL` is unset. The
  `test:live` command fails instead so missing configuration cannot pass CI.
- History consistency requires reads from the primary. The store sets this on
  its collections even if the supplied client prefers a secondary.
