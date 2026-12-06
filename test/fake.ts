// A fake Multica server for the adapter's tests: the REST endpoints the adapter calls (client.ts), as a fetch responder (Kittu's hub/test/helpers.ts mockFetch in the host suite, or fetchOf below). It keeps issues with their metadata,
// comments (ordered by created_at then id, `since` strictly after, a row limit), runs, usage and the squad, applies Multica's duplicate guard (409 with the existing issue in the body), honours the
// comment Idempotency-Key, and can inject failures. A comment's author is `member` (the hub's own member) unless a test writes one as the leader or another agent.
/** One request as a responder sees it (the shape of hub/test/helpers.ts Call). */
export interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

export const MULTICA_URL = "https://multica.test";
export const MULTICA_TOKEN = "mul_fake_token_for_tests";
export const WORKSPACE = "11111111-1111-4111-8111-111111111111";
export const WORKSPACE2 = "88888888-8888-4888-8888-888888888888";
export const SQUAD = "22222222-2222-4222-8222-222222222222";
export const SQUAD2 = "99999999-9999-4999-8999-999999999999";
export const LEADER = "33333333-3333-4333-8333-333333333333";
export const LEADER2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const PERSONA = "44444444-4444-4444-8444-444444444444";
export const HUB_MEMBER = "55555555-5555-4555-8555-555555555555";
export const PROJECT = "66666666-6666-4666-8666-666666666666";
export const PROJECT2 = "77777777-7777-4777-8777-777777777777";

export interface FakeComment {
  id: string;
  issue_id: string;
  author_type: string;
  author_id: string;
  content: string;
  created_at: string;
}
export interface FakeRun {
  id: string;
  status: string;
}
export interface FakeIssue {
  id: string;
  /** The Multica workspace the issue lives in. */
  ws: string;
  identifier: string;
  title: string;
  description: string;
  status: string;
  project_id: string;
  assignee_type: string | null;
  assignee_id: string | null;
  metadata: Record<string, unknown>;
  comments: FakeComment[];
  runs: FakeRun[];
  costTicks: number;
}
export interface Seen {
  method: string;
  path: string;
  body: unknown;
  idempotencyKey: string | null;
  /** The workspace header of the call. */
  ws: string;
}

const uuid = (n: number, tag: string): string => `${tag}${String(n).padStart(7, "0")}-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`.slice(0, 36);

export class FakeMultica {
  issues = new Map<string, FakeIssue>();
  /** Every request the hub made, in order (no credentials recorded). */
  seen: Seen[] = [];
  /** The most comments one list answers (Multica's row cap). */
  rowLimit = 2000;
  /** The squad list has no squad named Dev. */
  noDev = false;
  /** The Dev squad of each workspace: its id and its leader's. */
  squads = new Map<string, { id: string; leader: string }>([[WORKSPACE, { id: SQUAD, leader: LEADER }], [WORKSPACE2, { id: SQUAD2, leader: LEADER2 }]]);
  /** Workspaces whose member lookup fails: every call answers 404 "workspace not found" (what Multica does, not an issue's absence). */
  noMember = new Set<string>();
  /** Answer every call with this status (an outage, 401). */
  down: number | null = null;
  /** Answer the next call whose "METHOD path" matches with this status, once. */
  failOnce: { match: RegExp; status: number }[] = [];
  /** The next create answers 409 with this issue in the body (a duplicate Multica found). */
  conflictWith: FakeIssue | null = null;
  /** Statuses the hub wrote through PUT /issues/{id}. */
  writes: string[] = [];
  private n = 0;
  private keys = new Map<string, FakeComment>();

  private id(tag: string): string {
    return uuid(++this.n, tag);
  }

  /** The comments' clock: Date.now() unless a test sets one (fake timers move Date). */
  now = (): number => Date.now();

  /** An issue made outside the hub (a person's, or one the lead owns). */
  addIssue(o: Partial<FakeIssue> & { title: string; project_id?: string }): FakeIssue {
    const i: FakeIssue = {
      id: this.id("a"), ws: WORKSPACE, identifier: `SV-${this.issues.size + 100}`, description: "", status: "todo", project_id: PROJECT, assignee_type: null, assignee_id: null,
      metadata: {}, comments: [], runs: [], costTicks: 0, ...o,
    };
    this.issues.set(i.id, i);
    return i;
  }
  byTask(task: string): FakeIssue | undefined {
    return [...this.issues.values()].find((i) => i.metadata.kittu_task === task);
  }
  /** A comment written as someone. `at` (ms) defaults to the clock. */
  say(issue: FakeIssue, author: { type: string; id: string }, content: string, at?: number): FakeComment {
    const c: FakeComment = { id: this.id("c"), issue_id: issue.id, author_type: author.type, author_id: author.id, content, created_at: new Date(at ?? this.now()).toISOString() };
    issue.comments.push(c);
    return c;
  }
  leaderSays(issue: FakeIssue, content: string, at?: number): FakeComment {
    return this.say(issue, { type: "agent", id: this.squads.get(issue.ws)!.leader }, content, at);
  }
  /** Comments the hub made (its own member). */
  hubComments(issue: FakeIssue): FakeComment[] {
    return issue.comments.filter((c) => c.author_id === HUB_MEMBER);
  }
  run(issue: FakeIssue, status = "running"): FakeRun {
    const r = { id: this.id("b"), status };
    issue.runs.push(r);
    return r;
  }

