import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { Harness } from "./harness.ts";
import { readTimeline, lastAssistantText, timelineSig } from "./transcript.ts";
import { PROJECT_COLORS, reviewView, viewTicket } from "./view.ts";
import { runCommand } from "./daemon.ts";
import { parse as parseYaml } from "yaml";
import { configPath, loadConfig, normalizeConfig, type UserConfig } from "./config.ts";
import { DEFAULT_USER, LoginThrottle, loginProblem, passwordMatches, readLogin, sessionToken, setLogin, tokenMatches } from "./login.ts";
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
import { checkDeployVm, deployVmName, ensureDeployKey, forbiddenVms, type DeployVmCheck } from "./deployvm.ts";
import { checkSlack } from "./slack.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = join(ROOT, "web");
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

/** The password sign-in's cookie (ASC-165). Lax, so a board link opened from Slack or Mail arrives signed in. */
const SESSION = "aw_session";
const SESSION_DAYS = 30;

function sessionCookie(req: IncomingMessage): string | undefined {
  const m = String(req.headers.cookie ?? "").match(new RegExp(`(?:^|;\\s*)${SESSION}=([A-Za-z0-9_-]+\\.[a-f0-9]+)`));
  return m?.[1];
}

function overHttps(req: IncomingMessage, publicHost: string | null): boolean {
  return req.headers["x-forwarded-proto"] === "https" || (!!publicHost && req.headers.host === publicHost);
}

function setSession(req: IncomingMessage, publicHost: string | null, token: string): string {
  return `${SESSION}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${overHttps(req, publicHost) ? "; Secure" : ""}`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 100_000) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

/** A sign-in form post (urlencoded, or JSON from a script). */
async function readCredentials(req: IncomingMessage): Promise<{ user: string; password: string }> {
  const raw = await readBody(req);
  if (String(req.headers["content-type"] ?? "").includes("application/json")) {
    const b = JSON.parse(raw || "{}");
    return { user: String(b?.user ?? ""), password: String(b?.password ?? "") };
  }
  const f = new URLSearchParams(raw);
  return { user: f.get("user") ?? "", password: f.get("password") ?? "" };
}

const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The sign-in page: plain HTML with its own styles, since nothing under /web/ is served before signing in. */
export function loginPage(opts: { error?: string; user?: string; configured: boolean }): string {
  const err = opts.error ? `<p class="err" role="alert">${escHtml(opts.error)}</p>` : "";
  const form = opts.configured
    ? `<form method="post" action="/login">
    <label>Username<input name="user" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required value="${escHtml(opts.user ?? "")}"></label>
    <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
    <button type="submit">Sign in</button>
  </form>`
    : `<p>No password is set yet. Open the board once with the link from <code>harness web</code> and set one in Settings → Board login,
    or run <code>harness password ${DEFAULT_USER}</code> on the machine running Agent Works.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><title>Sign in · Agent Works</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&family=Big+Shoulders:wght@800&display=swap">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; font: 16px/1.5 Inter, system-ui, sans-serif;
    color: #eef1f3; background: radial-gradient(700px 300px at 20% 0%, rgba(255,194,26,.07), transparent 70%), #16191d; }
  main { width: min(380px, 100%); background: #22272d; border: 1px solid #434c56; border-radius: 6px; overflow: hidden; }
  .stripe { height: 8px; background: repeating-linear-gradient(-45deg, #ffc21a 0 14px, #111 14px 28px); }
  .in { padding: 24px; }
  h1 { margin: 0 0 18px; font: 800 30px/1 "Big Shoulders", Inter, system-ui, sans-serif; letter-spacing: .01em; }
  h1 span { color: #ffc21a; }
  label { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; font-weight: 600; font-size: 14px; }
  input { font: inherit; font-size: 16px; color: inherit; background: #16191d; border: 1px solid #434c56; border-radius: 4px; padding: 10px 12px; }
  input:focus { outline: 3px solid #ffc21a; outline-offset: 1px; }
  button { width: 100%; font: inherit; font-weight: 700; padding: 11px; border-radius: 4px; border: 1px solid #39d98a; background: #39d98a; color: #062a17; cursor: pointer; }
  .err { color: #ffb3ad; margin: 0 0 14px; }
  code { font: .9em ui-monospace, Menlo, monospace; color: #ffc21a; }
  p { color: #a3adb7; margin: 0; }
</style></head>
<body><main><div class="stripe"></div><div class="in">
  <h1>Agent <span>Works</span></h1>
  ${err}${form}
</div></main></body></html>`;
}

