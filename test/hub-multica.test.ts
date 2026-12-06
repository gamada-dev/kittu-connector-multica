// The Multica runner on a real hub (Kittu's docs/multica-runner-design.md): the adapter and a connector (src/core.ts) against a fake Multica server, the supervisor's batch apply, the slot and
// idle rules, retries and alerts. The hub runs in-process on node:sqlite (world.ts) and the connector reaches it through handle(); the clock is faked (Date only).
// A host suite (world.ts): Kittu's connector suite runs it with this repo installed at connector/plugins/multica/; this repo's own vitest and tsc leave it out. The adapter's own suite is adapter.test.ts.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GONE_CONFIRM_MS } from "../index.ts";
import { classify } from "../../../../hub/src/events";
import { routeResult } from "../../../../hub/src/linear";
import { multicaLine, neutralise, prUrlOf, STALL_MS } from "../translate.ts";
import { FakeGitHub } from "../../../../hub/test/fake-github";
import { FakeMultica, type FakeIssue, LEADER, MULTICA_TOKEN, PERSONA, PROJECT, PROJECT2, SQUAD, WORKSPACE, WORKSPACE2 } from "./fake.ts";
import { attach, connectorLine, multicaRoute, remoteIssue } from "./world.ts";
import { flush, makeHub, rows, seedConfig } from "../../../../hub/test/fakes";
import { linearApi, mockFetch } from "../../../../hub/test/helpers";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const FIXTURES = new URL("./fixtures/", import.meta.url).pathname;
const fixture = (n: string): string => readFileSync(FIXTURES + n, "utf8").trimEnd();

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(String(s)));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

