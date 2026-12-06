// The adapter on a real hub (the host suite, hub-multica.test.ts): an in-process hub (node:sqlite, hub/test/fakes.ts) and a connector (src/core.ts) that loads this adapter, signs its calls with a
// key made for the test, and reaches the hub through handle() (hub/src/index.ts), as a connector reaches it over HTTPS. The Multica calls go to the global fetch, which the suite mocks with
// FakeMultica (fake.ts). A host suite: it runs only when this repo is installed at connector/plugins/multica/ in a Kittu checkout (Kittu's connector suite runs it), since it imports Kittu's hub
// (../../../../hub) and connector core (../../../src); excluded from this repo's own vitest and tsc.
import { handle } from "../../../../hub/src/index";
import type { Env } from "../../../../hub/src/env";
import type { JobHub } from "../../../../hub/src/hub";
import type { Connector as ConnectorLine, Route } from "../../../../hub/src/rules";
import { flush, type FakeState } from "../../../../hub/test/fakes";
import { Connector } from "../../../src/core.ts";
import { keygen, loadKey } from "../../../src/sign.ts";
import mod from "../index.ts";
import { MULTICA_TOKEN, MULTICA_URL, WORKSPACE } from "./fake.ts";

export const CONNECTOR = "mac";
const KEY = await keygen();
/** The test key (made at load; it signs nothing outside these tests). */
const KEY_OBJECT: CryptoKey = await loadKey(KEY.privatePem);

/** The `connector` line of this machine: pool `multica`, `slots` (default 3, the old MULTICA_MAX). */
export const connectorLine = (slots = 3): ConnectorLine => ({ name: CONNECTOR, key: KEY.publicKey, pools: ["multica"], slots });

/** A `route NAME=TEAM multica OWNER/REPO workspace=W project=P` line. */
export const multicaRoute = (r: { name: string; team: string; project: string; repo: string; space?: string; workspace?: string; required?: string[]; signals?: Route["signals"] }): Route => ({
  name: r.name,
  workspace: r.workspace ?? "acme",
  team: r.team,
  kind: "multica",
  pool: "multica",
  repo: r.repo,
  target: [["workspace", r.space ?? WORKSPACE], ["project", r.project]],
  required: r.required ?? [],
  ...(r.signals ? { signals: r.signals } : {}),
});

/** A connector with this adapter (configured with `token`; null = no token: the adapter is not configured and the connector offers no pool), on `hub`. `tick()` is one pass of its loop with every
 * held job read now (the old driver's forced poll; `tick(false)` reads only the jobs that are due), then the hub's pending work. */
export function attach(w: { hub: JobHub; env: Env; state: FakeState }, o: { token?: string | null; slots?: number; url?: string } = {}) {
  const ad = o.token === null ? null : mod.create({ MULTICA_URL: o.url ?? MULTICA_URL, MULTICA_TOKEN: o.token ?? MULTICA_TOKEN });
  const hubFetch = (async (input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init), w.env, { waitUntil: w.state.scheduler.waitUntil }, w.hub)) as typeof fetch;
  const make = () => new Connector({
    name: CONNECTOR,
    hub: "https://hub.test",
    key: KEY_OBJECT,
    adapters: ad ? new Map([["multica", ad]]) : new Map(),
    pools: ad ? ["multica"] : [],
    slots: o.slots ?? 3,
    fetch: hubFetch,
    log: (x) => void (process.env.CONN_LOG && process.stderr.write(`CONN ${JSON.stringify(x)}\n`)),
  });
  const conn = make();
  const tick = async (force = true): Promise<void> => {
    if (force) for (const h of conn.held.values()) h.due = 0;
    await conn.tick();
    await flush(w.state);
  };
  return { conn, tick, adapter: ad };
}

/** A job's row in the shape of the old remote_issue row (schema step 40 copies one into the other): the issue, its key, the seq, the cursor, the ids seen, the status, the cost. */
export function remoteIssue(rows: (sql: string, ...p: unknown[]) => Record<string, unknown>[], id: string): Record<string, unknown> | undefined {
  const j = rows("SELECT * FROM job WHERE task_id = ?", id)[0] as { seq: number; state: string | null } | undefined;
  const s = j?.state ? (JSON.parse(j.state) as { issue?: string; key?: string; cursorAt?: string | null; seen?: string[]; status?: string | null; costTicks?: number }) : null;
  if (!j || !s?.issue) return undefined;
  return { task_id: id, issue_id: s.issue, issue_key: s.key, seq: j.seq, cursor_at: s.cursorAt ?? null, seen: JSON.stringify(s.seen ?? []), status: s.status ?? null, cost_ticks: s.costTicks ?? 0 };
}