function sendHtml(res: ServerResponse, code: number, html: string) {
  res.writeHead(code, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
}

const loginThrottle = new LoginThrottle();

export type WebOpts = { home?: string; throttle?: LoginThrottle };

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
        reviews: (h.gate && t.last_pushed_sha ? h.gate.runs(t.identifier, t.last_pushed_sha) : []).map((run) =>
          reviewView(run, run.status === "running" ? (h.gate!.steps(run).at(-1)?.text ?? null) : null)),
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
    // Post-merge redeploys that failed: what was merged isn't live (ASC-200). Log paths stay off the board.
    baseDeployFailures: h.baseDeployFailures().map(({ repo, name, after, reason, at }) => ({ repo, name, after, reason, at })),
    nextPollAt: h.nextPollAt,
    events: h.store.recentEvents(12).map(({ ticket, kind, detail, at }) => ({ ticket, kind, detail, at })),
  };
}

/** Commands the web UI may run through /api/act: a subset of the CLI's, plus Stop (interrupt the agent's turn). */
const WEB_CMDS = new Set(["ship", "deploy", "take-deploy", "restart", "abandon", "nudge", "poll", "interrupt", "review-again", "ship-override"]);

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
      if (body.cmd === "review-again") return h.reviewAgain(need());
      if (body.cmd === "ship-override") return h.shipOverride(need(), String(body.reason ?? ""), String(body.sha ?? ""));
      return runCommand(h, body.cmd, id, []);
    default:
      return { ok: false, message: `unknown action ${body.action}` };
  }
}

/** The settings form's data: the config file's values, plus what the form needs to explain them. */
/** The repo check runs where the agents work; an unreachable dev VM reads as a missing repo, not an error. */
const repoCheck = (h: Harness, repo: string, baseBranch: string, github = "") =>
  checkRepo(h.host, repo, baseBranch, h.cfg.dev?.userHome ?? null, github).catch(() => ({ folder: repo, exists: false, git: false, branch: false, deploy: false }));

