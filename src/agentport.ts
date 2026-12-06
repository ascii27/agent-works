import type { IncomingMessage, ServerResponse } from "node:http";
import type { Harness } from "./harness.ts";
import { readBody, runCommand, send } from "./daemon.ts";

/** The only `harness` commands an agent may run. Shipping, deploys of other branches, abandon and the rest are Michael's. */
export const AGENT_COMMANDS = ["ready", "deployed", "deploy-failed", "no-deploy", "note", "progress", "status", "siblings"] as const;

/**
 * What the agent port accepts. On the dev VM (remote) only AGENT_COMMANDS. In Mac mode agents also keep
 * `ship` (on the user's "ship it" in the session) and `deploy` (a redeploy the user asks for), as before the agent port.
 */
export function agentCommands(remote: boolean): readonly string[] {
  return remote ? AGENT_COMMANDS : [...AGENT_COMMANDS, "ship", "deploy"];
}

/** An agent command is a few words; anything near this is not one of ours. */
const MAX_BODY = 4 * 1024 * 1024;

/**
 * The agent port: what the agents' `harness` CLI reaches, on 127.0.0.1:<agentPort>
 * (on the dev VM, through the reverse SSH tunnel). It serves the agent commands and nothing else:
 * no board, no web key, no state. (What the sessions do comes from the runner's events, not from hooks.)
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
      if (req.method === "POST" && path === "/cmd") {
        const body = await readBody(req, MAX_BODY);
        const cmd = String(body.cmd ?? "");
        if (!agentCommands(h.cfg.dev !== null).includes(cmd)) return forbidden(res);
        const ticket = typeof body.ticket === "string" ? body.ticket : "";
        if (!h.store.activeTickets().some((t) => t.identifier === ticket)) return forbidden(res, `not an active ticket: ${ticket || "(none)"}`);
        const args = Array.isArray(body.args) ? body.args.map(String) : [];
        return send(res, 200, await runCommand(h, cmd, ticket, args, true));
      }
      send(res, 404, { ok: false, message: "not found" });
    } catch (e) {
      if (!res.headersSent) send(res, 500, { ok: false, message: (e as Error).message });
    }
  };
}
