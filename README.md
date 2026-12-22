# @mongodb/openai-agents-js

MongoDB integrations for the
[OpenAI Agents SDK for TypeScript](https://github.com/openai/openai-agents-js).
Each integration adds a MongoDB-backed capability to an OpenAI agent and is
published as a subpath of this package.

> [!NOTE]
> To connect AI development tools to Atlas, see the
> [MongoDB MCP Server getting-started guide](https://www.mongodb.com/docs/mcp-server/get-started/).

## Integrations

| Import path                               | Purpose                                                                                 | Documentation                                      |
| ----------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `@mongodb/openai-agents-js/session-store` | Persists OpenAI Agents SDK conversation history in MongoDB so sessions survive restarts | [session-store/README.md](session-store/README.md) |

The package name on its own exports nothing; import an integration's subpath.

## Installation

```sh
npm install @mongodb/openai-agents-js mongodb @openai/agents-core
```

`mongodb` and `@openai/agents-core` are peer dependencies, so the integration uses
the application's own copies.

| Requirement            | Supported versions                 |
| ---------------------- | ---------------------------------- |
| Node.js                | 22 or later                        |
| MongoDB Node.js driver | 6.18 or later, including 7.x       |
| OpenAI Agents SDK      | `@openai/agents-core` 0.22 or 0.23 |
| MongoDB                | Self-managed MongoDB or Atlas      |

The package is ESM. The session store accepts a caller-owned `MongoClient` or can
create and close one through `MongoDBSession.fromUri()`.

## Development

```sh
npm install
npm run check   # typecheck, lint, format check and unit tests
npm run build
```

Every pull request and push to `main` runs the base checks, production build, and
live session-store tests against both MongoDB 8.0 standalone and single-node
replica-set containers. The same workflow can be started manually from the
Actions tab.

See [session-store/README.md](session-store/README.md) for the integration's
API, security guidance, local Atlas setup, and live-test instructions.

## License

Apache License 2.0; see [LICENSE](LICENSE).
