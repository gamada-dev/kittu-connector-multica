// The multica adapter (Kittu's docs/edge-coordinator-design.md 4.5 and docs/multica-runner-design.md): a job is an issue in the route's Multica project, assigned to the Dev squad; only the squad leader's comments
// count (D10), read by their first line (translate.ts). What it remembers of a job is its `state`, kept by the hub: the issue, its key, the comment cursor and the ids seen at it, the last status it
// read or wrote, the cost read, and when the lead last spoke (the stall clock, D22). Nothing here logs a comment, a token or a body.
import { AdapterError, type AdapterModule, type Envelope, type Health, type ReportBody, type RunnerAdapter, type Say } from "./contract.ts";
import { MulticaClient, multicaConfig, RunnerError } from "./client.ts";
import { CHECK_MS, clean, firstLine, issueText, multicaLine, POLL_MS, QUESTION_FRAME, sayText, SLOW_AFTER_MS, SLOW_POLL_MS, STALL_MS, TICKS_PER_USD } from "./translate.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A job's state (the shape schema step 40 copies `remote_issue` into). `lastAt` (ms): when the lead last spoke, or the job was opened or said to; absent on a migrated job until its first read. */
export interface MulticaState {
  issue: string;
  key: string;
  cursorAt: string | null;
  seen: string[];
  status: string | null;
  costTicks: number;
  lastAt?: number;
  /** When the task went to waiting (a question or a gate: `review`), blocked or done by this job's reports (null: working). The hub's slow rate of old: such a task is read every SLOW_POLL_MS once it has sat SLOW_AFTER_MS; a running
   * one keeps POLL_MS however quiet the lead is. A say clears it (it wakes the task). */
  parkedAt?: number | null;
  /** When a read first found the issue missing (a 404 "issue not found"); cleared by any read that finds it. */
  missingAt?: number;
}

/** A missing issue is `gone` only when a second read at least this long after the first still finds it missing (a lone 404, a Multica restart or a replica lagging, never cancels a task). */
export const GONE_CONFIRM_MS = 2 * 60_000;

/** The task's state after these reports, as far as they tell: parked (waiting, blocked, done), working, or unknown (no state line). */
const parkedBy = (reports: ReportBody[]): boolean | undefined => {
  const last = [...reports].reverse().find((r) => r.kind === "state");
  return last && last.kind === "state" ? /^(waiting|review|blocked|done)\b/.test(last.line) : undefined;
};
const PARKED_STATUS = new Set(["in_review", "blocked", "done", "cancelled"]);

const stateOf = (j: Envelope): MulticaState | null => {
  const s = j.state as Partial<MulticaState> | null;
  return s && typeof s.issue === "string" ? { issue: s.issue, key: String(s.key ?? ""), cursorAt: s.cursorAt ?? null, seen: Array.isArray(s.seen) ? s.seen.map(String) : [], status: s.status ?? null, costTicks: Number(s.costTicks ?? 0) || 0, ...(typeof s.lastAt === "number" ? { lastAt: s.lastAt } : {}), ...(s.parkedAt !== undefined ? { parkedAt: typeof s.parkedAt === "number" ? s.parkedAt : null } : {}), ...(typeof s.missingAt === "number" ? { missingAt: s.missingAt } : {}) } : null;
};

/** A RunnerError as the runner contract's error: `auth` (the token was refused) or the HTTP status, retryable as the client said. */
const asAdapterError = (e: unknown): AdapterError => (e instanceof AdapterError ? e : e instanceof RunnerError ? new AdapterError(e.auth ? "auth" : e.status ? `http-${e.status}` : "network", e.retryable) : new AdapterError("internal", true));

export class MulticaAdapter implements RunnerAdapter {
  readonly kind = "multica";
  private c: MulticaClient;
  private now: () => number;
  /** The squad leader per Multica workspace, with when it was read. */
  private leaders = new Map<string, { id: string; at: number }>();
  /** Failure bookkeeping for health(): since when calls fail, and whether the token was refused. */
  private failing: { since: number; auth: boolean } | null = null;

  constructor(c: MulticaClient, now: () => number = Date.now) {
    this.c = c;
    this.now = now;
  }

  private ok(): void {
    this.failing = null;
  }
  private failed(e: unknown): void {
    const auth = e instanceof RunnerError && e.auth;
    this.failing = { since: this.failing?.since ?? this.now(), auth: auth || (this.failing?.auth ?? false) };
  }

  /** Every call of a command: a failure is counted for health() when it is retryable (a refusal of one command is that command's error, not an outage). */
  private async cmd<T>(f: () => Promise<T>): Promise<T> {
    try {
      const out = await f();
      this.ok();
      return out;
    } catch (e) {
      if (!(e instanceof RunnerError) || e.retryable) this.failed(e);
      throw asAdapterError(e);
    }
  }