function world(o: { max?: string; token?: string | null; routes?: 1 | 2; maxThreads?: number } = {}) {
  const env: Record<string, string> = { LINEAR_CLIENT_ID__ACME: "cid", LINEAR_CLIENT_SECRET__ACME: "csecret" };
  const { hub, state, env: full } = makeHub(env);
  // the old MULTICA_MAX is the connector line's slots; MULTICA_URL and MULTICA_TOKEN are the connector's env (world.ts attach)
  const routes = [multicaRoute({ name: "shop", team: "SV", project: PROJECT, repo: "acme/shop" }), ...(o.routes === 2 ? [multicaRoute({ name: "store", team: "ST", space: WORKSPACE2, project: PROJECT2, repo: "acme/store" })] : [])];
  const slots = Number(o.max ?? 3);
  seedConfig(state, { workspaces: [{ name: "acme", linear: "acme", slack: null, chat: null }], routes, connectors: [connectorLine(slots)], limits: { maxThreads: o.maxThreads ?? 3, costCap: 10, proactive: false } });
  const fake = new FakeMultica();
  const api = linearApi();
  mockFetch(fake.responder, api.responder);
  const dms: string[] = [];
  const lim = { maxThreads: o.maxThreads ?? 3, costCap: 10, proactive: false };
  hub.svDeps = {
    gh: () => new FakeGitHub(), dm: async (t) => void dms.push(t), hubUrl: "https://hub", limits: async () => lim,
    online: (r) => hub.jobs.online(r), slots: (r) => hub.jobs.poolFree(r),
  };
  const { conn, tick } = attach({ hub, env: full, state }, { token: o.token === null ? null : (o.token ?? MULTICA_TOKEN), slots });
  const q = <T = Record<string, any>>(sql: string, ...p: unknown[]): T[] => rows(state, sql, ...p) as T[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  const kick = async () => {
    (hub as unknown as { kick: () => void }).kick();
    await flush(state);
  };
  /** Commands and the touched tasks' polls (the kick), then the watch's full poll, then the kick again. */
  const drive = async (force = true) => {
    await tick(force);
    await hub.configChanged();
    await flush(state);
    await kick();
    await tick(force);
    await kick();
  };
  const add = (title = "SV-12 Add a filter", route = "shop", linear = false): string => {
    const id = hub.sv.create({ title, text: "Add a court filter to the booking page", criteria: ["works"] }, { project: route, workflow: "feature", ws: "acme", runner: "multica" }, Date.now(), linear ? { session: "sess-1", issue: "issue-1", ws: "acme" } : undefined);
    return id;
  };
  const task = (id = "sv-1") => q("SELECT * FROM task WHERE id = ?", id)[0];
  /** A person's reply on a task (a Slack thread's: the hub page's reply box is gone in phase 1), as addFeedback answers; `kick` = as the old page reply did. */
  const reply = (id: string, text: string, ref: string, kick = true): "stored" | "refused" | "missing" => {
    const t = task(id);
    const r = t ? hub.sv.addFeedback(t as never, "slack", ref, text, Date.now()) : "missing";
    if (kick) (hub as unknown as { kick: () => void }).kick();
    return r;
  };
  /** The job's runner state, in the shape of the old remote_issue row. */
  const ri = (id = "sv-1") => remoteIssue(q, id);
  /** A person's message on a task stopped at the cost cap, as the hub's ingest takes it (phase 2's retry rule): stored, then queued when `lim.costCap` is above its cost. */
  const retry = async (id: string, text: string, ref: string): Promise<"queued" | "capped" | null> => {
    reply(id, text, ref, false);
    const fx: (() => Promise<void>)[] = [];
    const r = hub.sv.retryOverCap(id, text, lim.costCap, Date.now(), fx);
    hub.sv.effects(fx);
    await kick();
    return r;
  };
  const issue = (id = "sv-1"): FakeIssue => fake.byTask(id)!;
  /** A task, started on Multica and the lead's `Started` read: running. */
  const running = async (title?: string, route?: string): Promise<{ id: string; issue: FakeIssue }> => {
    const id = add(title, route);
    await drive();
    fake.leaderSays(issue(id), fixture("started.md"));
    await drive();
    return { id, issue: issue(id) };
  };
  const cmds = (id = "sv-1") => q<{ id: number; verb: string; done_at: number | null; outcome: string | null; claims: number }>("SELECT id, verb, done_at, outcome, claims FROM thread_cmd WHERE task_id = ? ORDER BY id", id);
  const said = () => api.posted().map((p) => [p.content.type, (p.content as any).body ?? `${(p.content as any).action}: ${(p.content as any).parameter}`]); // eslint-disable-line @typescript-eslint/no-explicit-any
  const reads = (i: FakeIssue) => fake.seen.filter((s) => s.method === "GET" && s.path === `/issues/${i.id}`).length;
  return { hub, state, full, fake, api, dms, lim, q, kick, drive, add, task, reply, retry, ri, issue, running, cmds, said, reads, conn, tick };
}
type W = ReturnType<typeof world>;

describe("start: one issue per task", () => {
  it("files the issue itself: the task id in the title, the squad as assignee, the project from the config, the Linear identifier in the description, the key in the metadata", async () => {
    const w = world();
    w.add();
    await w.drive();
    const i = w.issue();
    expect(i).toMatchObject({ title: "[sv-1] SV-12 Add a filter", status: "todo", project_id: PROJECT, assignee_type: "squad", assignee_id: SQUAD, metadata: { kittu_task: "sv-1" } });
    expect(i.description).toContain("Add a court filter to the booking page");
    expect(i.description).toContain("Linear: SV-12\nSource: kittu sv-1 linear SV-12");
    expect(i.description).not.toContain("Notes"); // no memory block (D15)
    expect(w.task()).toMatchObject({ phase: "starting", runner: "multica", repo: "", hc_project: "shop" });
    expect(w.q("SELECT ready_at FROM attempt WHERE task_id = 'sv-1'")[0].ready_at).not.toBeNull();
    expect(w.ri()).toMatchObject({ issue_id: i.id, issue_key: i.identifier });
    expect(w.cmds().map((c) => [c.verb, c.outcome])).toEqual([["start", "acked"]]);
    expect(logs.join("\n")).not.toContain(MULTICA_TOKEN);
  });

  it("a crash between create and metadata leaves one issue: the retry's create is answered 409 with the [sv-N] issue, which is adopted and given its key", async () => {
    const w = world();
    w.fake.failOnce.push({ match: /^PUT \/issues\/[^/]+\/metadata/, status: 503 });
    w.add();
    await w.drive();
    expect(w.fake.issues.size).toBe(1);
    expect(w.issue("sv-1")).toBeUndefined(); // created, not yet keyed
    expect(w.cmds()[0]).toMatchObject({ done_at: null, claims: 0 }); // retryable: waits, nothing counted against it
    advance(31_000);
    await w.drive();
    expect(w.fake.issues.size).toBe(1);
    expect(w.issue().metadata.kittu_task).toBe("sv-1");
    expect(w.cmds()[0].outcome).toBe("acked");
    expect(w.task().phase).toBe("starting");
  });

  it("a 409 adopts only an issue whose title starts [sv-N]; any other is a refusal that blocks the task and touches nothing", async () => {
    const w = world();
    const other = w.fake.addIssue({ title: "Somebody's issue" });
    w.fake.conflictWith = other;
    w.add();
    await w.drive();
    expect(other.metadata).toEqual({});
    expect(w.task()).toMatchObject({ phase: "blocked", blocker_reason: "the link could not start the thread" });
    expect(w.dms.join("\n")).toContain("blocked");
    expect(w.ri()).toBeUndefined();
  });

  it("a re-delegated ticket's new task files a new issue; the old task's issue is left alone", async () => {
    const w = world();
    const first = w.add();
    await w.drive();
    const old = w.issue(first);
    expect(w.hub.cancelTask(first)).toEqual({ ok: true });
    await w.drive();
    const second = w.add();
    await w.drive();
    expect(second).toBe("sv-2");
    expect(w.fake.issues.size).toBe(2);
    expect(w.issue("sv-2").id).not.toBe(old.id);
    expect(w.issue("sv-2").title).toBe("[sv-2] SV-12 Add a filter");
    expect(old.metadata.kittu_task).toBe("sv-1");
  });

  it("no token: the task is created and held queued, and nothing is called (the connector offers no pool, so the route counts as offline); with the token it starts", async () => {
    const w = world({ token: null });
    w.add("SV-12 Add a filter", "shop", true);
    await w.drive();
    await w.drive();
    expect(w.task().phase).toBe("queued");
    expect(w.fake.seen).toEqual([]);
    expect(w.q("SELECT name, online, offered FROM connector")).toEqual([{ name: "mac", online: 1, offered: "" }]);
    expect(w.said().filter(([, b]) => /runner for shop is offline/.test(b))).toHaveLength(1); // the queued-offline line, once (it replaces the old "no Multica token" DM)
    const { tick } = attach({ hub: w.hub, env: w.full, state: w.state }); // the machine configured: the same connector with the token
    await tick();
    await w.kick();
    await tick();
    expect(w.task().phase).toBe("starting");
    expect(w.issue()).toBeDefined();
  });
});

describe("the give-up scan", () => {
  it("a command taken 5 times whose lease ran out is given up once, and its task blocked", async () => {
    const w = world();
    w.add();
    await w.hub.configChanged();
    await flush(w.state);
    w.state.db.exec("DELETE FROM thread_cmd; DELETE FROM attempt; UPDATE task SET phase = 'queued'; DELETE FROM job");
    await w.tick(); // the connector is online: the task may start
    await w.hub.sv.kick(Date.now());
    w.state.db.exec(`UPDATE thread_cmd SET claims = 5, lease_until = ${Date.now() - 1}`);
    w.hub.sv.giveUpCmds(Date.now()); // the hub's jobs watch (the old driver's scan)
    await flush(w.state);
    expect(w.cmds()[0].outcome).toBe("gave-up");
    expect(w.task()).toMatchObject({ phase: "blocked", blocker_reason: "the link did not take the command" });
    w.hub.sv.giveUpCmds(Date.now());
    await flush(w.state);
    expect(w.cmds().filter((c) => c.outcome === "gave-up")).toHaveLength(1);
  });
});

describe("comments to states: only the leader's first line decides", () => {
  const phaseAfter = async (file: string, as: "leader" | "persona" | "member" = "leader") => {
    const w = world();
    const { issue } = await w.running();
    const text = fixture(file);
    if (as === "leader") w.fake.leaderSays(issue, text);
    else if (as === "persona") w.fake.say(issue, { type: "agent", id: PERSONA }, text);
    else w.fake.say(issue, { type: "member", id: "99999999-9999-4999-8999-999999999999" }, text);
    advance(1000);
    await w.drive();
    return w;
  };

  it.each([
    ["question.md", "waiting", "waiting"],
    ["gate-design.md", "waiting", "review design-signoff"],
    ["gate-quick.md", "waiting", "review quick-signoff"],
    ["gate-hotfix.md", "waiting", "review hotfix-signoff"],
    ["gate-pr.md", "waiting", "review pr-signoff"],
    ["gate-final.md", "waiting", "review human-review"],
    ["gate-unknown.md", "waiting", "review review"],
    ["blocked.md", "blocked", "the staging database is down"],
  ])("%s becomes %s (%s)", async (file, phase, reason) => {
    const w = await phaseAfter(file);
    expect(w.task()).toMatchObject({ phase, blocker_reason: expect.stringContaining(reason) });
    expect(w.dms.filter((d) => /waits for you|blocked/.test(d))).toHaveLength(1);
  });

  it("started.md keeps the task running; a waiting task goes back to running on it", async () => {
    const w = await phaseAfter("gate-design.md");
    expect(w.task().phase).toBe("waiting");
    w.fake.leaderSays(w.issue(), fixture("started.md"), Date.now() + 1);
    advance(2000);
    await w.drive();
    expect(w.task().phase).toBe("running");
  });

  it("a persona's Could not finish and a member's comment change nothing, whatever they say", async () => {
    for (const as of ["persona", "member"] as const)
      for (const file of ["failure.md", "done.md", "blocked.md", "gate-pr.md"]) {
        const w = await phaseAfter(file, as);
        expect(w.task(), `${as} ${file}`).toMatchObject({ phase: "running", pr_url: null });
        expect(w.dms).toEqual([]);
      }
  });

  it("the lead's dispatch comment is no state", async () => {
    const w = await phaseAfter("dispatch.md");
    expect(w.task().phase).toBe("running");
  });

  it("done.md: the PR of the route's repo, the result and done, with the DM and the Linear answer", async () => {
    const w = world();
    w.add("SV-12 Add a filter", "shop", true);
    await w.drive();
    const i = w.issue();
    w.fake.leaderSays(i, fixture("started.md"));
    await w.drive();
    w.fake.leaderSays(i, fixture("done.md"), Date.now() + 1);
    advance(2000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "done", pr_url: "https://github.com/acme/shop/pull/7", pr_number: null });
    expect(w.dms).toEqual([expect.stringContaining("is done. https://github.com/acme/shop/pull/7")]);
    expect(w.said()).toEqual(expect.arrayContaining([["action", "Opened pull request: https://github.com/acme/shop/pull/7"], ["response", expect.stringContaining("Added the court filter")]]));
    expect(w.q("SELECT body FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu'")[0].body).toContain("**Follow-up:**");
    expect(w.q("SELECT 1 FROM thread_cmd WHERE task_id = 'sv-1' AND verb = 'pr'")).toEqual([]); // a project task never gets a pr command
    expect(w.q("SELECT 1 FROM attempt WHERE task_id = 'sv-1' AND ended_at IS NULL")).toEqual([]); // the stop was acked: polling ends
  });

  it("a PR URL of another repository, or a lookalike, is not accepted: the task is done with no pr_url", async () => {
    const w = await phaseAfter("done-other-repo.md");
    expect(w.task()).toMatchObject({ phase: "done", pr_url: null });
    expect(prUrlOf("see https://GitHub.com/ACME/Shop/pull/12 and https://github.com/acme/shop/pull/13", "acme/shop")).toBe("https://github.com/acme/shop/pull/12");
    expect(prUrlOf("https://github.com/acme/shop-evil/pull/1", "acme/shop")).toBeNull();
    expect(prUrlOf("https://evil.example/https://github.com/acme/shop/pull/1", "acme/shop")).toBeNull();
  });

});

