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
npm run check                                              # typecheck, format, unit tests
AGENTS_MONGODB_TEST_URL=mongodb://127.0.0.1:27017 npm run test:live
```

The design is in [docs/design.md](docs/design.md).

## License

Apache-2.0