  private ws(j: Envelope): string {
    const ws = j.target.workspace ?? "";
    if (!UUID.test(ws)) throw new AdapterError("bad-target", false); // the route's target pairs are checked by checkTarget; checked again before a call
    return ws;
  }

  private async leader(ws: string): Promise<string> {
    try {
      const id = await this.c.leader(ws);
      this.leaders.set(ws, { id, at: this.now() });
      return id;
    } catch (e) {
      if (e instanceof RunnerError && !e.retryable) this.leaders.delete(ws); // a refused squad lookup: the cached leader is no longer trusted
      throw e;
    }
  }

  /** File or adopt the job's issue (D8): looked up by the job id before a create. The same issue again (a new attempt) keeps its cursor, seen ids, status and cost. */
  async open(j: Envelope): Promise<{ ref: string; state: MulticaState }> {
    const ws = this.ws(j);
    const project = j.target.project ?? "";
    const prev = stateOf(j);
    return this.cmd(async () => {
      await this.leader(ws);
      const ident = j.key.startsWith("linear:") ? j.key.slice("linear:".length) : "";
      const text = j.kind === "question" ? `${QUESTION_FRAME}\n\n${j.text}` : j.text;
      const out = await this.c.open({ workspace: ws, task: j.job, ident, title: issueText(j.title), text: issueText(text), tail: j.tail.map(issueText), project });
      const same = prev?.issue === out.issue;
      const state: MulticaState = { issue: out.issue, key: out.key, cursorAt: same ? prev.cursorAt : null, seen: same ? prev.seen : [], status: same ? prev.status : null, costTicks: same ? prev.costTicks : 0, lastAt: this.now() };
      return { ref: out.key, state };
    });
  }

  async say(j: Envelope, s: Say): Promise<{ state: MulticaState }> {
    const st = stateOf(j);
    if (!st) throw new AdapterError("no-issue", false);
    const ws = this.ws(j);
    const text = sayText(s.sections);
    if (!text) throw new AdapterError("empty-say", false); // nothing to post (no wake comment since phase 2)
    try {
      await this.cmd(() => this.c.say(ws, st.issue, text, s.key));
    } catch (e) {
      // a merge notice goes to a job nobody reads any more (its task is over), so no read reports the issue `gone`: a 404 is final for it, as the old PR watch had it
      if (e instanceof AdapterError && e.code === "http-404" && s.sections.some((x) => x.source === "merged")) throw new AdapterError("gone", false);
      throw e;
    }
    return { state: { ...st, lastAt: this.now(), parkedAt: null } };
  }

  /** Cancel the issue's runs and set its status (D7); the status written is recorded, so it never reads as the lead's. */
  async halt(j: Envelope, why: "cancel" | "over-cap"): Promise<{ state: MulticaState | null }> {
    const st = stateOf(j);
    if (!st) return { state: null };
    const ws = this.ws(j);
    await this.cmd(() => this.c.halt(ws, st.issue, why));
    return { state: { ...st, status: why === "cancel" ? "cancelled" : "blocked", parkedAt: st.parkedAt ?? this.now() } }; // halted (over-cap, cancel): parked like blocked
  }

