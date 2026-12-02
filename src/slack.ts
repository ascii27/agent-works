// Slack, the comms bus between the agents and Eva (ASC-95). Agent Works is its own Slack app
// ("Agent Works"): a bot token to post, and an app-level token for Socket Mode, so replies reach
// this Mac over an outbound WebSocket with no public URL. Standard library only: fetch and
// Node's built-in WebSocket.

const API = "https://slack.com/api/";

/** The parts of a Slack `message` event Agent Works reads. */
export interface SlackMessage {
  channel: string;
  user?: string;
  text: string;
  ts: string;
  thread_ts?: string;
  subtype?: string;
}

/** Slack escapes &, < and > in message text; undo that before text reaches a Claude pane. */
export function decodeSlackText(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Escape text we post, so stray <, > or & never turn into a link or a mention. */
export function escapeSlackText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function call(method: string, token: string, body: Record<string, unknown>, fetchFn: typeof fetch): Promise<any> {
  const res = await fetchFn(API + method, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`slack ${method}: HTTP ${res.status}`);
  const out = (await res.json().catch(() => null)) as any;
  if (!out?.ok) throw new Error(`slack ${method}: ${out?.error ?? "unknown error"}`);
  return out;
}

/** Posts in a channel (in a thread, given its parent's ts). Resolves with the new message's ts. */
export async function postMessage(token: string, channel: string, text: string, threadTs: string | null, fetchFn: typeof fetch = fetch): Promise<string> {
  const body: Record<string, unknown> = { channel, text, unfurl_links: false, unfurl_media: false };
  if (threadTs) body.thread_ts = threadTs;
  return String((await call("chat.postMessage", token, body, fetchFn)).ts);
}

/** What to do with one Socket Mode frame: acknowledge it, hand on a message, reconnect, or nothing. */
export function readFrame(raw: string): { ack?: string; message?: SlackMessage; reconnect?: boolean } {
  let f: any;
  try {
    f = JSON.parse(raw);
  } catch {
    return {};
  }
  if (f?.type === "disconnect") return { reconnect: true };
  if (f?.type !== "events_api" || !f.envelope_id) return f?.envelope_id ? { ack: f.envelope_id } : {};
  const e = f.payload?.event;
  const out: { ack: string; message?: SlackMessage } = { ack: f.envelope_id };
  if (e?.type === "message" && typeof e.text === "string" && typeof e.ts === "string") {
    out.message = { channel: e.channel, user: e.user, text: e.text, ts: e.ts, thread_ts: e.thread_ts, subtype: e.subtype };
  }
  return out;
}

export interface SocketDeps {
  appToken: string;
  onMessage: (m: SlackMessage) => void;
  log: (kind: string, detail: string) => void;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
}

/**
 * Socket Mode: ask Slack for a WebSocket URL, acknowledge every envelope at once, and reconnect
 * (with backoff) whenever Slack or the network drops the socket. Slack can redeliver an event it
 * thinks wasn't acknowledged, so messages are de-duplicated on their ts.
 */
export class SocketMode {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoff = 1000;
  private seen: string[] = [];

  constructor(private d: SocketDeps) {}

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
  }

  /** Handles one frame; exposed for tests. */
  frame(raw: string, send: (s: string) => void): void {
    const r = readFrame(raw);
    if (r.ack) send(JSON.stringify({ envelope_id: r.ack }));
    if (r.reconnect) this.ws?.close();
    if (!r.message) return;
    const key = `${r.message.channel}/${r.message.ts}`;
    if (this.seen.includes(key)) return;
    this.seen.push(key);
    if (this.seen.length > 200) this.seen.shift();
    try {
      this.d.onMessage(r.message);
    } catch (e) {
      this.d.log("slack-error", `handling a message: ${(e as Error).message}`);
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    try {
      const { url } = await call("apps.connections.open", this.d.appToken, {}, this.d.fetch ?? fetch);
      const WS = this.d.WebSocket ?? WebSocket;
      const ws = new WS(url);
      this.ws = ws;
      ws.addEventListener("open", () => {
        this.backoff = 1000;
        this.d.log("slack-connected", "listening for replies over Socket Mode");
      });
      ws.addEventListener("message", (ev) => this.frame(String(ev.data), (s) => ws.send(s)));
      ws.addEventListener("close", () => {
        if (this.ws === ws) this.ws = null;
        this.retry();
      });
      ws.addEventListener("error", () => {
        /* a close event follows */
      });
    } catch (e) {
      this.d.log("slack-error", `connecting: ${(e as Error).message}`);
      this.retry();
    }
  }

  private retry(): void {
    if (this.stopped) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 60_000);
    setTimeout(() => void this.connect(), wait).unref();
  }
}
