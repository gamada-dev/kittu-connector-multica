// The multica adapter against a fake Multica server (fake.ts), with no hub: its settings and route target, the translator and the leader's comment templates (fixtures/), open and its
// adoption, say, halt, read (the leader's lines, the status fallback, a vanished issue, the stall, the cost), the read pace and health. The clock is faked (Date only).
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Envelope, type ReportBody } from "../contract.ts";
import { MulticaClient, multicaConfig } from "../client.ts";
import mod, { GONE_CONFIRM_MS, MulticaAdapter, type MulticaState } from "../index.ts";
import { multicaLine, neutralise, POLL_MS, prUrlOf, QUESTION_FRAME, sayText, SLOW_AFTER_MS, SLOW_POLL_MS, STALL_MS } from "../translate.ts";
import { FakeMultica, fetchOf, HUB_MEMBER, LEADER, MULTICA_TOKEN, MULTICA_URL, PERSONA, PROJECT, SQUAD, WORKSPACE } from "./fake.ts";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const REPO = "acme/shop";
const FIXTURES = new URL("./fixtures/", import.meta.url).pathname;
const fixture = (n: string): string => readFileSync(FIXTURES + n, "utf8").trimEnd();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

const ENV = { MULTICA_URL, MULTICA_TOKEN };

function setup() {
  const fake = new FakeMultica();
  const ad = mod.create(ENV, { fetch: fetchOf(fake) }) as MulticaAdapter;
  const env = (state: unknown, o: Partial<Envelope> = {}): Envelope => ({
    v: 1, job: "sv-1", gen: 1, lease: 1, seq: 1, key: "linear:SV-12", kind: "change", route: "shop", runner: "multica", repo: REPO, target: { workspace: WORKSPACE, project: PROJECT },
    title: "SV-12 Add a filter", text: "Add a court filter to the booking page", tail: ["Linear: SV-12", "Source: kittu sv-1 linear SV-12"], state, ...o,
  });
  /** A job opened and taken up by the leader (`Started` read): its issue and state. */
  const running = async () => {
    const r = await ad.open(env(null));
    const issue = fake.byTask("sv-1")!;
    fake.leaderSays(issue, fixture("started.md"));
    advance(1000);
    const a = await ad.read(env(r.state));
    return { issue, state: a.state };
  };
  return { fake, ad, env, running };
}
const lines = (rs: ReportBody[]) => rs.map((r) => (r.kind === "state" ? `${r.line}${r.if_active ? " [if_active]" : ""}` : r.kind === "result" ? `result: ${r.text}` : r.kind === "pr" ? `pr: ${r.url}` : r.kind === "usage" ? `usage: ${r.cost}` : r.kind));