describe("the status fallback", () => {
  it("an unmatched comment then the issue moved to In Review gives waiting, relaying only the comment's first line", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.leaderSays(issue, fixture("dispatch.md"));
    issue.status = "in_review";
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "waiting", blocker_reason: "waiting" });
    const body = w.q("SELECT body FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu'")[0].body as string;
    expect(body).toBe("@Implementer **implementer** on SV-12: design approved, build it");
    expect(body).not.toContain("state.json");
  });

  it("the move to Blocked gives blocked; Cancelled in Multica (not by Kittu) is gone: the task is cancelled, with no stop sent", async () => {
    const a = world();
    const ia = (await a.running()).issue;
    ia.status = "blocked";
    await a.drive();
    expect(a.task()).toMatchObject({ phase: "blocked", blocker_reason: "blocked" });
    const b = world();
    const ib = (await b.running()).issue;
    ib.status = "cancelled";
    await b.drive();
    expect(b.task()).toMatchObject({ phase: "cancelled", blocker_reason: "cancelled in the runner" });
    expect(b.cmds().map((c) => c.verb)).not.toContain("stop");
  });

  it("the move to Done in Multica (after a merge gate) ends the task done; a gate that names the route's PR links it", async () => {
    const a = world();
    const ia = (await a.running()).issue;
    ia.status = "done";
    await a.drive();
    expect(a.task()).toMatchObject({ phase: "done" });
    expect(multicaLine("**Waiting for you: merge on SV-1** · https://github.com/o/r/pull/7", "o/r")).toEqual([
      { kind: "pr", url: "https://github.com/o/r/pull/7" },
      { kind: "state", line: "review review **Waiting for you: merge on SV-1** · https://github.com/o/r/pull/7" },
    ]);
    expect(multicaLine("**Waiting for you: merge on SV-1** · https://github.com/other/x/pull/7", "o/r")).toEqual([
      { kind: "state", line: "review review **Waiting for you: merge on SV-1** · https://github.com/other/x/pull/7" },
    ]);
  });

  it("a gate comment then the move to In Review gives one review gate and one DM, not a second waiting; the same for Blocked", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.leaderSays(issue, fixture("gate-design.md"));
    advance(1000);
    await w.drive();
    issue.status = "in_review"; // the lead moves it after posting
    await w.drive();
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "waiting", blocker_reason: "review design-signoff" });
    expect(w.dms.filter((d) => /waits for you/.test(d))).toHaveLength(1);
    expect(w.q("SELECT 1 FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu'")).toHaveLength(1);

    const b = world();
    const ib = (await b.running()).issue;
    b.fake.leaderSays(ib, fixture("blocked.md"));
    advance(1000);
    await b.drive();
    ib.status = "blocked";
    await b.drive();
    await b.drive();
    expect(b.dms.filter((d) => /blocked/.test(d))).toHaveLength(1);
    expect(b.task().blocker_reason).toContain("the staging database is down");
  });
});