/** Can the agents reach a project's deploy VM? Null when it has none. Never makes a key. */
const deployVmCheck = (h: Harness, vm: string): Promise<DeployVmCheck | null> =>
  vm
    ? checkDeployVm(h.host, vm, !!h.cfg.dev).catch((e) => ({ vm, ok: false, state: "error" as const, detail: `Couldn't check ${vm}: ${(e as Error).message}` }))
    : Promise.resolve(null);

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
    checks: await Promise.all(form.projects.map((p) => repoCheck(h, p.repo, p.baseBranch, p.github))),
    vmChecks: await Promise.all(form.projects.map((p) => deployVmCheck(h, p.deployVm))),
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
  const forbidden = forbiddenVms(h.cfg.dev, h.cfg.publicHost);
  for (const p of form.projects) {
    if (forbidden.includes(p.deployVm)) throw new Error(`${p.deployVm} runs Agent Works itself; agents must never get a key to it.`);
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
  // From the file, not the form: blocks the form doesn't show (dev, review) must not read as removed.
  const restart = h.applyConfig(normalizeConfig(parseYaml(readFileSync(file, "utf8")) as UserConfig));
  h.configError = null;
  h.store.log(null, "settings-saved", restart.length ? `restart needed for ${restart.join(", ")}` : "applied");
  // Clone any project repo that isn't on the agents' machine yet, so a new project works without setting up a folder.
  // With a dev change pending the running projects are the old ones; their clones are made at the next start.
  const cloneErrors: string[] = [];
  if (!restart.includes("projects")) {
    for (const p of h.cfg.projects) {
      await h.ensureRepo(p).catch((e) => cloneErrors.push(`${p.linearProject}: ${(e as Error).message}`));
    }
  }
  // With a dev VM, each deploy VM gets its own key there; Michael lets it in from the Mac (the board shows the command).
  const keyErrors: string[] = [];
  if (h.cfg.dev) {
    for (const vm of new Set(form.projects.map((p) => p.deployVm).filter(Boolean))) {
      await ensureDeployKey(h.host, vm).catch((e) => keyErrors.push((e as Error).message));
    }
  }
  // A new project or key: look for its tickets now instead of at the next poll.
  if (apiKey || config.projects.some((p) => !before.has(p.linearProject))) void h.pollOnce().catch(() => {});
  const message =
    savedMessage(restart) +
    (cloneErrors.length ? ` But a repo couldn't be cloned: ${cloneErrors.join("; ")}` : "") +
    (keyErrors.length ? ` But a deploy VM key couldn't be made: ${keyErrors.join("; ")}` : "");
  return { ok: true, message, restart, cloneErrors, keyErrors };
}

