# Design: MongoDB Session adapter for the OpenAI Agents SDK (TypeScript)

This document records the main design decisions behind the TypeScript MongoDB `Session` for `@openai/agents`: what we chose, the alternatives we considered, and why. The benchmark is `MongoDBSession` in the Python SDK, `openai-agents` ([#2902](https://github.com/openai/openai-agents-python/pull/2902), first released in 0.14.2). We aim to match its guarantees and its stored layout. Unlike the Claude adapter, we do not share sessions between the two languages, because the two SDKs store different item formats (see [Item format](#item-format)).

**Background.** We first built this as a contribution to `openai/openai-agents-js`, as `@openai/agents-extensions/memory/mongodb` (branch `feat/mongodb-session`). It moved to a standalone package for two reasons. That repository accepts pull requests only from collaborators. It also has no session backed by an external database, so there was no precedent to follow. "The fork" below means that branch. Its code and tests are the starting point for this package.

**What a session is.** A `Session` stores a conversation's history so that `run(agent, input, { session })` can continue it. The runner reads the whole history at the start of each turn and appends the turn's new items at the end. Whatever `getItems()` returns becomes the next model call's input. A misordered, incomplete or duplicated history is a corrupted conversation, usually with no error anywhere. The contract is `Session` in `@openai/agents-core` (`src/memory/session.ts`).

**How to read this document.** Each section follows the same shape: the requirement, the choice, consequences and trade-offs, and alternatives considered. A note marked **Python standard** marks a place where we adopt Python's convention instead of the TypeScript one. Facts that several sections rely on are listed once, in [What is shared with Python](#what-is-shared-with-python) and [Intentional differences from Python](#intentional-differences-from-python), and linked from where they apply instead of being restated.

**Measurements** come from MongoDB 8.0.34 (standalone, localhost). The dataset was 50 sessions, each written by 50 `addItems()` calls of 4 items (user message, function call, function call result, assistant message): 10,000 items in 2,500 batch documents. Each operation ran with the database profiler at level 2 and a command-monitoring client. The script is `openai-agents-session-store-measure.cjs`.

## Applies to

| Component | TypeScript (this package) | Python (the benchmark) |
|---|---|---|
| Package | `@mongodb/openai-agents-js`, imported from the `@mongodb/openai-agents-js/session-store` subpath | `openai-agents` 0.14.2+, extra `openai-agents[mongodb]` |
| SDK | `@openai/agents-core` `>=0.22.0 <0.24.0` (validated: 0.22.0, 0.23.2) | Same package |
| MongoDB driver | Node.js driver `mongodb` `^6.18.0 \|\| ^7.0.0` (validated: 6.18.0, 7.9.0; 6.18 is the floor because `appendMetadata` first appears there) | PyMongo `AsyncMongoClient`, `pymongo>=4.14` |
| Runtime | Node.js 22+, ESM, `.d.ts` types | Python 3.10+ |
| Exported | `MongoDBSession`; types `MongoDBSessionOptions`, `MongoDBSessionFromUriOptions` | `MongoDBSession` |

The SDK range is capped below the next minor version, as explained in [SDK upgrades](#sdk-upgrades).

## Relationship to Python

### What is shared with Python

This table is the index of what matches. The last column links to each design.

| Layer | Shared with Python | Designed in |
|---|---|---|
| Collections | `agent_sessions`, `agent_messages` (same defaults; configurable) | [Storage layout](#storage-layout) |
| Fields | snake_case: `session_id`, `created_at`, `updated_at`, `_seq`, `_generation`, `seq`, `generation`, `message_data` | [Storage layout](#storage-layout) |
| Indexes | The same keys, options and default names: `session_id_1` (unique), `session_id_1_generation_1_seq_1` | [Storage layout](#storage-layout) |
| BSON types | int32 counters, BSON Date timestamps, an array of JSON strings per batch | [Numbers and BSON types](#numbers-and-bson-types) |
| Ordering | The same `$inc` reservation on `_seq` and one batch document per append | [Ordering](#ordering-and-concurrent-appends) |
| Clear | The same logical clear by advancing `_generation` | [Clearing history](#clearing-history) |
| Pop | The same atomic claim of the newest item | [Removing the last item](#removing-the-last-item) |
| Older layout | One document per item, `message_data` as a string, no `generation`: readable | [Storage layout](#storage-layout) |
| Lifecycle | Caller-owned client, or an owned client from a URI that `close()` makes terminal; `ping()` | [Client ownership](#client-ownership-and-boundary-validation) |
| Handshake | The same driver name, `openai-agents` | [Client ownership](#client-ownership-and-boundary-validation) |

Because index names and options are identical, whichever language creates the indexes first, the other's `createIndex` is a no-op instead of an index-conflict error.

### Intentional differences from Python

This table is the index of differences. Sections link here instead of restating them.

| Area | Python | TypeScript | Effect on shared data |
|---|---|---|---|
| Item format | Responses API JSON (the Python SDK's native type) | `AgentInputItem` JSON (the JS SDK's native type) | A session cannot be resumed by the other language; see [Item format](#item-format) |
| Read after a racing clear | Reads once | Re-reads the generation and retries if it moved | None |
| Item validation | Skips malformed JSON | Also checks each item against the SDK schema and throws if it fails | None |
| History limit | `session_settings.limit` | `defaultLimit` option | None |
| Compaction | Not implemented | `replaceHistoryWithCompaction`, with `replacement` and `_replacement` fields | Python would misread a replaced session; sessions are not shared anyway |
| Clear | Advances `_generation` | Also unsets `_replacement` | None |
| Session ID | Required; `TypeError` if not a string | Optional (a UUID is generated); `UserError` if not a string | None |
| Owned client | `from_uri(session_id, uri=..., client_kwargs=...)` | `fromUri(uri, { sessionId?, clientOptions?, ... })` | None |
| Closed session | `RuntimeError` | `UserError` | None |
| Handshake metadata | Appended on every construction with an injected client | Appended once per client | None |
| Collection names | Not checked | Checked, and must differ | None |
| Read decoding | PyMongo's native types | Forced decode options | None; see [Numbers and BSON types](#numbers-and-bson-types) |

## Scope

### The requirement

The `Session` interface has five required methods:

| Method | Called by | When |
|---|---|---|
| `getSessionId()` | Runner | Tracing, and checking that a resumed run belongs to this session |
| `getItems(limit?)` | Runner | Start of every turn, always without a limit |
| `addItems(items)` | Runner | End of every turn |
| `popItem()` | Application only | Undoing or correcting the last turn |
| `clearSession()` | Application, and the runner's compaction fallback | Resetting the conversation |

The runner also looks for optional capabilities and uses them when present.

### The choice

We implement the five required methods and one optional one, `replaceHistoryWithCompaction`, plus `fromUri()`, `close()` and `ping()`, as Python does. Two further features are in scope: `defaultLimit` and read-time validation (see [Reading history](#reading-history)).

| Optional capability | What it does | Effort | Decision |
|---|---|---|---|
| `replaceHistoryWithCompaction` | Replaces the whole history with compacted items | Low | In v1; the fallback is not atomic |
| `RunContextAwareSession` | Every method also receives the run context | Trivial | Skipped; nothing here would use the context |
| `prepareHistoryItem*` hooks | Rewrite items before model input or persistence comparison | Trivial | Skipped; items are stored unchanged |
| `applyHistoryTransaction` | Atomically appends items or replaces the history's tail | Medium | Skipped; it would rewrite batch documents |
| `applyHistoryMutations` | Rewrites stored function calls by `callId` | Medium | Skipped, for the same reason |

**Not offered:** listing sessions and expiring them. Neither the SDK's `Session` interface nor Python's adapter has them.

### Consequences and trade-offs

- **Compaction also works without the optional methods.** `OpenAIResponsesCompactionSession` wraps any session and calls only `clearSession()` and `addItems()` on it.
- **No per-tenant routing through the run context.** Tenants are separated by session ID or database, both of which the constructor takes.

### Alternatives considered

- **Implement every capability.** History transactions and mutations would split and rewrite batch documents in place, which no current requirement calls for.

## Item format

### The requirement

`getItems()` must return exactly what `addItems()` stored, in the shape the runner and every model adapter expect.

### The choice

Each item is stored as `JSON.stringify(item)` of the SDK's own `AgentInputItem`. The package does no conversion.

The formats differ between the SDKs for this reason. Python's item type is the Responses API's input item (`TResponseInputItem = ResponseInputItemParam`), so Python stores Responses API JSON because that is what its runner hands over. The JS SDK has its own provider-neutral format. It converts that format only when it calls a model: through the Responses converter, the Chat Completions converter or the AI SDK adapter, on every call.

| | JS (`AgentInputItem`) | Python (Responses API) |
|---|---|---|
| Tool result type | `function_call_result` | `function_call_output` |
| Call ID | `callId` | `call_id` |
| Output | Object, e.g. `{ type: 'text', text }` | String |
| Provider extras | `providerData` | Named fields, e.g. `encrypted_content` |

### Consequences and trade-offs

- **Switching models mid-session needs nothing from the store or the user.** Each model adapter converts the stored history when it is called. Some items stay tied to the provider that produced them, such as reasoning with encrypted content and hosted tool calls like `web_search`. Applications can filter them with the run options `sessionInputCallback` or `callModelInputFilter`.
- **No cross-language resume.** Python and JS applications can share a database and its collections, but not a session. A Python item read by JS fails [read-time validation](#reading-history) with a clear error instead of reaching the model.

### Alternatives considered

- **Store Responses API items, as Python does**, which would give interop by default.
  - The converters `getInputItems` and `convertToOutputItem` are internal to `@openai/agents-openai`, in a 1,983-line file with about 18 item-type branches, so we would have to copy and maintain them.
  - The round trip loses `providerData`.
  - The runner compares stored history with what it wrote, so a lossy store would also need the three comparison hooks that `OpenAIConversationsSession` implements for the same reason.

  We will revisit this if OpenAI exports the converters.
- **A format marker on the session document.** Its only job would be to fail clearly on a foreign session, and validation already does that without a layout change.

## Storage layout

### The requirement

The layout should match Python's, so that one database, its indexes and its tooling serve both languages, and so that sharing sessions later needs no migration. One `addItems()` call must be failure-atomic on a standalone server, without transactions.

### The choice

```
// agent_sessions: one document per session
{ _id: ObjectId, session_id, created_at: Date, updated_at: Date, _seq: int, _generation: int, _replacement?: string }

// agent_messages: one document per addItems() call
{ _id: ObjectId, session_id, seq: int, generation: int, message_data: [ "<item JSON>", ... ], replacement?: string }
```

`seq` is the sequence number of the batch's last item. The single insert is the commit boundary for the batch: either the whole batch is stored or none of it. The two optional fields belong to [Replacing history with compaction](#replacing-history-with-compaction).

**Python standard.** Field names are snake_case and collection names are Python's, even though the TypeScript API is camelCase (`sessionsCollection`, `messagesCollection`). The mapping lives in the session class. Nothing else needs it.

### Consequences and trade-offs

- **Index work scales with batches, not items.** Measured: an `addItems()` of 4 items inserts 2 index keys (`_id` and the compound index). The update that reserves sequence numbers inserts and deletes 0 index keys, because `_seq` and `updated_at` are not indexed. A document that is rewritten on every append indexes only fields the rewrite never changes.
- **A batch must fit in one 16 MB document.** An oversized batch is rejected and stores nothing. A live test checks this.
- **Index and collection names are a shared surface.** Renaming them would break a database shared with Python.

### Alternatives considered

- **One document per item** (Python's older layout). A failure partway through stores part of a turn, and every item costs its own index keys.
- **Items embedded in the session document.** The document grows without bound, each session is capped at 16 MB, and every append rewrites the whole history.

## Numbers and BSON types

### The requirement

JavaScript has one number type. Python writes `int` as int32 or int64 depending on size. Counters must read back as plain integers whatever BSON read options the application gives its client, or `_seq` and `_generation` stop advancing.

### The choice

- **Write what Python writes.** Counters are small JS integers, which the driver writes as int32, as Python does. Timestamps are JS `Date`s, which become BSON Date, as Python's `datetime` does.
- **Decode with fixed options.** Both collections are opened with `promoteValues: true`, `promoteLongs: true`, `useBigInt64: false` and `raw: false`, so a client created with options such as `promoteValues: false` still reads back numbers.

A live test pins the stored types (`int`, `date`, `array`, `string`), and another runs a `promoteValues: false` client through append, clear and pop.

### Alternatives considered

- **Write int64 (`Long`) everywhere**, as the Claude adapter does. That adapter needed int64 because its Python counterpart stores millisecond timestamps as int64. Here timestamps are Dates and counters fit in int32, so int32 is what Python writes.

## Ordering and concurrent appends

### The requirement

History order is the order the model sees, so it must be the same for every reader. One session can have several writers: a retried request on a second worker while the first is still running, one conversation open in two places, or a serverless worker resuming a session another host was writing to.

### The choice

`addItems()` makes two writes:

```
sessions.findOneAndUpdate(
  { session_id },
  { $setOnInsert: { session_id, created_at, _generation: 0 }, $set: { updated_at }, $inc: { _seq: n } },
  { upsert: true, returnDocument: 'after' })
messages.insertOne({ session_id, seq: _seq, generation: _generation, message_data })
```

Reads sort by `seq`, which the compound index serves. The server assigns the order, independent of any client clock.

### Consequences and trade-offs

- **Order is reservation order, not insert order.** If A reserves 4 and B reserves 8, and B's insert lands first, a read in between sees B's batch without A's. Every read after A's insert sees both, in order. The order is never permanently wrong.
- **Gaps are harmless.** Numbers reserved by a failed insert are never used. Reads need a total order, not a dense one.
- **Batches never interleave.** Each batch is one document.
- **Racing first writes create one session document.** The unique index and the server's retry of a duplicate-key upsert make sure of this. A live test runs 6 writers on separate connections, each making 10 appends to a session that did not exist yet.
- **An append racing a clear lands wholly on one side of it** (see [Clearing history](#clearing-history)).
- **Measured: 2 round trips per `addItems()`.**
- **Not prevented: two runs of one session at once.** Both read the same history and both append, so their turns interleave. Applications that can start concurrent runs of a session must serialize them.

### Alternatives considered

- **Order by `ObjectId`.** The driver generates `_id` on the client, from a seconds-resolution clock and a per-process random value, so its order is not the write order across processes.
- **Multi-document transactions.** These need a replica set, which rules out standalone servers, and one single-document `$inc` is enough.
- **Reject conflicting appends** (pass the expected `_seq` and fail if it moved). `addItems()` can only signal a conflict by throwing, and the runner has no recovery for it.

## Reading history

### The requirement

`getItems()` returns the whole history, oldest first. `getItems(limit)` returns the latest `limit` items. The runner calls `getItems()` every turn, so it must be cheap.

### The choice

1. Read `_generation` from the session document, from the primary.
2. Find that generation's batches sorted by `seq`. With a limit, sort descending, read `limit` documents and keep the newest `limit` items. If malformed documents leave too few, double the window.
3. Read `_generation` again. If it changed, a clear ran concurrently and may have deleted documents mid-read, so read again at the new generation.

Malformed documents (a missing `message_data`, invalid JSON, a non-object item) are skipped.

**Read-time validation (new).** Each decoded item is checked with `protocol.ModelItem.safeParse()`, the zod schema `@openai/agents-core` exports. If an item fails, `getItems()` throws a `UserError` naming the session and the item's `type`. The caller gets the stored object, not zod's output, which strips unknown keys. `popItem()` is not validated, because it hands items to the application, not the model.

Validation is needed because nothing downstream does it:
- The runner uses `getItems()` results without checking them.
- The Responses converter throws only for an unknown `type`.
- An item of a known type with the wrong fields, such as Python's `call_id`, goes to the model API with missing values.

**`defaultLimit` (new).** `getItems()` without a limit uses this option. The runner never passes a limit, so it is the only way to cap what reaches the model.

| Call, one session of 50 batches (200 items) | Round trips | Messages plan | Index keys | Documents |
|---|---|---|---|---|
| `getItems()` | 3: generation, find, generation | `IXSCAN` on the compound index, no in-memory sort | 50 | 50 |
| `getItems(10)` | 3 | Same | 10 | 10 |
| `getItems()` after a clear | 3 | Same | 1 | 1 |

| Decoding 200 items | Time |
|---|---|
| `JSON.parse` only | 61 µs |
| `JSON.parse` and `ModelItem.safeParse` | 307 µs, about 1.2 µs per item |

A live test pins the plans: it captures the session's own `find` commands and asserts the compound index, no `COLLSCAN` and no `SORT` stage.

### Consequences and trade-offs

- **One more round trip than Python**, for the re-check in step 3. It reads one document by its unique index.
- **Validation costs about 0.25 ms per 200 items**, against about 1.8 ms for the whole local `getItems()`.
- **Validation uses the application's own SDK copy** (the SDK is a peer dependency; see [Package shape](#package-shape-and-dependencies)), so it accepts exactly the item types that runner produces.
- **A foreign or newer item stops the run.** That includes a Python item, or a type written by a newer SDK during a rolling upgrade. A clear error is better than a silently shortened history.
- **`defaultLimit` can split a tool call from its result**, and the model API then rejects the orphaned result. Python's limit has the same property. For long sessions, compaction is the better tool.
- **A limited read can over-fetch.** It reads `limit` documents of at least one item each, so `getItems(10)` read 40 items here to return 10.

### Alternatives considered

- **Skip invalid items.** During a rolling upgrade, older readers would silently drop items newer writers stored, for example a tool call whose result they keep.
- **Validate on write.** The runner builds the items itself, so this would not catch the writers that matter: other languages and other versions.
- **Move the `defaultLimit` cut to a safe boundary.** This is extra machinery that Python does not have. We will revisit it if users hit the problem.

## Removing the last item

### The requirement

`popItem()` removes and returns the latest item. Concurrent pops must each get a different item, and a malformed item must not make a non-empty session look empty.

### The choice

1. Read the generation, then delete leftover empty batch documents (best effort).
2. Claim with one atomic `findOneAndUpdate` on the newest non-empty batch. An update pipeline sets `message_data` to all but its last element, and the call returns the document as it was before. This uses the two-argument `$slice` form, because the three-argument form errors when the count is 0.
3. Re-check the generation. If a clear ran, drop the claimed document and retry.
4. Delete the batch if it is now empty. If the claimed item is malformed, discard it and claim the next.

### Consequences and trade-offs

- **Measured: 4 round trips, or 5 when the pop empties a batch.**
- **Step 1 reads every batch of the session on every pop:** 52 keys and 51 documents at 50 batches, deleting nothing. `message_data: []` is not in the index. Python has the same cost. Only applications call `popItem()`, and rarely.
- **A claimed item is gone**, even if `popItem()` fails afterwards.

### Alternatives considered

- **Read, then delete.** Two concurrent pops can return the same item.

## Clearing history

### The requirement

After `clearSession()`, every reader sees an empty history, and an append racing the clear must not bring back cleared items.

### The choice

The clear is logical. Its commit point is `$inc: { _generation: 1 }` on the session document, with an upsert, which also unsets `_replacement`. A best-effort `deleteMany` then removes older generations. Reads and pops see only the current generation. Generation 0 also matches documents without a `generation` field.

### Consequences and trade-offs

- **Measured: 2 round trips.** Clearing 50 batches deleted 50 documents and 100 index keys, through the compound index.
- **An append racing the clear is never split.** The append reads the generation in the same atomic step as its reservation, so its batch is either hidden or kept whole. A live test runs 10 appends against one clear.
- **A failed cleanup leaves only hidden documents**, which the next clear removes.

### Alternatives considered

- **`deleteMany` alone.** A reader during the delete sees part of the history, and an append racing it survives into the cleared session.

## Replacing history with compaction

### The requirement

When a run's input or output contains a compaction item, the runner replaces the stored history with the history from the latest compaction onwards. Without `replaceHistoryWithCompaction`, it calls `clearSession()` and then `addItems()`. If that fails, it tries to restore the previous items, from within the same process. A crash between the two calls loses the history, and a reader in between sees it empty.

### The choice

An atomic swap through the generation, without transactions:

1. **Reserve** sequence numbers and read the generation `g`, as `addItems()` does.
2. **Insert** the replacement batch with `generation: g + 1` and `replacement: <token>`, where the token is a fresh random value.
3. **Flip:** `updateOne({ session_id, _generation: g }, { $set: { _generation: g + 1, _replacement: <token> } })`.
4. **If the flip matched**, delete older generations (best effort).
5. **If it did not match**, a clear or another replacement won. Delete the inserted batch and throw a `UserError`. The stored history is unchanged.

Reads and pops at generation `G` keep documents that have no `replacement` field, or whose `replacement` equals the session's `_replacement`.

**Why the token.** A crash between steps 2 and 3 leaves a batch at `g + 1`. Without the token, the next clear would move the session to `g + 1` and expose it. A clear unsets `_replacement`, so the orphaned batch's token never matches.

### Consequences and trade-offs

- **Readers move from the old history to the new in one step**, with no empty window and no partial history.
- **Later appends are visible.** They land at `g + 1` with no `replacement` field.
- **An append racing the flip is lost** if it reserved before the flip. This is the clear race again, and it needs concurrent runs of one session, which are not supported (see [Ordering](#ordering-and-concurrent-appends)).
- **Reads filter on one more field**, which the index does not cover. Documents are fetched anyway, so no extra index keys should be read. This is to be measured once the method is built.

### Alternatives considered

- **Keep the runner's fallback.** It costs nothing, but it has the two gaps above.
- **Flip first, then insert.** A crash in between leaves the session empty.
- **A version number instead of a token.** After a clear, versions repeat, so an orphaned batch could match again.
- **Transactions.** These need a replica set.

## Client ownership and boundary validation

### The choice

- **Caller-owned client.** `new MongoDBSession({ client, sessionId?, database?, sessionsCollection?, messagesCollection?, defaultLimit? })` takes the application's `MongoClient` and never connects or closes it. The application owns the URI, authentication, TLS, pooling, timeouts and shutdown. Atlas needs only a different URI. `close()` does nothing and the session stays usable.
- **Owned client.** `MongoDBSession.fromUri(uri, options)` creates the client and owns it. `close()` closes it, after which every method throws `UserError`.
- **`ping()`** runs `ping` on `admin` and returns `true` or `false`.
- **Handshake attribution.** The constructor appends `driverInfo` (`openai-agents` and the package version) to the client once. `fromUri` passes it at creation unless the caller supplies their own. Construct the session before `connect()` so the first handshake carries it.
- **Indexes** are created on first use, once per client and namespace. A failure is retried on the next call.
- **Primary reads.** The sessions collection always reads from the primary, so the generation and counter are current.
- **Key validation.** `sessionId` must be a string, so an operator-shaped value such as `{ $ne: '' }` cannot widen a query to other sessions. String IDs, including `'$ne'` and `'{"$ne": null}'`, are matched literally. The shared tests cover both.
- **Name validation (new).** `database` and the collection names are checked, and the two collections must have different names. If they were the same, the unique `session_id` index would reject every batch, because the session document already holds that `session_id`.

**Python standard.** The handshake uses Python's driver name, so traffic from both packages is attributed as one integration. The Claude adapter made the same choice.

### Alternatives considered

- **One client per session.** It multiplies connections by the number of live sessions.

## Package shape and dependencies

### The requirement

- The session receives a `MongoClient` it did not create.
- It throws the SDK's `UserError`, which the runner recognizes with `instanceof` (for example in `runState.ts`).
- It validates items with the runner's own schema.
- Future MongoDB integrations for the OpenAI Agents SDK should ship without each becoming a separate npm package.

### The choice

- **One package, one subpath per integration**, following `@mongodb/claude-agent-sdk`.
  - The package is `@mongodb/openai-agents-js`. Each integration is a top-level folder (`session-store/src`, tests, examples) published as `./<name>`.
  - The bare package name exports nothing.
  - The `./session-store` subpath's only runtime export is `MongoDBSession`.
- **Peer dependencies.** `@openai/agents-core` and `mongodb` are peers, so the session uses the application's copies. A second copy of either would break `instanceof`, validate against a different schema, or mismatch the application's client. The dev dependencies pin the validated versions.
- **Public imports only.** The fork imported `randomUUID` from `@openai/agents-core/_shims` and its version from internal metadata. This package uses `node:crypto` and its own version.
- **Enforced by tests:**
  - the export map, imports by name, and typechecking under `nodenext`, `node16` and `bundler`;
  - the published file list;
  - that an integration's `src/` imports only its own code, Node built-ins and peers.

**Python standard.** None. Python ships the session inside the SDK, as an optional extra.

### Consequences and trade-offs

- **Applications must install both peers themselves.** Applications on `@openai/agents` already have `@openai/agents-core`.
- **Raising either range is an upgrade decision** (see [SDK upgrades](#sdk-upgrades)).

### Alternatives considered

- **A peer on `@openai/agents`** (the umbrella package). Applications using only `@openai/agents-core` with another provider would have to install the OpenAI provider.
- **`mongodb` as a regular dependency.** It creates a second driver copy, which can mismatch the application's client.
- **One package per integration.** Every new integration would repeat the release setup.

## Atlas

### The requirement

The package must work on MongoDB Atlas with no Atlas-specific code.

### The choice

A `mongodb+srv://` URI goes to `fromUri()` or to the caller's client. Several things differ from a local standalone server:

- **Replica set.** Atlas defaults to majority writes and retryable writes. Every write that history depends on is a single-document operation the driver can retry. The only multi-document writes, the `deleteMany` cleanups in clear and pop, are best effort.
- **Permissions.** The `readWrite` role is enough, including for creating indexes.
- **Sharding.** `session_id` is the natural shard key. Every query and update filters on it, and the remaining single-document deletes filter on `_id`.

### Consequences and trade-offs

- **Atlas is not in CI.** Python's adapter tests only against an in-memory fake, and MongoDB's Claude adapters test against real servers started by `mongodb-labs/drivers-evergreen-tools`, not Atlas. We do the same as the Claude adapters, plus a manual run against an Atlas cluster before each release (see [Not yet covered](#not-yet-covered)).

### Alternatives considered

- **Atlas on every pull request.** It needs secrets in CI, which pull requests from forks cannot use, and a cluster that is always available.

## Verification

| Suite | Command | Proves |
|---|---|---|
| Unit (fake driver) | `npm test` | The shared contract, plus races with controlled completion order (pop against append, clear during a read), injected failures (insert, cleanup, index build), construction and validation, handshake attribution, close semantics |
| Live | `npm run test:live` (`AGENTS_MONGODB_TEST_URL`) | The shared contract on a real server, plus indexes, profiler-pinned plans, BSON types, writers and pops on separate connections, the 16 MB limit, decode options, the `fromUri` lifecycle |
| Model smoke (planned) | `RUN_OPENAI_SMOKE=1` | A real model recalls an earlier turn from MongoDB, and a model switch mid-session continues the history |

The shared contract covers history order, item round trips, literal session IDs, the stored layout, Python's older layout, limits, malformed documents, pop, clear, concurrent writers, and a full run through the runner with `ScriptedModel` from `@openai/agents-core/testing`. Together, the fork's suites cover every behavior in Python's test file. 56 tests run without a server, and 88 run with one. Each live test creates a uniquely named database and drops only that one.

**Why a fake driver as well as a real server.** The Claude adapter uses only a real server. The fake lets tests decide which of two racing operations finishes first, which a real server cannot do reliably. Every behavior the fake tests is also run against a real server through the shared contract.

**Conformance.** The SDK has no exported session conformance harness. The conformance evidence is this package's shared contract suite. If OpenAI exports a harness, we will adopt it.

## SDK upgrades

The SDK is before 1.0 and releases minor versions often. A minor release can change the `Session` interface or the item schema that validation relies on. The supported range is therefore capped below the next minor version. Every change to the SDK or driver range needs three things: both suites passing against the new versions, a model smoke run, and a review of changes to `memory/session.ts` and `types/protocol.ts`. A failure blocks the change.

## Status and open questions

| Area | Status |
|---|---|
| Core methods, `fromUri`, `close`, `ping`, layout, ordering, reads, pop, clear | Built and tested on the fork; to be ported |
| Read-time validation, `defaultLimit`, `replaceHistoryWithCompaction`, name validation | Designed here; not built |
| Package shape and dependency tests | Planned |
| CI against a real server on pull requests | Planned |

### Not yet covered

These are release gates to add on the GitHub repository:
- Replica-set failover, Atlas, network partitions and write-concern timeouts against a real cluster.
- The model smoke test.
- Repeating these measurements at realistic latency (same region, cross zone).

### Open questions

- **Should the `popItem()` cleanup run less often**, now that it reads every batch on each pop?
- **The read cost of `replaceHistoryWithCompaction`**, to be measured once it is built.
- **A nightly Atlas run.**
