# kittu-connector-multica

> **RETIRED and unmaintained.** This plugin was removed from Kittu on 2026-12-07; its last run in Kittu was at Kittu commit `b491875`. It is kept here so it can be re-added, not developed. It has been ported to the runner contract of that date (`contract.ts`) and its suites pass, but it has not run against a live Multica server since.

A connector plugin for Kittu: it runs Kittu jobs on Multica. Each job becomes an issue in the route's Multica project, assigned to the workspace's squad (by name, `Dev` by default). Only the squad leader's comments count, and only by their first line, which the leader's instructions write from a fixed set of templates (`test/fixtures/` holds one of each):

| Leader's first line | Kittu |
| --- | --- |
| `**Started <KEY>**` | working |
| `**Question on <KEY>:** ...` | a question: the task waits for its owner |
| `**Waiting for you: <gate> on <KEY>**` | a review gate (`design sign-off`, `quick sign-off`, `hotfix sign-off`, `PR sign-off`, `final review`, else `review`); a PR link of the route's repo in it is reported |
| `**Blocked on <KEY>:** ...` | blocked |
| `**Done <KEY>:** ...` | the result (with the route's PR link, if any), and done |
| anything else | nothing (it only moves the read cursor) |

When the leader moves the issue without a template comment, the status decides: In Review is waiting, Blocked is blocked, Done is the result. Cancelled by a person (not by Kittu) is `gone`: the task is cancelled; a deleted issue is `gone` once a second read 2 minutes later still finds it missing. When no run is running and the leader has said nothing for 2 hours, the task is blocked ("Multica is not running the issue"). The cost is read from the issue's usage.

A reply from Linear or Slack goes out as one comment labelled `Reply from Linear (via Kittu):` (the only label the leader's instructions treat as a person's answer; a Slack reply says so on the next line), with mention syntax broken. A cancel cancels every live run of the issue and sets it Cancelled; over the cost cap, the same with Blocked; neither posts a comment. Nothing logs a token, a comment or an issue body.

## Files

| File | What |
| --- | --- |
| `index.ts` | the plugin module (`export default`: kind `multica`, its secret, the route target check, `create`) and the adapter |
| `client.ts` | the Multica REST client (member token as Bearer, the workspace id as `X-Workspace-ID`) |
| `translate.ts` | pure: the leader's comment as Kittu reports, and Kittu's says as Multica comments |
| `contract.ts` | a byte copy of Kittu's `connector/src/adapter.ts` (the runner contract); the only thing the plugin imports from Kittu |
| `env.tpl` | the plugin's settings, with placeholders (below) |
| `test/adapter.test.ts`, `test/fake.ts`, `test/fixtures/` | the plugin's own suite, against a fake Multica server |
| `test/hub-multica.test.ts`, `test/world.ts` | the host suite: the plugin on Kittu's real hub and connector core; runs only inside a Kittu checkout |
| `closer/` | `multica-closer`, a Cloudflare Worker that asked the leader to clean up after a person closed an issue. Unmaintained, not deployed: see its README |

## Settings (`env.tpl`)

| Setting | Value |
| --- | --- |
| `MULTICA_URL` | the Multica server's public origin, `https://...`, no path |
| `MULTICA_TOKEN` | a personal access token of the Multica member the connector acts as, as a 1Password reference (`op://Kittu/<item>/<field>`), never the value |
| `MULTICA_SQUAD_NAME` | optional, commented out in `env.tpl`: the squad name looked up in each workspace (default `Dev`). Uncomment it there to make it a setting every instance file must set |

The route target is `workspace=<Multica workspace id> project=<Multica project id>`, both UUIDs: `route NAME=TEAM multica OWNER/REPO workspace=<uuid> project=<uuid>`. One connector can serve several workspaces (each route names its own); the token's member must belong to each.

## Re-add it to a Kittu instance

1. **Lock line.** Publish this repo, then in the Kittu repo add to `connector/plugins.lock`:
   ```text
   multica https://github.com/<owner>/kittu-connector-multica.git <40-hex commit sha>
   ```
   and run `bash connector/plugins.sh`: it installs the plugin at that commit in `connector/plugins/multica/` (git-ignored). The folder name is the kind. If Kittu's `connector/src/adapter.ts` changed since, copy it here as `contract.ts` first (Kittu's suite refuses a copy that differs) and fix what breaks.
2. **Instance file.** Once `multica` is in the lock, a connector that does not offer it must pass `--kinds` (and `--pools`) without it, or rendering its env file stops at "MULTICA_URL is not set". For each connector name that offers `multica`, set the settings of `env.tpl` in `connector/instance/<connector-name>.conf` (tracked in the instance's repo: URLs and `op://Kittu/...` references only):
   ```text
   MULTICA_URL=https://multica.example.com
   MULTICA_TOKEN=op://Kittu/<item>/credential
   ```
   `node src/main.ts env --name <connector-name> ...` (or `connector/deploy/connector-env.sh` / `connector-vps.sh`) merges Kittu's core settings, this `env.tpl` and that file; it refuses a missing file or setting, an unknown key, and a secret that is not an `op://Kittu/...` reference.
3. **Pools.** Grant the pool on the connector's config line (`connector NAME ed25519:... pools=multica slots=N`).
4. **Routes.** Point routes at it, one per Multica project: `route NAME=TEAM multica OWNER/REPO workspace=<workspace uuid> project=<project uuid>`. The workspace needs a squad named `Dev` (or `MULTICA_SQUAD_NAME`) whose leader follows the comment templates above.
5. **Closer (optional).** Without `closer/` (or an equivalent), a person's Done or Cancelled in Multica does not wake the leader to clean up the issue's run.

## Develop

```sh
npm ci
npm test          # the plugin's own suite
npm run typecheck
```

Node 24 or later; no runtime dependencies. To run the host suite: in a Kittu checkout, add the lock line (any sha), then `bash connector/plugins.sh --src multica=/path/to/this/clone --allow-unpinned` (installs the clone's HEAD, development only), `cd hub && npm ci`, `cd ../connector && npm ci && npx vitest run plugins/multica/test/hub-multica.test.ts`.