describe("settings and the route target", () => {
  it("needs a token and a URL, both real (the workspace is the route's): a placeholder or another scheme is no runner; the squad defaults to Dev", () => {
    expect(multicaConfig(ENV)).toEqual({ url: MULTICA_URL, token: MULTICA_TOKEN, squadName: "Dev" });
    expect(multicaConfig({ ...ENV, MULTICA_URL: `${MULTICA_URL}/` })?.url).toBe(MULTICA_URL);
    expect(multicaConfig({ ...ENV, MULTICA_SQUAD_NAME: "Builders" })).toMatchObject({ squadName: "Builders" });
    for (const bad of [{ MULTICA_TOKEN: undefined }, { MULTICA_TOKEN: "REPLACE_ME" }, { MULTICA_URL: "ftp://x" }, { MULTICA_URL: "REPLACE_MULTICA_URL" }]) expect(multicaConfig({ ...ENV, ...bad })).toBeNull();
    expect(mod.create({})).toBeNull();
    expect(mod.kind).toBe("multica");
    expect(mod.secrets).toEqual(["MULTICA_TOKEN"]);
  });

  it("a route's target is workspace= and project=, both Multica ids (UUIDs)", () => {
    expect(mod.checkTarget({ workspace: WORKSPACE, project: PROJECT })).toEqual([]);
    expect(mod.checkTarget({})).toEqual(["workspace= must be the Multica workspace id (a UUID)", "project= must be the Multica project id (a UUID)"]);
    expect(mod.checkTarget({ workspace: "acme", project: PROJECT })).toHaveLength(1);
  });

  it("the adapter's code is runtime-free: no node: module, fetch only", () => {
    for (const f of ["../index.ts", "../client.ts", "../translate.ts"]) expect(readFileSync(new URL(f, import.meta.url), "utf8"), f).not.toMatch(/from "node:|require\(/);
  });
});

describe("the translator", () => {
  it("is pure: the first line decides, a follow-up token in the text is broken", () => {
    expect(multicaLine("**Started SV-1**", "o/r")).toEqual([{ kind: "state", line: "working started" }]);
    expect(multicaLine("hello\n**Started SV-1**", "o/r")).toBeNull();
    expect(multicaLine("**Question on SV-1:** ok follow-up=2h", "o/r")).toEqual([{ kind: "state", line: "waiting **Question on SV-1:** ok follow-up =2h" }]);
    expect(multicaLine("**Waiting for you: design sign-off on SV-1**", "o/r")).toEqual([{ kind: "state", line: "review design-signoff **Waiting for you: design sign-off on SV-1**" }]);
    expect(multicaLine("**Done SV-1:** done", "o/r")).toEqual([{ kind: "result", text: "**Done SV-1:** done" }, { kind: "state", line: "done" }]);
    expect(multicaLine("**Done SV-1:** it is ISO", "o/r", true)).toEqual([{ kind: "result", text: "it is ISO" }, { kind: "state", line: "done" }]);
  });

  it("a gate that names the route's PR links it; another repository's does not", () => {
    expect(multicaLine("**Waiting for you: merge on SV-1** · https://github.com/o/r/pull/7", "o/r")).toEqual([
      { kind: "pr", url: "https://github.com/o/r/pull/7" },
      { kind: "state", line: "review review **Waiting for you: merge on SV-1** · https://github.com/o/r/pull/7" },
    ]);
    expect(multicaLine("**Waiting for you: merge on SV-1** · https://github.com/other/x/pull/7", "o/r")).toEqual([
      { kind: "state", line: "review review **Waiting for you: merge on SV-1** · https://github.com/other/x/pull/7" },
    ]);
  });

  it("a PR URL of another repository, or a lookalike, is not the route's", () => {
    expect(prUrlOf("see https://GitHub.com/ACME/Shop/pull/12 and https://github.com/acme/shop/pull/13", REPO)).toBe("https://github.com/acme/shop/pull/12");
    expect(prUrlOf("https://github.com/acme/shop-evil/pull/1", REPO)).toBeNull();
    expect(prUrlOf("https://evil.example/https://github.com/acme/shop/pull/1", REPO)).toBeNull();
  });

  it("a say is one labelled section per source with mention syntax broken; a merge notice is posted as it is; nothing to say is empty", () => {
    expect(neutralise("@a mention://b")).not.toMatch(/@a|mention:\/\/b/);
    const t = sayText([{ source: "slack", text: "yes @Dev-lead mention://agent/1 (via Kittu)" }, { source: "unknown", text: "dropped" }]);
    expect(t.startsWith("Reply from Linear (via Kittu):\n(sent from Slack)\n")).toBe(true);
    expect(t).not.toMatch(/@[A-Za-z]|mention:\/\/[a-z]/i);
    expect(t).toContain("(quoted)");
    expect(t).not.toContain("dropped");
    expect(sayText([{ source: "merged", text: "PR merged" }])).toBe("PR merged");
    expect(sayText([])).toBe("");
  });

  it("the templates in the fixtures are the ones the translator reads: every file gives a known outcome", () => {
    const files = readdirSync(FIXTURES).sort();
    expect(files.length).toBeGreaterThanOrEqual(12);
    for (const f of files) {
      const out = multicaLine(fixture(f), REPO);
      expect(out === null ? null : "match", f).toBe(f === "dispatch.md" || f === "failure.md" ? null : "match");
    }
    expect(multicaLine(fixture("done.md"), REPO)?.[0]).toEqual({ kind: "pr", url: "https://github.com/acme/shop/pull/7" });
    expect(multicaLine(fixture("done-other-repo.md"), REPO)?.some((r) => r.kind === "pr")).toBe(false);
    expect(LEADER).not.toBe(PERSONA);
  });
});

describe("open", () => {
  it("files one issue in the route's project for the squad, to do, with the task id in the title and the metadata; a question carries its frame", async () => {
    const { fake, ad, env } = setup();
    const r = await ad.open(env(null));
    const i = fake.byTask("sv-1")!;
    expect(i).toMatchObject({ title: "[sv-1] SV-12 Add a filter", status: "todo", project_id: PROJECT, assignee_type: "squad", assignee_id: SQUAD, metadata: { kittu_task: "sv-1" } });
    expect(i.description).toContain("Linear: SV-12\nSource: kittu sv-1 linear SV-12");
    expect(r).toEqual({ ref: i.identifier, state: { issue: i.id, key: i.identifier, cursorAt: null, seen: [], status: null, costTicks: 0, lastAt: T0 } });
    const q = setup();
    await q.ad.open(q.env(null, { kind: "question", text: "Which format?" }));
    expect(q.fake.byTask("sv-1")!.description.startsWith(QUESTION_FRAME)).toBe(true);
  });

  it("is idempotent: a repeat finds the keyed issue; a crash between create and metadata is adopted from the create's 409", async () => {
    const { fake, ad, env } = setup();
    await ad.open(env(null));
    await ad.open(env(null));
    expect(fake.issues.size).toBe(1);
    const b = setup();
    b.fake.failOnce.push({ match: /^PUT \/issues\/[^/]+\/metadata/, status: 503 });
    await expect(b.ad.open(b.env(null))).rejects.toMatchObject({ code: "http-503", retryable: true });
    expect(b.fake.byTask("sv-1")).toBeUndefined();
    await b.ad.open(b.env(null));
    expect(b.fake.issues.size).toBe(1);
    expect(b.fake.byTask("sv-1")).toBeDefined();
  });

  it("a 409 naming somebody else's issue is a refusal that touches nothing; a 409 with no issue is retried; a workspace without the squad refuses", async () => {
    const { fake, ad, env } = setup();
    const other = fake.addIssue({ title: "Somebody's issue" });
    fake.conflictWith = other;
    await expect(ad.open(env(null))).rejects.toMatchObject({ code: "http-409", retryable: false });
    expect(other.metadata).toEqual({});
    fake.conflictWith = {} as never;
    await expect(ad.open(env(null))).rejects.toMatchObject({ code: "http-409", retryable: true });
    const n = setup();
    n.fake.noDev = true;
    await expect(n.ad.open(n.env(null))).rejects.toMatchObject({ code: "http-404", retryable: false });
    expect(n.fake.issues.size).toBe(0);
  });

  it("a target that is not a UUID is refused before any call", async () => {
    const { fake, ad, env } = setup();
    await expect(ad.open(env(null, { target: { workspace: "acme", project: PROJECT } }))).rejects.toMatchObject({ code: "bad-target", retryable: false });
    expect(fake.seen).toEqual([]);
  });
});

describe("read", () => {
  it("only the leader's first line decides: a persona's or a member's comment changes nothing; a comment is applied once", async () => {
    const { fake, ad, env, running } = setup();
    const { issue, state } = await running();
    fake.say(issue, { type: "agent", id: PERSONA }, fixture("done.md"));
    fake.say(issue, { type: "member", id: HUB_MEMBER }, fixture("blocked.md"));
    advance(1000);
    const a = await ad.read(env(state));
    expect(a.reports).toEqual([]);
    fake.leaderSays(issue, fixture("question.md"));
    advance(1000);
    const b = await ad.read(env(a.state));
    expect(lines(b.reports)).toEqual([expect.stringMatching(/^waiting \*\*Question on SV-12:\*\*/)]);
    advance(1000);
    expect((await ad.read(env(b.state))).reports).toEqual([]);
  });

  it("done.md: the PR, the result and done", async () => {
    const { fake, ad, env, running } = setup();
    const { issue, state } = await running();
    fake.leaderSays(issue, fixture("done.md"));
    advance(1000);
    const r = await ad.read(env(state));
    expect(lines(r.reports)).toEqual(["pr: https://github.com/acme/shop/pull/7", expect.stringMatching(/^result: \*\*Done SV-12:\*\*/), "done"]);
  });

  it("the status fallback: In Review is waiting with the unmatched comment's first line, Blocked is blocked, Done is the result, Cancelled by a person is gone", async () => {
    const { fake, ad, env, running } = setup();
    const { issue, state } = await running();
    fake.leaderSays(issue, fixture("dispatch.md"));
    issue.status = "in_review";
    advance(1000);
    const a = await ad.read(env(state));
    expect(lines(a.reports)).toEqual(["waiting @Implementer **implementer** on SV-12: design approved, build it [if_active]"]);
    issue.status = "blocked";
    advance(1000);
    const b = await ad.read(env(a.state));
    expect(lines(b.reports)).toEqual(["blocked [if_active]"]);
    issue.status = "done";
    advance(1000);
    const c = await ad.read(env(b.state));
    expect(lines(c.reports)).toEqual(["result: Moved to Done in Multica.", "done"]);
    issue.status = "cancelled";
    advance(1000);
    expect(lines((await ad.read(env(c.state))).reports)).toEqual(["gone"]);
  });

  it("a deleted issue is gone only when a second read GONE_CONFIRM_MS later still finds it missing; a read that finds it again clears it", async () => {
    const { fake, ad, env, running } = setup();
    const { issue, state } = await running();
    const saved = fake.issues.get(issue.id)!;
    fake.issues.delete(issue.id);
    advance(MIN);
    const a = await ad.read(env(state));
    expect(a.reports).toEqual([]);
    fake.issues.set(issue.id, saved);
    advance(MIN);
    const b = await ad.read(env(a.state));
    expect((b.state as MulticaState).missingAt).toBeUndefined();
    fake.issues.delete(issue.id);
    advance(MIN);
    const c = await ad.read(env(b.state));
    expect(c.reports).toEqual([]);
    advance(GONE_CONFIRM_MS);
    expect((await ad.read(env(c.state))).reports).toEqual([{ kind: "gone" }]);
  });

  it("a 404 'workspace not found' is not a gone issue: a retryable failure, and health reports down", async () => {
    const { fake, ad, env, running } = setup();
    const { state } = await running();
    fake.noMember.add(WORKSPACE);
    await expect(ad.read(env(state))).rejects.toMatchObject({ code: "http-404", retryable: true });
    expect(await ad.health()).toBe("down");
  });

  it("the stall: 2 h with no running run and nothing from the leader blocks once (if active); a running run does not", async () => {
    const { ad, env, running } = setup();
    const { state } = await running();
    advance(STALL_MS - 5 * MIN);
    const a = await ad.read(env(state));
    expect(a.reports).toEqual([]);
    advance(10 * MIN);
    const b = await ad.read(env(a.state));
    expect(lines(b.reports)).toEqual(["blocked Multica is not running the issue [if_active]"]);
    advance(MIN);
    expect((await ad.read(env(b.state))).reports).toEqual([]);
    const v = setup();
    const r = await v.running();
    v.fake.run(r.issue, "running");
    advance(3 * STALL_MS);
    expect((await v.ad.read(v.env(r.state))).reports).toEqual([]);
  });

  it("the cost is reported as deltas in USD", async () => {
    const { ad, env, running } = setup();
    const { issue, state } = await running();
    issue.costTicks = 3e10;
    const a = await ad.read(env(state));
    expect(a.reports).toEqual([{ kind: "usage", cost: 3 }]);
    issue.costTicks = 5e10;
    expect((await ad.read(env(a.state))).reports).toEqual([{ kind: "usage", cost: 2 }]);
  });

  it("pages past the server's row limit", async () => {
    const { fake, ad, env, running } = setup();
    const { issue, state } = await running();
    fake.rowLimit = 100;
    const base = Date.now() + 10;
    for (let i = 0; i < 130; i++) fake.say(issue, { type: "agent", id: PERSONA }, `note ${i}`, base + i * 5);
    fake.leaderSays(issue, fixture("done.md"), base + 130 * 5);
    advance(5000);
    const r = await ad.read(env(state));
    expect(lines(r.reports)).toContain("done");
    expect((r.state as MulticaState).cursorAt).toBe(new Date(base + 130 * 5).toISOString());
  });
});

describe("say and halt", () => {
  it("a say is one comment with its idempotency key; the same key again is the same comment; nothing to say is refused", async () => {
    const { fake, ad, env, running } = setup();
    const { issue, state } = await running();
    const s = { sections: [{ source: "linear", text: "yes" }], key: "kittu-c1" };
    await ad.say(env(state), s);
    await ad.say(env(state), s);
    expect(fake.hubComments(issue)).toHaveLength(1);
    expect(fake.seen.find((x) => x.method === "POST" && x.path.endsWith("/comments"))?.idempotencyKey).toBe("kittu-c1");
    await expect(ad.say(env(state), { sections: [], key: "kittu-c2" })).rejects.toMatchObject({ code: "empty-say", retryable: false });
  });

  it("a say to a deleted issue is retried; a merge notice to one is gone", async () => {
    const { fake, ad, env, running } = setup();
    const { issue, state } = await running();
    fake.issues.delete(issue.id);
    await expect(ad.say(env(state), { sections: [{ source: "linear", text: "x" }], key: "k1" })).rejects.toMatchObject({ code: "http-404", retryable: true });
    await expect(ad.say(env(state), { sections: [{ source: "merged", text: "merged" }], key: "k2" })).rejects.toMatchObject({ code: "gone", retryable: false });
  });

  it("cancel cancels every live run and sets cancelled; over-cap sets blocked; no comment; the status written is recorded", async () => {
    const { fake, ad, env, running } = setup();
    const { issue, state } = await running();
    fake.run(issue, "running");
    fake.run(issue, "queued");
    const before = issue.comments.length;
    const h = await ad.halt(env(state), "cancel");
    expect(issue.runs.map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
    expect(issue.status).toBe("cancelled");
    expect(issue.comments.length).toBe(before);
    expect((h.state as MulticaState).status).toBe("cancelled");
    advance(1000);
    expect((await ad.read(env(h.state))).reports).toEqual([]); // Kittu's own cancel never reads as gone
    const o = setup();
    const r = await o.running();
    await o.ad.halt(o.env(r.state), "over-cap");
    expect(o.fake.writes).toEqual(["blocked"]);
  });

  it("only the endpoints of the design are called, the token only as the Authorization header", async () => {
    const { fake, ad, env, running } = setup();
    const { issue, state } = await running();
    fake.run(issue, "running");
    await ad.say(env(state), { sections: [{ source: "slack", text: "go" }], key: "k1" });
    await ad.halt(env(state), "cancel");
    const allowed = [/^GET \/squads$/, /^GET \/issues\?/, /^POST \/issues$/, /^PUT \/issues\/[^/]+\/metadata\/kittu_task$/, /^POST \/issues\/[^/]+\/comments$/, /^GET \/issues\/[^/]+(\/comments|\/usage|\/active-task)?(\?.*)?$/, /^POST \/issues\/[^/]+\/tasks\/[^/]+\/cancel$/, /^PUT \/issues\/[^/]+$/];
    for (const s of fake.seen) expect(allowed.some((a) => a.test(`${s.method} ${s.path}`)), `${s.method} ${s.path}`).toBe(true);
    expect(fake.writes.every((x) => x === "cancelled" || x === "blocked")).toBe(true);
    expect(JSON.stringify(fake.seen)).not.toContain(MULTICA_TOKEN);
  });
});

describe("read pacing", () => {
  const paced = () => {
    const fake = new FakeMultica();
    const issue = fake.addIssue({ title: "[sv-1] SV-1 Pace", status: "in_progress", metadata: { kittu_task: "sv-1" } });
    fake.run(issue, "running");
    const ad = new MulticaAdapter(new MulticaClient({ url: MULTICA_URL, token: MULTICA_TOKEN, squadName: "Dev" }, fetchOf(fake)));
    const state: MulticaState = { issue: issue.id, key: issue.identifier, cursorAt: null, seen: [], status: "in_progress", costTicks: 0, lastAt: T0 };
    const env = (s: unknown): Envelope => ({
      v: 1, job: "sv-1", gen: 1, lease: 1, seq: 1, key: "linear:SV-1", kind: "change", route: "r", runner: "multica", repo: "o/r", target: { workspace: WORKSPACE, project: PROJECT }, title: "SV-1 Pace", text: "x", tail: [], state: s,
    });
    return { fake, issue, ad, state, env };
  };

  it("a running task with a quiet lead is read every POLL_MS, also after SLOW_AFTER_MS", async () => {
    const { fake, issue, ad, state, env } = paced();
    fake.leaderSays(issue, "**Started SV-1:** working");
    const a = await ad.read(env(state));
    expect(a.nextMs).toBe(POLL_MS);
    vi.setSystemTime(T0 + SLOW_AFTER_MS + 60_000);
    const b = await ad.read(env(a.state));
    expect(b.reports).toEqual([]);
    expect(b.nextMs).toBe(POLL_MS);
  });

  it("a task at a question slows to SLOW_POLL_MS once it has waited SLOW_AFTER_MS; a say wakes it to POLL_MS", async () => {
    const { fake, issue, ad, state, env } = paced();
    fake.leaderSays(issue, "**Question on SV-1:** which colour?");
    const a = await ad.read(env(state));
    expect(a.reports).toContainEqual(expect.objectContaining({ kind: "state", line: expect.stringMatching(/^waiting/) }));
    expect(a.nextMs).toBe(POLL_MS);
    vi.setSystemTime(T0 + SLOW_AFTER_MS + 60_000);
    const b = await ad.read(env(a.state));
    expect(b.nextMs).toBe(SLOW_POLL_MS);
    const said = await ad.say(env(b.state), { sections: [{ source: "linear", text: "blue" }], key: "kittu-c1" });
    const c = await ad.read(env(said.state));
    expect(c.nextMs).toBe(POLL_MS);
  });

  it("a job halted over the cost cap is parked like a blocked one: slow after SLOW_AFTER_MS", async () => {
    const { ad, state, env } = paced();
    const halted = await ad.halt(env(state), "over-cap");
    expect(halted.state?.parkedAt).toBe(T0);
    vi.setSystemTime(T0 + SLOW_AFTER_MS + 60_000);
    const a = await ad.read(env(halted.state));
    expect(a.nextMs).toBe(SLOW_POLL_MS);
  });
});

describe("health", () => {
  it("ok with no job; a refused token is auth once a workspace is known; ok again when it answers", async () => {
    const { fake, ad, env, running } = setup();
    expect(await ad.health()).toBe("ok");
    const { state } = await running();
    fake.down = 401;
    await expect(ad.read(env(state))).rejects.toMatchObject({ code: "auth", retryable: true });
    expect(await ad.health()).toBe("auth");
    fake.down = null;
    advance(2 * 3_600_000);
    expect(await ad.health()).toBe("ok");
  });
});
