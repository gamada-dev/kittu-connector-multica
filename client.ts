// The Multica REST client of the multica adapter (Kittu's docs/multica-runner-design.md): a task's thread is an
// issue in a Multica project, assigned to the Dev squad. REST under /api with the machine's member token and the workspace id. The adapter calls only the endpoints of section 4.1 and 4.2: issue lookup, create, one metadata key, status update, comments, active runs and their cancel, usage, the squad. It never
// deletes, never writes a token, member, agent or project, and the only status it writes is `cancelled` or `blocked`. The token is sent only as the Authorization header to MULTICA_URL; it is never
// logged and never in an error message (a RunnerError carries only a status). Untrusted text in is returned as data; the translator (translate.ts) and the hub decide what it means.
/** A setting that is set and is not a template placeholder. */
const ok = (v: unknown): v is string => typeof v === "string" && v !== "" && !v.startsWith("REPLACE");

/** A failed call. `retryable`: a network error, 5xx, 429 or 401 (the command is tried again, D21); `auth`: the token was refused (401). */
export class RunnerError extends Error {
  readonly retryable: boolean;
  readonly auth: boolean;
  readonly status: number;
  constructor(status: number, retryable: boolean, message = "runner") {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.auth = status === 401;
  }
}

export interface Comment {
  id: string;
  at: string;
  author: { type: string; id: string };
  text: string;
}
export interface Read {
  /** null = the issue is gone. */
  status: string | null;
  comments: Comment[];
  costTicks: number;
  active?: boolean;
}

