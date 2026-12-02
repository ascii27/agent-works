// Eva as the manager of the workers (ASC-92, ASC-95). When something happens that Michael would
// want to know about (an agent asks a question, needs a permission, stops and waits, has work ready
// to review, merged, or broke), Agent Works says so in Slack: one thread per ticket in
// #agent-works, @mentioning Eva so hermes wakes up. Her eva-agent-works skill (in the eva repo,
// hermes/skills/eva-agent-works/) decides whether to reach Michael, at the desk or in Slack.
// Michael's answers come back the same way: he, or Eva relaying what he told her, replies in the
// ticket's thread with a directive such as [[answer 2 #q1a2b]], and Agent Works types it into the
// agent's pane and confirms in the thread.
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
//   (who only relays what he confirmed), and only for the prompt that is on screen now: each prompt
//   carries a ref, and an answer to an older one is refused. Permissions can be allowed once or
//   denied, never "always allowed". Shipping is never accepted over Slack.

import { createHash } from "node:crypto";
import type { SlackConfig } from "./config.ts";
import type { Ticket } from "./store.ts";
import { summarizeTool } from "./transcript.ts";
import { decodeSlackText, escapeSlackText, type SlackMessage } from "./slack.ts";

/** Set by the harness when an agent stops mid-ticket (lives here so eva.ts needn't import harness.ts). */
export const AGENT_STOPPED_ALERT = "Agent stopped — waiting for you";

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


// ---- prompts and their refs ------------------------------------------------

/**
 * A short id for the prompt on screen (q… for a question, p… for a permission). Eva quotes it back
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
const WAKES_EVA: EvaKind[] = ["question", "permission", "waiting", "attention", "failed", "review", "ship_halted"];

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
export function ticketMessage({ ticket: t, events, lastWords, eva }: TicketMessageInput): string {
  const wake = eva && events.some((e) => WAKES_EVA.includes(e.kind));
  const lines: string[] = [];
  const ref = askRef(t.ask);
  for (const e of events) {
    lines.push(`${lines.length ? "" : wake ? `<@${eva}> ` : ""}*${t.identifier}* ${escapeSlackText(e.summary)}`);
    for (const d of e.detail) lines.push(escapeSlackText(d));
  }
  const kinds = new Set(events.map((e) => e.kind));
  if (lastWords && (kinds.has("waiting") || kinds.has("review") || kinds.has("attention"))) {
    lines.push(`Agent's last message: "${escapeSlackText(clip(lastWords, 600))}"`);
  }
  if (kinds.has("question") && ref?.startsWith("q")) {
    lines.push(`To answer, reply in this thread: \`[[answer N #${ref}]]\` to pick option N, or \`[[answer #${ref}: your words]]\`. One per question, in order.`);
  } else if (kinds.has("permission") && ref?.startsWith("p")) {
    lines.push(`To answer, reply in this thread: \`[[allow #${ref}]]\` (this once only), or \`[[deny #${ref}: what to do instead]]\`.`);
  } else if (wake) {
    lines.push("To send the agent a message, reply in this thread: `[[tell: your words]]`. Shipping is only approved at the desk.");
  }
  return lines.join("\n");
}

// ---- what comes back from Slack --------------------------------------------

export type Directive =
  | { kind: "answer"; option?: number; text?: string; ref?: string }
  | { kind: "allow"; ref?: string }
  | { kind: "deny"; text?: string; ref?: string }
  | { kind: "tell"; text: string }
  | { kind: "ship" }
  | { kind: "malformed"; token: string };

/**
 * The directives in a message, in order. Anything else in the message, and any other [[token]]
 * (the desk's, say), is conversation and ignored.
 *
 *   [[answer 2 #q1a2b3]]          pick option 2 of the next unanswered question
 *   [[answer #q1a2b3: blue]]      answer it in words
 *   [[allow #p1a2b3]]             approve the permission prompt once
 *   [[deny #p1a2b3: use pnpm]]    refuse it, optionally saying what to do instead
 *   [[tell: retry the CI fix]]    type a message into the agent's pane
 */
