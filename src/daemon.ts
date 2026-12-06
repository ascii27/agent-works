import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, renameSync, unlinkSync, watchFile, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configPath, HARNESS_HOME, loadConfig } from "./config.ts";
import { Store } from "./store.ts";
import { Linear } from "./linear.ts";
import { SessionRunner } from "./sessions.ts";
import { remoteSessions } from "./runner-http.ts";
import { makeGit } from "./git.ts";
import { localHost, sshHost } from "./host.ts";
import { Harness, type CmdResult, type Deps } from "./harness.ts";
import { slackEnabled } from "./eva.ts";
import { handleWeb, sameOrigin, webKey, webUrl } from "./web.ts";
import { agentHandler, replayRemoteSpool, serveHook } from "./agentport.ts";
import { superviseTunnel } from "./tunnel.ts";

export const SPOOL_FILE = join(HARNESS_HOME, "spool", "events.jsonl");
export const PID_FILE = join(HARNESS_HOME, "daemon.pid");

export function readBody(req: IncomingMessage, maxBytes = Infinity): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > maxBytes) {
        reject(new Error("request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

export function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

/** `fromAgent`: the command came from inside the ticket's own agent pane (the CLI defaulted to $HARNESS_TICKET). */
export async function runCommand(h: Harness, cmd: string, ticket: string | undefined, args: string[], fromAgent = false): Promise<CmdResult> {
  const need = () => {
    if (!ticket) throw new Error("no ticket given (pass one, or run inside an agent pane where HARNESS_TICKET is set)");
    return ticket;
  };
  switch (cmd) {
    case "ready":
      return h.ready(need());
    case "ship":
      return h.ship(need());
    case "deploy": {
      const t = h.store.getTicket(need());
      if (t && h.store.leaseHolder(t.repo) !== t.identifier) return { ok: true, message: await h.requestDeploy(t.identifier, fromAgent) };
      return h.deployTicket(need(), { reply: fromAgent });
    }
    case "deployed":
      return h.deployed(need(), args.join(" "));
    case "deploy-failed":
      return h.deployFailed(need(), args.join(" "));
    case "no-deploy":
      return h.noDeploy(need(), args.join(" "));
    case "take-deploy":
      return h.takeDeploy(need());
    case "note":
      return h.note(need(), args.join(" "));
    case "progress":
      return h.progress(need(), args.join(" "));
    case "status":
      return h.status(need());
    case "siblings":
      return h.siblingsText(need());
    case "abandon":
      return h.abandon(need());
    case "restart":
      return h.restart(need());
    case "nudge": {
      const sent = await h.deliverNudges(need(), true);
      return { ok: true, message: sent ? "Delivered pending messages." : "Nothing delivered." };
    }
    case "poll":
      await h.pollOnce();
      return { ok: true, message: "Polled Linear." };
    default:
      return { ok: false, message: `unknown command ${cmd}` };
  }
}

async function replaySpool(h: Harness) {
  if (!existsSync(SPOOL_FILE)) return;
  const tmp = SPOOL_FILE + ".replaying";
  renameSync(SPOOL_FILE, tmp);
  const lines = readFileSync(tmp, "utf8").split("\n").filter(Boolean);
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      await h.onHook(ev.ticket, ev.event, ev.payload);
    } catch {
      /* ignore malformed */
    }
  }
  unlinkSync(tmp);
  h.store.log(null, "spool-replayed", `${lines.length} event(s)`);
}

export async function startDaemon(overrides: Partial<Deps> = {}): Promise<Harness> {
  const cfg = await loadConfig();
  const apiKey = process.env.LINEAR_API_KEY;
  if (!apiKey && !overrides.linear) throw new Error("LINEAR_API_KEY is not set (create a personal API key in Linear → Settings → API)");
  const store = new Store(join(HARNESS_HOME, "state.db"));
  // With a dev VM, the agents (worktrees, sessions) live there: the daemon reaches its files over SSH and its
  // session runner through the tunnel. The runner reads Claude's token from its own file; control never sends it.
  const host = cfg.dev ? sshHost({ dest: cfg.dev.ssh, userHome: cfg.dev.userHome, node: cfg.dev.node }) : localHost;
  const sessions = cfg.dev
    ? remoteSessions({ baseUrl: "http://127.0.0.1:" + cfg.dev.runnerPort, tokenFile: join(HARNESS_HOME, "runner-token") })
    : new SessionRunner({ logFile: join(HARNESS_HOME, "runner", "events.jsonl") }); // Mac: Claude's own login, no token file
  const h = new Harness(cfg, store, {
    linear: overrides.linear ?? new Linear(apiKey!, cfg.linearStates),
    host,
    git: makeGit(host),
    sessions,
    ...overrides,
  });

  await h.recover();
  await replaySpool(h);
  const key = webKey(HARNESS_HOME);

  const server = createServer(boardHandler(h, key));

  // Behind exe.dev's HTTPS proxy the board must be reachable from outside; otherwise it stays on loopback.
  const boardAddr = cfg.publicHost ? "0.0.0.0" : "127.0.0.1";
  await listen(server, cfg.port, boardAddr);
  // The agents' hook and CLI: always loopback. Remote agents reach it through the reverse SSH tunnel.
  await listen(createServer(agentHandler(h)), cfg.agentPort, "127.0.0.1");
  writeFileSync(PID_FILE, String(process.pid));
  console.log(`Agent Works daemon listening on ${boardAddr}:${cfg.port} (agents on 127.0.0.1:${cfg.agentPort}); polling every ${cfg.pollIntervalSec}s`);
  console.log(`Agent Works: ${webUrl(cfg.port, key, cfg.publicHost)}`);
  if (cfg.dev) {
    const tunnel = superviseTunnel({
      dest: cfg.dev.ssh,
      agentPort: cfg.agentPort,
      runnerPort: cfg.dev.runnerPort,
      onUp: () => replayRemoteSpool(h),
      log: (s) => store.log(null, "tunnel", s),
    });
    process.on("exit", () => tunnel.stop()); // don't leave ssh holding the dev VM's agent port
  }
  console.log(slackStatus(h));
  if (/^eva:/m.test(readFileSync(configPath(), "utf8")) || process.env.HERMES_API_KEY) {
    console.log("Note: the eva: block and HERMES_API_KEY are no longer used. Agent Works talks to Eva over Slack now (ASC-95); see README.");
  }
  // Replies come in over Socket Mode. With Slack off, incoming messages are ignored.
  h.restartSlackListener();

  const loop = async () => {
    await h.pollOnce();
    setTimeout(loop, cfg.pollIntervalSec * 1000);
  };
  void loop();
  // config.yaml is the source of truth: pick up edits made by hand or by the web board's settings.
  watchFile(configPath(), { interval: 1500 }, async (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    try {
      const before = JSON.stringify(h.cfg);
      const restart = h.applyConfig(await loadConfig());
      h.configError = null;
      if (JSON.stringify(h.cfg) !== before) store.log(null, "config-reloaded", restart.length ? `restart needed for ${restart.join(", ")}` : "applied");
    } catch (e) {
      // loadConfig prefixes the path and the YAML parser appends an excerpt; keep the readable first line.
      h.configError = (e as Error).message.replace(/^[^\n]*?config\.ya?ml: /, "").split("\n")[0].replace(/:$/, "");
      store.log(null, "config-error", h.configError);
    }
  });
  setInterval(() => void h.tick().catch((e) => store.log(null, "tick-error", String(e))), 5000);
  return h;
}

/**
 * The board: the web page (behind the web key) and this machine's own `harness` CLI. Agents on the dev VM never
 * come here (see agentport.ts). In Mac mode, sessions started before the agent port existed still post hooks here.
 */
export function boardHandler(h: Harness, key: string): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      const { cfg, store } = h;
      const url = new URL(req.url ?? "/", "http://localhost");
      // Only this machine's own tools and our own web page may talk to the daemon.
      if (!sameOrigin(req, cfg.port, cfg.publicHost)) return send(res, 403, { ok: false, message: "forbidden" });
      if (await handleWeb(h, key, req, res)) return;
      // The routes below have no web key: only this machine's own CLI, never the public host.
      if (!fromThisMachine(req, cfg.port)) return send(res, 403, { ok: false, message: "forbidden" });
      if (req.method === "GET" && url.pathname === "/state") return send(res, 200, h.snapshot());
      if (req.method === "GET" && url.pathname === "/alerts") {
        const n = store.activeTickets().filter((t) => t.alert).length;
        return send(res, 200, n ? `⚠ ${n} need you` : "");
      }
      if (req.method === "POST" && url.pathname === "/hook" && cfg.dev === null) {
        // Same rule as the agent port: the hook script never sends Origin; a browser page always does.
        if (req.headers.origin !== undefined) return send(res, 403, { ok: false, message: "forbidden" });
        return serveHook(h, req, res);
      }
      if (req.method === "POST" && url.pathname === "/cmd") {
        const body = await readBody(req);
        const r = await runCommand(h, body.cmd, body.ticket, body.args ?? [], body.fromAgent === true);
        return send(res, 200, r);
      }
      if (req.method === "POST" && url.pathname === "/shutdown") {
        send(res, 200, { ok: true });
        setTimeout(() => process.exit(0), 100);
        return;
      }
      send(res, 404, { ok: false, message: "not found" });
    } catch (e) {
      if (!res.headersSent) send(res, 500, { ok: false, message: (e as Error).message });
    }
  };
}

