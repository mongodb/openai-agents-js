# @mongodb/openai-agents-js

MongoDB integrations for the [OpenAI Agents SDK for TypeScript](https://github.com/openai/openai-agents-js).

## Session store

`MongoDBSession` implements the SDK's `Session` interface on MongoDB, so a run's conversation history persists across processes and restarts.

```ts
import { Agent, run } from "@openai/agents";
import { MongoClient } from "mongodb";
import { MongoDBSession } from "@mongodb/openai-agents-js/session-store";

const client = new MongoClient(process.env.MONGODB_URI!);
const session = new MongoDBSession({ client, sessionId: "user-123" });

const agent = new Agent({ name: "Assistant" });
await run(agent, "What city is the Golden Gate Bridge in?", { session });
await run(agent, "What state is it in?", { session });
```

To let the session own its client, use `MongoDBSession.fromUri(uri, { sessionId })` and call `session.close()` when finished.

| Option               | Default          |
| -------------------- | ---------------- |
| `sessionId`          | A random UUID    |
| `database`           | `agents`         |
| `sessionsCollection` | `agent_sessions` |
| `messagesCollection` | `agent_messages` |

Requirements: Node.js 22+, `@openai/agents-core` 0.22 or 0.23, and the `mongodb` driver 6.18+ or 7. Both are peer dependencies.

## Development

```sh
npm install
npm run check   # typecheck, lint, format check, unit tests
```

### CI modes

The `CI` workflow runs base checks and a production build on every pull request and push to `main`.

| Mode   | Local command          | MongoDB required | Checks                                          |
| ------ | ---------------------- | ---------------- | ----------------------------------------------- |
| Base   | `npm run check`        | No               | Typecheck, lint, formatting, unit/package tests |
| Strict | `npm run check:strict` | Yes              | Base checks plus live MongoDB integration tests |

Base checks explicitly exclude live tests, even when `AGENTS_MONGODB_TEST_URL` is set. Strict checks require that variable and fail when it is missing, the server cannot be reached, or a live test fails. Locally, strict checks test the deployment selected by the URL.

To run strict CI, open **Actions > CI > Run workflow** and select `strict`. To mandate strict runs automatically for pull requests and pushes to `main`, set the repository Actions variable `CI_STRICT` to `true` under **Settings > Secrets and variables > Actions > Variables**. Leave it unset or set it to `false` for base mode; a manual strict run still requires integration tests.

Strict CI starts separate MongoDB 8.0 containers for standalone and single-node replica-set tests. Both topology jobs must pass; they need no Atlas account or secrets. This does not test multi-node failover or sharded deployments.

Configure branch protection or a ruleset to require the **CI result** status check. It requires successful base checks and, in strict mode, successful completion of both integration jobs; skipped or cancelled integration jobs cannot satisfy strict mode. These workflows do not change repository protection settings.

## Local setup and testing with MongoDB Atlas

The unit tests use an in-memory driver and need no server. The live suite runs the same behavior tests against a real MongoDB deployment and is skipped unless `AGENTS_MONGODB_TEST_URL` is set.

### 1. Prerequisites

- Node.js 22 or later and npm.
- For a local Atlas deployment: Docker, running, and the [Atlas CLI](https://www.mongodb.com/docs/atlas/cli/current/install-atlas-cli/) (`brew install mongodb-atlas-cli` on macOS).
- For a hosted Atlas cluster: an Atlas account.

### 2. Install and run the unit tests

```sh
npm install
npm run check
```

### 3. Option A: local Atlas deployment (no account needed)

```sh
atlas deployments setup agents-test --type local --port 27019 --skipSampleData --skipMongosh --force
export AGENTS_MONGODB_TEST_URL="mongodb://localhost:27019/?directConnection=true"
npm run test:live
atlas deployments delete agents-test --type local --force   # clean up
```

### 4. Option B: hosted Atlas cluster

1. In the Atlas UI, create a cluster. A free M0 cluster is enough.
2. Under Database Access, create a database user with read and write access. Use a dedicated test user, not an admin account.
3. Under Network Access, allow your current IP address.
4. Click Connect, choose Drivers, and copy the `mongodb+srv://` connection string.
5. Export it in your shell and run the live suite. Never commit the connection string or put it in a file in the repo.

```sh
export AGENTS_MONGODB_TEST_URL="mongodb+srv://<user>:<password>@<cluster>.mongodb.net/"
npm run test:live
```

The live tests create and drop their own uniquely named test databases, so they do not touch other data on the cluster.

### 5. Try it in your own code

```sh
export MONGODB_URI="$AGENTS_MONGODB_TEST_URL"
export OPENAI_API_KEY="<your key>"
```

Then use the example at the top of this README. Confirm the history is stored by looking at the `agent_sessions` and `agent_messages` collections in the `agents` database.

### Troubleshooting

- `MongoServerSelectionError`: the cluster is unreachable. Check Network Access (IP allow list), the connection string, and that the cluster is not paused.
- `Authentication failed`: check the database user's name and password, and URL-encode special characters in the password.
- The live suite reports skipped tests: `AGENTS_MONGODB_TEST_URL` is not set in the current shell.

## License

Apache-2.0