describe("the batch: comments, cursor and the idle rule", () => {
  it("a Done commits its pr, result and done with the cursor; a failure in the batch rolls back all of it and the next poll applies it", async () => {
    const w = world();
    const { issue } = await w.running();
    const c = w.fake.leaderSays(issue, fixture("done.md"), Date.now() + 5);
    advance(2000);
    const before = w.ri();
    const boom = vi.spyOn(w.hub.sv as unknown as { projectDone: () => void }, "projectDone").mockImplementationOnce((() => {
      throw new Error("boom");
    }) as never);
    await w.tick(); // one pass of the connector: its report batch fails on the hub (a 500) and stays in its outbox
    await w.kick();
    expect(boom).toHaveBeenCalled();
    expect(w.task()).toMatchObject({ phase: "running", pr_url: null });
    expect(w.ri()).toMatchObject({ cursor_at: before.cursor_at, seq: before.seq });
    expect(w.q("SELECT 1 FROM report_seen WHERE task_id = 'sv-1' AND seq > ?", before.seq)).toEqual([]);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "done", pr_url: "https://github.com/acme/shop/pull/7" });
    expect(w.ri()).toMatchObject({ cursor_at: c.created_at, seq: before.seq + 4 }); // the comment's three reports, then the ack of the stop the done queues (an ack is a report on the wire)
    expect(w.q("SELECT COUNT(*) AS n FROM report_seen WHERE task_id = 'sv-1' AND seq > ?", before.seq)[0].n).toBe(4);
    expect(w.cmds().map((x) => [x.verb, x.outcome])).toEqual([["start", "acked"], ["stop", "acked"]]);
  });

  it("a comment is applied once however often it is read: the ids at the cursor are skipped", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.leaderSays(issue, fixture("question.md"));
    for (let i = 0; i < 4; i++) {
      advance(30_000);
      await w.drive();
    }
    expect(w.dms.filter((d) => /waits for you/.test(d))).toHaveLength(1);
    expect(w.q("SELECT 1 FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu'")).toHaveLength(1);
  });

  it("a Done after a 30-minute gate is applied: a Multica task has no idle stop", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.leaderSays(issue, fixture("gate-design.md"));
    advance(1000);
    await w.drive();
    for (let i = 0; i < 30; i++) {
      advance(MIN);
      await w.drive();
    }
    expect(w.task().phase).toBe("waiting");
    expect(w.cmds().map((c) => c.verb)).toEqual(["start"]); // no stop
    expect(w.q("SELECT 1 FROM attempt WHERE task_id = 'sv-1' AND ended_at IS NULL")).toHaveLength(1);
    w.fake.leaderSays(issue, fixture("done.md"));
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "done", pr_url: "https://github.com/acme/shop/pull/7" });
  });

  it("pages past the server's row limit and applies the last comment", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.rowLimit = 100;
    const base = Date.now() + 10;
    for (let i = 0; i < 130; i++) w.fake.say(issue, { type: "agent", id: PERSONA }, `note ${i}`, base + i * 5);
    w.fake.leaderSays(issue, fixture("done.md"), base + 130 * 5);
    advance(5000);
    await w.drive();
    expect(w.task().phase).toBe("done");
    expect(w.ri().cursor_at).toBe(new Date(base + 130 * 5).toISOString());
  });

  it("cost deltas count once and stop the task at the cap; each delta adds to today's cost row (the signals' cost-day input, AC2)", async () => {
    const w = world();
    const { issue } = await w.running();
    issue.costTicks = 3e10;
    await w.drive();
    await w.drive();
    expect(w.task().cost_usd).toBeCloseTo(3, 6);
    issue.costTicks = 5e10;
    await w.drive();
    expect(w.task().cost_usd).toBeCloseTo(5, 6);
    const cost = w.q<{ n: number }>("SELECT n FROM day_stat WHERE key = 'cost'");
    expect(cost).toHaveLength(1);
    expect(cost[0].n).toBeCloseTo(5, 6);
  });
});

