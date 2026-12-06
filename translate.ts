// The Multica translator: what the adapter files and says in Multica's words, and how a Dev lead's
// comment becomes the runner contract's reports (4.5). Pure: nothing here calls Multica or logs text.
import type { ReportBody, Section } from "./contract.ts";

/** A task with a live attempt is read this often (the watch's own period), and 5 min once it has waited or been blocked this long. */
export const POLL_MS = 30_000;
export const SLOW_POLL_MS = 5 * 60_000;
export const SLOW_AFTER_MS = 3_600_000;
/** A run that is not running, with nothing from the lead, blocks the task after this long (D22). */
export const STALL_MS = 2 * 3_600_000;
/** The token check with no task: one cheap call per hour (D21). */
export const CHECK_MS = 3_600_000;
export const TICKS_PER_USD = 1e10;
/** A question's first line in its issue (D10): Multica runs the ask workflow and answers in its Done comment. */
export const QUESTION_FRAME = "This is a question, not a change request. Run the ask workflow and post the answer as your Done comment; do not change code, create a branch or open a pull request.";
/** A Multica answer as delivered: the `**Done <KEY>:**` prefix dropped, the rest of its line kept (the lead's template puts a one-line answer there, D10). */
export const doneAnswer = (s: string): string => s.replace(/^\s*\*\*Done\b[^*\n]*\*\*:?[ \t]*/i, "").trim();

/** Text that is going into a state line or a comment for Multica: control characters out, and the one token a state line parses out of text (`follow-up=`) broken, so text from a comment can never set a timer. */
export const clean = (s: string): string => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/follow-up=/gi, "follow-up =");

/** Mention syntax broken, so a reply of a person cannot route to another agent or turn off the leader's fallback wake (§6). */
export const neutralise = (s: string): string => clean(s).replace(/@/g, "@​").replace(/mention:\/\//gi, "mention:​//");

export const firstLine = (s: string): string => s.trimStart().split("\n", 1)[0].trim();

/** Text of an issue the hub files (title, description): control characters out and `mention://` broken, so it cannot route to an agent; a bare `@` stays (`@scope/package`, decorators), since only
 * the link form `[@Name](mention://…)` routes in Multica (D10 of docs/kittu-coordinator-design.md). */
export const issueText = (s: string): string => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/mention:\/\//gi, "mention:​//");

/** The labels of a say's sections (D8 of docs/kittu-coordinator-design.md). The Dev lead's instructions are not changed (no §7.2 text): the only label it knows as the person's answer is
 * `Reply from Linear (via Kittu):`, so every person's section (Linear, Slack) carries it, and a Slack reply names its real source on the line after. GitHub's and the timer's
 * sections have labels of their own, which the lead does not read as a person's answer: they can never approve a gate. */
const PERSON = "Reply from Linear (via Kittu):";
export const SAY_LABELS: Record<string, string> = {
  linear: PERSON,
  slack: `${PERSON}\n(sent from Slack)`,
  review: "Review on GitHub (via Kittu):",
  checks: "Checks failed on GitHub (via Kittu):",
  followup: "Follow-up timer (via Kittu):",
};
/** A say's comment at most (the round's text was cut to this before sections existed). */
export const SAY_MAX = 20_000;

/** The comment a `say` posts: one labelled section per source, each text neutralised and with any label-like `(via Kittu)` broken, so text from outside cannot open a section of its own. The merge
 * notice (source `merged`) is the hub's fixed words, posted as they are (neutralised, no label: it closes the lead's `pr-merged` gate, D4). A source with no label here is skipped. No sections (the
 * hub sends none since phase 2: the lone resume and its wake are gone): "". At most SAY_MAX characters. */
export function sayText(sections: Section[]): string {
  const quote = (t: string): string => neutralise(t).replace(/\(via kittu\)/gi, "(quoted)");
  const merged = sections.find((x) => x.source === "merged");
  if (merged) return neutralise(merged.text).slice(0, SAY_MAX);
  return sections.filter((x) => Object.hasOwn(SAY_LABELS, x.source)).map((x) => `${SAY_LABELS[x.source]}\n${quote(x.text)}`).join("\n\n").slice(0, SAY_MAX);
}

/** The gate a "Waiting for you: <words> on <KEY>" comment names (the four person gates of the dev workflow), "human-review" for the final review, else the fixed word "review". */
function gateOf(words: string): string {
  const w = words.toLowerCase().replace(/[-_\s]+/g, " ");
  if (/\bdesign sign ?off\b/.test(w)) return "design-signoff";
  if (/\bquick sign ?off\b/.test(w)) return "quick-signoff";
  if (/\bhotfix sign ?off\b/.test(w)) return "hotfix-signoff";
  if (/\bpr sign ?off\b/.test(w)) return "pr-signoff";
  if (/\bfinal review\b/.test(w)) return "human-review";
  return "review";
}

/** The pull request URL of the route's own repository in a comment (D14), case-insensitive, normalised to the route's spelling; at most one (the first). */
export function prUrlOf(content: string, repo: string): string | null {
  const esc = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?<![\\w/.-])https://github\\.com/${esc}/pull/([0-9]{1,9})(?![\\w])`, "i").exec(content);
  return m ? `https://github.com/${repo}/pull/${Number(m[1])}` : null;
}

/** D3, §4.2: the reports of one leader comment, by its first line only: a fixed set of words, never the comment's own say. null = the comment matches none (the caller keeps it for the status fallback).
 * A question's Done is its answer: its `**Done <KEY>:**` prefix goes (doneAnswer). */
export function multicaLine(content: string, repo: string, question = false): ReportBody[] | null {
  const first = firstLine(content);
  const text = clean(content.trim()).slice(0, 4000);
  if (/^\*\*Started\b/i.test(first)) return [{ kind: "state", line: "working started" }];
  if (/^\*\*Question on\b/i.test(first)) return [{ kind: "state", line: `waiting ${text}` }];
  const gate = /^\*\*Waiting for you:\s*(.*)$/i.exec(first);
  if (gate) {
    // a gate that names the route's PR (the dev workflow's "merge" gate) links it, so the hub watches it and sends the merge notice (D4)
    const url = prUrlOf(content, repo);
    return [...(url ? [{ kind: "pr" as const, url }] : []), { kind: "state", line: `review ${gateOf(gate[1])} ${text}` }];
  }
  if (/^\*\*Done\b/i.test(first)) {
    const url = prUrlOf(content, repo);
    const text = clean(content.trim()).slice(0, 20_000);
    return [...(url ? [{ kind: "pr" as const, url }] : []), { kind: "result", text: question ? doneAnswer(text) : text }, { kind: "state", line: "done" }];
  }
  if (/^\*\*Blocked on\b/i.test(first)) return [{ kind: "state", line: `blocked ${text}` }];
  return null;
}