  /** One read of the issue (§4.2): the leader's comments after the cursor, the status fallback, the stall rule and the cost. */
  async read(j: Envelope): Promise<{ reports: ReportBody[]; state: MulticaState; nextMs: number }> {
    const st = stateOf(j);
    if (!st) throw new AdapterError("no-issue", false);
    const ws = this.ws(j);
    const now = this.now();
    let r: Awaited<ReturnType<MulticaClient["read"]>>;
    let leader: string;
    try {
      leader = this.leaders.get(ws)?.id ?? (await this.leader(ws));
      r = await this.c.read(ws, st.issue, st.cursorAt ? new Date(Date.parse(st.cursorAt) - 1000).toISOString() : "", true);
      this.ok();
    } catch (e) {
      this.failed(e); // a failed read applies nothing: the job is read again at its next turn
      throw asAdapterError(e);
    }
    const lastAt = st.lastAt ?? now; // a migrated job's clock starts at its first read
    if (r.status === null) {
      // the issue is deleted (a 404 "issue not found"): a cancel, once a second read GONE_CONFIRM_MS later still finds it missing
      if (st.missingAt !== undefined && now - st.missingAt >= GONE_CONFIRM_MS) return { reports: [{ kind: "gone" }], state: { ...st, lastAt }, nextMs: POLL_MS };
      const missingAt = st.missingAt ?? now;
      return { reports: [], state: { ...st, lastAt, missingAt }, nextMs: Math.max(1000, missingAt + GONE_CONFIRM_MS - now) };
    }

    const seen = new Set(st.seen);
    const all = [...r.comments].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.id < b.id ? -1 : 1));
    const reports: ReportBody[] = [];
    let leaderSeen = false;
    let newest = "";
    for (const c of all) {
      if (seen.has(c.id) || c.author.type !== "agent" || c.author.id !== leader) continue; // only the squad leader speaks (D10); everything else only moves the cursor
      leaderSeen = true;
      const lines = multicaLine(c.text, j.repo, j.kind === "question");
      if (lines) reports.push(...lines);
      else newest = clean(firstLine(c.text)).slice(0, 300);
    }
    // the status fallback (a lead that moved the issue without a template comment), judged by the hub while the task is starting or running; the statuses Kittu wrote are recorded, so they never read as the lead's
    if (st.status !== null && r.status !== st.status) {
      if (r.status === "in_review") reports.push({ kind: "state", line: `waiting ${newest}`.trim(), if_active: true });
      else if (r.status === "blocked") reports.push({ kind: "state", line: `blocked ${newest}`.trim(), if_active: true });
      // M moved the issue to Done (the dev workflow's merge gate ends so: "merge the PR, then move this issue to Done"); the lead's cleanup comment has no Done line
      else if (r.status === "done" && !reports.some((x) => x.kind === "state" && x.line === "done"))
        reports.push({ kind: "result", text: newest || "Moved to Done in Multica." }, { kind: "state", line: "done" });
    }
    // a run that is not running, with nothing from the lead for 2 h (D22), blocks the task (the hub applies it only while the task is starting or running); the clock starts again after it
    let clock = leaderSeen ? now : lastAt;
    if (r.active === false && !leaderSeen && now - lastAt >= STALL_MS) {
      reports.push({ kind: "state", line: "blocked Multica is not running the issue", if_active: true });
      clock = now;
    }
    const costTicks = Math.max(r.costTicks, st.costTicks);
    if (costTicks > st.costTicks) reports.push({ kind: "usage", cost: (costTicks - st.costTicks) / TICKS_PER_USD });
    // cancelled in Multica, not by Kittu (halt records the status it writes, so its own cancel never reads as M's): the issue is gone for the task, which the hub cancels (4.5, phase 2). Last, after
    // what the lead said and the cost. A move to Done never does: multica-closer and the lead act on it
    if (r.status === "cancelled" && st.status !== "cancelled") reports.push({ kind: "gone" });

    const newestAt = all.reduce<string | null>((m, c) => (m === null || Date.parse(c.at) > Date.parse(m) ? c.at : m), st.cursorAt);
    const window = newestAt === null ? 0 : Date.parse(newestAt) - 1000;
    // parked: from this read's last state line; else as before; a migrated job (no parkedAt yet) by its issue's status
    const by = parkedBy(reports);
    const was = st.parkedAt !== undefined ? st.parkedAt : r.status !== null && PARKED_STATUS.has(r.status) ? now : null;
    const parkedAt = by === undefined ? was : by ? (was ?? now) : null;
    const state: MulticaState = { issue: st.issue, key: st.key, cursorAt: newestAt, seen: all.filter((c) => Date.parse(c.at) > window).map((c) => c.id), status: r.status, costTicks, lastAt: clock, parkedAt };
    return { reports, state, nextMs: parkedAt !== null && now - parkedAt > SLOW_AFTER_MS ? SLOW_POLL_MS : POLL_MS };
  }

  /** The hourly token check (D21): the squad leader of each workspace a job named. `auth` = the token was refused; `down` = calls have been failing (the hub counts how long). */
  async health(): Promise<Health> {
    const now = this.now();
    for (const [ws, l] of this.leaders) {
      if (now - l.at < CHECK_MS) continue;
      try {
        await this.leader(ws);
        this.ok();
      } catch (e) {
        this.failed(e);
      }
    }
    return this.failing === null ? "ok" : this.failing.auth ? "auth" : "down";
  }
}

const mod: AdapterModule = {
  kind: "multica",
  secrets: ["MULTICA_TOKEN"],
  checkTarget(t) {
    const errors: string[] = [];
    if (!UUID.test(t.workspace ?? "")) errors.push("workspace= must be the Multica workspace id (a UUID)");
    if (!UUID.test(t.project ?? "")) errors.push("project= must be the Multica project id (a UUID)");
    return errors;
  },
  create(env, o = {}) {
    const c = multicaConfig(env);
    return c ? new MulticaAdapter(new MulticaClient(c, o.fetch), o.now) : null;
  },
};
export default mod;
