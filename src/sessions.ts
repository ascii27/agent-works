// Agent SDK sessions (ASC-122, phase 2): one SDK `query` per ticket, owned by a runner.
// Everything a session does goes into one numbered, append-only JSONL event log that
// the daemon reads with `events(after, waitMs)`; tool permission checks become asks.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { query as sdkQuery, type PermissionMode, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

export interface StartOpts {
  id: string;              // ticket identifier, e.g. "ASC-120"
  sessionId: string;       // Claude session UUID (tickets.session_id)
  resume: boolean;         // true → SDK `resume: sessionId`, no prompt sent
  cwd: string; prompt?: string; appendSystemPrompt?: string;
  settingsPath: string; permissionMode: string; model?: string;
  env: Record<string, string>;
}
export type SessionEvent = { seq: number; at: number; id: string } & (
  | { kind: "sdk"; msg: any }                                         // an SDKMessage, verbatim
  | { kind: "ask"; requestId: string; tool: string; input: Record<string, unknown> }
  | { kind: "ask-resolved"; requestId: string }
  | { kind: "exited"; error?: string });
export type SessionStatus = "running" | "idle" | "exited";
export type PermissionAnswer =
  | { behavior: "allow"; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; message: string };
export interface Sessions {
  start(o: StartOpts): Promise<void>;
  send(id: string, text: string): Promise<void>;
  answer(id: string, requestId: string, a: PermissionAnswer): Promise<boolean>; // false = no such pending ask
  interrupt(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  list(): Promise<Record<string, SessionStatus>>;
  events(after: number, waitMs: number): Promise<SessionEvent[]>;
}

type QueryFn = typeof sdkQuery;
type EventBody = SessionEvent extends infer E ? (E extends any ? Omit<E, "seq" | "at" | "id"> : never) : never;

const STOP_WAIT_MS = 5000;

/** The streaming prompt: an async iterable that `send` pushes user messages into. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake?: () => void;
  private closed = false;
  push(m: SDKUserMessage) { if (!this.closed) { this.items.push(m); this.wake?.(); } }
  close() { this.closed = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (!this.items.length && !this.closed) await new Promise<void>((r) => (this.wake = r));
      if (this.items.length) yield this.items.shift()!;
      else return;
    }
  }
}

interface Pending { input: Record<string, unknown>; resolve: (a: PermissionAnswer) => void }
interface Live {
  sessionId: string;
  status: SessionStatus;
  inbox: Inbox;
  query: Query;
  abort: AbortController;
  pending: Map<string, Pending>;
  stopping: boolean;
  done: Promise<void>;
}

export class SessionRunner implements Sessions {
  private logFile: string;
  private query: QueryFn;
  private tokenFile?: string;
  private seq = 0;
  private memoryLimit: number; // events held in memory (and the most per `events` call); older ones are read from disk
  private recent: SessionEvent[] = [];
  private waiters = new Set<() => void>();
  private sessions = new Map<string, Live>();

  constructor(o: { logFile: string; query?: QueryFn; tokenFile?: string; memoryLimit?: number }) {
    this.logFile = o.logFile;
    this.tokenFile = o.tokenFile;
    this.query = o.query ?? sdkQuery;
    this.memoryLimit = o.memoryLimit ?? 5000;
    mkdirSync(dirname(o.logFile), { recursive: true });
    if (!existsSync(o.logFile)) return;
    const raw = readFileSync(o.logFile, "utf8");
    if (raw && !raw.endsWith("\n")) appendFileSync(o.logFile, "\n"); // seal a torn last line
    // Sessions and asks of the previous process are gone: close them so readers don't wait on them.
    const openAsks = new Map<string, string>(); // requestId → ticket id
    const live = new Set<string>();
    for (const e of this.readLog(raw)) {
      this.seq = Math.max(this.seq, e.seq);
      this.remember(e);
      if (e.kind === "exited") live.delete(e.id); else live.add(e.id);
      if (e.kind === "ask") openAsks.set(e.requestId, e.id);
      if (e.kind === "ask-resolved") openAsks.delete(e.requestId);
    }
    for (const [requestId, id] of openAsks) this.log(id, { kind: "ask-resolved", requestId });
    for (const id of live) this.log(id, { kind: "exited", error: "runner restarted" });
  }

  async start(o: StartOpts): Promise<void> {
    await this.stop(o.id); // a live session for this ticket is replaced
    const inbox = new Inbox();
    const abort = new AbortController();
    const pending = new Map<string, Pending>();
    const env: Record<string, string | undefined> = { ...process.env, ...o.env };
    delete env.ANTHROPIC_API_KEY; // agents bill to the subscription, never an API key
    delete env.ANTHROPIC_AUTH_TOKEN;
    if (this.tokenFile) env.CLAUDE_CODE_OAUTH_TOKEN = readFileSync(this.tokenFile, "utf8").trim();
    const query = this.query({
      prompt: inbox,
      options: {
        cwd: o.cwd,
        ...(o.resume ? { resume: o.sessionId } : { sessionId: o.sessionId }),
        model: o.model,
        permissionMode: o.permissionMode as PermissionMode,
        settings: o.settingsPath,
        settingSources: ["user", "project", "local"],
        systemPrompt: { type: "preset", preset: "claude_code", append: o.appendSystemPrompt },
        env,
        abortController: abort,
        canUseTool: (tool, input, { signal }) => this.ask(o.id, pending, tool, input, signal),
      },
    });
    const s: Live = { sessionId: o.sessionId, status: "idle", inbox, query, abort, pending, stopping: false, done: Promise.resolve() };
    this.sessions.set(o.id, s);
    s.done = this.run(o.id, s);
    if (!o.resume && o.prompt) this.push(o.id, s, o.prompt);
  }

  async send(id: string, text: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s || s.status === "exited") throw new Error(`no live session for ${id}`);
    this.push(id, s, text);
  }

  async answer(id: string, requestId: string, a: PermissionAnswer): Promise<boolean> {
    const p = this.sessions.get(id)?.pending.get(requestId);
    if (!p) return false;
    p.resolve(a);
    return true;
  }

  async interrupt(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (s && s.status !== "exited") await s.query.interrupt();
  }

  async stop(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s || s.status === "exited") return;
    s.stopping = true;
    for (const p of [...s.pending.values()]) p.resolve({ behavior: "deny", message: "Session stopped" });
    s.inbox.close();
    s.abort.abort();
    try { s.query.close(); } catch { /* already closed */ }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([s.done, new Promise<void>((r) => (timer = setTimeout(r, STOP_WAIT_MS)))]);
    clearTimeout(timer);
    if ((s.status as SessionStatus) !== "exited") this.exit(id, s); // the query never ended: count it as gone
  }

  async list(): Promise<Record<string, SessionStatus>> {
    return Object.fromEntries([...this.sessions].map(([id, s]) => [id, s.status]));
  }

  async events(after: number, waitMs: number): Promise<SessionEvent[]> {
    const since = () => {
      // Older than the memory window: catch up from the log on disk.
      const src = this.recent.length && this.recent[0].seq > after + 1 ? this.readLog() : this.recent;
      return src.filter((e) => e.seq > after).slice(0, this.memoryLimit);
    };
    let out = since();
    if (out.length || waitMs <= 0) return out;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, waitMs);
      this.waiters.add(done);
    });
    return since();
  }

  /**
   * Hands a user message to the session. The SDK doesn't echo these back, so it is logged here first (`pushed: true`):
   * the board's Activity shows the kickoff, messages, nudges and carry-ons from it.
   */
  private push(id: string, s: Live, text: string) {
    this.log(id, { kind: "sdk", msg: { type: "user", message: { role: "user", content: text }, pushed: true } });
    s.status = "running";
    s.inbox.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: s.sessionId });
  }

  private ask(id: string, pending: Map<string, Pending>, tool: string, input: Record<string, unknown>, signal?: AbortSignal) {
    const requestId = randomUUID();
    return new Promise<PermissionAnswer>((resolve) => {
      const settle = (a: PermissionAnswer) => {
        if (!pending.has(requestId)) return;
        // Build a fresh result (never the caller's object, so no updatedPermissions/interrupt) and validate before consuming the ask.
        const result: PermissionAnswer | undefined =
          a?.behavior === "allow" ? { behavior: "allow", updatedInput: { ...input, ...a.updatedInput } } // the answer's keys over the original (AskUserQuestion keeps its metadata)
          : a?.behavior === "deny" && typeof a.message === "string" ? { behavior: "deny", message: a.message }
          : undefined;
        if (!result) return;
        pending.delete(requestId);
        this.log(id, { kind: "ask-resolved", requestId });
        resolve(result);
      };
      pending.set(requestId, { input, resolve: settle });
      this.log(id, { kind: "ask", requestId, tool, input });
      signal?.addEventListener("abort", () => settle({ behavior: "deny", message: "Session stopped" }), { once: true });
    });
  }

  private async run(id: string, s: Live) {
    let error: string | undefined;
    try {
      for await (const msg of s.query) {
        this.log(id, { kind: "sdk", msg });
        if ((msg as { type?: string }).type === "result") s.status = "idle";
      }
    } catch (e) {
      if (!s.stopping) error = e instanceof Error ? e.message : String(e);
    }
    if (s.status !== "exited") this.exit(id, s, error);
  }

  private exit(id: string, s: Live, error?: string) {
    s.status = "exited";
    s.inbox.close();
    for (const p of [...s.pending.values()]) p.resolve({ behavior: "deny", message: "Session stopped" });
    this.log(id, error ? { kind: "exited", error } : { kind: "exited" });
  }

  private log(id: string, body: EventBody) {
    const e = { seq: ++this.seq, at: Date.now(), id, ...body } as SessionEvent;
    appendFileSync(this.logFile, JSON.stringify(e) + "\n");
    this.remember(e);
    for (const w of [...this.waiters]) w();
  }

  private remember(e: SessionEvent) {
    this.recent.push(e);
    if (this.recent.length > this.memoryLimit) this.recent.splice(0, this.recent.length - this.memoryLimit);
  }

  private readLog(raw = readFileSync(this.logFile, "utf8")): SessionEvent[] {
    const out: SessionEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* a torn line from a crash: skip it */ }
    }
    return out;
  }
}
