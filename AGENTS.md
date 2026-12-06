# Working on kittu-connector-multica (for agents)

A Kittu connector plugin: Kittu jobs as Multica issues. **Retired and unmaintained** (removed from Kittu on 2026-12-07): kept so it can be re-added; don't develop it unless asked to re-add it. Public and generic: no instance's ids, URLs or 1Password item names here (those live in the Kittu instance's `connector/instance/<name>.conf`); tests use made-up values (`acme/shop`, `1111...` ids). [README.md](README.md) is the overview.

| What | Command |
| --- | --- |
| Install | `npm ci` |
| Tests | `npm test` (the host suite `test/hub-*.test.ts` + `test/world.ts` runs only inside a Kittu checkout, at `connector/plugins/multica/`) |
| Types | `npm run typecheck` |

Rules:
- `contract.ts` is a byte copy of Kittu's `connector/src/adapter.ts`; never edit it alone. Import nothing else from Kittu outside the host suite.
- No runtime dependencies and no `node:` imports in `index.ts`, `client.ts`, `translate.ts` (a test checks it).
- Never log a token, a comment or an issue body. Secrets are 1Password references only, never values.
- `closer/` is kept as it was and is not deployed; leave it alone.
