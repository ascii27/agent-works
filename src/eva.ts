// Eva as the manager of the workers (ASC-92). When something happens that Michael would want to
// know about (an agent asks a question, needs a permission, stops and waits, has work ready to
// review, merged, or broke), Agent Works tells Eva's back half — hermes — and hermes decides
// whether to reach Michael, at the desk or over Slack, using its eva-agent-works skill
// (in the eva repo: hermes/skills/eva-agent-works/).
//
// The policy is pure and tested; the timers and the HTTP live in `EvaNotifier` with everything
// injected, like the wallboard's chore reactor.
//
// - **Settle, then tell once.** Events wait `settleSec` and go out as one digest, so a burst of
//   activity is one hermes run, not five.
// - **Only what is still true.** A question Michael already answered at the desk, or an agent
//   that started working again, is dropped before the digest goes out.
// - **Fire and forget.** A hermes run takes seconds to minutes and can fail. Nothing in the
//   harness waits for it, and a failed digest is logged, not retried: the board still shows it.
// - **Notify only.** Eva cannot act on the agents from here; she reaches Michael, and he answers
//   at the desk or on the board.

import type { EvaConfig } from "./config.ts";
import type { Ticket } from "./store.ts";
import { summarizeTool } from "./transcript.ts";

/** Set by the harness when an agent stops mid-ticket (lives here so eva.ts needn't import harness.ts). */
export const AGENT_STOPPED_ALERT = "Agent stopped — waiting for you";

/** How long a hermes run may take before Agent Works stops waiting for it. */
export const SEND_TIMEOUT_MS = 5 * 60_000;

export type EvaKind =
  | "question" // AskUserQuestion is on screen
  | "permission" // a permission prompt is on screen
  | "waiting" // the agent stopped mid-ticket and is waiting for Michael
  | "attention" // any other alert (session down, ticket paused, blocking prompt…)
  | "review" // pushed (and deployed, if the repo deploys): Michael should verify
  | "ship_halted" // rebase conflict, CI failure or timeout while shipping
  | "merged"
  | "failed"; // the session could not even start

/** Kinds that only matter while the ticket's alert is still the one that raised them. */
const NEEDS_YOU: EvaKind[] = ["question", "permission", "waiting", "attention", "failed"];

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

function parseAskJson(ask: string | null): any {
  if (!ask) return null;
  try {
    return JSON.parse(ask);
  } catch {
    return null;
  }
}

/** What a change to a ticket means for Eva, or null if it means nothing. */
export function classify(before: Ticket | undefined, after: Ticket, at: number): EvaEvent | null {
  const ev = (kind: EvaKind, summary: string, detail: string[] = []): EvaEvent => ({ ticket: after.identifier, kind, summary, detail, alert: after.alert, at });
  const moved = before?.state !== after.state;

  if (moved && after.state === "done") return ev("merged", `merged${after.pr_url ? ` (${after.pr_url})` : ""}`);
  if (moved && after.state === "verifying" && before?.state === "merging") {
    return ev("ship_halted", `shipping stopped: ${after.note ?? "unknown reason"}`);
  }
  if (moved && after.state === "verifying" && ["publishing", "waiting_deploy", "deploying"].includes(before?.state ?? "")) {
    const where = [after.deploy_url && `deployed at ${after.deploy_url}`, after.pr_url && `PR ${after.pr_url}`].filter(Boolean).join(", ");
    return ev("review", `ready for Michael to verify${where ? ` — ${where}` : ""}`);
  }

  if (!after.alert || after.alert === before?.alert) return null;
  if (after.state === "failed") return ev("failed", after.alert);
  const ask = parseAskJson(after.ask);
  if (ask?.kind === "question" && Array.isArray(ask.questions)) {
    const detail: string[] = [];
    for (const q of ask.questions) {
      detail.push(`Q: ${clip(String(q.question ?? ""), 400)}`);
      (q.options ?? []).forEach((o: any, i: number) => detail.push(`   ${i + 1}. ${clip(String(o.label ?? ""), 80)}${o.description ? ` — ${clip(String(o.description), 160)}` : ""}`));
    }
    return ev("question", "has a question and is blocked until it's answered", detail);
  }
  if (ask?.kind === "permission") {
    const { summary, code } = summarizeTool(String(ask.tool), ask.input, after.worktree);
    return ev("permission", `needs permission to use ${ask.tool} and is blocked until someone approves`, [`${summary}${code ? `: ${clip(code, 200)}` : ""}`]);
  }
  if (after.alert === AGENT_STOPPED_ALERT) return ev("waiting", "stopped and is waiting for Michael");
  return ev("attention", after.alert);
}

