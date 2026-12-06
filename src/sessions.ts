// Agent SDK sessions (ASC-122, phase 2): one SDK `query` per ticket, owned by a runner.
// Everything a session does goes into one numbered, append-only JSONL event log that
// the daemon reads with `events(after, waitMs)`; tool permission checks become asks.
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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
const READ_CHUNK = 1 << 20;

/** Env variables an agent must never inherit from the process that runs it (the daemon's own secrets). */
function scrubEnv(env: Record<string, string | undefined>) {
  for (const k of Object.keys(env)) {
    if (k === "ANTHROPIC_API_KEY" || k === "ANTHROPIC_AUTH_TOKEN" // agents bill to the subscription, never an API key
      || k === "LINEAR_API_KEY" || k === "HERMES_API_KEY" || k.startsWith("AGENT_WORKS_")) delete env[k];
  }
}

/** Parses JSONL text; a torn line (from a crash) is skipped. */
function parseLines(raw: string): SessionEvent[] {
  const out: SessionEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn line from a crash: skip it */ }
  }
  return out;
}

/** The last `bytes` of a file, starting at a whole line (the cut-off first line is dropped). */
function readTail(file: string, bytes: number): string {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (!n) break;
      got += n;
    }
    const text = buf.subarray(0, got).toString("utf8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally { closeSync(fd); }
}

function lastByte(file: string): number | undefined {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    if (!size) return undefined;
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, size - 1);
    return b[0];
  } finally { closeSync(fd); }
}

/** The seq of the first whole event in a file, reading only as far as its first line. */
function firstSeqOf(file: string): number | undefined {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(READ_CHUNK);
    let text = "";
    for (let pos = 0; ; ) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (!n) break;
      pos += n;
      text += buf.subarray(0, n).toString("utf8");
      const m = /^\{"seq":(\d+)/.exec(text);
      if (m) return Number(m[1]);
      const nl = text.indexOf("\n");
      if (nl >= 0) {
        try { return JSON.parse(text.slice(0, nl)).seq; } catch { text = text.slice(nl + 1); }
      }
    }
    return undefined;
  } finally { closeSync(fd); }
}

/**
 * Events with seq > after from a file, read in chunks, at most `limit`; stops reading once it has them.
 * Lines are written with seq first, so the ones at or before `after` are skipped without parsing.
 */
