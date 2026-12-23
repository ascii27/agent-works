// Eva as the manager of the workers (ASC-92, ASC-95). When something happens that Michael would
// want to know about (an agent asks a question, needs a permission, stops and waits, has work ready
// to review, merged, or broke), Agent Works says so in Slack: one thread per ticket in
// #agent-works, @mentioning Eva so hermes wakes up. Her eva-agent-works skill (in the eva repo,
// hermes/skills/eva-agent-works/) decides whether to reach Michael, at the desk or in Slack.
// Michael's answers come back the same way: he, or Eva relaying what he told her, replies in the
// ticket's thread with a directive such as [[answer 2 #q1a2b]], and Agent Works hands it to the
// agent's session and confirms in the thread.
//
// The policy is pure and tested; the timers and the Slack calls live in `EvaNotifier` and
// `EvaInbox` with everything injected, like the wallboard's chore reactor.
//
// - **Settle, then tell once.** Events wait `settleSec` and go out as one message per ticket, so a
//   burst of activity is one hermes run, not five.
// - **Only what is still true.** A question Michael already answered at the desk, or an agent
//   that started working again, is dropped before anything is posted.
// - **Fire and forget.** Nothing in the harness waits on Slack; a failed post is logged, not
//   retried. The board still shows everything.
// - **Only Michael decides.** Directives are accepted from Michael's Slack user and from Eva's
//   (who only relays what he confirmed), and only for the prompt that is open now: each prompt
//   carries a ref, and an answer to an older one is refused. Permissions can be allowed once or
//   denied, never "always allowed". A call auto mode blocked (a deploy, say) is a permission prompt
//   too, answered by sending Michael's yes or no to the agent as a message (ASC-104).
// - **Shipping takes an explicit yes (ASC-104).** A ticket in review carries a ship ref tied to the
//   commit Michael was shown. `[[ship #s…]]` ships it, through the same call as the board's `s`;
//   no ref, an old ref (new commits since), or an agent still at work is refused. Eva relays it only
//   after Michael says yes to shipping that ticket. Free text about shipping is never typed in.
// - **Keep Eva in the picture (ASC-98).** Eva manages the agents, so she also hears when one starts,
//   reaches a milestone (deploy or shipping started, `harness note`/`harness progress`), or has been
//   busy a while without a word (a heartbeat every `progressMin`). These status posts mention her
//   but end "Status only", so she keeps track without bothering Michael. `[[status]]` in a thread
//   gets a snapshot at once and, if the agent is mid-work, asks it for a fresh update too.

import { createHash } from "node:crypto";
import type { SlackConfig } from "./config.ts";
import type { Ticket, TicketState } from "./store.ts";
import { REVIEW_ALERTS, reviewAllowsShip } from "./reviews.ts";
import { summarizeTool } from "./transcript.ts";
import { decodeSlackText, escapeSlackText, type SlackMessage } from "./slack.ts";

/** Set by the harness when an agent stops mid-ticket (lives here so eva.ts needn't import harness.ts). */
export const AGENT_STOPPED_ALERT = "Agent stopped — waiting for you";

export type EvaKind =
  | "question" // the agent asked a question (AskUserQuestion) and waits for the answer
  | "permission" // the agent waits for permission to use a tool
  | "waiting" // the agent stopped mid-ticket and is waiting for Michael
  | "attention" // any other alert (session down, ticket paused, blocking prompt…)
  | "review" // pushed (and deployed, if the repo deploys): Michael should verify
  | "ship_halted" // rebase conflict, CI failure or timeout while shipping
  | "merged"
  | "failed" // the session could not even start
  // Status only (ASC-98): Eva keeps track, Michael isn't needed.
  | "started" // the agent's session is up and working on the ticket
  | "deploy_started"
  | "review_failed" // the reviewers found problems; the agent is fixing them
  | "shipping" // queued to rebase, wait for CI and merge
  | "progress"; // the agent's own update (`harness note`/`progress`), or a heartbeat after a quiet spell

/** Kinds that only matter while the ticket's alert is still the one that raised them. */
const NEEDS_YOU: EvaKind[] = ["question", "permission", "waiting", "attention", "failed"];

/** Kinds that only keep Eva informed: nothing is needed from Michael. */
export const STATUS_ONLY: EvaKind[] = ["started", "deploy_started", "review_failed", "shipping", "progress"];

export interface EvaEvent {
  ticket: string;
  kind: EvaKind;
  /** One-line headline of what happened. */
  summary: string;
  /** Extra lines (question options, the command waiting for permission). */
  detail: string[];
  /** The ticket's alert when this was raised; the event is stale once it changes. */
  alert: string | null;
  at: number;
}

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};

/** The cut that clipEnds marks, so a reader can see text is missing. */
export const CUT_MARK = " […] ";

/**
 * Like clip, but keeps the start and the end: an agent's closing question or "done" is at the end,
 * so a head-only clip hides exactly what Eva decides on. Cuts at word boundaries where it can.
 */
export function clipEnds(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  if (one.length <= n) return one;
  const room = n - CUT_MARK.length;
  const headLen = Math.floor(room / 3);
  let head = one.slice(0, headLen);
  const hs = head.lastIndexOf(" ");
  if (hs > headLen * 0.7) head = head.slice(0, hs);
  let tail = one.slice(one.length - (room - headLen));
  const ts = tail.indexOf(" ");
  if (ts >= 0 && ts < tail.length * 0.3) tail = tail.slice(ts + 1);
  return head.trimEnd() + CUT_MARK + tail.trimStart();
}

