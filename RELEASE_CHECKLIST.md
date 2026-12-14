# Release checklist

Working list for the first public release of `@mongodb/openai-agents-js`. Delete this file before the repo is made public.

## Blockers

- [ ] Run the live suite against a real MongoDB server: `AGENTS_MONGODB_TEST_URL=<uri> npm run test:live`, on both driver 6.18+ and 7.
- [ ] Triage the Dependabot alerts on `main` (19 open: 18 high, 1 moderate) and fix or dismiss each with a reason.
- [ ] Decide the npm publish setup: confirm the `@mongodb` scope and package name, then remove `"private": true`.
- [ ] Set the first version (currently `0.0.0`) and agree on the versioning scheme.
- [ ] Add CI (typecheck, lint, format check, unit tests, build) on pull requests.
- [ ] Add a CI job that runs the live suite against a MongoDB service container.
- [ ] Verify the built package: `npm pack`, install the tarball in a clean project, and import `@mongodb/openai-agents-js/session-store` in ESM.

## Compatibility

- [ ] Re-validate against each new `@openai/agents-core` release and widen the peer range (currently `>=0.22.0 <0.24.0`, validated on 0.22.0 and 0.23.2).
- [ ] Revisit the TypeScript 6.0.3 pin once typescript-eslint supports TypeScript 7.
- [ ] Confirm the minimum Node version (`>=22`) is intended.

## Repository and legal

- [ ] Confirm the license (Apache-2.0) and that `LICENSE` matches MongoDB's open-source policy.
- [ ] Add `SECURITY.md`, `CONTRIBUTING.md` and a pull request template.
- [ ] Complete any MongoDB internal open-source or legal review.
- [ ] Set branch protection on `main` and require CI to pass.
- [ ] Make sure no secrets, internal URLs or personal data are in the history.

## Docs and packaging

- [ ] Add a changelog or release notes process.
- [ ] Add a README section on indexes, the stored document layout and retention or TTL behavior.
- [ ] Add a runnable example under `examples/`.
- [ ] Publish with npm provenance enabled.
- [ ] Tag the release and create a GitHub release.
