import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";

/** One readable step of an agent's work, parsed from its activity log (runner session events, JSONL). */
export type TimelineEvent =
  | { kind: "user"; at: string; text: string }
  | { kind: "harness"; at: string; text: string }
  | { kind: "assistant"; at: string; text: string }
  | { kind: "tools"; at: string; tools: ToolStep[] };

export interface ToolStep {
  id: string;
  name: string;
  /** Plain-language summary, e.g. "Edited src/app.ts". */
  summary: string;
  /** Code-ish detail shown next to the summary (a command, a path, a pattern). */
  code?: string;
  /** true = succeeded, false = failed, null = no result yet. */
  ok: boolean | null;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function rel(path: unknown, cwd: string): string {
  const p = String(path ?? "");
  if (cwd && p.startsWith(cwd + "/")) return p.slice(cwd.length + 1);
  const home = homedir();
  return p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}

export function summarizeTool(name: string, input: any, cwd: string): { summary: string; code?: string } {
  input ??= {};
  switch (name) {
    case "Bash": {
      let cmd = String(input.command ?? "").trim();
      // Agents often prefix commands with `cd <worktree> &&`; that's noise here.
      if (cwd) cmd = cmd.replace(new RegExp(`^cd ${cwd.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/?\\S*\\s*(&&|;)\\s*`), "");
      return { summary: input.description ? String(input.description) : "Ran a command", code: clip(cmd.split("\n")[0], 140) };
    }
    case "Read":
      return { summary: "Read", code: rel(input.file_path, cwd) };
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return { summary: "Edited", code: rel(input.file_path ?? input.notebook_path, cwd) };
    case "Write":
      return { summary: "Wrote", code: rel(input.file_path, cwd) };
    case "Grep":
      return { summary: "Searched for", code: clip(String(input.pattern ?? ""), 80) };
    case "Glob":
      return { summary: "Looked for files", code: clip(String(input.pattern ?? ""), 80) };
    case "WebFetch":
      return { summary: "Read a web page", code: clip(String(input.url ?? ""), 100) };
    case "WebSearch":
      return { summary: "Searched the web for", code: clip(String(input.query ?? ""), 100) };
    case "Task":
    case "Agent":
      return { summary: `Asked a helper agent: ${clip(String(input.description ?? input.prompt ?? ""), 100)}` };
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
      return { summary: "Updated its plan" };
    case "AskUserQuestion":
      return { summary: `Asked you: ${clip(String(input.questions?.[0]?.question ?? ""), 120)}` };
    case "Skill":
      return { summary: "Used a skill", code: String(input.skill ?? "") };
    default:
      return { summary: `Used ${name.replace(/^mcp__/, "").replace(/__/g, " ")}` };
  }
}

/** Text the harness or Claude Code injects that isn't a real user message. */
function isNoise(text: string): boolean {
  return /^\s*<(command-|local-command|system-reminder|bash-|user-memory|task-notification)/.test(text) || text.startsWith("Caveat:");
}

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
  return "";
}

/** What an `ask` event asked, in a few words: the first question's text, else the tool's name. */
function askText(tool: string, input: any): string {
  const q = tool === "AskUserQuestion" ? String(input?.questions?.[0]?.question ?? "").trim() : "";
  return `Asked: ${clip(q || tool, 120)}`;
}

/** An event's time as an ISO string; "" when it has none or it is out of range. */
function isoAt(at: unknown): string {
  if (typeof at !== "number" || !Number.isFinite(at)) return "";
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

/**
 * Parses a ticket's activity log (one runner SessionEvent per line, see src/sessions.ts) into timeline steps.
 * `sdk` events carry Claude's messages and the user messages the runner pushed (`pushed: true`, as the SDK doesn't
 * echo them); `ask`, `ask-resolved` and `exited` become harness steps. A line repeated after a cursor reset (same
 * seq) is read once, and a malformed line is skipped: one bad line must never take the board or Eva down.
 */
export function parseTranscript(jsonl: string): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  const results = new Map<string, boolean>(); // tool_use_id -> ok
  const seen = new Set<number>();
  const st = {
    tools: null as Extract<TimelineEvent, { kind: "tools" }> | null,
    cwd: "",
    /** A turn ended (result) or began (init): the next assistant text is a new message, not merged into the last. */
    turnBreak: false,
    /** Text of the user message just pushed, so an SDK echo of it isn't shown twice. */
    lastPushed: null as string | null,
  };
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      readLine(JSON.parse(line), events, results, seen, st);
    } catch {
      // Not JSON, or a shape we can't read: skip it.
    }
  }
  for (const e of events) if (e.kind === "tools") for (const t of e.tools) t.ok = results.has(t.id) ? results.get(t.id)! : null;
  return events;
}