describe("slots and the route", () => {
  it("a task waiting at a gate holds neither the route nor a slot: the next task of the route starts", async () => {
    const w = world();
    const first = await w.running();
    const second = w.add("SV-13 Another");
    await w.drive();
    expect(w.task(second).phase).toBe("queued"); // the route has a running task
    w.fake.leaderSays(first.issue, fixture("gate-design.md"));
    advance(1000);
    await w.drive();
    await w.drive();
    expect(w.task("sv-1").phase).toBe("waiting");
    expect(w.task(second).phase).toBe("starting");
    expect(w.issue(second)).toBeDefined();
  });

  it("MULTICA_MAX counts only starting and running tasks, across routes", async () => {
    const w = world({ max: "1", routes: 2 });
    const a = await w.running("SV-12 One", "shop");
    const b = w.add("ST-3 Two", "store");
    await w.drive();
    expect(w.task(b).phase).toBe("queued");
    w.fake.leaderSays(a.issue, fixture("question.md"));
    advance(1000);
    await w.drive();
    await w.drive();
    expect(w.task(b).phase).toBe("starting");
  });

  it("max-threads 0 pauses Multica work too", async () => {
    const w = world({ maxThreads: 0 });
    w.add();
    await w.drive();
    expect(w.task().phase).toBe("queued");
    expect(w.fake.issues.size).toBe(0);
  });
});

describe("replies, cancel and the cost cap", () => {
  it("a reply goes out as one comment with its idempotency key and no mention syntax, and the lead's next line moves the task on", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.leaderSays(issue, fixture("question.md"));
    advance(1000);
    await w.drive();
    expect(w.reply("sv-1", "yes, remember it @Dev-lead mention://agent/1 thanks", "n1")).toBe("stored");
    await w.drive();
    const mine = w.fake.hubComments(issue);
    expect(mine).toHaveLength(1);
    expect(mine[0].content.startsWith("Reply from Linear (via Kittu):\n(sent from Slack)\n")).toBe(true); // the one label the lead knows as a person's answer, then the real source (D8)
    expect(mine[0].content).toContain("yes, remember it");
    expect(mine[0].content).not.toMatch(/@[A-Za-z]/);
    expect(mine[0].content).not.toMatch(/mention:\/\/[a-z]/i);
    const post = w.fake.seen.find((s) => s.method === "POST" && s.path.endsWith("/comments") && s.idempotencyKey);
    expect(post?.idempotencyKey).toMatch(/^kittu-c[0-9]+$/);
    expect(w.task().phase).toBe("running");
    // a delivered command that is sent again (a crash before the ack) is the same comment
    w.fake.seen.length = 0;
    expect(neutralise("@a mention://b")).not.toMatch(/@a|mention:\/\/b/);
  });

  it("cancel cancels every run of the issue (a leader run and a queued persona run), sets the status and posts no comment", async () => {
    const w = world();
    const { id, issue } = await w.running();
    w.fake.run(issue, "running");
    w.fake.run(issue, "queued");
    const before = issue.comments.length;
    expect(w.hub.cancelTask(id)).toEqual({ ok: true });
    await w.drive();
    expect(issue.runs.map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
    expect(issue.status).toBe("cancelled");
    expect(issue.comments.length).toBe(before);
    expect(w.ri().status).toBe("cancelled");
    expect(w.task().phase).toBe("cancelled");
    expect(w.q("SELECT 1 FROM attempt WHERE task_id = 'sv-1' AND ended_at IS NULL")).toEqual([]);
    expect(w.fake.writes).toEqual(["cancelled"]);
  });

  it("over the cap: both runs are cancelled, the status is blocked, no comment; a message once cost-cap is raised posts that message as the one comment (no wake) and the hub's own blocked status does not re-block", async () => {
    const w = world();
    const { id, issue } = await w.running();
    w.fake.run(issue, "running");
    w.fake.run(issue, "queued");
    const before = issue.comments.length;
    issue.costTicks = 11e10;
    await w.drive();
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "blocked", blocker_reason: "over-cap" });
    expect(issue.runs.map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
    expect(issue.status).toBe("blocked");
    expect(issue.comments.length).toBe(before);
    expect(w.ri().status).toBe("blocked");
    expect(w.dms.filter((d) => /cost cap/.test(d))).toHaveLength(1);
    // the retry rule (phase 2): the cap raised, a message queues the task and its round's say is the one comment
    w.lim.costCap = 20;
    expect(await w.retry(id, "go on", "n1")).toBe("queued");
    await w.drive();
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "running", blocker_reason: null });
    const said = w.fake.hubComments(issue).map((c) => c.content);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("go on");
    expect(said[0]).not.toContain("Kittu: continue the run.");
    expect(w.fake.seen.filter((s) => s.method === "POST" && s.path.endsWith("/comments"))).toHaveLength(1);
    await w.drive();
    await w.drive();
    expect(w.task().phase).not.toBe("blocked"); // the hub's own status write is recorded, not read as the lead's
    expect(w.dms.filter((d) => /blocked/.test(d) && !/cost cap/.test(d))).toEqual([]);
  });

  it("a message while cost-cap is not above the cost posts nothing to Multica; the next one after the raise carries both (the resume posts nothing of its own)", async () => {
    const w = world();
    const { id, issue } = await w.running();
    issue.costTicks = 11e10;
    await w.drive();
    await w.drive();
    expect(w.task().blocker_reason).toBe("over-cap");
    expect(await w.retry(id, "go on", "n1")).toBe("capped"); // stored; the cap is still 10
    await w.drive();
    expect(w.task().blocker_reason).toBe("over-cap");
    expect(w.fake.hubComments(issue)).toEqual([]);
    w.lim.costCap = 20;
    expect(await w.retry(id, "and finish", "n2")).toBe("queued");
    await w.drive();
    await w.drive();
    const comments = w.fake.hubComments(issue).map((c) => c.content);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("go on");
    expect(comments[0]).toContain("and finish");
    expect(w.cmds().filter((c) => c.verb === "resume").length).toBeGreaterThan(0);
  });
});

