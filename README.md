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

## Dependency inventories (SBOM)

```sh
npm ci
npm run sbom:generate
```

This uses npm's native, lockfile-only CycloneDX output and validates package
identity and dependency references. It writes two ignored files:

- `.sbom/all.cyclonedx.json`: the complete build/test dependency inventory.
- `.sbom/peer-runtime.cyclonedx.json`: the locked test resolution of the declared
  peers and their transitive dependencies, excluding unrelated development tools.

The peers are supplied by consumers, not bundled by this package. The second
inventory is **not** a list of every possible consumer resolution. Do not generate
it with `--omit=dev`: our peers are also development dependencies, so npm would
omit them. Generation fails if non-peer runtime dependencies are introduced,
until the projection is updated to include them.

Required CI base checks generate both inventories. The **SBOM** workflow also
generates them every Monday and on manual runs, retaining only those two files
as GitHub artifacts for 14 days. Generation needs no release credentials.

### Enable Kondukto uploads

The optional upload job uses the pinned
[ABX setup and SBOM actions](https://abx-release-tools.readthedocs.io/en/latest/scanning.html)
and SilkBomb 2.0. Before requesting an upload:

1. Complete [ABX AWS onboarding](https://abx-release-tools.readthedocs.io/en/latest/onboarding.html#onboarding-aws-secret)
   and Kondukto onboarding for `mongodb_openai-agents-js`, including ECR access.
2. Create the GitHub `release` environment, restrict deployments to `main`, and
   configure required reviewers. Add environment secrets `AWS_ROLE_ARN` and
   `AWS_SECRET_ID`, and variable `AWS_REGION_NAME` (normally `us-east-1`).
   Restrict the AWS OIDC role trust to this repository's `release` environment.
3. Populate the referenced AWS Secrets Manager JSON with `kondukto-token`.
   The pinned ABX setup action also requires `garasign-username`,
   `garasign-password`, and `gpg-key-id`, even for this SBOM-only job.
4. Dispatch **SBOM** from `main` with `upload_to_kondukto` enabled and verify the
   `main` inventory in Kondukto. A requested upload fails if configuration is
   missing; generation-only runs do not claim a scan.

Weekly runs remain generation-only. Uploads require an explicit trusted-main
dispatch and environment approval, and consume the same run's peer-runtime
artifact. Scan output is not published as a public artifact. This workflow does
not publish npm packages, sign releases, archive assets to S3, or establish that
all vulnerabilities have been resolved.

## License

Apache License 2.0; see [LICENSE](LICENSE).