  /** The fetch responder: undefined for a URL that is not this server's. */
  responder = (c: Call): Response | undefined => {
    if (!c.url.startsWith(MULTICA_URL)) return undefined;
    const u = new URL(c.url);
    const path = u.pathname.replace(/^\/api/, "");
    const body = c.body ? (JSON.parse(c.body) as Record<string, unknown>) : undefined;
    const key = c.headers.get("idempotency-key");
    const ws = c.headers.get("x-workspace-id") ?? "";
    const bad = c.headers.get("authorization") !== `Bearer ${MULTICA_TOKEN}` || !this.squads.has(ws);
    this.seen.push({ method: c.method, path: path + u.search, body, idempotencyKey: key, ws });
    if (bad) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (this.noMember.has(ws)) return Response.json({ error: "workspace not found" }, { status: 404 });
    if (this.down !== null) return Response.json({ error: "down" }, { status: this.down });
    const f = this.failOnce.findIndex((x) => x.match.test(`${c.method} ${path}`));
    if (f >= 0) return Response.json({ error: "injected" }, { status: this.failOnce.splice(f, 1)[0].status });
    return this.route(ws, c.method, path, u.searchParams, body, key);
  };

  private route(ws: string, method: string, path: string, q: URLSearchParams, body: Record<string, unknown> | undefined, key: string | null): Response {
    const j = (v: unknown, status = 200): Response => Response.json(v, { status });
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/squads") {
      const sq = this.squads.get(ws)!;
      if (this.noDev) return j([{ id: sq.id, name: "Other", leader_id: sq.leader, archived_at: null }]);
      return j([{ id: sq.id, name: "Dev", leader_id: sq.leader, archived_at: null }, { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Other", leader_id: PERSONA, archived_at: null }]);
    }
    if (method === "GET" && path === "/issues") {
      const meta = q.get("metadata") ? (JSON.parse(q.get("metadata")!) as Record<string, unknown>) : {};
      const out = [...this.issues.values()].filter((i) => i.ws === ws && i.project_id === q.get("project_id") && Object.entries(meta).every(([k, v]) => i.metadata[k] === v));
      return j({ issues: out.map((i) => this.view(i)), total: out.length });
    }
    if (method === "POST" && path === "/issues") {
      if (this.conflictWith) {
        const dup = this.conflictWith;
        this.conflictWith = null;
        return j({ code: "active_duplicate_issue", error: "an active issue with this title exists", issue: this.view(dup) }, 409);
      }
      if (body?.assignee_id !== this.squads.get(ws)!.id) return j({ error: "unknown assignee" }, 400);
      const dup = [...this.issues.values()].find((i) => i.ws === ws && i.project_id === body?.project_id && i.title === body?.title && !["done", "cancelled"].includes(i.status));
      if (dup) return j({ code: "active_duplicate_issue", error: "duplicate", issue: this.view(dup) }, 409);
      const i = this.addIssue({
        title: String(body?.title), description: String(body?.description ?? ""), project_id: String(body?.project_id), status: String(body?.status ?? "todo"),
        ws, assignee_type: (body?.assignee_type as string) ?? null, assignee_id: (body?.assignee_id as string) ?? null,
      });
      return j(this.view(i), 201);
    }
    if ((m = /^\/issues\/([^/]+)(\/.*)?$/.exec(path))) {
      const i = this.issues.get(m[1]);
      if (!i || i.ws !== ws) return j({ error: "issue not found" }, 404);
      const sub = m[2] ?? "";
      let s: RegExpExecArray | null;
      if (method === "GET" && sub === "") return j(this.view(i));
      if (method === "PUT" && sub === "") {
        if (typeof body?.status === "string") {
          i.status = body.status;
          this.writes.push(body.status);
        }
        return j(this.view(i));
      }
      if (method === "PUT" && (s = /^\/metadata\/([^/]+)$/.exec(sub))) {
        i.metadata[s[1]] = body?.value;
        return j({ metadata: i.metadata });
      }
      if (method === "POST" && sub === "/comments") {
        if (key && this.keys.has(`${i.id}:${key}`)) return j(this.keys.get(`${i.id}:${key}`), 200);
        const c = this.say(i, { type: "member", id: HUB_MEMBER }, String(body?.content ?? ""));
        if (key) this.keys.set(`${i.id}:${key}`, c);
        return j(c, 201);
      }
      if (method === "GET" && sub === "/comments") {
        const since = q.get("since") ? Date.parse(q.get("since")!) : -Infinity;
        const cap = Math.min(Number(q.get("limit") ?? this.rowLimit), this.rowLimit);
        const out = i.comments.filter((c) => Date.parse(c.created_at) > since).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || (a.id < b.id ? -1 : 1));
        return j(out.slice(0, cap));
      }
      if (method === "GET" && sub === "/usage") return j({ cost_usd_ticks: i.costTicks });
      if (method === "GET" && sub === "/active-task") return j({ tasks: i.runs.filter((r) => ["queued", "dispatched", "running", "waiting_local_directory"].includes(r.status)) });
      if (method === "POST" && (s = /^\/tasks\/([^/]+)\/cancel$/.exec(sub))) {
        const r = i.runs.find((x) => x.id === s![1]);
        if (!r) return j({ error: "not found" }, 404);
        r.status = "cancelled";
        return j(r);
      }
    }
    return j({ error: `unhandled ${method} ${path}` }, 404);
  }

  private view(i: FakeIssue): Record<string, unknown> {
    return { id: i.id, identifier: i.identifier, title: i.title, description: i.description, status: i.status, project_id: i.project_id, assignee_type: i.assignee_type, assignee_id: i.assignee_id, metadata: i.metadata };
  }
}

/** A fetch that answers from the fake (a URL that is not the fake's answers 599), for the plugin's own suite. */
export const fetchOf = (fake: FakeMultica): typeof fetch =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const c: Call = { url: req.url, method: req.method, headers: req.headers, body: await req.text() };
    return fake.responder(c) ?? new Response("unmocked", { status: 599 });
  }) as typeof fetch;