function scanFile(file: string, after: number, limit: number, out: SessionEvent[]) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(READ_CHUNK);
    let rest = "";
    for (let pos = 0; out.length < limit; ) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      const text = rest + (n ? buf.subarray(0, n).toString("utf8") : "");
      pos += n;
      const lines = text.split("\n");
      rest = n ? lines.pop()! : "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const m = /^\{"seq":(\d+)/.exec(line);
        if (m && Number(m[1]) <= after) continue;
        try {
          const e = JSON.parse(line) as SessionEvent;
          if (e.seq > after) out.push(e);
        } catch { /* torn */ }
        if (out.length >= limit) return;
      }
      if (!n) return;
    }
  } finally { closeSync(fd); }
}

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
  private maxLogBytes: number; // the active log is rotated to events.<firstSeq>.jsonl past this
  private keepLogs: number;    // rotated logs kept; older ones are deleted
  private activeBytes = 0;
  private activeFirstSeq: number | undefined; // seq of the active log's first event (undefined while it is empty)
  private recent: SessionEvent[] = [];
  private waiters = new Set<() => void>();
  private sessions = new Map<string, Live>();
  private chains = new Map<string, Promise<unknown>>(); // per ticket: starts and stops, one at a time

  /**
   * `tailBytes`: how much of the log's end a (re)starting runner reads to find seq, its memory window and what the
   * previous process left open (sessions and asks older than that are taken as closed).
   */
  constructor(o: { logFile: string; query?: QueryFn; tokenFile?: string; memoryLimit?: number; maxLogBytes?: number; keepLogs?: number; tailBytes?: number }) {
    this.logFile = o.logFile;
    this.tokenFile = o.tokenFile;
    this.query = o.query ?? sdkQuery;
    this.memoryLimit = o.memoryLimit ?? 5000;
    this.maxLogBytes = o.maxLogBytes ?? 200 * 1024 * 1024;
    this.keepLogs = o.keepLogs ?? 3;
    const tailBytes = o.tailBytes ?? 8 * 1024 * 1024;
    mkdirSync(dirname(o.logFile), { recursive: true });
    let tail: SessionEvent[] = [];
    if (existsSync(o.logFile) && statSync(o.logFile).size > 0) {
      if (lastByte(o.logFile) !== 0x0a) appendFileSync(o.logFile, "\n"); // seal a torn last line
      this.activeBytes = statSync(o.logFile).size;
      this.activeFirstSeq = firstSeqOf(o.logFile);
      tail = parseLines(readTail(o.logFile, tailBytes));
    }
    if (!tail.length) {
      // The active log is new or empty (say, a crash right after a rotation): seq carries on from the newest rotated one.
      const newest = this.rotated().at(-1);
      if (newest) tail = parseLines(readTail(newest.file, tailBytes));
    }
    // Sessions and asks of the previous process are gone: close them so readers don't wait on them.
    const openAsks = new Map<string, string>(); // requestId → ticket id
    const live = new Set<string>();
    for (const e of tail) {
      this.seq = Math.max(this.seq, e.seq);
      this.remember(e);
      if (e.kind === "exited") live.delete(e.id); else live.add(e.id);
      if (e.kind === "ask") openAsks.set(e.requestId, e.id);
      if (e.kind === "ask-resolved") openAsks.delete(e.requestId);
    }
    for (const [requestId, id] of openAsks) this.log(id, { kind: "ask-resolved", requestId });
    for (const id of live) this.log(id, { kind: "exited", error: "runner restarted" });
  }

  /** Runs `fn` after every earlier start/stop of the same ticket has finished. */
  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(id) ?? Promise.resolve()).then(fn, fn);
    const settled = run.catch(() => {});
    this.chains.set(id, settled);
    void settled.then(() => { if (this.chains.get(id) === settled) this.chains.delete(id); });
    return run;
  }

  start(o: StartOpts): Promise<void> {
    return this.serial(o.id, () => this.startNow(o));
  }

  private async startNow(o: StartOpts): Promise<void> {
    await this.stopNow(o.id); // a live session for this ticket is replaced
    const inbox = new Inbox();
    const abort = new AbortController();
    const pending = new Map<string, Pending>();
    const env: Record<string, string | undefined> = { ...process.env, ...o.env };
    scrubEnv(env); // no API key (agents bill to the subscription), none of the daemon's secrets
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

  stop(id: string): Promise<void> {
    return this.serial(id, () => this.stopNow(id));
  }

  private async stopNow(id: string): Promise<void> {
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
      // Older than the memory window: catch up from the logs on disk.
      if (this.recent.length && this.recent[0].seq > after + 1) return this.fromDisk(after);
      return this.recent.filter((e) => e.seq > after).slice(0, this.memoryLimit);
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
    const line = JSON.stringify(e) + "\n";
    const bytes = Buffer.byteLength(line);
    if (this.activeBytes > 0 && this.activeBytes + bytes > this.maxLogBytes) this.rotate();
    appendFileSync(this.logFile, line);
    this.activeBytes += bytes;
    this.activeFirstSeq ??= e.seq;
    this.remember(e);
    for (const w of [...this.waiters]) w();
  }

  private remember(e: SessionEvent) {
    this.recent.push(e);
    if (this.recent.length > this.memoryLimit) this.recent.splice(0, this.recent.length - this.memoryLimit);
  }

  /** The rotated logs (events.<firstSeq>.jsonl next to the active one), oldest first. */
  private rotated(): { first: number; file: string }[] {
    const stem = basename(this.logFile).replace(/\.jsonl$/, "");
    const re = new RegExp("^" + stem.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&") + "\\.(\\d+)\\.jsonl$");
    const dir = dirname(this.logFile);
    return readdirSync(dir)
      .map((f) => ({ m: re.exec(f), f }))
      .filter((x) => x.m)
      .map((x) => ({ first: Number(x.m![1]), file: join(dir, x.f) }))
      .sort((a, b) => a.first - b.first);
  }

  /** The active log becomes events.<firstSeq>.jsonl and a new one starts; only the newest `keepLogs` rotated ones stay. */
  private rotate() {
    const first = this.activeFirstSeq ?? firstSeqOf(this.logFile) ?? this.seq;
    const stem = basename(this.logFile).replace(/\.jsonl$/, "");
    renameSync(this.logFile, join(dirname(this.logFile), `${stem}.${first}.jsonl`));
    this.activeBytes = 0;
    this.activeFirstSeq = undefined;
    const all = this.rotated();
    for (const old of all.slice(0, Math.max(0, all.length - this.keepLogs))) {
      try { unlinkSync(old.file); } catch { /* already gone */ }
    }
  }

  /**
   * Catch-up from disk: events after `after`, at most memoryLimit, read from the file that holds after+1 onwards.
   * Older than every kept log: from the oldest kept event.
   */
  private fromDisk(after: number): SessionEvent[] {
    const files = this.rotated();
    if (this.activeFirstSeq !== undefined && existsSync(this.logFile)) files.push({ first: this.activeFirstSeq, file: this.logFile });
    let i = files.length - 1;
    while (i > 0 && files[i].first > after + 1) i--;
    const out: SessionEvent[] = [];
    for (; i >= 0 && i < files.length && out.length < this.memoryLimit; i++) {
      try { scanFile(files[i].file, after, this.memoryLimit, out); } catch { /* rotated away meanwhile */ }
    }
    return out;
  }
}
