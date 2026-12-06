import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { Harness } from "./harness.ts";
import { readTimeline, lastAssistantText } from "./transcript.ts";
import { PROJECT_COLORS, viewTicket } from "./view.ts";
import { runCommand } from "./daemon.ts";
import { configPath, loadConfig } from "./config.ts";
import {
  checkRepo,
  maskKey,
  PERMISSION_MODES,
  readForm,
  RESTART_FIELDS,
  tildify,
  validateForm,
  writeForm,
  writeLinearKey,
  SECRETS,
  writeSecret,
} from "./settings.ts";
import { checkSlack } from "./slack.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = join(ROOT, "web");
/** Third-party browser files served from node_modules (path under /vendor/ → file). */
const VENDOR: Record<string, string> = {
  "xterm.js": join(ROOT, "node_modules/@xterm/xterm/lib/xterm.js"),
  "xterm.css": join(ROOT, "node_modules/@xterm/xterm/css/xterm.css"),
};
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const COOKIE = "harness_key";

/** The secret that gates the web UI. The browser can type into Claude sessions, so nothing else on the machine should. */
export function webKey(home: string): string {
  const file = join(home, "web-key");
  if (existsSync(file)) {
    const k = readFileSync(file, "utf8").trim();
    if (k) return k;
  }
  mkdirSync(dirname(file), { recursive: true });
  const k = randomBytes(24).toString("hex");
  writeFileSync(file, k + "\n", { mode: 0o600 });
  return k;
}

export function webUrl(port: number, key: string, publicHost: string | null = null) {
  return publicHost ? `https://${publicHost}/?key=${key}` : `http://127.0.0.1:${port}/?key=${key}`;
}

/**
 * Rejects requests that didn't come from our own origin (DNS rebinding, cross-site POSTs). Applies to every route.
 * With a public host (the board behind exe.dev's HTTPS proxy), that host and its https origin count as ours too.
 */
