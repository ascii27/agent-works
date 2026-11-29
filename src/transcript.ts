import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";

/** One readable step of an agent's work, parsed from its Claude Code transcript (JSONL). */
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
  if (Array.isArray(content)) return content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
  return "";
}

export function parseTranscript(jsonl: string): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  const results = new Map<string, boolean>(); // tool_use_id -> ok
  let tools: Extract<TimelineEvent, { kind: "tools" }> | null = null;

  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if ((d.type !== "user" && d.type !== "assistant") || d.isSidechain || d.isMeta) continue;
    const at: string = d.timestamp ?? "";
    const cwd: string = d.cwd ?? "";
    const content = d.message?.content;

    if (d.type === "user") {
      if (Array.isArray(content)) {
        for (const c of content) if (c?.type === "tool_result") results.set(c.tool_use_id, !c.is_error);
      }
      const text = textOf(content).trim();
      if (!text || isNoise(text)) continue;
      tools = null;
      events.push({ kind: text.startsWith("[harness]") ? "harness" : "user", at, text: text.replace(/^\[harness\]\s*/, "") });
      continue;
    }

    for (const c of Array.isArray(content) ? content : []) {
      if (c?.type === "text" && c.text?.trim()) {
        tools = null;
        const last = events.at(-1);
        // Streaming splits one reply across entries; merge consecutive assistant text.
        if (last?.kind === "assistant") last.text += "\n\n" + c.text.trim();
        else events.push({ kind: "assistant", at, text: c.text.trim() });
      } else if (c?.type === "tool_use") {
        if (!tools) {
          tools = { kind: "tools", at, tools: [] };
          events.push(tools);
        }
        tools.tools.push({ id: c.id, name: c.name, ...summarizeTool(c.name, c.input, cwd), ok: null });
      }
    }
  }
  for (const e of events) if (e.kind === "tools") for (const t of e.tools) t.ok = results.has(t.id) ? results.get(t.id)! : null;
  return events;
}

const cache = new Map<string, { key: string; events: TimelineEvent[] }>();

/** Parsed timeline for a transcript file, cached until the file changes. */
export function readTimeline(path: string | null): TimelineEvent[] {
  if (!path) return [];
  let key: string;
  try {
    const st = statSync(path);
    key = `${st.size}:${st.mtimeMs}`;
  } catch {
    return [];
  }
  const hit = cache.get(path);
  if (hit?.key === key) return hit.events;
  const events = parseTranscript(readFileSync(path, "utf8"));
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