export function parseDirectives(text: string): Directive[] {
  const out: Directive[] = [];
  for (const m of text.matchAll(/\[\[\s*(answer|allow|deny|tell|ship)\b([\s\S]*?)\]\]/gi)) {
    const kind = m[1].toLowerCase();
    const rest = m[2].trim();
    const a = rest.match(/^(\d+)?\s*(?:#([a-z0-9]+))?\s*(?::\s*([\s\S]*))?$/i);
    const option = a?.[1] ? Number(a[1]) : undefined;
    const ref = a?.[2]?.toLowerCase();
    const words = a?.[3]?.trim() || undefined;
    const bad = () => out.push({ kind: "malformed", token: m[0] });
    if (kind === "ship") out.push({ kind: "ship" });
    else if (kind === "tell") {
      const said = rest.replace(/^:\s*/, "").trim();
      if (rest.startsWith(":") && said) out.push({ kind: "tell", text: said });
      else bad();
    } else if (!a) bad();
    else if (kind === "answer") {
      if ((option === undefined) === (words === undefined)) bad();
      else out.push({ kind: "answer", option, text: words, ref });
    } else if (kind === "allow") {
      if (option !== undefined || words !== undefined) bad();
      else out.push({ kind: "allow", ref });
    } else {
      if (option !== undefined) bad();
      else out.push({ kind: "deny", text: words, ref });
    }
  }
  return out;
}

/** "ship it", "harness ship" … — never typed into a pane from Slack. */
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

  /** Post what is pending now, one message per ticket. Resolves when Slack has answered (or failed). */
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
    if (!events.length || !slackEnabled(this.d.cfg(), this.d.botToken())) return;

    this.inFlight = (async () => {
      for (const id of [...new Set(events.map((e) => e.ticket))]) {
        const mine = events.filter((e) => e.ticket === id);
        const t = this.d.ticket(id);
        if (!t) continue;
        try {
          const thread = await threadFor(this.d, t);
          const text = ticketMessage({ ticket: t, events: mine, lastWords: safe(() => this.d.lastWords(t)), eva: this.d.cfg().eva });
          await this.d.post(text, thread);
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
  answerQuestion: (id: string, answers: { option?: number; text?: string }[]) => Promise<{ ok: boolean; message: string }>;
  answerPermission: (id: string, option: number, message?: string) => Promise<{ ok: boolean; message: string }>;
  permissionChoices: (id: string) => Promise<{ n: number; label: string }[]>;
  sendMessage: (id: string, text: string) => Promise<{ ok: boolean; message: string }>;
}

/**
 * Replies in the tickets' threads. A directive acts only if it comes from Michael or Eva, in a
 * ticket's thread, for the prompt on screen now. Every directive gets a one-line reply in the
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
      if (x.kind === "ship") out.push({ ok: false, text: "Shipping isn't accepted over Slack. Michael ships at the desk: the board, `harness ship`, or telling the agent in its pane." });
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
        out.push({ ok: false, text: "Not sent: instructions about shipping aren't accepted over Slack. Michael ships at the desk." });
        continue;
      }
      const r = await this.agent.sendMessage(t.identifier, `[slack · ${who === "Eva" ? "Eva, for Michael" : "Michael"}] ${x.text}`);
      out.push({ ok: r.ok, text: r.ok ? `Sent to ${t.identifier}: "${clip(x.text, 200)}"` : r.message });
    }
    return out;
  }

  /** Null if the ref (or, without one, the prompt last posted) matches the prompt on screen now. */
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
      if (a.option !== undefined && (a.option < 1 || a.option > (qs[i].options ?? []).length)) {
        return { ok: false, text: `Question ${i + 1} has no option ${a.option}. Nothing was sent.` };
      }
    }
    const r = await this.agent.answerQuestion(t.identifier, answers.map((a) => (a.text ? { text: a.text } : { option: a.option })));
    if (!r.ok) return { ok: false, text: r.message };
    const said = answers.map((a, i) => (a.text ? `"${clip(a.text, 120)}"` : `${a.option}. ${qs[i].options[a.option! - 1].label}`)).join("; ");
    return { ok: true, text: `Answered ${t.identifier} for ${who}: ${said}` };
  }

  private async permission(t: Ticket, who: string, x: Extract<Directive, { kind: "allow" | "deny" }>): Promise<{ ok: boolean; text: string }> {
    const ask = parseAskJson(t.ask);
    if (ask?.kind !== "permission") return { ok: false, text: `${t.identifier} isn't waiting on a permission prompt right now. Nothing was sent.` };
    const stale = this.stale(t, x.ref);
    if (stale) return { ok: false, text: stale };
    const choices = await this.agent.permissionChoices(t.identifier);
    const n = x.kind === "allow" ? allowOnceOption(choices) : denyOption(choices);
    if (n === null) return { ok: false, text: `The permission prompt on ${t.identifier}'s screen has no "${x.kind === "allow" ? "Yes (once)" : "No"}" option to pick. Answer it at the desk.` };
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