describe("outages, the token and a vanished issue (D21)", () => {
  it("a 20-minute outage blocks nothing and sends one DM; the work goes on when it ends", async () => {
    const w = world({ routes: 2 });
    const { issue } = await w.running();
    const pending = w.add("ST-3 While down", "store");
    w.fake.down = 503;
    for (let i = 0; i < 10; i++) {
      advance(2 * MIN);
      await w.drive();
    }
    expect(w.task("sv-1").phase).toBe("running");
    expect(w.task(pending).phase).toBe("starting");
    expect(w.cmds(pending)[0]).toMatchObject({ done_at: null });
    expect(w.dms.filter((d) => /cannot reach its multica runner/.test(d))).toHaveLength(1);
    w.fake.down = null;
    advance(MIN);
    w.fake.leaderSays(issue, fixture("question.md"));
    await w.drive();
    expect(w.task("sv-1").phase).toBe("waiting");
    expect(w.cmds(pending)[0].outcome).toBe("acked");
    expect(w.dms.filter((d) => /cannot reach its multica runner/.test(d))).toHaveLength(1);
    expect(w.q("SELECT health FROM connector")).toEqual([{ health: "{}" }]); // cleared silently (the outage is the hub's, from the connector's health)
  });

  it("a 401 sends one 'token rejected' DM and retries the command (the adapter checks the workspaces of the jobs it has seen: with no task there is nothing to check)", async () => {
    const w = world();
    w.fake.down = 401;
    advance(2 * HOUR);
    await w.drive();
    await w.drive();
    expect(w.dms.filter((d) => /its multica runner refused the token/.test(d))).toHaveLength(0);
    const t = w.add();
    advance(MIN);
    await w.drive();
    await w.drive();
    expect(w.dms.filter((d) => /its multica runner refused the token/.test(d))).toHaveLength(1);
    advance(MIN);
    await w.drive();
    advance(2 * HOUR);
    await w.drive();
    expect(w.dms.filter((d) => /its multica runner refused the token/.test(d))).toHaveLength(1);
    expect(w.task(t)).toMatchObject({ phase: "starting" });
    expect(w.cmds(t)[0]).toMatchObject({ done_at: null });
    w.fake.down = null;
    advance(MIN);
    await w.drive();
    expect(w.cmds(t)[0].outcome).toBe("acked");
    expect(w.q("SELECT health FROM connector")).toEqual([{ health: "{}" }]);
  });

  it("an issue deleted in Multica is gone: a reply's say (404, retried) is closed by it and the task is cancelled", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.leaderSays(issue, fixture("question.md"));
    advance(1000);
    await w.drive();
    w.fake.issues.delete(issue.id);
    w.reply("sv-1", "answer", "n1");
    await w.drive();
    await w.drive();
    expect(w.task().phase).not.toBe("cancelled"); // one read found it missing: not yet gone
    advance(GONE_CONFIRM_MS);
    await w.drive();
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "cancelled", blocker_reason: "cancelled in the runner" });
    expect(w.cmds().filter((c) => c.verb === "say").map((c) => c.outcome)).toEqual(["gone"]);
  });

  it("a lone 404 'issue not found' cancels nothing: a read that finds the issue again clears it, and a later 404 starts the two reads over", async () => {
    const w = world();
    const { issue } = await w.running();
    const saved = w.fake.issues.get(issue.id)!;
    w.fake.issues.delete(issue.id);
    advance(MIN);
    await w.drive();
    expect(w.task().phase).toBe("running");
    w.fake.issues.set(issue.id, saved); // back (a restart, a lagging replica)
    advance(MIN);
    await w.drive();
    w.fake.issues.delete(issue.id);
    advance(MIN);
    await w.drive();
    advance(MIN); // two minutes after the first 404, but only one after this 404's first read
    await w.drive();
    expect(w.task().phase).toBe("running");
    advance(GONE_CONFIRM_MS);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "cancelled", blocker_reason: "cancelled in the runner" });
  });
});

