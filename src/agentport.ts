import type { IncomingMessage, ServerResponse } from "node:http";
import type { Harness } from "./harness.ts";
import { readBody, runCommand, send } from "./daemon.ts";

/** The only `harness` commands an agent may run. Shipping, deploys of other branches, abandon and the rest are Michael's. */
export const AGENT_COMMANDS = ["ready", "deployed", "deploy-failed", "no-deploy", "note", "progress", "status", "siblings"] as const;

/**
 * What the agent port accepts. On the dev VM (remote) only AGENT_COMMANDS. In Mac mode agents also keep
 * `ship` (on the user's "ship it" in the pane) and `deploy` (a redeploy the user asks for), as before the agent port.
 */
export function agentCommands(remote: boolean): readonly string[] {
  return remote ? AGENT_COMMANDS : [...AGENT_COMMANDS, "ship", "deploy"];
}

/** Agent hook payloads are clipped by bin/harness-hook.mjs; anything near this is not one of ours. */
const MAX_BODY = 4 * 1024 * 1024;

/**
 * The agent port: what the agents' hook and `harness` CLI reach, on 127.0.0.1:<agentPort>
 * (on the dev VM, through the reverse SSH tunnel). It serves POST /hook and the agent commands, and nothing else:
 * no board, no web key, no state.
 */
export function agentHandler(h: Harness): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const forbidden = (res: ServerResponse, message = "not allowed from an agent") => send(res, 403, { ok: false, message });
  return async (req, res) => {
    try {
      const port = h.cfg.agentPort;
      // Only the agents' own tools: a loopback Host (not a rebound DNS name), and no browser page (browsers send Origin).
      const host = String(req.headers.host ?? "");
      if ((host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) || req.headers.origin !== undefined) return forbidden(res, "forbidden");
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (req.method === "POST" && path === "/hook") return serveHook(h, req, res);
      if (req.method === "POST" && path === "/cmd") {
        const body = await readBody(req, MAX_BODY);
        const cmd = String(body.cmd ?? "");
        if (!agentCommands(h.cfg.dev !== null).includes(cmd)) return forbidden(res);
        const ticket = typeof body.ticket === "string" ? body.ticket : "";
        if (!h.store.activeTickets().some((t) => t.identifier === ticket)) return forbidden(res, `not an active ticket: ${ticket || "(none)"}`);
        const args = Array.isArray(body.args) ? body.args.map(String) : [];
        return send(res, 200, await runCommand(h, cmd, ticket, args, true));
      }
      forbidden(res);
    } catch (e) {
      if (!res.headersSent) send(res, 500, { ok: false, message: (e as Error).message });
    }
  };
}

/** POST /hook from bin/harness-hook.mjs: answer at once, then hand the event to the harness. */
export async function serveHook(h: Harness, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req, MAX_BODY);
  send(res, 200, { ok: true }); // never block Claude on harness work
  await h.onHook(body.ticket, body.event, body.payload).catch((e) => h.store.log(body.ticket ?? null, "hook-error", String(e)));
}

/** One replay at a time per harness, so a flapping tunnel can't replay the same file twice. */
const replays = new WeakMap<Harness, Promise<void>>();

/**
 * Replays hook events the agent machine spooled while the daemon was unreachable, in order, once.
 * Runs each time the tunnel comes up. Works on any Host (the dev VM over SSH, or this machine).
 */
export function replayRemoteSpool(h: Harness): Promise<void> {
  const next = (replays.get(h) ?? Promise.resolve()).catch(() => {}).then(() => replayOnce(h));
  replays.set(h, next);
  return next;
}

async function replayOnce(h: Harness): Promise<void> {
  const spool = `${h.host.paths.harnessHome}/spool/events.jsonl`;
  const tmp = spool + ".replaying";
  // A replay that failed after its mv left this behind; its events come before anything in the spool now.
  let n = (await h.host.exists(tmp)) ? await replayFile(h, tmp) : 0;
  if (await h.host.exists(spool)) {
    // mv is atomic: hooks that fire during the replay start a new spool instead of being lost.
    await h.host.run("mv", ["-f", spool, tmp]);
    n += await replayFile(h, tmp);
  }
  if (n) h.store.log(null, "spool-replayed", `${n} event(s) from ${h.host.name}`);
}

/** Replays one file (known to exist) and removes it. If reading fails it stays, for the next replay. */
async function replayFile(h: Harness, file: string): Promise<number> {
  // Over SSH a failed `cat` reads as null too: never treat that as empty, or the rm below would lose the events.
  const text = await h.host.readFile(file);
  if (text === null) throw new Error(`could not read ${file} on ${h.host.name}`);
  const lines = text.split("\n").filter(Boolean);
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      await h.onHook(ev.ticket, ev.event, ev.payload);
    } catch {
      /* ignore malformed */
    }
  }
  await h.host.rm(file);
  return lines.length;
}