function readLine(
  e: any,
  events: TimelineEvent[],
  results: Map<string, boolean>,
  seen: Set<number>,
  st: { tools: Extract<TimelineEvent, { kind: "tools" }> | null; cwd: string; turnBreak: boolean; lastPushed: string | null },
) {
  if (!e || typeof e !== "object") return;
  if (typeof e.seq === "number") {
    if (seen.has(e.seq)) return;
    seen.add(e.seq);
  }
  const at = isoAt(e.at);
  const harness = (text: string) => {
    st.tools = null;
    st.lastPushed = null;
    events.push({ kind: "harness", at, text });
  };
  if (e.kind === "ask") return harness(askText(typeof e.tool === "string" ? e.tool : "a tool", e.input));
  if (e.kind === "ask-resolved") return harness("Answered");
  if (e.kind === "exited") return harness(typeof e.error === "string" && e.error ? `Session ended: ${e.error}` : "Session ended");
  if (e.kind !== "sdk") return;
  const d = e.msg;
  if (!d || typeof d !== "object") return;
  if (d.type === "system" && d.subtype === "init") {
    if (typeof d.cwd === "string") st.cwd = d.cwd;
    st.turnBreak = true;
    return;
  }
  if (d.type === "result") {
    st.turnBreak = true;
    return;
  }
  // Subagent (sidechain) messages carry the id of the Task call that spawned them.
  if ((d.type !== "user" && d.type !== "assistant") || d.parent_tool_use_id || d.isSynthetic) return;
  const content = d.message?.content;

  if (d.type === "user") {
    if (Array.isArray(content)) {
      for (const c of content) if (c?.type === "tool_result" && typeof c.tool_use_id === "string") results.set(c.tool_use_id, !c.is_error);
    }
    const text = textOf(content).trim();
    if (!text || isNoise(text)) return;
    if (!d.pushed && text === st.lastPushed) {
      st.lastPushed = null; // the SDK echoed what the runner already logged
      return;
    }
    st.lastPushed = d.pushed ? text : null;
    st.tools = null;
    events.push({ kind: text.startsWith("[harness]") ? "harness" : "user", at, text: text.replace(/^\[harness\]\s*/, "") });
    return;
  }

  st.lastPushed = null;
  for (const c of Array.isArray(content) ? content : []) {
    if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) {
      st.tools = null;
      const last = events.at(-1);
      // One reply can span several messages; merge consecutive assistant text within a turn.
      if (last?.kind === "assistant" && !st.turnBreak) last.text += "\n\n" + c.text.trim();
      else events.push({ kind: "assistant", at, text: c.text.trim() });
      st.turnBreak = false;
    } else if (c?.type === "tool_use" && typeof c.id === "string" && typeof c.name === "string") {
      if (!st.tools) {
        st.tools = { kind: "tools", at, tools: [] };
        events.push(st.tools);
      }
      st.tools.tools.push({ id: c.id, name: c.name, ...summarizeTool(c.name, c.input, st.cwd), ok: null });
      st.turnBreak = false;
    }
  }
}

const cache = new Map<string, { key: string; events: TimelineEvent[] }>();

/** Changes whenever the activity file does ("" when there is none): the board redraws Activity only then. */
export function timelineSig(path: string | null): string {
  if (!path) return "";
  try {
    const st = statSync(path);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "";
  }
}

/** Parsed timeline for an activity file, cached until the file changes. */
export function readTimeline(path: string | null): TimelineEvent[] {
  if (!path) return [];
  const key = timelineSig(path);
  if (!key) return [];
  const hit = cache.get(path);
  if (hit?.key === key) return hit.events;
  let events: TimelineEvent[];
  try {
    events = parseTranscript(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  cache.set(path, { key, events });
  return events;
}

/** The agent's most recent message to the user, e.g. what to check on a deploy. */
export function lastAssistantText(events: TimelineEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === "assistant") return e.text;
  }
  return null;
}
