import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { HARNESS_HOME, loadConfig } from "./config.ts";
import { exec } from "./exec.ts";
import { webKey, webUrl } from "./web.ts";
import { DEFAULT_USER, setLogin } from "./login.ts";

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

/** Mac mode: the daemon runs detached in this tmux session's `daemon` window. */
const TMUX_SESSION = "agent-works";
const DAEMON_WINDOW = "daemon";

async function daemonWindowExists(): Promise<boolean> {
  const r = await exec("tmux", ["list-windows", "-t", `=${TMUX_SESSION}`, "-F", "#{window_name}"]);
  return r.code === 0 && r.stdout.split("\n").includes(DAEMON_WINDOW);
}

async function start() {
  const cfg = await loadConfig();
  const url = webUrl(cfg.port, webKey(HARNESS_HOME), cfg.publicHost);
  if (cfg.dev) {
    // With a dev VM this is the control VM, where systemd runs the daemon (agent-works.service).
    console.log(`Here the daemon is the agent-works systemd unit: \`sudo systemctl restart agent-works\` to restart it.`);
    console.log(`Agent Works (web): ${url}`);
    return;
  }
  // The daemon reads the key from .env itself. It never goes on tmux's command line,
  // where any process on the machine could read it with ps.
  if (!readEnvFile().get("LINEAR_API_KEY")) {
    console.error(`LINEAR_API_KEY is not in ${join(HARNESS_HOME, ".env")}. Put LINEAR_API_KEY=... there (harness start doesn't pass it on a command line).`);
    process.exit(1);
  }
  if (!(await daemonUp())) {
    const env = ["-e", `HARNESS_PORT=${cfg.port}`];
    if (process.env.HARNESS_CONFIG) env.push("-e", `HARNESS_CONFIG=${process.env.HARNESS_CONFIG}`);
    if (process.env.HARNESS_HOME) env.push("-e", `HARNESS_HOME=${process.env.HARNESS_HOME}`);
    const cmd = `${HARNESS_BIN} daemon; echo 'daemon exited — press enter'; read`;
    if (await daemonWindowExists()) await exec("tmux", ["kill-window", "-t", `${TMUX_SESSION}:=${DAEMON_WINDOW}`]);
    const hasSession = (await exec("tmux", ["has-session", "-t", `=${TMUX_SESSION}`])).code === 0;
    const r = hasSession
      ? await exec("tmux", ["new-window", "-d", "-t", `${TMUX_SESSION}:`, "-n", DAEMON_WINDOW, ...env, cmd])
      : await exec("tmux", ["new-session", "-d", "-s", TMUX_SESSION, "-n", DAEMON_WINDOW, ...env, cmd]);
    if (r.code !== 0) {
      console.error(`Couldn't start the daemon in tmux: ${(r.stderr || r.stdout).trim()}`);
      process.exit(1);
    }
    console.log(`Started the daemon in tmux (\`tmux attach -t ${TMUX_SESSION}\` to see its output).`);
  } else {
    console.log("The daemon is already running.");
  }
  console.log(`Agent Works (web): ${url}  (or run \`harness web\`)`);
}

async function stop() {
  const cfg = await loadConfig();
  try {
    await api("/shutdown", {});
  } catch {}
  if (!cfg.dev && (await daemonWindowExists())) await exec("tmux", ["kill-window", "-t", `${TMUX_SESSION}:=${DAEMON_WINDOW}`]);
  console.log("Stopped the daemon.");
}

const USAGE = `Agent Works (run as "harness" or "agent-works")

Operator commands:
  harness start                 start the daemon (detached, in tmux) and print the board's URL
  harness stop                  stop the daemon
  harness daemon                run the daemon in the foreground
  harness web                   open Agent Works, the web board, in your browser
  harness password [user]       set the board's username (default ${DEFAULT_USER}) and password, for phones and other browsers
  harness poll                  poll Linear now

Ticket commands (ticket defaults to $HARNESS_TICKET inside agent sessions):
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

/** Reads a line without echoing it on a terminal; from a pipe, reads the first line. */
async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let data = "";
    for await (const c of stdin) data += c;
    return data.split(/\r?\n/)[0];
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve) => {
    let s = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(s);
        }
        if (ch === "\u0003") process.exit(130);
        s = ch === "\u007f" || ch === "\b" ? s.slice(0, -1) : s + ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** `harness password [user]`: sets the board login; the daemon reads it on the next sign-in, no restart. */
async function password(user: string) {
  const pw = await readSecret(`New password for ${user}: `);
  if (process.stdin.isTTY && (await readSecret("Again: ")) !== pw) {
    console.error("The passwords don't match. Nothing changed.");
    process.exit(1);
  }
  setLogin(HARNESS_HOME, user, pw);
  console.log(`Board login saved: sign in as ${user}. Browsers signed in with the old password are signed out.`);
}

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
    case "password":
      return password(rest[0] ?? DEFAULT_USER);
    case "daemon": {
      const { startDaemon } = await import("./daemon.ts");
      return startDaemon();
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