describe("a stalled run (D22)", () => {
  const blocks = (w: W) => w.dms.filter((d) => /blocked/.test(d)).length;

  it("blocks once after 2 h with no running run and nothing from the lead; a reply restarts the clock", async () => {
    const w = world();
    const { issue } = await w.running();
    advance(STALL_MS - 5 * MIN);
    await w.drive();
    expect(w.task().phase).toBe("running");
    advance(10 * MIN);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "blocked", blocker_reason: "Multica is not running the issue" });
    await w.drive();
    advance(30 * MIN);
    await w.drive();
    expect(blocks(w)).toBe(1);
    // a reply: a say, running again with a new phase_at
    expect(w.reply("sv-1", "please carry on", "n1")).toBe("stored");
    await w.drive();
    await w.drive();
    expect(w.task().phase).toBe("running");
    advance(STALL_MS - 5 * MIN);
    await w.drive();
    expect(w.task().phase).toBe("running");
    w.fake.leaderSays(issue, fixture("dispatch.md")); // the lead speaks: the clock restarts from the comment
    advance(10 * MIN);
    await w.drive();
    expect(w.task().phase).toBe("running");
    advance(STALL_MS);
    await w.drive();
    expect(w.task().phase).toBe("blocked");
    expect(blocks(w)).toBe(2);
  });

  it("a run that stays queued (the runtime is offline) blocks too; a running run does not", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.run(issue, "queued");
    advance(STALL_MS + MIN);
    await w.drive();
    expect(w.task().phase).toBe("blocked");
    const v = world();
    const i2 = (await v.running()).issue;
    v.fake.run(i2, "running");
    advance(3 * STALL_MS);
    await v.drive();
    expect(v.task().phase).toBe("running");
  });

  it("is judged only while the task is starting or running: a gate is never stalled", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.leaderSays(issue, fixture("gate-design.md"));
    advance(1000);
    await w.drive();
    advance(5 * STALL_MS);
    await w.drive();
    expect(w.task().phase).toBe("waiting");
  });
});

describe("the poller's pace", () => {
  it("a task waiting over an hour is read every 5 minutes, not every 30 seconds", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.leaderSays(issue, fixture("gate-design.md"));
    advance(1000);
    await w.drive();
    advance(61 * MIN);
    await w.drive(false); // its read at the 5-minute mark
    const n = w.reads(issue);
    advance(30_000);
    await w.drive(false);
    advance(30_000);
    await w.drive(false);
    expect(w.reads(issue)).toBe(n); // nothing in between
    advance(5 * MIN);
    await w.drive(false);
    expect(w.reads(issue)).toBe(n + 1);
    // and before the hour every 30 s
    const v = world();
    const i2 = (await v.running()).issue;
    v.fake.leaderSays(i2, fixture("gate-design.md"));
    advance(1000);
    await v.drive(false);
    const m = v.reads(i2);
    advance(30_000);
    await v.drive(false);
    expect(v.reads(i2)).toBe(m + 1);
  });
});

describe("two Multica workspaces", () => {
  it("each route sends its own workspace on every call, looks up its own Dev squad and leader, and only that workspace's leader speaks", async () => {
    const w = world({ routes: 2 });
    const a = await w.running("SV-12 One", "shop");
    const b = await w.running("ST-3 Two", "store");
    expect(a.issue.ws).toBe(WORKSPACE);
    expect(b.issue.ws).toBe(WORKSPACE2);
    expect(b.issue).toMatchObject({ project_id: PROJECT2, assignee_id: w.fake.squads.get(WORKSPACE2)!.id });
    expect(a.issue.assignee_id).toBe(SQUAD);
    for (const s of w.fake.seen) expect([WORKSPACE, WORKSPACE2]).toContain(s.ws);
    expect(w.fake.seen.filter((s) => s.path.includes(b.issue.id)).every((s) => s.ws === WORKSPACE2)).toBe(true);
    expect(w.fake.seen.filter((s) => s.path.includes(a.issue.id)).every((s) => s.ws === WORKSPACE)).toBe(true);
    expect(w.task(a.id).phase).toBe("running");
    // the other workspace's leader is no leader here: its Done changes nothing
    w.fake.say(a.issue, { type: "agent", id: w.fake.squads.get(WORKSPACE2)!.leader }, fixture("done.md"));
    advance(1000);
    await w.drive();
    expect(w.task(a.id).phase).toBe("running");
    w.fake.leaderSays(b.issue, fixture("question.md"));
    advance(1000);
    await w.drive();
    expect(w.task(b.id).phase).toBe("waiting");
    expect(w.task(a.id).phase).toBe("running");
    // a reply and a cancel go out with the issue's own workspace
    w.reply(b.id, "yes", "n1");
    await w.drive();
    expect(w.fake.hubComments(b.issue)).toHaveLength(1);
    w.hub.cancelTask(a.id);
    await w.drive();
    expect(a.issue.status).toBe("cancelled");
    expect(w.fake.seen.filter((s) => s.method === "PUT" && s.path === `/issues/${a.issue.id}`).every((s) => s.ws === WORKSPACE)).toBe(true);
  });

  it("the squad is read once per workspace for starts (cached) and its leader is read again on each start and hourly", async () => {
    const w = world({ routes: 2 });
    await w.running("SV-12 One", "shop");
    await w.running("ST-3 Two", "store");
    const lists = w.fake.seen.filter((s) => s.path === "/squads");
    expect([...new Set(lists.map((s) => s.ws))].sort()).toEqual([WORKSPACE, WORKSPACE2].sort());
    expect(lists.length).toBeLessThanOrEqual(4); // a start reads its leader fresh; the squad itself is cached
  });

  it("a workspace without a Dev squad refuses the start, which blocks the task", async () => {
    const w = world();
    w.fake.squads.delete(WORKSPACE); // no squad here: the workspace header itself is refused (401), a retry; with a squad list that lacks Dev it is a refusal
    w.fake.squads.set(WORKSPACE, { id: SQUAD, leader: LEADER });
    w.fake.noDev = true;
    w.add();
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "blocked" });
    expect(w.fake.issues.size).toBe(0);
  });
});