const TIMEOUT_MS = 15_000;
const PAGE = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A 404 that says the issue is gone (Multica answers 404 "issue not found" for a deleted issue, but also 404 "workspace not found" when the member lookup fails, which is not the issue's fault). */
const issueGone = (r: { status: number; json: unknown }): boolean => r.status === 404 && /^issue not found\b/i.test(str(obj(r.json).error));
/** A task id the hub made (`sv-12`): the only value that goes into a title prefix or a metadata value. */
const TASK = /^sv-[0-9]{1,9}$/;

export interface MulticaConfig {
  url: string;
  token: string;
  /** The name of the squad that takes the issues, looked up in each workspace. */
  squadName: string;
}

/** The adapter's settings from the machine's env file (env.tpl), or null when the token or URL is missing (a placeholder counts as missing). The workspace is per route, so it is not a setting here. */
export function multicaConfig(env: Record<string, string | undefined>): MulticaConfig | null {
  const { MULTICA_URL: url, MULTICA_TOKEN: token, MULTICA_SQUAD_NAME: name } = env;
  if (!ok(url) || !ok(token) || !/^https:\/\/[^\s/]+/.test(url)) return null;
  return { url: url.replace(/\/+$/, ""), token, squadName: ok(name) && name.length <= 60 ? name : "Dev" };
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const uuid = (v: unknown): string => {
  if (typeof v !== "string" || !UUID.test(v)) throw new RunnerError(502, false); // an id the hub did not mint never reaches a path unchecked
  return v;
};

export class MulticaClient {
  private c: MulticaConfig;
  private fetchFn: typeof fetch | undefined;
  /** The Dev squad of each Multica workspace the hub has asked about, cached per workspace. */
  private squads = new Map<string, { id: string; leader: string }>();

  constructor(c: MulticaConfig, fetchFn?: typeof fetch) {
    this.c = c;
    this.fetchFn = fetchFn;
  }

  /** One API call. A network error, 5xx, 429 and 401 are retryable (an outage is not a failure of the task); the other statuses are not. Returns the status and the parsed body (null when not JSON). */
  private async call(ws: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: unknown }> {
    if (!UUID.test(ws)) throw new RunnerError(400, false); // the workspace id comes from the config line, validated there; checked again before it is sent
    let res: Response;
    try {
      res = await (this.fetchFn ?? fetch)(`${this.c.url}/api${path}`, {
        method,
        headers: { authorization: `Bearer ${this.c.token}`, "x-workspace-id": ws, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new RunnerError(0, true);
    }
    const json = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 429 || res.status >= 500) throw new RunnerError(res.status, true);
    return { status: res.status, json };
  }

  /** A call whose 2xx answer is wanted; any other status throws, non-retryable. */
  private async need(ws: string, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<unknown> {
    const r = await this.call(ws, method, path, body, headers);
    if (r.status < 200 || r.status >= 300) throw new RunnerError(r.status, false);
    return r.json;
  }

  /** The squad of the workspace by name (not archived), read fresh and cached. */
  private async squad(ws: string, fresh: boolean): Promise<{ id: string; leader: string }> {
    const known = this.squads.get(ws);
    if (known && !fresh) return known;
    const list = await this.need(ws, "GET", "/squads");
    const s = (Array.isArray(list) ? list : []).map(obj).find((x) => str(x.name) === this.c.squadName && !x.archived_at);
    if (!s) throw new RunnerError(404, false, "no such squad");
    const out = { id: uuid(s.id), leader: uuid(s.leader_id) };
    this.squads.set(ws, out);
    return out;
  }

  async leader(workspace: string): Promise<string> {
    return (await this.squad(workspace, true)).leader;
  }

  /** `text` and `tail` are the adapter's (the tail lines close the description: the source, and a ticket's Linear identifier; D10 of docs/kittu-coordinator-design.md). */
  async open(x: { workspace: string; task: string; ident: string; title: string; text: string; tail: string[]; project: string }): Promise<{ issue: string; key: string }> {
    if (!TASK.test(x.task) || !UUID.test(x.project)) throw new RunnerError(400, false);
    const ws = x.workspace;
    const squad = await this.squad(ws, false);
    const prefix = `[${x.task}]`;
    const adopt = async (i: Json): Promise<{ issue: string; key: string }> => {
      const id = uuid(i.id);
      await this.need(ws, "PUT", `/issues/${id}/metadata/kittu_task`, { value: x.task });
      return { issue: id, key: str(i.identifier) };
    };
    // the lookup by the task's key (D8): a crash between create and metadata leaves an issue with no key, which the create's duplicate answer finds below
    const found = obj(await this.need(ws, "GET", `/issues?project_id=${x.project}&metadata=${encodeURIComponent(JSON.stringify({ kittu_task: x.task }))}&limit=5`));
    const hit = (Array.isArray(found.issues) ? found.issues : []).map(obj).find((i) => str(i.title).startsWith(prefix));
    if (hit) return { issue: uuid(hit.id), key: str(hit.identifier) };
    const res = await this.call(ws, "POST", "/issues", {
      title: `${prefix} ${x.title.replace(/\s+/g, " ").trim().slice(0, 200)}`,
      description: `${x.text.slice(0, 20_000)}${x.tail.length ? `\n\n${x.tail.join("\n")}` : ""}`,
      project_id: x.project,
      assignee_type: "squad",
      assignee_id: squad.id,
      status: "todo",
    });
    if (res.status === 409) {
      const dup = obj(obj(res.json).issue);
      if (str(dup.title).startsWith(prefix)) return adopt(dup);
      if (!str(dup.id)) throw new RunnerError(409, true); // a 409 with no issue (an archive race): try again
      throw new RunnerError(409, false, "a Multica issue with this title exists");
    }
    if (res.status < 200 || res.status >= 300) throw new RunnerError(res.status, false);
    return adopt(obj(obj(res.json).issue ?? res.json));
  }

  async say(ws: string, issue: string, text: string, idempotencyKey: string): Promise<void> {
    const r = await this.call(ws, "POST", `/issues/${uuid(issue)}/comments`, { content: text }, { "idempotency-key": idempotencyKey });
    if (r.status === 404) throw new RunnerError(404, true); // the poller's `gone` closes the command (D21); a workspace 404 is retried the same way
    if (r.status < 200 || r.status >= 300) throw new RunnerError(r.status, false);
  }

  async halt(ws: string, issue: string, why: "cancel" | "over-cap"): Promise<void> {
    const id = uuid(issue);
    const active = await this.call(ws, "GET", `/issues/${id}/active-task`);
    if (issueGone(active)) return; // the issue is gone: nothing to stop
    if (active.status === 404) throw new RunnerError(404, true); // not the issue (the workspace): the stop was not done, so it is not acked
    if (active.status < 200 || active.status >= 300) throw new RunnerError(active.status, false);
    // every listed run, queued included: a leader run and a persona run can both be live
    for (const t of (Array.isArray(obj(active.json).tasks) ? (obj(active.json).tasks as unknown[]) : []).map(obj)) {
      const r = await this.call(ws, "POST", `/issues/${id}/tasks/${uuid(t.id)}/cancel`);
      if (r.status !== 404 && r.status !== 409 && (r.status < 200 || r.status >= 300)) throw new RunnerError(r.status, false); // a run that ended meanwhile is not an error
    }
    const r = await this.call(ws, "PUT", `/issues/${id}`, { status: why === "cancel" ? "cancelled" : "blocked" });
    if (r.status === 404 && !issueGone(r)) throw new RunnerError(404, true);
    if (r.status !== 404 && (r.status < 200 || r.status >= 300)) throw new RunnerError(r.status, false);
  }

  async read(ws: string, issue: string, sinceIso: string, withActive: boolean): Promise<Read> {
    const id = uuid(issue);
    const got = await this.call(ws, "GET", `/issues/${id}`);
    if (issueGone(got)) return { status: null, comments: [], costTicks: 0 };
    if (got.status === 404) throw new RunnerError(404, true); // "workspace not found" and the like: not proof the issue is gone
    if (got.status < 200 || got.status >= 300) throw new RunnerError(got.status, false);
    const status = str(obj(got.json).status) || "todo";
    // the comments after `since`, paged until a page is short; the next page starts a millisecond before the last comment (ties at one timestamp are not skipped) and ids de-duplicate
    const byId = new Map<string, Comment>();
    let since = sinceIso;
    for (let page = 0; page < 50; page++) {
      const body = await this.need(ws, "GET", `/issues/${id}/comments?limit=${PAGE}${since ? `&since=${encodeURIComponent(since)}` : ""}`);
      const list = (Array.isArray(body) ? body : Array.isArray(obj(body).comments) ? (obj(body).comments as unknown[]) : []).map(obj);
      for (const c of list) if (str(c.id) && str(c.created_at)) byId.set(str(c.id), { id: str(c.id), at: str(c.created_at), author: { type: str(c.author_type), id: str(c.author_id) }, text: str(c.content) });
      if (list.length < PAGE) break;
      const first = Date.parse(str(list[0].created_at));
      const last = Date.parse(str(list[list.length - 1].created_at));
      if (!Number.isFinite(last)) break;
      const next = new Date(last > first ? last - 1 : last).toISOString();
      if (next === since) break;
      since = next;
    }
    const cost = Number(obj(await this.need(ws, "GET", `/issues/${id}/usage`)).cost_usd_ticks);
    const out = { status, comments: [...byId.values()], costTicks: Number.isFinite(cost) && cost > 0 ? Math.floor(cost) : 0 } as Read;
    if (withActive) {
      const tasks = obj(await this.need(ws, "GET", `/issues/${id}/active-task`)).tasks;
      out.active = (Array.isArray(tasks) ? tasks : []).map(obj).some((t) => str(t.status) === "running" || str(t.status) === "dispatched"); // queued or waiting_local_directory is not running (D22)
    }
    return out;
  }
}
