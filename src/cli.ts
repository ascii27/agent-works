import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { HARNESS_HOME, loadConfig } from "./config.ts";
import { tmux } from "./tmux.ts";
import { exec } from "./exec.ts";
import { webKey, webUrl } from "./web.ts";

const BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");
const HARNESS_BIN = `${JSON.stringify(process.execPath)} ${JSON.stringify(join(BIN_DIR, "harness.mjs"))}`;

/** <data folder>/.env as KEY → VALUE. */
function readEnvFile(): Map<string, string> {
  const f = join(HARNESS_HOME, ".env");
  const vars = new Map<string, string>();
  if (!existsSync(f)) return vars;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m) vars.set(m[1], m[2].replace(/^["']|["']$/g, ""));
  }
  return vars;
}

/** Load <data folder>/.env without overriding the real environment. */
function loadEnvFile() {
  for (const [k, v] of readEnvFile()) if (process.env[k] === undefined) process.env[k] = v;
}

async function port(): Promise<number> {
  if (process.env.HARNESS_PORT) return Number(process.env.HARNESS_PORT);
  return (await loadConfig()).port;
}

export async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${await port()}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as T;
}

async function daemonUp(): Promise<boolean> {
  try {
    await api("/state");
    return true;
  } catch {
    return false;
  }
}

async function start() {
  const cfg = await loadConfig();
  // The daemon and dashboard read the key from .env themselves. It never goes on tmux's command line,
  // where any process on the machine could read it with ps.
  if (!readEnvFile().get("LINEAR_API_KEY")) {
    console.error(`LINEAR_API_KEY is not in ${join(HARNESS_HOME, ".env")}. Put LINEAR_API_KEY=... there (harness start doesn't pass it on a command line).`);
    process.exit(1);
  }
  const s = cfg.tmuxSession;
  const env = ["-e", `HARNESS_PORT=${cfg.port}`];
  if (process.env.HARNESS_CONFIG) env.push("-e", `HARNESS_CONFIG=${process.env.HARNESS_CONFIG}`);
  if (process.env.HARNESS_HOME) env.push("-e", `HARNESS_HOME=${process.env.HARNESS_HOME}`);

  if (!(await tmux.hasSession(s))) {
    await exec("tmux", ["new-session", "-d", "-s", s, "-n", "dashboard", ...env, `${HARNESS_BIN} dashboard`]);
  } else if (!(await tmux.windowExists(s, "dashboard"))) {
    await exec("tmux", ["new-window", "-t", `${s}:0`, "-n", "dashboard", ...env, `${HARNESS_BIN} dashboard`]);
  }
  if (!(await daemonUp())) {
    if (await tmux.windowExists(s, "_daemon")) await tmux.killWindow(s, "_daemon");
    // Daemon lives in its own window so quitting the dashboard never stops it.
    await exec("tmux", ["new-window", "-d", "-t", `${s}:99`, "-n", "_daemon", ...env, `${HARNESS_BIN} daemon; echo 'daemon exited — press enter'; read`]);
  }
  await exec("tmux", ["set-option", "-t", s, "status-interval", "5"]);
  await exec("tmux", [
    "set-option", "-t", s, "status-right",
    `#[fg=yellow,bold]#(${JSON.stringify(process.execPath)} ${JSON.stringify(join(BIN_DIR, "harness-alerts.mjs"))} ${cfg.port})#[default] │ prefix+0 dashboard │ %H:%M`,
  ]);
  await exec("tmux", ["set-option", "-t", s, "status-right-length", "80"]);
  // Click a pane to focus it / drag borders to resize (session-scoped).
  await exec("tmux", ["set-option", "-t", s, "mouse", "on"]);
  console.log(`Agent Works (web): ${webUrl(cfg.port, webKey(HARNESS_HOME), cfg.publicHost)}  (or run \`harness web\`)`);

  if (process.env.TMUX) spawnSync("tmux", ["switch-client", "-t", `${s}:dashboard`], { stdio: "inherit" });
  else spawnSync("tmux", ["attach-session", "-t", `${s}:dashboard`], { stdio: "inherit" });
}

