// Multica closer: when M closes (Done/Cancelled) an issue assigned to the squad, post one comment mentioning the squad
// leader so it cleans up that issue's run (Multica does not wake agents on a status change). Runs on a 1-minute cron.
// Never logs tokens or bodies, only ids and codes.

export interface Env {
  MULTICA_API_URL: string;
  MULTICA_WORKSPACE_ID: string;
  SQUAD_ID: string;
  LEAD_ID: string;
  MULTICA_PAT: string; // secret
}

// Visible text, so a sanitizer cannot strip it: the dedupe marker written on past issues.
const CLOSED_MARK = "Posted automatically when the issue was closed.";
const WINDOW_MS = 2 * 86_400_000;
const MAX_CALLS = 45; // stay under the free plan's 50 subrequests per run

type Issue = { id: string; identifier: string; status: string; assignee_id?: string; updated_at?: string };

async function call(env: Env, method: string, path: string, body?: unknown): Promise<{ code: number; json: any }> {
  try {
    const r = await fetch(`${env.MULTICA_API_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.MULTICA_PAT}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Workspace-ID": env.MULTICA_WORKSPACE_ID,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    return { code: r.status, json: text ? JSON.parse(text) : null };
  } catch (e) {
    return { code: 0, json: (e as Error).name };
  }
}

export async function closeOut(env: Env, now = Date.now()): Promise<void> {
  const since = new Date(now - WINDOW_MS).toISOString();
  let calls = 0;
  const closed: Issue[] = [];
  for (const status of ["done", "cancelled"]) {
    const q = `workspace_id=${env.MULTICA_WORKSPACE_ID}&status=${status}&assignee_id=${env.SQUAD_ID}&limit=50`;
    const { code, json } = await call(env, "GET", `/api/issues?${q}`);
    calls++;
    if (code !== 200) {
      console.log(`closer: list ${status} -> ${code}`);
      continue;
    }
    for (const i of (json?.issues ?? []) as Issue[])
      if (i.assignee_id === env.SQUAD_ID && i.status === status && (i.updated_at ?? "") >= since) closed.push(i);
  }
  closed.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  for (const issue of closed) {
    if (calls + 2 > MAX_CALLS) {
      console.log(`closer: call cap reached, ${closed.length} closed issues, rest next run`);
      return;
    }
    const { code, json } = await call(env, "GET", `/api/issues/${issue.id}/comments`);
    calls++;
    const comments: { content?: string }[] = Array.isArray(json) ? json : (json?.comments ?? []);
    if (code !== 200 || comments.some((c) => (c.content ?? "").includes(CLOSED_MARK))) continue;
    const text = `[@Dev lead](mention://agent/${env.LEAD_ID}) **Closed ${issue.identifier}** (${issue.status}): clean up its run. ${CLOSED_MARK}`;
    const p = await call(env, "POST", `/api/issues/${issue.id}/comments`, { content: text });
    calls++;
    console.log(`closer: ${issue.identifier} ${issue.status} -> cleanup comment ${p.code}`);
  }
}

export default {
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env.MULTICA_PAT || !env.MULTICA_WORKSPACE_ID || !env.SQUAD_ID || !env.LEAD_ID) {
      console.log("closer: not configured");
      return;
    }
    ctx.waitUntil(closeOut(env));
  },
} satisfies ExportedHandler<Env>;
