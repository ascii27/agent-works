import type { IncomingMessage, ServerResponse } from "node:http";
import type { Harness } from "./harness.ts";
import { readBody, runCommand, send } from "./daemon.ts";

/** The only `harness` commands an agent may run. Shipping, deploys of other branches, abandon and the rest are Michael's. */
export const AGENT_COMMANDS = ["ready", "deployed", "deploy-failed", "no-deploy", "note", "progress", "status", "siblings"] as const;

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
      if (req.method === "POST" && path === "/hook") {
        const body = await readBody(req, MAX_BODY);
        send(res, 200, { ok: true }); // never block Claude on harness work
        await h.onHook(body.ticket, body.event, body.payload).catch((e) => h.store.log(body.ticket ?? null, "hook-error", String(e)));
        return;
      }
      if (req.method === "POST" && path === "/cmd") {
        const body = await readBody(req, MAX_BODY);
        const cmd = String(body.cmd ?? "");
        if (!(AGENT_COMMANDS as readonly string[]).includes(cmd)) return forbidden(res);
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

/**
 * Replays hook events the agent machine spooled while the daemon was unreachable, in order, once.
 * Runs each time the tunnel comes up. Works on any Host (the dev VM over SSH, or this machine).
 */
export async function replayRemoteSpool(h: Harness): Promise<void> {
  const spool = `${h.host.paths.harnessHome}/spool/events.jsonl`;
  const tmp = spool + ".replaying";
  if (!(await h.host.exists(spool))) return;
  // mv is atomic: hooks that fire during the replay start a new spool instead of being lost.
  await h.host.run("mv", ["-f", spool, tmp]);
  const lines = ((await h.host.readFile(tmp)) ?? "").split("\n").filter(Boolean);
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      await h.onHook(ev.ticket, ev.event, ev.payload);
    } catch {
      /* ignore malformed */
    }
  }
  await h.host.rm(tmp);
  if (lines.length) h.store.log(null, "spool-replayed", `${lines.length} event(s) from ${h.host.name}`);
}