async function stop() {
  const cfg = await loadConfig();
  try {
    await api("/shutdown", {});
  } catch {}
  await tmux.killWindow(cfg.tmuxSession, "dashboard");
  await tmux.killWindow(cfg.tmuxSession, "_daemon");
  console.log("Stopped daemon and dashboard. Agent windows were left running; `harness start` picks them back up.");
}

const USAGE = `Agent Works (run as "harness" or "agent-works")

Operator commands:
  harness start                 start daemon + dashboard in tmux and attach
  harness stop                  stop daemon + dashboard (agent sessions keep running)
  harness dashboard             run the dashboard UI (normally in tmux window 0)
  harness daemon                run the daemon in the foreground
  harness web                   open Agent Works, the web board, in your browser
  harness poll                  poll Linear now
  harness jump <ticket>         switch tmux to the ticket's agent pane
  harness grid                  tile all agents in one "agents" window (new agents join it)
  harness ungrid                put each agent back in its own window

Ticket commands (ticket defaults to $HARNESS_TICKET inside agent panes):
  harness ready [ticket]        push, draft PR, deploy, ask the user to verify
  harness ship [ticket]         rebase, CI, squash-merge, cleanup
  harness note [ticket] "text"  comment on the Linear ticket (and tell Eva in Slack)
  harness progress [ticket] "text"  a short update for Eva in the ticket's Slack thread
  harness status [ticket]       ticket state
  harness siblings [ticket]     other active work in the same repo
  harness deploy [ticket]       have the agent redeploy this branch per CLAUDE.md (queues if another branch is deployed)
  harness take-deploy [ticket]  deploy this ticket now (queues whoever is currently deployed)
  harness deployed <url> "result"  (agent) report the branch is live at <url>, with what the deploy checks showed
  harness no-deploy "why"       (agent) report that, per CLAUDE.md, this change needs no deploy
  harness deploy-failed "why"   (agent) report the deploy couldn't be done (flags it; no review until it's fixed)
  harness nudge [ticket]        deliver queued [harness] messages now
  harness restart [ticket]      restart/resume the claude session (or retry a failed start)
  harness abandon [ticket]      stop work, close session, keep branch
`;

const TICKET_RE = /^[A-Z][A-Z0-9]*-\d+$/;

async function main() {
  loadEnvFile();
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return;
    case "start":
      return start();
    case "stop":
      return stop();
    case "web": {
      const url = webUrl(await port(), webKey(HARNESS_HOME), (await loadConfig()).publicHost);
      if (!(await daemonUp())) console.error("The daemon isn't running yet. Run `harness start` first.");
      console.log(url);
      spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore" });
      return;
    }
    case "daemon": {
      const { startDaemon } = await import("./daemon.ts");
      return startDaemon();
    }
    case "dashboard": {
      const { runDashboard } = await import("./dashboard.tsx");
      return runDashboard();
    }
    case "jump": {
      const cfg = await loadConfig();
      const snap = await api("/state");
      const t = snap.tickets.find((x: any) => x.identifier === rest[0]);
      if (!t?.pane_id) {
        console.error(`No agent pane for ${rest[0]}`);
        process.exit(1);
      }
      await tmux.focus(t.pane_id);
      if (!process.env.TMUX) spawnSync("tmux", ["attach-session", "-t", cfg.tmuxSession], { stdio: "inherit" });
      return;
    }
    default: {
      let ticket = process.env.HARNESS_TICKET;
      let args = rest;
      let fromAgent = !!ticket;
      if (rest[0] && TICKET_RE.test(rest[0])) {
        ticket = rest[0];
        args = rest.slice(1);
        fromAgent = false;
      }
      let r: { ok: boolean; message: string };
      try {
        r = await api("/cmd", { cmd, ticket, args, fromAgent });
      } catch {
        console.error("The Agent Works daemon is not running (start it with `harness start`).");
        process.exit(2);
      }
      (r.ok ? console.log : console.error)(r.message);
      process.exit(r.ok ? 0 : 1);
    }
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
