# multica-closer (unmaintained, not deployed)

Kept as it was when the multica plugin was retired; nothing runs it and nobody maintains it. `wrangler.toml`'s values were replaced with `REPLACE_` placeholders and deployment-specific comments were removed.

A Cloudflare Worker on a 1-minute cron. When a person moves an issue assigned to the squad to Done or Cancelled, it posts one comment mentioning the squad leader ("Dev lead") so the lead cleans up that issue's run (Multica does not wake agents on a status change). The comment's visible text "Posted automatically when the issue was closed." is the dedupe marker; issues updated more than 2 days ago are skipped. At most 45 Multica calls per run (the free plan's 50 subrequests).

- Settings: `wrangler.toml` `[vars]`: the Multica origin, the workspace id, the squad id and the leader's agent id.
- Secret: `MULTICA_PAT`, a Multica personal access token that may comment in the workspace (`npx wrangler@4 secret put MULTICA_PAT`; never echo it).
- Deploy: `npx wrangler@4 deploy` from this folder (it needs `@cloudflare/workers-types` for a typecheck; there is no package.json here).
- Logs: `npx wrangler@4 tail multica-closer`. Lines carry only issue identifiers and HTTP codes.
- One Worker serves one workspace.