const FIELD_NAMES: Record<string, string> = {
  port: "The port",
  agentPort: "The agent port",
  publicHost: "The public host",
  dev: "The dev VM",
  projects: "The project repos",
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
export async function handleWeb(h: Harness, key: string, req: IncomingMessage, res: ServerResponse, opts: WebOpts = {}): Promise<boolean> {
  const home = opts.home ?? h.home;
  const throttle = opts.throttle ?? loginThrottle;
  const publicHost = h.cfg.publicHost;
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const isApi = path.startsWith("/api/");
  const isPage = path === "/" || path.startsWith("/web/") || path === "/login" || path === "/logout";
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
  const login = readLogin(home);

  // Username and password (ASC-165). sameOrigin() has already turned away cross-site posts.
  if (path === "/login" && req.method === "POST") {
    if (throttle.blocked()) {
      sendHtml(res, 429, loginPage({ configured: !!login, error: "Too many wrong passwords. Try again in a few minutes." }));
      return true;
    }
    const { user, password } = await readCredentials(req).catch(() => ({ user: "", password: "" }));
    if (!login || !passwordMatches(login, user, password)) {
      throttle.fail();
      sendHtml(res, 401, loginPage({ configured: !!login, user, error: "That username and password don't match." }));
      return true;
    }
    res.writeHead(303, { location: "/", "set-cookie": setSession(req, publicHost, sessionToken(key, login)), "cache-control": "no-store" });
    res.end();
    return true;
  }
  if (path === "/logout" && req.method === "POST") {
    res.writeHead(303, {
      location: "/",
      "set-cookie": [`${SESSION}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`, `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`],
    });
    res.end();
    return true;
  }
  if (path === "/login" || path === "/logout") {
    res.writeHead(303, { location: "/" });
    res.end();
    return true;
  }

  const viaKey = keyMatches(cookieKey(req), key) || keyMatches(String(req.headers["x-harness-key"] ?? ""), key);
  const viaPassword = !viaKey && tokenMatches(sessionCookie(req), key, login);
  if (!viaKey && !viaPassword) {
    if (isApi) json(res, 401, { ok: false, message: "Sign in to Agent Works again." });
    else if (path === "/") sendHtml(res, 200, loginPage({ configured: !!login }));
    else json(res, 401, { ok: false, message: "Sign in first." });
    return true;
  }

  // Board login settings: who is signed in, and changing the username or password.
  if (path === "/api/login" && req.method === "GET") {
    return json(res, 200, { ok: true, user: login?.user ?? null, defaultUser: DEFAULT_USER, via: viaKey ? "key" : "password" }), true;
  }
  if (path === "/api/login" && req.method === "POST") {
    const b = await readJson(req).catch(() => ({}));
    const user = String(b?.user ?? "").trim();
    const password = String(b?.password ?? "");
    // The web key is the machine owner's own link, so it can reset a forgotten password; a password session can't.
    if (login && !viaKey && throttle.blocked()) return json(res, 200, { ok: false, message: "Too many wrong passwords. Try again in a few minutes." }), true;
    if (login && !viaKey && !passwordMatches(login, login.user, String(b?.current ?? ""))) {
      throttle.fail();
      return json(res, 200, { ok: false, message: "Your current password isn't right." }), true;
    }
    const problem = loginProblem(user, password);
    if (problem) return json(res, 200, { ok: false, message: problem }), true;
    const next = setLogin(home, user, password);
    h.store.log(null, "web-login", `board login set for ${user}`);
    // Other browsers signed in with the old password are signed out; this one stays in.
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
    if (viaPassword) headers["set-cookie"] = setSession(req, publicHost, sessionToken(key, next));
    res.writeHead(200, headers);
    res.end(JSON.stringify({ ok: true, user, message: `Saved. Sign in as ${user} with the new password from any browser.` }));
    return true;
  }

  try {
    if (req.method === "GET" && path === "/") return serveFile(res, join(WEB_DIR, "index.html")), true;
    if (req.method === "GET" && path.startsWith("/web/")) {
      const file = normalize(join(WEB_DIR, path.slice(5)));
      if (!file.startsWith(WEB_DIR + "/")) return json(res, 404, { ok: false }), true;
      return serveFile(res, file), true;
    }
    if (req.method === "GET" && path === "/api/state") return json(res, 200, await webState(h)), true;
    let m = path.match(/^\/api\/timeline\/([A-Z][A-Z0-9]*-\d+)$/);
    if (req.method === "GET" && m) {
      const t = h.store.getTicket(m[1]);
      if (!t) return json(res, 404, { ok: false, message: "unknown ticket" }), true;
      const file = h.transcriptFile(t);
      const events = readTimeline(file);
      // sig changes on every new line, even when the step count doesn't (a tool result, text merged into a bubble).
      return json(res, 200, { events: events.slice(-400), total: events.length, sig: timelineSig(file) }), true;
    }
    if (req.method === "GET" && path === "/api/reviews") return json(res, 200, { runs: h.store.reviewsFor(url.searchParams.get("ticket") ?? "") }), true;
    if (req.method === "GET" && path === "/api/reviews/log") {
      const run = h.store.getReview(Number(url.searchParams.get("run")));
      if (!run || !h.gate) return json(res, 404, { ok: false, message: "unknown review run" }), true;
      return json(res, 200, { steps: h.gate.steps(run) }), true;
    }
    if (req.method === "GET" && path === "/api/settings") return json(res, 200, await readSettings(h)), true;
    if (req.method === "POST" && path === "/api/settings") return json(res, 200, await saveSettings(h, await readJson(req))), true;
    if (req.method === "POST" && path === "/api/settings/deployvm") {
      const vm = deployVmName(String((await readJson(req))?.deployVm ?? ""));
      if (vm === null) return json(res, 200, { vm: "", ok: false, state: "error", detail: "That isn't an exe.dev VM name (like my-app)." }), true;
      return json(res, 200, await deployVmCheck(h, vm)), true;
    }
    if (req.method === "POST" && path === "/api/settings/check") {
      const b = await readJson(req);
      return json(res, 200, await repoCheck(h, String(b?.repo ?? ""), String(b?.baseBranch ?? "main"), String(b?.github ?? ""))), true;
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
    if (req.method === "POST" && path === "/api/deploy-main/dismiss") {
      return json(res, 200, h.dismissBaseDeployFailure(String((await readJson(req))?.repo ?? ""))), true;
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