export function sameOrigin(req: IncomingMessage, port: number, publicHost: string | null = null): boolean {
  const ok = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const host = String(req.headers.host ?? "");
  if (!ok.has(host) && !(publicHost && host === publicHost)) return false;
  const origin = req.headers.origin;
  if (origin && !ok.has(origin.replace(/^https?:\/\//, "")) && !(publicHost && origin === `https://${publicHost}`)) return false;
  return true;
}

function keyMatches(given: string | undefined, key: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieKey(req: IncomingMessage): string | undefined {
  const m = String(req.headers.cookie ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]+)`));
  return m?.[1];
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readJson(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1_000_000) req.destroy();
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

function serveFile(res: ServerResponse, file: string) {
  if (!existsSync(file)) return json(res, 404, { ok: false, message: "not found" });
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
  res.end(readFileSync(file));
}

const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** Everything the board needs in one call. */
export async function webState(h: Harness) {
  const projects = h.cfg.projects.map((p, i) => ({ name: p.linearProject, color: PROJECT_COLORS[i % PROJECT_COLORS.length] }));
  const active = h.store.activeTickets();
  const tickets = [];
  for (const t of active) {
    const events = readTimeline(h.transcriptFile(t));
    const ask = t.ask ? JSON.parse(t.ask) : null;
    tickets.push(
      viewTicket(t, {
        lastMessage: lastAssistantText(events),
        permissionOptions: ask?.kind === "permission" ? await h.permissionChoices(t.identifier) : [],
        deployHolder: h.store.leaseHolder(t.repo),
      }),
    );
  }
  const since = startOfToday();
  const shippedToday = h.store
    .allTickets()
    .filter((t) => t.state === "done" && t.updated_at >= since)
    .sort((a, b) => b.updated_at - a.updated_at)
    .map((t) => ({ identifier: t.identifier, title: t.title, project: t.project }));
  return {
    projects,
    tickets,
    shippedToday,
    lastPollError: h.lastPollError,
    configError: h.configError,
    nextPollAt: h.nextPollAt,
    events: h.store.recentEvents(12).map(({ ticket, kind, detail, at }) => ({ ticket, kind, detail, at })),
  };
}

/** Commands the web UI may run through /api/act: a subset of the CLI's, plus Stop (interrupt the agent's turn). */
const WEB_CMDS = new Set(["ship", "deploy", "take-deploy", "restart", "abandon", "nudge", "poll", "interrupt"]);

async function act(h: Harness, body: any) {
  const id: string | undefined = body.ticket;
  const need = () => {
    if (!id || !h.store.getTicket(id)) throw new Error(`unknown ticket ${id}`);
    return id;
  };
  switch (body.action) {
    case "answer":
      return h.answerQuestion(need(), Array.isArray(body.answers) ? body.answers : []);
    case "permission":
      return h.answerPermission(need(), Number(body.option), body.message);
    case "send":
      return h.sendMessage(need(), String(body.text ?? ""));
    case "cmd":
      if (!WEB_CMDS.has(body.cmd)) return { ok: false, message: `not allowed: ${body.cmd}` };
      if (body.cmd === "interrupt") return h.interrupt(need());
      return runCommand(h, body.cmd, id, []);
    default:
      return { ok: false, message: `unknown action ${body.action}` };
  }
}

/** The settings form's data: the config file's values, plus what the form needs to explain them. */
/** The repo check runs where the agents work; an unreachable dev VM reads as a missing repo, not an error. */
const repoCheck = (h: Harness, repo: string, baseBranch: string) =>
  checkRepo(h.host, repo, baseBranch, h.cfg.dev?.userHome ?? null).catch(() => ({ exists: false, git: false, branch: false, deploy: false }));

export async function readSettings(h: Harness, file = configPath()) {
  const form = readForm(file);
  const onFile = await loadConfig().catch(() => null);
  const active = h.store.activeTickets();
  return {
    form,
    file: tildify(file),
    permissionModes: PERMISSION_MODES,
    linearKey: maskKey(process.env.LINEAR_API_KEY),
    slackBotToken: maskKey(process.env.AGENT_WORKS_SLACK_BOT_TOKEN, "xoxb-"),
    slackAppToken: maskKey(process.env.AGENT_WORKS_SLACK_APP_TOKEN, "xapp-"),
    slackListening: h.slackListening(),
    // Saved, but the running daemon still uses the old value until it restarts.
    restartNeeded: onFile ? RESTART_FIELDS.filter((k) => onFile[k] !== h.cfg[k]) : [],
    running: Object.fromEntries(RESTART_FIELDS.map((k) => [k, k === "worktreeRoot" ? tildify(h.cfg[k]) : h.cfg[k]])),
    checks: await Promise.all(form.projects.map((p) => repoCheck(h, p.repo, p.baseBranch))),
    busyProjects: [...new Set(active.map((t) => t.project))],
  };
}

/** Saves the settings form to config.yaml (and the Linear key to .env), then applies it to the running harness. */
export async function saveSettings(h: Harness, body: any, file = configPath()) {
  const { form, config } = validateForm(body?.settings);
  const names = new Set(config.projects.map((p) => p.linearProject));
  const stranded = h.store.activeTickets().filter((t) => !names.has(t.project));
  if (stranded.length) {
    const ids = stranded.map((t) => t.identifier).join(", ");
    const projects = [...new Set(stranded.map((t) => t.project))].join(", ");
    throw new Error(`${ids} ${stranded.length === 1 ? "is" : "are"} still in progress in ${projects}. Ship or abandon ${stranded.length === 1 ? "it" : "them"} before removing the project.`);
  }
  const typed = (k: string) => (typeof body?.[k] === "string" ? body[k].trim() : "");
  const apiKey = typed("linearKey");
  const botToken = typed("slackBotToken");
  const appToken = typed("slackAppToken");
  // Check every secret before writing any, so a bad paste leaves nothing half-saved.
  for (const [name, v] of [["LINEAR_API_KEY", apiKey], ["AGENT_WORKS_SLACK_BOT_TOKEN", botToken], ["AGENT_WORKS_SLACK_APP_TOKEN", appToken]] as const) {
    if (v && !SECRETS[name].re.test(v)) throw new Error(`That doesn't look like ${SECRETS[name].what}.`);
  }
  if (botToken) {
    writeSecret(h.home, "AGENT_WORKS_SLACK_BOT_TOKEN", botToken);
    process.env.AGENT_WORKS_SLACK_BOT_TOKEN = botToken;
  }
  if (appToken) {
    writeSecret(h.home, "AGENT_WORKS_SLACK_APP_TOKEN", appToken);
    process.env.AGENT_WORKS_SLACK_APP_TOKEN = appToken;
    h.restartSlackListener();
  }
  if (apiKey) {
    writeLinearKey(h.home, apiKey);
    process.env.LINEAR_API_KEY = apiKey;
    h.linear.setApiKey?.(apiKey);
  }
  const before = new Set(h.cfg.projects.map((p) => p.linearProject));
  writeForm(file, form);
  const restart = h.applyConfig(config);
  h.configError = null;
  h.store.log(null, "settings-saved", restart.length ? `restart needed for ${restart.join(", ")}` : "applied");
  // A new project or key: look for its tickets now instead of at the next poll.
  if (apiKey || config.projects.some((p) => !before.has(p.linearProject))) void h.pollOnce().catch(() => {});
  return { ok: true, message: savedMessage(restart), restart };
}

const FIELD_NAMES: Record<string, string> = {
  port: "The port",
  agentPort: "The agent port",
  publicHost: "The public host",
  dev: "The dev VM",
  projects: "The project repos",
  tmuxSession: "The tmux session name",
  worktreeRoot: "The worktree folder",
};

export function savedMessage(restart: string[]): string {
  return restart.length
    ? `Saved. ${restart.map((k) => FIELD_NAMES[k] ?? `The ${k} setting`).join(" and ")} ${restart.length === 1 ? "changes" : "change"} the next time you run harness start.`
    : "Saved. The harness is using the new settings.";
}

/**
 * Handles "/", static assets and /api/*. Returns false for paths it doesn't own.
 * The daemon has already checked sameOrigin().
 */
export async function handleWeb(h: Harness, key: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const isApi = path.startsWith("/api/");
  const isPage = path === "/" || path.startsWith("/web/") || path.startsWith("/vendor/");
  if (!isApi && !isPage) return false;

  // Opening the URL with ?key= logs the browser in (cookie), then drops the key from the address bar.
  const qKey = url.searchParams.get("key") ?? undefined;
  if (path === "/" && keyMatches(qKey, key)) {
    res.writeHead(302, {
      location: "/",
      "set-cookie": `${COOKIE}=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
    });
    res.end();
    return true;
  }
  const authed = keyMatches(cookieKey(req), key) || keyMatches(String(req.headers["x-harness-key"] ?? ""), key);
  if (!authed) {
    if (isApi) json(res, 401, { ok: false, message: "Open the harness with `harness web` to sign in." });
    else {
      res.writeHead(401, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><meta charset="utf-8"><title>Agent Works</title><body style="font:16px system-ui;background:#16191d;color:#eef1f3;padding:40px">
        <h1>Agent Works</h1><p>Open this page with <code>harness web</code>. It includes the key that lets this browser talk to your agents.</p>`);
    }
    return true;
  }

  try {
    if (req.method === "GET" && path === "/") return serveFile(res, join(WEB_DIR, "index.html")), true;
    if (req.method === "GET" && path.startsWith("/web/")) {
      const file = normalize(join(WEB_DIR, path.slice(5)));
      if (!file.startsWith(WEB_DIR + "/")) return json(res, 404, { ok: false }), true;
      return serveFile(res, file), true;
    }
    if (req.method === "GET" && path.startsWith("/vendor/")) {
      const file = VENDOR[path.slice(8)];
      return file ? serveFile(res, file) : json(res, 404, { ok: false }), true;
    }
    if (req.method === "GET" && path === "/api/state") return json(res, 200, await webState(h)), true;
    let m = path.match(/^\/api\/timeline\/([A-Z][A-Z0-9]*-\d+)$/);
    if (req.method === "GET" && m) {
      const t = h.store.getTicket(m[1]);
      if (!t) return json(res, 404, { ok: false, message: "unknown ticket" }), true;
      const events = readTimeline(h.transcriptFile(t));
      return json(res, 200, { events: events.slice(-400), total: events.length }), true;
    }
    m = path.match(/^\/api\/screen\/([A-Z][A-Z0-9]*-\d+)$/);
    if (req.method === "GET" && m) {
      if (!h.store.getTicket(m[1])) return json(res, 404, { ok: false, message: "unknown ticket" }), true;
      // No terminal any more (the agent is a runner session); the board's terminal tab goes in Task 7.
      return json(res, 200, { screen: null }), true;
    }
    if (req.method === "GET" && path === "/api/settings") return json(res, 200, await readSettings(h)), true;
    if (req.method === "POST" && path === "/api/settings") return json(res, 200, await saveSettings(h, await readJson(req))), true;
    if (req.method === "POST" && path === "/api/settings/check") {
      const b = await readJson(req);
      return json(res, 200, await repoCheck(h, String(b?.repo ?? ""), String(b?.baseBranch ?? "main"))), true;
    }
    if (req.method === "POST" && path === "/api/settings/slack") {
      // Uses what's typed in the form if anything, else the saved values, so it works before saving.
      const b = await readJson(req);
      const s = (k: string) => (typeof b?.[k] === "string" && b[k].trim() ? b[k].trim() : undefined);
      const checks = await checkSlack({
        botToken: s("botToken") ?? process.env.AGENT_WORKS_SLACK_BOT_TOKEN,
        appToken: s("appToken") ?? process.env.AGENT_WORKS_SLACK_APP_TOKEN,
        channel: s("channel")?.toUpperCase() ?? h.cfg.slack.channel,
        eva: s("eva")?.toUpperCase() ?? h.cfg.slack.eva,
        michael: s("michael")?.toUpperCase() ?? h.cfg.slack.michael,
        post: b?.post === true,
      });
      return json(res, 200, { ok: checks.every((c) => c.ok), checks, listening: h.slackListening() }), true;
    }
    if (req.method === "GET" && path === "/api/settings/linear") {
      try {
        const [projects, states] = await Promise.all([h.linear.projectNames?.() ?? [], h.linear.stateNames?.() ?? []]);
        return json(res, 200, { ok: true, projects, states }), true;
      } catch (e) {
        return json(res, 200, { ok: false, message: (e as Error).message, projects: [], states: [] }), true;
      }
    }
    if (req.method === "POST" && path === "/api/act") {
      const r = await act(h, await readJson(req));
      return json(res, 200, r), true;
    }
    json(res, 404, { ok: false, message: "not found" });
  } catch (e) {
    if (!res.headersSent) json(res, 400, { ok: false, message: (e as Error).message });
  }
  return true;
}