/** How much of the agent's last message fits in a ticket message before the full text goes in its own replies. */
export const LAST_WORDS_MAX = 900;
/** One reply's worth of the full message; Slack truncates a message's text well above this. */
const REPLY_MAX = 3500;

/** Splits long text into pieces of at most max chars, preferring paragraph, then line, then word breaks. */
export function splitText(s: string, max: number): string[] {
  const out: string[] = [];
  let rest = s.trim();
  while (rest.length > max) {
    const win = rest.slice(0, max + 1);
    let at = -1;
    for (const sep of ["\n\n", "\n", " "]) {
      const i = win.lastIndexOf(sep);
      if (i > max / 2) {
        at = i;
        break;
      }
    }
    if (at < 0) at = max;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

function parseAskJson(ask: string | null): any {
  if (!ask) return null;
  try {
    return JSON.parse(ask);
  } catch {
    return null;
  }
}

/** What a change to a ticket means for Eva, or null if it means nothing. `findings` are the reviewers' issue titles. */
export function classify(before: Ticket | undefined, after: Ticket, at: number, findings: string[] = []): EvaEvent | null {
  const ev = (kind: EvaKind, summary: string, detail: string[] = []): EvaEvent => ({ ticket: after.identifier, kind, summary, detail, alert: after.alert, at });
  const moved = before?.state !== after.state;

  if (moved && after.state === "done") return ev("merged", `merged${after.pr_url ? ` (${after.pr_url})` : ""}`);
  if (moved && before?.state === "starting" && after.state === "working") return ev("started", `started working on "${clip(after.title, 200)}"`);
  if (moved && after.state === "deploying") return ev("deploy_started", "deploy started");
  if (moved && after.state === "merge_queued") return ev("shipping", "shipping started: rebase, CI, then squash-merge");
  if (moved && after.state === "verifying" && before?.state === "merging") {
    return ev("ship_halted", `shipping stopped: ${after.note ?? "unknown reason"}`);
  }
  // A deploy that failed lands in verifying too, with an alert: that is a failure to flag, not a review (ASC-109).
  // With reviewers, a ticket is ready only once they pass, which can come after it reached verifying (ASC-117).
  const arrived = moved && ["publishing", "waiting_deploy", "deploying"].includes(before?.state ?? "");
  const passed = !moved && !!before && !reviewAllowsShip(before);
  if (after.state === "verifying" && !after.alert && reviewAllowsShip(after) && (arrived || passed)) {
    const where = [after.deploy_url && `deployed at ${after.deploy_url}`, after.pr_url && `PR ${after.pr_url}`].filter(Boolean).join(", ");
    // The deploy stage's outcome goes in the review post (ASC-107): what landed and how it was checked, or why nothing was deployed.
    return ev("review", `ready for Michael to verify${where ? ` — ${where}` : ""}`, [
      ...(after.deploy_result ? [`Deploy: ${clip(after.deploy_result, 500)}`] : []),
      ...(after.review === "pass" ? ["Reviewers: security pass, quality pass"] : after.review === "overridden" ? ["Reviewers: overridden by Michael"] : []),
    ]);
  }
  if (after.review === "fail" && before?.review !== "fail" && !["merge_queued", "merging"].includes(after.state) && !after.alert) {
    return ev("review_failed", "failed review; its agent is told what to fix", [...new Set(findings)].slice(0, 10).map((f) => `- ${clip(f, 200)}`));
  }

  if (!after.alert || after.alert === before?.alert) return null;
  if (after.state === "failed") return ev("failed", after.alert);
  const ask = parseAskJson(after.ask);
  if (ask?.kind === "question" && Array.isArray(ask.questions)) {
    const detail: string[] = [];
    for (const q of ask.questions) {
      detail.push(`Q: ${clip(String(q.question ?? ""), 400)}${q.multiSelect ? " (pick several)" : ""}`);
      (q.options ?? []).forEach((o: any, i: number) => detail.push(`   ${i + 1}. ${clip(String(o.label ?? ""), 80)}${o.description ? ` — ${clip(String(o.description), 160)}` : ""}`));
    }
    return ev("question", "has a question and is blocked until it's answered", detail);
  }
  if (ask?.kind === "permission") {
    const { summary, code } = summarizeTool(String(ask.tool), ask.input, after.worktree);
    const what = `${summary}${code ? `: ${clip(code, 200)}` : ""}`;
    if (ask.blocked) {
      const why = ask.reason ? [`Auto mode's reason: ${clip(String(ask.reason), 300)}`] : [];
      return ev("permission", `was blocked by auto mode from using ${ask.tool} and needs Michael's OK to go ahead`, [what, ...why]);
    }
    return ev("permission", `needs permission to use ${ask.tool} and is blocked until someone approves`, [what]);
  }
  if (after.alert === AGENT_STOPPED_ALERT) return ev("waiting", "stopped and is waiting for Michael");
  return ev("attention", after.alert, REVIEW_ALERTS.includes(after.alert) ? ["Michael can run the reviewers again, or ship anyway with a reason, on the board."] : []);
}

/** An event is worth telling only while it is still true. */
export function stillTrue(e: EvaEvent, now: Ticket | undefined): boolean {
  if (!now) return false;
  if (NEEDS_YOU.includes(e.kind)) return now.alert === e.alert;
  // A milestone that's already behind it (deployed, merged) is covered by the newer event.
  if (e.kind === "deploy_started") return now.state === "deploying";
  if (e.kind === "shipping") return now.state === "merge_queued" || now.state === "merging";
  if (e.kind === "review") return now.state === "verifying" && reviewAllowsShip(now);
  if (e.kind === "review_failed") return now.review === "fail";
  return true;
}

/**
 * Newer events replace older ones of the same ticket and kind, and an alert replaces older alerts.
 * Progress updates all go out (each says something different), but at most the last few.
 */
export function addEvent(pending: EvaEvent[], e: EvaEvent): EvaEvent[] {
  if (e.kind === "progress") {
    const mine = pending.filter((p) => p.ticket === e.ticket && p.kind === "progress");
    const drop = new Set(mine.slice(0, Math.max(0, mine.length - 2)));
    return [...pending.filter((p) => !drop.has(p)), e];
  }
  const alertLike = NEEDS_YOU.includes(e.kind);
  return [...pending.filter((p) => p.ticket !== e.ticket || (p.kind !== e.kind && !(alertLike && NEEDS_YOU.includes(p.kind)))), e];
}

/** A progress event: the agent's own words, or Agent Works' heartbeat. */
export function progressEvent(t: Ticket, summary: string, detail: string[], at: number): EvaEvent {
  return { ticket: t.identifier, kind: "progress", summary, detail, alert: t.alert, at };
}

/** States in which a busy agent is doing work worth a heartbeat. */
const HEARTBEAT_STATES: TicketState[] = ["working", "verifying", "deploying"];

/**
 * Whether Eva should get a heartbeat for this ticket now: its agent is mid-turn with nothing
 * needing Michael, and nothing about it was posted for `everyMin` minutes.
 */
export function heartbeatDue(t: Ticket, now: number, everyMin: number): boolean {
  if (everyMin <= 0 || !t.busy || t.alert || t.ask || !HEARTBEAT_STATES.includes(t.state)) return false;
  return now - (t.slack_posted_at ?? t.created_at) >= everyMin * 60_000;
}

// ---- where an agent is, in words -------------------------------------------

/**
 * One phrase for where a ticket is. It starts with one of: started, working, waiting on Michael,
 * needs attention, in review, shipping, shipped, stopped; the eva-agent-works skill groups on that.
 */
export function phase(t: Ticket): string {
  if (t.state === "done") return "shipped";
  if (t.state === "abandoned") return "stopped — abandoned";
  if (t.state === "failed") return `stopped — ${t.alert ?? "failed to start"}`;
  if (t.state === "paused") return `stopped — ${t.alert ?? "paused"}`;
  const ask = parseAskJson(t.ask);
  if (ask?.kind === "question") return "waiting on Michael — has a question";
  if (ask?.kind === "permission") return `waiting on Michael — needs permission to use ${ask.tool}`;
  if (t.alert === AGENT_STOPPED_ALERT) return "waiting on Michael — stopped and waiting";
  if (t.alert) return `needs attention — ${t.alert}`;
  switch (t.state) {
    case "starting":
      return "started — the session is starting";
    case "working":
      return t.busy ? "working" : "working — between turns";
    case "publishing":
      return "working — opening the PR";
    case "waiting_deploy":
      return "working — waiting for the deploy slot";
    case "deploying":
      return "working — deploying";
    case "verifying":
      if (t.review === "running") return "in review — reviewers are checking the change";
      if (t.review === "fail") return "in review — the agent is fixing what the reviewers found";
      return t.busy ? "in review — working on feedback" : "in review — waiting for Michael to verify";
    case "merge_queued":
    case "merging":
      return "shipping";
  }
  return t.state;
}

/** Agent Works' answer to [[status]]: what it knows about the ticket right now. */
export function statusSnapshot(t: Ticket, lastWords: string | null, asked: boolean): string {
  const lines = [`${t.identifier} is ${phase(t)}${t.note ? ` (${clip(t.note, 160)})` : ""}.`];
  const links = [t.pr_url && `PR ${t.pr_url}`, t.deploy_url && `deployed at ${t.deploy_url}`].filter(Boolean);
  if (links.length) lines.push(links.join(" · "));
  if (lastWords) lines.push(`Agent's latest message: "${clipEnds(lastWords, 600)}"`);
  if (asked) lines.push("Asked the agent for a fresh update; it will post here.");
  const ship = shipRef(t);
  if (ship) lines.push(shipLine(ship));
  return lines.join("\n");
}

// ---- shipping ----------------------------------------------------------------

/**
 * The ref that ships a ticket in review: it changes with every pushed commit, so Michael's yes
 * covers exactly the version he was shown. Null while there is nothing to ship (not in review, or
 * the agent is still working on feedback, or the reviewers haven't passed it).
 */
export function shipRef(t: Ticket): string | null {
  if (t.state !== "verifying" || t.busy || t.ask || !reviewAllowsShip(t)) return null;
  return "s" + createHash("sha256").update(`${t.identifier}:${t.last_pushed_sha ?? ""}`).digest("hex").slice(0, 5);
}

const shipLine = (ref: string) =>
  `To ship (rebase, CI, squash-merge), only after Michael explicitly says yes to shipping it, reply in this thread: \`[[ship #${ref}]]\`.`;

/** What Eva's [[status]] sends to a busy agent's session. */
export const STATUS_REQUEST =
  'Status check from Eva, who keeps track of the agents: in one or two sentences, what are you doing now and what\'s next? Reply with `harness progress "…"` (not here in the chat), then carry on with your work.';


// ---- prompts and their refs ------------------------------------------------

/**
 * A short id for the open prompt (q… for a question, p… for a permission). Eva quotes it back
 * in her directive, so an answer meant for one prompt can never land on the next one.
 */
export function askRef(ask: string | null): string | null {
  const a = parseAskJson(ask);
  if (!a || (a.kind !== "question" && a.kind !== "permission")) return null;
  return (a.kind === "question" ? "q" : "p") + createHash("sha256").update(ask!).digest("hex").slice(0, 5);
}

// ---- what goes to Slack ----------------------------------------------------

/** The message that opens a ticket's thread. */
export function threadParent(t: Ticket): string {
  return `*${t.identifier}* · ${escapeSlackText(t.title)} (${escapeSlackText(t.project)}) · <${t.url}|Linear>`;
}

/** Kinds Eva is woken for. A merge is FYI: it goes in the thread without a mention. */
const WAKES_EVA: EvaKind[] = ["question", "permission", "waiting", "attention", "failed", "review", "ship_halted", ...STATUS_ONLY];

export interface TicketMessageInput {
  ticket: Ticket;
  /** This ticket's still-true events, oldest first. */
  events: EvaEvent[];
  /** The agent's last message to the user, if known. */
  lastWords: string | null;
  /** Eva's Slack user id, mentioned to wake her; null = no mention. */
  eva: string | null;
}

/**
 * One Slack message for one ticket: what happened, in plain words, and the exact directive that
 * answers it. The eva-agent-works skill knows this format; change both together.
 */
export function ticketMessage({ ticket: t, events: all, lastWords, eva }: TicketMessageInput): string {
  // What needs Michael leads (its first line is what the skill reads); status follows.
  const events = [...all.filter((e) => !STATUS_ONLY.includes(e.kind)), ...all.filter((e) => STATUS_ONLY.includes(e.kind))];
  const wake = eva && events.some((e) => WAKES_EVA.includes(e.kind));
  const lines: string[] = [];
  const ref = askRef(t.ask);
  for (const e of events) {
    lines.push(`${lines.length ? "" : wake ? `<@${eva}> ` : ""}*${t.identifier}* ${escapeSlackText(e.summary)}`);
    for (const d of e.detail) lines.push(escapeSlackText(d));
  }
  const kinds = new Set(events.map((e) => e.kind));
  if (showsLastWords(events, lastWords)) {
    const shown = clipEnds(lastWords!, LAST_WORDS_MAX);
    lines.push(`Agent's last message: "${escapeSlackText(shown)}"`);
    if (shown.includes(CUT_MARK)) lines.push("(Long message: the middle is cut above, marked […]. The full message is in the reply just before this one.)");
  }
  if (kinds.has("question") && ref?.startsWith("q")) {
    lines.push(`To answer, reply in this thread: \`[[answer N #${ref}]]\` to pick option N, or \`[[answer #${ref}: your words]]\`. One per question, in order.`);
    if (parseAskJson(t.ask)?.questions?.some((q: any) => q.multiSelect)) {
      lines.push(`A question marked "(pick several)" takes several options: \`[[answer 1,3 #${ref}]]\`.`);
    }
  } else if (kinds.has("permission") && ref?.startsWith("p")) {
    lines.push(`To answer, reply in this thread: \`[[allow #${ref}]]\` (this once only), or \`[[deny #${ref}: what to do instead]]\`.`);
  } else if (wake && events.every((e) => STATUS_ONLY.includes(e.kind))) {
    lines.push(`Status only: nothing needed from Michael. Now: ${phase(t)}.`);
  } else if (wake) {
    lines.push("To send the agent a message, reply in this thread: `[[tell: your words]]`.");
    const ship = shipRef(t);
    if (ship) lines.push(shipLine(ship));
  }
  return lines.join("\n");
}

function showsLastWords(events: EvaEvent[], lastWords: string | null): boolean {
  return !!lastWords && events.some((e) => e.kind === "waiting" || e.kind === "review" || e.kind === "attention");
}

/**
 * The agent's whole last message, as thread replies posted just before the ticket message, when
 * that message would show it cut. Empty when it fits. Not a ticket event: no mention, no directive.
 */
export function fullLastWords({ ticket: t, events, lastWords }: TicketMessageInput): string[] {
  if (!showsLastWords(events, lastWords) || !clipEnds(lastWords!, LAST_WORDS_MAX).includes(CUT_MARK)) return [];
  const parts = splitText(lastWords!, REPLY_MAX);
  return parts.map((p, i) => `Full last message from the ${t.identifier} agent${parts.length > 1 ? ` (${i + 1}/${parts.length})` : ""}:\n${escapeSlackText(p)}`);
}

// ---- what comes back from Slack --------------------------------------------

export type Directive =
  | { kind: "answer"; option?: number; options?: number[]; text?: string; ref?: string }
  | { kind: "allow"; ref?: string }
  | { kind: "deny"; text?: string; ref?: string }
  | { kind: "tell"; text: string }
  | { kind: "status" }
  | { kind: "ship"; ref?: string }
  | { kind: "malformed"; token: string };

/**
 * The directives in a message, in order. Anything else in the message, and any other [[token]]
 * (the desk's, say), is conversation and ignored.
 *
 *   [[answer 2 #q1a2b3]]          pick option 2 of the next unanswered question
 *   [[answer 1,3 #q1a2b3]]        pick options 1 and 3 (a question that takes several)
 *   [[answer #q1a2b3: blue]]      answer it in words
 *   [[allow #p1a2b3]]             approve the permission prompt once
 *   [[deny #p1a2b3: use pnpm]]    refuse it, optionally saying what to do instead
 *   [[tell: retry the CI fix]]    send the agent a message
 *   [[status]]                    where is it? (Agent Works answers, and asks a busy agent too)
 *   [[ship #s1a2b3]]              ship the ticket in review, on Michael's explicit yes
 */
export function parseDirectives(text: string): Directive[] {
  const out: Directive[] = [];
  for (const m of text.matchAll(/\[\[\s*(answer|allow|deny|tell|status|ship)\b([\s\S]*?)\]\]/gi)) {
    const kind = m[1].toLowerCase();
    const rest = m[2].trim();
    const a = rest.match(/^(\d+(?:\s*,\s*\d+)*)?\s*(?:#([a-z0-9]+))?\s*(?::\s*([\s\S]*))?$/i);
    // Each option once, in order: [[answer 3,1,3]] picks 1 and 3.
    const picks = a?.[1] ? [...new Set(a[1].split(",").map((n) => Number(n.trim())))].sort((x, y) => x - y) : [];
    const several = picks.length > 1;
    const option = picks.length === 1 ? picks[0] : undefined;
    const ref = a?.[2]?.toLowerCase();
    const words = a?.[3]?.trim() || undefined;
    const bad = () => out.push({ kind: "malformed", token: m[0] });
    if (kind === "ship") {
      if (picks.length || words !== undefined || !a) bad();
      else out.push({ kind: "ship", ref });
    }
    else if (kind === "status") {
      if (rest) bad();
      else out.push({ kind: "status" });
    }
    else if (kind === "tell") {
      const said = rest.replace(/^:\s*/, "").trim();
      if (rest.startsWith(":") && said) out.push({ kind: "tell", text: said });
      else bad();
    } else if (!a) bad();
    else if (kind === "answer") {
      if (!picks.length === (words === undefined)) bad();
      else if (several) out.push({ kind: "answer", options: picks, text: undefined, ref });
      else out.push({ kind: "answer", option, text: words, ref });
    } else if (kind === "allow") {
      if (picks.length || words !== undefined) bad();
      else out.push({ kind: "allow", ref });
    } else {
      if (picks.length) bad();
      else out.push({ kind: "deny", text: words, ref });
    }
  }
  return out;
}

/** "ship it", "harness ship" … — never sent to an agent from Slack; shipping is [[ship #ref]]. */
const SHIP_WORDS = /\bship\b|\bharness\s+ship\b|\bsquash-?merge\b/i;

/** The permission-dialog option that allows this one call and nothing more. */
export function allowOnceOption(choices: { n: number; label: string }[]): number | null {
  const c = choices.find((x) => /^yes\b/i.test(x.label) && !/always|don.?t ask|again|all\b|session/i.test(x.label));
  return c?.n ?? null;
}

export function denyOption(choices: { n: number; label: string }[]): number | null {
  return choices.find((x) => /^no\b/i.test(x.label))?.n ?? null;
}

// ---- the effectful shell ---------------------------------------------------

export interface EvaDeps {
  /** Titles of what the reviewers found on the ticket's current commit. */
  findings?: (t: Ticket) => string[];
  cfg: () => SlackConfig;
  botToken: () => string | undefined;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (t: unknown) => void;
  ticket: (id: string) => Ticket | undefined;
  /** Every ticket, finished ones included (a thread outlives its agent). */
  tickets: () => Ticket[];
  /** Saves Slack bookkeeping on the ticket without counting as news. */
  save: (id: string, patch: Partial<Ticket>) => void;
  lastWords: (t: Ticket) => string | null;
  /** chat.postMessage in the configured channel; resolves with the message ts. */
  post: (text: string, threadTs: string | null) => Promise<string>;
  log: (ticket: string | null, kind: string, detail: string) => void;
}

/** Posting needs a channel and the bot token. */
export function slackEnabled(cfg: SlackConfig, botToken: string | undefined): boolean {
  return cfg.enabled && !!cfg.channel && !!botToken;
}

/** The ticket's thread, opened on first use. */
async function threadFor(d: EvaDeps, t: Ticket): Promise<string> {
  if (t.slack_ts) return t.slack_ts;
  const ts = await d.post(threadParent(t), null);
  d.save(t.identifier, { slack_ts: ts });
  return ts;
}

export class EvaNotifier {
  private pending: EvaEvent[] = [];
  private timer: unknown = null;
  private inFlight: Promise<void> | null = null;

  constructor(private d: EvaDeps) {}

  /** Every ticket update, before and after. Cheap when Slack is off or nothing interesting changed. */
  onChange(before: Ticket | undefined, after: Ticket): void {
    if (!slackEnabled(this.d.cfg(), this.d.botToken())) return;
    const e = classify(before, after, this.d.now(), after.review === "fail" ? this.d.findings?.(after) : []);
    if (e) this.pending = addEvent(this.pending, e);
    // Also when nothing new happened: an agent that just stopped releases its held review post.
    this.arm();
  }

  /**
   * A review post waits until the agent has stopped (ASC-109): it goes into review from inside a
   * `harness deployed`/`ready` call, and the post must carry the agent's review message and the ship ref,
   * which only exist once it's done talking.
   */
  private held(e: EvaEvent): boolean {
    return e.kind === "review" && !!this.d.ticket(e.ticket)?.busy;
  }

  /** An update from the agent itself (`harness note`, `harness progress`). False if Slack is off. */
  progress(id: string, text: string): boolean {
    const t = this.d.ticket(id);
    if (!t || !text.trim() || !slackEnabled(this.d.cfg(), this.d.botToken())) return false;
    this.pending = addEvent(this.pending, progressEvent(t, `progress: ${clip(text, 600)}`, [], this.d.now()));
    this.arm();
    return true;
  }

  /** Called every few seconds: a heartbeat for each agent that has been busy and quiet too long. */
  heartbeats(): void {
    const cfg = this.d.cfg();
    if (!slackEnabled(cfg, this.d.botToken())) return;
    const now = this.d.now();
    for (const t of this.d.tickets()) {
      if (!heartbeatDue(t, now, cfg.progressMin) || this.pending.some((e) => e.ticket === t.identifier)) continue;
      const words = safe(() => this.d.lastWords(t));
      const mins = Math.round((now - (t.slack_posted_at ?? t.created_at)) / 60_000);
      const detail = [t.note ? `Doing: ${clip(t.note, 160)}` : "", words ? `Agent's latest message: "${clipEnds(words, 600)}"` : ""].filter(Boolean);
      this.pending = addEvent(this.pending, progressEvent(t, `still working (no update for ${mins} min)`, detail, now));
      // Counts as posted now, so a slow Slack can't queue a second heartbeat.
      this.d.save(t.identifier, { slack_posted_at: now });
    }
    this.arm();
  }

  private arm(): void {
    if (this.timer !== null || this.inFlight || this.pending.every((e) => this.held(e))) return;
    this.timer = this.d.setTimer(() => {
      this.timer = null;
      void this.flush();
    }, Math.max(0, this.d.cfg().settleSec * 1000));
  }

  /** Post what is pending now, one message per ticket. Resolves when Slack has answered (or failed). */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      this.d.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.inFlight) return this.inFlight;
    const held = this.pending.filter((e) => this.held(e));
    const due = this.pending.filter((e) => !held.includes(e));
    const events = due.filter((e) => stillTrue(e, this.d.ticket(e.ticket)));
    const dropped = due.length - events.length;
    this.pending = held;
    if (dropped) this.d.log(null, "eva-skipped", `${dropped} event(s) no longer true`);
    if (!events.length || !slackEnabled(this.d.cfg(), this.d.botToken())) return;

    this.inFlight = (async () => {
      for (const id of [...new Set(events.map((e) => e.ticket))]) {
        const mine = events.filter((e) => e.ticket === id);
        const t = this.d.ticket(id);
        if (!t) continue;
        try {
          const thread = await threadFor(this.d, t);
          const input = { ticket: t, events: mine, lastWords: safe(() => this.d.lastWords(t)), eva: this.d.cfg().eva };
          // The full text goes first, so it is already in the thread when the mention wakes Eva.
          for (const part of fullLastWords(input)) await this.d.post(part, thread);
          await this.d.post(ticketMessage(input), thread);
          this.d.save(id, { slack_posted_at: this.d.now() });
          // The prompt Michael has now been shown; a directive without a ref may only answer this one.
          if (mine.some((e) => e.kind === "question" || e.kind === "permission")) this.d.save(id, { slack_ask_ref: askRef(t.ask) });
          this.d.log(id, "eva-sent", mine.map((e) => e.kind).join(", "));
        } catch (e) {
          this.d.log(id, "eva-error", (e as Error).message);
        }
      }
    })().finally(() => {
      this.inFlight = null;
      this.arm();
    });
    return this.inFlight;
  }
}

/** What the inbox may do to an agent: the same calls the board's cards make. */
export interface AgentControls {
  answerQuestion: (id: string, answers: { option?: number; options?: number[]; text?: string }[]) => Promise<{ ok: boolean; message: string }>;
  answerPermission: (id: string, option: number, message?: string) => Promise<{ ok: boolean; message: string }>;
  permissionChoices: (id: string) => Promise<{ n: number; label: string }[]>;
  /** Queue the ticket to ship (rebase, CI, squash-merge): the board's `s`. */
  ship: (id: string) => Promise<{ ok: boolean; message: string }>;
  sendMessage: (id: string, text: string) => Promise<{ ok: boolean; message: string }>;
  /** Whether the agent's session is live in the runner (so a status request can reach it). */
  live: (id: string) => Promise<boolean>;
}

/**
 * Replies in the tickets' threads. A directive acts only if it comes from Michael or Eva, in a
 * ticket's thread, for the prompt open now. Every directive gets a one-line reply in the
 * thread saying what happened, so the record in Slack is complete.
 */
export class EvaInbox {
  constructor(
    private d: EvaDeps,
    private agent: AgentControls,
  ) {}

  async handle(m: SlackMessage): Promise<void> {
    const cfg = this.d.cfg();
    if (!slackEnabled(cfg, this.d.botToken()) || m.channel !== cfg.channel) return;
    if (!m.thread_ts || m.thread_ts === m.ts) return;
    // Edits, deletes, joins: never act on them. A bot's post can come as "bot_message".
    if (m.subtype && m.subtype !== "thread_broadcast" && m.subtype !== "bot_message") return;
    const t = this.d.tickets().find((x) => x.slack_ts === m.thread_ts);
    if (!t) return;
    const directives = parseDirectives(decodeSlackText(m.text));
    if (!directives.length) return;
    const who = m.user && m.user === cfg.michael ? "Michael" : m.user && m.user === cfg.eva ? "Eva" : null;
    if (!who) {
      // Including our own posts, which quote directives as examples.
      this.d.log(t.identifier, "eva-ignored", `directive from ${m.user ?? "unknown sender"}, who is neither Michael nor Eva`);
      return;
    }
    const replies: { ok: boolean; text: string }[] = [];
    try {
      replies.push(...(await this.act(t, who, directives)));
    } catch (e) {
      replies.push({ ok: false, text: (e as Error).message });
    }
    for (const r of replies) this.d.log(t.identifier, r.ok ? "eva-did" : "eva-refused", `${who}: ${r.text}`);
    const failed = replies.some((r) => !r.ok);
    const text = replies.map((r) => `${r.ok ? "✓" : "✗"} ${escapeSlackText(r.text)}`).join("\n");
    // Eva is woken only when something she relayed didn't work, so she can tell Michael.
    const prefix = failed && who === "Eva" && cfg.eva ? `<@${cfg.eva}> ` : "";
    try {
      await this.d.post(prefix + text, m.thread_ts);
    } catch (e) {
      this.d.log(t.identifier, "eva-error", `confirming: ${(e as Error).message}`);
    }
  }

  private async act(t: Ticket, who: string, directives: Directive[]): Promise<{ ok: boolean; text: string }[]> {
    const out: { ok: boolean; text: string }[] = [];
    const answers = directives.filter((x) => x.kind === "answer");
    const perms = directives.filter((x) => x.kind === "allow" || x.kind === "deny");
    for (const x of directives) {
      if (x.kind === "malformed") out.push({ ok: false, text: `Couldn't read ${x.token}. See the reply formats in the agent's message.` });
      if (x.kind === "status") out.push(await this.status(t, who));
    }
    const ships = directives.filter((x) => x.kind === "ship");
    if (ships.length) {
      if (ships.length > 1 || directives.some((x) => x.kind === "answer" || x.kind === "allow" || x.kind === "deny" || x.kind === "tell")) {
        out.push({ ok: false, text: "Shipping goes in a reply of its own: just `[[ship #ref]]`. Nothing was done." });
        return out;
      }
      out.push(await this.ship(t, who, ships[0] as Extract<Directive, { kind: "ship" }>));
      return out;
    }
    if (answers.length && perms.length) {
      out.push({ ok: false, text: "A reply can answer a question or a permission prompt, not both." });
      return out;
    }
    if (answers.length) out.push(await this.answer(t, who, answers as Extract<Directive, { kind: "answer" }>[]));
    if (perms.length) out.push(await this.permission(t, who, perms[0] as Extract<Directive, { kind: "allow" | "deny" }>));
    for (const x of directives) {
      if (x.kind !== "tell") continue;
      if (SHIP_WORDS.test(x.text)) {
        const ref = shipRef(t);
        out.push({ ok: false, text: `Not sent: shipping isn't typed into the agent. Once Michael says yes, ship with ${ref ? `\`[[ship #${ref}]]\`` : "`[[ship #ref]]` when the ticket is in review"}.` });
        continue;
      }
      const r = await this.agent.sendMessage(t.identifier, `[slack · ${who === "Eva" ? "Eva, for Michael" : "Michael"}] ${x.text}`);
      out.push({ ok: r.ok, text: r.ok ? `Sent to ${t.identifier}: "${clip(x.text, 200)}"` : r.message });
    }
    return out;
  }

  /**
   * [[status]]: a snapshot of what Agent Works knows, at once. An agent busy with nothing open for
   * Michael is also asked for a fresh update, which comes back as a progress post. An agent that is
   * idle or waiting on a prompt is left alone: typing into it would start a turn or answer the prompt.
   */
  private async status(t: Ticket, who: string): Promise<{ ok: boolean; text: string }> {
    let asked = false;
    if (t.busy && !t.alert && !t.ask && HEARTBEAT_STATES.includes(t.state) && (await this.agent.live(t.identifier).catch(() => false))) {
      const r = await this.agent.sendMessage(t.identifier, `[slack · ${who}] ${STATUS_REQUEST}`).catch(() => ({ ok: false }));
      asked = r.ok;
    }
    return { ok: true, text: statusSnapshot(this.d.ticket(t.identifier) ?? t, safe(() => this.d.lastWords(t)), asked) };
  }

  /** [[ship #ref]]: only with the ref of what is in review now, so an old yes can't ship newer commits. */
  private async ship(t: Ticket, who: string, x: Extract<Directive, { kind: "ship" }>): Promise<{ ok: boolean; text: string }> {
    const now = shipRef(t);
    if (!now) {
      const why =
        t.state !== "verifying" ? `it is ${phase(t)}`
        : t.review === "running" ? "the reviewers are still checking it"
        : t.review === "fail" ? "the reviewers found problems in it"
        : t.review === "error" ? "the reviewers couldn't check it"
        : "its agent is still working";
      return { ok: false, text: `${t.identifier} can't ship now: ${why}. Nothing was done.` };
    }
    if (!x.ref) return { ok: false, text: `Shipping needs the ref, so it is always explicit: \`[[ship #${now}]]\`, after Michael says yes. Nothing was done.` };
    if (x.ref !== now) {
      return { ok: false, text: `That ship ref is for an earlier version; ${t.identifier} has new commits since. Check with Michael again; this version ships with \`[[ship #${now}]]\`. Nothing was done.` };
    }
    const r = await this.agent.ship(t.identifier);
    if (!r.ok) return { ok: false, text: r.message };
    return { ok: true, text: `Shipping ${t.identifier} for ${who}: rebase, CI, then squash-merge. Progress follows in this thread.` };
  }

  /** Null if the ref (or, without one, the prompt last posted) matches the prompt open now. */
  private stale(t: Ticket, ref: string | undefined): string | null {
    const now = askRef(t.ask);
    if (!now) return `${t.identifier} isn't waiting on a prompt any more (answered elsewhere?). Nothing was sent.`;
    if (ref ? ref !== now : t.slack_ask_ref !== now) {
      return `That answer is for an earlier prompt; ${t.identifier} is now showing #${now}${t.slack_ask_ref === now ? " (see above)" : " (not posted yet)"}. Nothing was sent.`;
    }
    return null;
  }

  private async answer(t: Ticket, who: string, answers: Extract<Directive, { kind: "answer" }>[]): Promise<{ ok: boolean; text: string }> {
    const ask = parseAskJson(t.ask);
    if (ask?.kind !== "question") return { ok: false, text: `${t.identifier} isn't asking a question right now. Nothing was sent.` };
    const stale = this.stale(t, answers.find((a) => a.ref)?.ref);
    if (stale) return { ok: false, text: stale };
    const qs: any[] = ask.questions ?? [];
    if (answers.length !== qs.length) return { ok: false, text: `${t.identifier} asked ${qs.length} question(s) and the reply answers ${answers.length}. Nothing was sent.` };
    for (const [i, a] of answers.entries()) {
      if (a.options && !qs[i].multiSelect) return { ok: false, text: `Question ${i + 1} takes one answer, not several. Nothing was sent.` };
      const bad = (a.options ?? (a.option !== undefined ? [a.option] : [])).find((n) => n < 1 || n > (qs[i].options ?? []).length);
      if (bad !== undefined) return { ok: false, text: `Question ${i + 1} has no option ${bad}. Nothing was sent.` };
    }
    const r = await this.agent.answerQuestion(t.identifier, answers.map((a) => (a.text ? { text: a.text } : a.options ? { options: a.options } : { option: a.option })));
    if (!r.ok) return { ok: false, text: r.message };
    const label = (i: number, n: number) => `${n}. ${qs[i].options[n - 1].label}`;
    const said = answers
      .map((a, i) => (a.text ? `"${clip(a.text, 120)}"` : (a.options ?? [a.option!]).map((n) => label(i, n)).join(", ")))
      .join("; ");
    return { ok: true, text: `Answered ${t.identifier} for ${who}: ${said}` };
  }

  private async permission(t: Ticket, who: string, x: Extract<Directive, { kind: "allow" | "deny" }>): Promise<{ ok: boolean; text: string }> {
    const ask = parseAskJson(t.ask);
    if (ask?.kind !== "permission") return { ok: false, text: `${t.identifier} isn't waiting on a permission prompt right now. Nothing was sent.` };
    const stale = this.stale(t, x.ref);
    if (stale) return { ok: false, text: stale };
    const choices = await this.agent.permissionChoices(t.identifier);
    const n = x.kind === "allow" ? allowOnceOption(choices) : denyOption(choices);
    if (n === null) return { ok: false, text: `The permission prompt on ${t.identifier} has no "${x.kind === "allow" ? "Yes (once)" : "No"}" option to pick. Answer it at the desk.` };
    const r = await this.agent.answerPermission(t.identifier, n, x.kind === "deny" ? x.text : undefined);
    if (!r.ok) return { ok: false, text: r.message };
    return { ok: true, text: `${x.kind === "allow" ? "Allowed once" : "Denied"} ${ask.tool} on ${t.identifier} for ${who}${x.kind === "deny" && x.text ? `, saying: "${clip(x.text, 160)}"` : ""}` };
  }
}

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}