function listen(server: Server, port: number, addr: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, addr, () => resolve());
  });
}

/** A request from this machine's own tools: over loopback, addressed to the loopback board (not the public host). */
export function fromThisMachine(req: IncomingMessage, port: number): boolean {
  const a = req.socket.remoteAddress ?? "";
  const loopback = a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
  // A proxy on this machine (whatever exe.dev's does) relays someone else's request over loopback.
  const forwarded = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"].some((k) => req.headers[k] !== undefined);
  return loopback && !forwarded && sameOrigin(req, port, null);
}

function slackStatus(h: Harness): string {
  const c = h.cfg.slack;
  const bot = process.env.AGENT_WORKS_SLACK_BOT_TOKEN;
  if (!slackEnabled(c, bot)) {
    const why = !c.enabled ? "slack.enabled is false" : !c.channel ? "set slack.channel in config.yaml" : "set AGENT_WORKS_SLACK_BOT_TOKEN in .env";
    return `Eva over Slack is off (${why})`;
  }
  const missing = [
    !process.env.AGENT_WORKS_SLACK_APP_TOKEN && "AGENT_WORKS_SLACK_APP_TOKEN (replies)",
    !c.eva && "slack.eva (Eva's user id)",
    !c.michael && "slack.michael (your user id)",
  ].filter(Boolean);
  return `Posting to Eva in Slack channel ${c.channel} (every ${c.settleSec}s)${missing.length ? `; not set: ${missing.join(", ")}` : "; listening for replies"}`;
}
