// HTTP face of a SessionRunner (ASC-122, phase 2). The runner runs on the dev VM, bound to loopback;
// the control daemon reaches it through a tunnel with `remoteSessions`, which implements the same `Sessions`.
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PermissionAnswer, SessionEvent, SessionStatus, Sessions, StartOpts } from "./sessions.ts";

const MAX_BODY = 4 * 1024 * 1024;
const MAX_WAIT_MS = 25_000;
const ID_RE = /^[A-Z][A-Z0-9]*-\d+$/;

class HttpError extends Error { constructor(readonly code: number, message: string) { super(message); } }

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) { req.destroy(); throw new HttpError(413, "request body too large"); }
    chunks.push(c as Buffer);
  }
  const data = Buffer.concat(chunks).toString("utf8");
  try { return data ? JSON.parse(data) : {}; } catch { throw new HttpError(400, "invalid JSON"); }
}

/** Rebuild an answer from its two allowed shapes, passing only their fields. */
function parseAnswer(a: any): PermissionAnswer {
  const plain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (plain(a) && a.behavior === "allow" && (a.updatedInput === undefined || plain(a.updatedInput))) {
    return a.updatedInput === undefined ? { behavior: "allow" } : { behavior: "allow", updatedInput: a.updatedInput };
  }
  if (plain(a) && a.behavior === "deny" && typeof a.message === "string") return { behavior: "deny", message: a.message };
  throw new HttpError(400, "bad answer");
}

function tokenOk(req: IncomingMessage, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""));
  if (!m) return false;
  const got = Buffer.from(m[1]);
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function runnerServer(s: Sessions, token: string): Server {
  return createServer(async (req, res) => {
    try {
      if (!tokenOk(req, token)) return json(res, 401, { ok: false, message: "unauthorized" });
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      if (req.method === "GET" && path === "/sessions") return json(res, 200, { sessions: await s.list() });
      if (req.method === "GET" && path === "/events") {
        const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
        const wait = Math.min(Math.max(0, Number(url.searchParams.get("wait")) || 0), MAX_WAIT_MS);
        return json(res, 200, { events: await s.events(after, wait) });
      }
      const m = /^\/sessions\/([^/]+)\/(start|send|answer|interrupt|stop)$/.exec(path);
      if (req.method === "POST" && m) {
        const [, id, action] = m;
        if (!ID_RE.test(id)) throw new HttpError(400, `bad ticket id: ${id}`);
        const body = await readJson(req);
        if (action === "start") await s.start({ ...body, id } as StartOpts);
        else if (action === "send") await s.send(id, String(body.text ?? ""));
        else if (action === "answer") return json(res, 200, { ok: await s.answer(id, String(body.requestId ?? ""), parseAnswer(body.answer)) });
        else if (action === "interrupt") await s.interrupt(id);
        else await s.stop(id);
        return json(res, 200, { ok: true });
      }
      json(res, 404, { ok: false, message: "not found" });
    } catch (e) {
      if (res.headersSent) return;
      if (e instanceof HttpError) json(res, e.code, { ok: false, message: e.message });
      else json(res, 500, { ok: false, message: (e as Error).message });
    }
  });
}

export function remoteSessions(o: { baseUrl: string; tokenFile: string; fetch?: typeof fetch }): Sessions {
  const doFetch = o.fetch ?? fetch;
  async function call(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 30_000): Promise<any> {
    const token = readFileSync(o.tokenFile, "utf8").trim(); // per call, so a rotated token needs no restart
    let res: Response;
    try {
      res = await doFetch(o.baseUrl + path, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`runner unreachable at ${o.baseUrl}: ${(e as Error).cause ? String(((e as Error).cause as Error).message ?? (e as Error).cause) : (e as Error).message}`);
    }
    if (res.status === 401) throw new Error("runner refused the token");
    const text = await res.text();
    let data: any = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
    if (!res.ok) throw new Error(`runner ${method} ${path} failed (${res.status}): ${data.message ?? text}`);
    return data;
  }
  const act = (id: string, action: string, body: unknown = {}) => call("POST", `/sessions/${encodeURIComponent(id)}/${action}`, body);
  return {
    async start(opts: StartOpts) { await act(opts.id, "start", opts); },
    async send(id: string, text: string) { await act(id, "send", { text }); },
    async answer(id: string, requestId: string, answer: PermissionAnswer) { return (await act(id, "answer", { requestId, answer })).ok === true; },
    async interrupt(id: string) { await act(id, "interrupt"); },
    async stop(id: string) { await act(id, "stop"); },
    async list(): Promise<Record<string, SessionStatus>> { return (await call("GET", "/sessions")).sessions; },
    async events(after: number, waitMs: number): Promise<SessionEvent[]> {
      const wait = Math.min(Math.max(0, waitMs), MAX_WAIT_MS);
      return (await call("GET", `/events?after=${after}&wait=${wait}`, undefined, wait + 10_000)).events;
    },
  };
}