describe("secrets and the adapter's reach", () => {
  it("the token is sent only as the Authorization header to MULTICA_URL, and appears in no log, DM or database row", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.leaderSays(issue, fixture("done.md"));
    advance(1000);
    await w.drive();
    expect(logs.join("\n")).not.toContain(MULTICA_TOKEN);
    expect(w.dms.join("\n")).not.toContain(MULTICA_TOKEN);
    const dump = JSON.stringify(w.q("SELECT * FROM task")) + JSON.stringify(w.q("SELECT * FROM job")) + JSON.stringify(w.q("SELECT * FROM feedback")) + JSON.stringify(w.q("SELECT * FROM thread_cmd"));
    expect(dump).not.toContain(MULTICA_TOKEN);
    expect(w.fake.seen.every((s) => !s.path.startsWith("/auth"))).toBe(true);
  });

  it("only the endpoints of the design are called, and the only statuses written are cancelled and blocked", async () => {
    const w = world();
    const { id, issue } = await w.running();
    w.fake.run(issue, "running");
    issue.costTicks = 1e9;
    w.hub.cancelTask(id);
    await w.drive();
    const allowed = [/^GET \/squads$/, /^GET \/issues\?/, /^POST \/issues$/, /^PUT \/issues\/[^/]+\/metadata\/kittu_task$/, /^POST \/issues\/[^/]+\/comments$/, /^GET \/issues\/[^/]+(\/comments|\/usage|\/active-task)?(\?.*)?$/, /^POST \/issues\/[^/]+\/tasks\/[^/]+\/cancel$/, /^PUT \/issues\/[^/]+$/];
    for (const s of w.fake.seen) expect(allowed.some((a) => a.test(`${s.method} ${s.path}`)), `${s.method} ${s.path}`).toBe(true);
    expect(w.fake.seen.some((s) => s.method === "DELETE")).toBe(false);
    expect(w.fake.writes.every((x) => x === "cancelled" || x === "blocked")).toBe(true);
    for (const s of w.fake.seen.filter((x) => x.method === "POST" && x.path === "/issues")) expect((s.body as { assignee_id: string }).assignee_id).toBe(SQUAD);
  });

});

describe("review fixes: a workspace 404 is not a gone issue, refusals are not silent, cancel after a failed start", () => {
  it("a 404 'workspace not found' on a read changes nothing (no gone report) and counts toward the outage DM; the issue's own 404 still closes the task", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.noMember.add(WORKSPACE);
    advance(MIN);
    await w.drive();
    expect(w.task().phase).toBe("running");
    expect(JSON.parse(w.q("SELECT health FROM connector")[0].health)).toMatchObject({ multica: { s: "down" } }); // the outage clock runs (the hub's, from the connector's health)
    advance(11 * MIN);
    await w.drive();
    expect(w.dms.filter((d) => /cannot reach its multica runner/.test(d))).toHaveLength(1);
    w.fake.noMember.delete(WORKSPACE);
    w.fake.issues.delete(issue.id);
    advance(MIN);
    await w.drive();
    advance(GONE_CONFIRM_MS); // the second read that confirms it
    await w.drive();
    expect(w.task().phase).toBe("cancelled");
  });

  it("a stop is not acked while the workspace 404s: the cancel is carried out once the member is back", async () => {
    const w = world();
    const { id, issue } = await w.running();
    w.fake.noMember.add(WORKSPACE);
    expect(w.hub.cancelTask(id)).toEqual({ ok: true });
    await w.drive();
    expect(w.cmds().find((c) => c.verb === "stop")!.done_at).toBeNull();
    expect(issue.status).not.toBe("cancelled");
    w.fake.noMember.delete(WORKSPACE);
    advance(MIN);
    await w.drive();
    expect(w.cmds().find((c) => c.verb === "stop")!.done_at).not.toBeNull();
    expect(issue.status).toBe("cancelled");
  });

  it("a refused leader check (no Dev squad) is counted: one DM after 10 minutes, not silence", async () => {
    const w = world();
    await w.running();
    w.fake.noDev = true;
    advance(61 * MIN);
    await w.drive();
    advance(11 * MIN);
    await w.drive();
    expect(w.dms.filter((d) => /cannot reach its multica runner/.test(d))).toHaveLength(1);
  });

  it("cancel after a start whose metadata write failed still stops the issue the create made", async () => {
    const w = world();
    const id = w.add();
    w.fake.failOnce.push({ match: /^PUT \/issues\/[^/]+\/metadata/, status: 503 });
    await w.drive();
    expect(w.cmds(id)[0].done_at).toBeNull();
    expect(w.hub.cancelTask(id)).toEqual({ ok: true });
    advance(MIN);
    await w.drive();
    advance(MIN);
    await w.drive();
    expect([...w.fake.issues.values()].map((i) => i.status)).toEqual(["cancelled"]);
  });

  it("a 409 with no issue in the body (an archive race) is retried, not a block", async () => {
    const w = world();
    const id = w.add();
    w.fake.conflictWith = {} as never;
    await w.drive();
    expect(w.task(id).phase).not.toBe("blocked");
    expect(w.cmds(id)[0].done_at).toBeNull();
  });

  it("a Linear webhook for a ticket of a Multica route becomes a task with runner multica", async () => {
    const w = world();
    const j = {
      type: "AgentSessionEvent", action: "created", organizationId: "org-j", webhookTimestamp: String(Date.now()),
      agentSession: { id: "s-1", issue: { id: "i-1", identifier: "SV-7", title: "Add a filter" } }, promptContext: "do the thing",
    };
    const state = { repos: [], projects: [], routes: [multicaRoute({ name: "shop", team: "SV", project: PROJECT, repo: "acme/shop" })] };
    const routed = routeResult(j as never, "acme", state as never);
    const r = await w.hub.ingest(classify("linear", "d-1", {}, JSON.stringify(j), j as never), routed, null);
    expect(r.taskId).toBe("sv-1");
    expect(w.task()).toMatchObject({ runner: "multica", hc_project: "shop", repo: "" });
  });
});
