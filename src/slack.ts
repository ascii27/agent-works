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

/** Slack escapes &, < and > in message text; undo that before text reaches a Claude session. */
export function decodeSlackText(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Escape text we post, so stray <, > or & never turn into a link or a mention. */
export function escapeSlackText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** One Web API call. Form-encoded, because every method accepts that (some reads refuse JSON). */
export async function slackCall(method: string, token: string, body: Record<string, unknown>, fetchFn: typeof fetch = fetch): Promise<any> {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) if (v !== undefined && v !== null) form.set(k, String(v));
  const res = await fetchFn(API + method, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Bearer ${token}` },
    body: form.toString(),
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
  return String((await slackCall("chat.postMessage", token, body, fetchFn)).ts);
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
  /** True while the WebSocket is open; shown in Settings. */
  connected = false;
  lastError: string | null = null;

  constructor(private d: SocketDeps) {}

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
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
      const { url } = await slackCall("apps.connections.open", this.d.appToken, {}, this.d.fetch ?? fetch);
      const WS = this.d.WebSocket ?? WebSocket;
      const ws = new WS(url);
      this.ws = ws;
      ws.addEventListener("open", () => {
        this.backoff = 1000;
        this.connected = true;
        this.lastError = null;
        this.d.log("slack-connected", "listening for replies over Socket Mode");
      });
      ws.addEventListener("message", (ev) => this.frame(String(ev.data), (s) => ws.send(s)));
      ws.addEventListener("close", () => {
        this.connected = false;
        if (this.ws === ws) this.ws = null;
        this.retry();
      });
      ws.addEventListener("error", () => {
        /* a close event follows */
      });
    } catch (e) {
      this.lastError = (e as Error).message;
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

export interface SlackCheck {
  ok: boolean;
  label: string;
  detail: string;
}

export interface SlackCheckInput {
  botToken?: string;
  appToken?: string;
  channel: string | null;
  eva: string | null;
  michael: string | null;
  /** Also post a message in the channel, to prove the bot can write there. */
  post?: boolean;
}

/**
 * Tries the Slack setup for real: the bot token, the channel (and that the bot is in it), whose
 * user ids Eva and Michael are, and whether the app token can open Socket Mode. Nothing is changed
 * unless `post` is set.
 */
export async function checkSlack(c: SlackCheckInput, fetchFn: typeof fetch = fetch): Promise<SlackCheck[]> {
  const out: SlackCheck[] = [];
  const push = (ok: boolean, label: string, detail: string) => out.push({ ok, label, detail });
  const err = (e: unknown) => (e as Error).message.replace(/^slack [\w.]+: /, "");
  let botId: string | null = null;
  if (!c.botToken) push(false, "Bot token", "Not set");
  else {
    try {
      const a = await slackCall("auth.test", c.botToken, {}, fetchFn);
      botId = a.user_id;
      push(true, "Bot token", `Signed in as @${a.user} in ${a.team}`);
    } catch (e) {
      push(false, "Bot token", err(e));
    }
  }
  if (botId && c.botToken) {
    if (!c.channel) push(false, "Channel", "Not set");
    else {
      try {
        const ch = (await slackCall("conversations.info", c.botToken, { channel: c.channel }, fetchFn)).channel;
        push(!!ch.is_member, "Channel", ch.is_member ? `#${ch.name}` : `#${ch.name}, but the bot isn't in it yet: /invite the app there`);
      } catch (e) {
        push(false, "Channel", err(e));
      }
    }
    for (const [label, id] of [["Eva", c.eva], ["You", c.michael]] as const) {
      if (!id) {
        push(false, label, "User id not set");
        continue;
      }
      try {
        const u = (await slackCall("users.info", c.botToken, { user: id }, fetchFn)).user;
        push(true, label, `${u.real_name || u.profile?.real_name || u.name}${u.is_bot ? " (bot)" : ""}`);
      } catch (e) {
        push(false, label, err(e));
      }
    }
    if (c.post && c.channel) {
      try {
        await postMessage(c.botToken, c.channel, "Agent Works is connected. Agents will post here, one thread per ticket.", null, fetchFn);
        push(true, "Test message", "Posted in the channel");
      } catch (e) {
        push(false, "Test message", err(e));
      }
    }
  }
  if (!c.appToken) push(false, "App token", "Not set, so replies can't reach Agent Works");
  else {
    try {
      await slackCall("apps.connections.open", c.appToken, {}, fetchFn);
      push(true, "App token", "Socket Mode is available");
    } catch (e) {
      push(false, "App token", err(e));
    }
  }
  return out;
}
