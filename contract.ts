// The runner contract on the connector's side (docs/edge-coordinator-design.md 4.5): the envelope the hub sends, the commands, the reports, and what a plugin exports.
// The core (src/core.ts) knows no runner kind; each plugin is one kind, installed under connector/plugins/<kind>/ (connector/plugins.sh) and loaded by src/registry.ts.
// Self-contained (no imports): a plugin repo keeps a byte copy of this file as its contract.ts and imports only that; the connector's suite fails when an installed copy differs. So a change here
// is a change in each plugin repo first, then a bump of its line in connector/plugins.lock.

/** What the hub sends about a job: everything an adapter needs to open, say to, stop and read it. `state` is the adapter's own (opaque to the hub, at most 16 KB as JSON). */
export interface Envelope {
  v: 1;
  job: string;
  gen: number;
  lease: number;
  /** The job's last accepted report seq: the connector numbers its reports after it. */
  seq: number;
  key: string;
  kind: "change" | "question";
  route: string;
  runner: string;
  repo: string;
  target: Record<string, string>;
  title: string;
  text: string;
  tail: string[];
  state: unknown;
  /** The open start command: the adapter opens (or adopts) the runner's issue and the core reports `opened` for it. */
  start?: number;
}

/** A section of a say: its source (`linear`, `slack`, `review`, `checks`, `followup`, `merged`) and its text; the adapter adds its runner's labels. */
export interface Section {
  source: string;
  text: string;
}
export interface Say {
  round?: number;
  /** Empty: a wake with nothing to say (the adapter posts its runner's wake line). */
  sections: Section[];
  /** The idempotency key of the say (the same on every attempt). */
  key: string;
}

export type Cmd = { id: number; verb: "say"; body: Say; job: Envelope } | { id: number; verb: "stop"; body: { why: "cancel" | "over-cap" | null }; job: Envelope };

/** The bodies of the reports an adapter's read makes (4.5). `opened` and `ack` are the core's. */
export type ReportBody =
  | { kind: "state"; line: string; if_active?: boolean }
  | { kind: "result"; text: string }
  | { kind: "pr"; url: string }
  | { kind: "usage"; cost: number; unpriced?: boolean }
  | { kind: "gone" };

/** A failed runner call: any thrown value with a string `code` and a boolean `retryable` (checked by shape, not by class: a plugin's copy of this file has its own AdapterError). `retryable`: the command
 * is tried again later (an outage is not the task's failure); `code` is a short reason (`auth` = the runner refused the token). Anything else thrown is `internal`, retryable. */
export interface AdapterFailure {
  code: string;
  retryable: boolean;
}
export const isAdapterFailure = (e: unknown): e is AdapterFailure =>
  typeof e === "object" && e !== null && typeof (e as { code?: unknown }).code === "string" && typeof (e as { retryable?: unknown }).retryable === "boolean";

/** The convenience class for an AdapterFailure. */
export class AdapterError extends Error implements AdapterFailure {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, retryable: boolean) {
    super(code);
    this.code = code;
    this.retryable = retryable;
  }
}

export type Health = "ok" | "auth" | "down";

/** One runner kind (4.5, "Adapter interface"): stateless per job; what it must remember of a job is the `state` it returns, which the hub keeps and sends back with the job. */
export interface RunnerAdapter {
  kind: string;
  open(job: Envelope): Promise<{ ref: string; url?: string; state: unknown }>;
  say(job: Envelope, cmd: Say): Promise<{ state: unknown }>;
  halt(job: Envelope, why: "cancel" | "over-cap"): Promise<{ state: unknown }>;
  read(job: Envelope): Promise<{ reports: ReportBody[]; state: unknown; nextMs: number }>;
  health(): Promise<Health>;
}

/** What a plugin's `index.ts` exports by default. `secrets`: the settings of its env.tpl that are secrets (each must be a 1Password reference in the rendered env file); `checkTarget`: the errors of a route's target pairs; `create`: the adapter for this
 * machine's env, or null when it is not configured (its kind is then not offered). */
export interface AdapterModule {
  kind: string;
  secrets: string[];
  checkTarget(target: Record<string, string>): string[];
  create(env: Record<string, string | undefined>, o?: { fetch?: typeof fetch; now?: () => number }): RunnerAdapter | null;
}