/** An event is worth telling only while it is still true. */
export function stillTrue(e: EvaEvent, now: Ticket | undefined): boolean {
  if (!now) return false;
  if (NEEDS_YOU.includes(e.kind)) return now.alert === e.alert;
  return true;
}

/** Newer events replace older ones of the same ticket and kind, and an alert replaces older alerts. */
export function addEvent(pending: EvaEvent[], e: EvaEvent): EvaEvent[] {
  const alertLike = NEEDS_YOU.includes(e.kind);
  return [...pending.filter((p) => p.ticket !== e.ticket || (p.kind !== e.kind && !(alertLike && NEEDS_YOU.includes(p.kind)))), e];
}

function hhmm(at: number): string {
  const d = new Date(at);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export interface DigestInput {
  events: EvaEvent[];
  /** Current ticket rows, for the events' context and the board summary. */
  tickets: Ticket[];
  /** The agent's last message to the user, per ticket, if known. */
  lastWords: Record<string, string | null>;
  boardUrl: string | null;
  at: number;
}

/**
 * What hermes is told. Facts and what Michael can do about each; the agent-works skill says when
 * that is worth interrupting him for and how.
 */
export function digestMessage({ events, tickets, lastWords, boardUrl, at }: DigestInput): string {
  const byId = new Map(tickets.map((t) => [t.identifier, t]));
  const line = (e: EvaEvent) => {
    const t = byId.get(e.ticket);
    const out = [`- ${e.ticket}${t ? ` "${t.title}" (${t.project})` : ""} ${e.summary} [since ${hhmm(e.at)}]`];
    for (const d of e.detail) out.push(`  ${d}`);
    const words = lastWords[e.ticket];
    if (words && ["waiting", "review", "attention"].includes(e.kind)) out.push(`  Agent's last message: "${clip(words, 600)}"`);
    if (t?.url) out.push(`  Linear: ${t.url}`);
    return out.join("\n");
  };
  const needs = events.filter((e) => NEEDS_YOU.includes(e.kind) || e.kind === "ship_halted");
  const review = events.filter((e) => e.kind === "review");
  const fyi = events.filter((e) => e.kind === "merged");

  const lines = [`Agent Works update, ${hhmm(at)} local time. Agent Works runs Claude Code agents on Michael's Linear tickets.`];
  if (needs.length) lines.push("", "Blocked on Michael:", ...needs.map(line));
  if (review.length) lines.push("", "Ready for Michael to review:", ...review.map(line));
  if (fyi.length) lines.push("", "FYI:", ...fyi.map(line));

  const active = tickets.filter((t) => !["done", "abandoned"].includes(t.state));
  lines.push("", "All agents right now:");
  if (!active.length) lines.push("- none");
  for (const t of active) lines.push(`- ${t.identifier} "${t.title}" (${t.project}): ${t.state}${t.alert ? ` — needs Michael: ${t.alert}` : t.busy ? " — working" : ""}`);

  lines.push(
    "",
    `Michael answers agents at his desk: in the agent's tmux pane, or on the Agent Works board${boardUrl ? ` (${boardUrl}, only reachable from his Mac)` : ""}. You cannot answer for him.`,
    'Handle this with the eva-agent-works skill. Reply in one line with what you did, e.g. "pinged Michael on Slack about ASC-92" or "nothing, FYI only".',
  );
  return lines.join("\n");
}

// ---- the effectful shell ---------------------------------------------------

export interface EvaDeps {
  cfg: () => EvaConfig;
  apiKey: () => string | undefined;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (t: unknown) => void;
  ticket: (id: string) => Ticket | undefined;
  tickets: () => Ticket[];
  lastWords: (t: Ticket) => string | null;
  boardUrl: () => string | null;
  log: (ticket: string | null, kind: string, detail: string) => void;
  fetch?: typeof fetch;
}

export function evaEnabled(cfg: EvaConfig, apiKey: string | undefined): boolean {
  return cfg.enabled && !!cfg.url && !!apiKey;
}

export class EvaNotifier {
  private pending: EvaEvent[] = [];
  private timer: unknown = null;
  private inFlight: Promise<void> | null = null;

  constructor(private d: EvaDeps) {}

  /** Every ticket update, before and after. Cheap when Eva is off or nothing interesting changed. */
  onChange(before: Ticket | undefined, after: Ticket): void {
    if (!evaEnabled(this.d.cfg(), this.d.apiKey())) return;
    const e = classify(before, after, this.d.now());
    if (!e) return;
    this.pending = addEvent(this.pending, e);
    this.arm();
  }

  private arm(): void {
    if (this.timer !== null || this.inFlight || !this.pending.length) return;
    this.timer = this.d.setTimer(() => {
      this.timer = null;
      void this.flush();
    }, Math.max(0, this.d.cfg().settleSec * 1000));
  }

  /** Send what is pending now. Resolves when hermes has answered (or failed). */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      this.d.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.inFlight) return this.inFlight;
    const events = this.pending.filter((e) => stillTrue(e, this.d.ticket(e.ticket)));
    const dropped = this.pending.length - events.length;
    this.pending = [];
    if (dropped) this.d.log(null, "eva-skipped", `${dropped} event(s) no longer true`);
    if (!events.length) return;
    const key = this.d.apiKey();
    const cfg = this.d.cfg();
    if (!evaEnabled(cfg, key)) return;

    const tickets = this.d.tickets();
    const lastWords: Record<string, string | null> = {};
    for (const e of events) {
      const t = tickets.find((x) => x.identifier === e.ticket);
      if (t && !(e.ticket in lastWords)) lastWords[e.ticket] = safe(() => this.d.lastWords(t));
    }
    const message = digestMessage({ events, tickets, lastWords, boardUrl: this.d.boardUrl(), at: this.d.now() });
    const ids = [...new Set(events.map((e) => e.ticket))].join(", ");
    this.d.log(null, "eva-sent", `${events.map((e) => `${e.ticket} ${e.kind}`).join(", ")}`);
    this.inFlight = sendToHermes(cfg, key!, message, this.d.now(), this.d.fetch)
      .then((reply) => this.d.log(null, "eva-reply", `${ids}: ${clip(reply || "(no reply)", 300)}`))
      .catch((e) => this.d.log(null, "eva-error", `${ids}: ${(e as Error).message}`))
      .finally(() => {
        this.inFlight = null;
        this.arm();
      });
    return this.inFlight;
  }
}

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

/**
 * hermes' API server is OpenAI-compatible. Its own session key keeps Agent Works' reports in one
 * memory scope; a session id per day keeps them out of Michael's transcript with hermes while
 * letting one day's reports see each other ("ASC-92 is still waiting").
 */
export async function sendToHermes(cfg: EvaConfig, key: string, message: string, at: number, fetchFn: typeof fetch = fetch): Promise<string> {
  const d = new Date(at);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const res = await fetchFn(`${cfg.url!.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
      "X-Hermes-Session-Key": cfg.sessionKey,
      "X-Hermes-Session-Id": `${cfg.sessionKey}-${day}`,
    },
    body: JSON.stringify({ model: cfg.model, stream: false, messages: [{ role: "user", content: message }] }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as any;
  return String(body?.choices?.[0]?.message?.content ?? "").trim();
}
