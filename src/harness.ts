import { randomUUID, createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { HARNESS_HOME, projectFor, type HarnessConfig, type ProjectConfig } from "./config.ts";
import { Store, CODING_STATES, type Ticket, type TicketState } from "./store.ts";
import type { LinearApi, LinearIssue } from "./linear.ts";
import type { PermissionAnswer, SessionEvent, SessionStatus, Sessions, StartOpts } from "./sessions.ts";
import { makeGit } from "./git.ts";
import type { Git } from "./git.ts";
import { gh as realGh, parseSlug } from "./gh.ts";
import { buildBrief, formatSiblings, kickoffPrompt, type SiblingInfo } from "./brief.ts";
import { KeyedMutex } from "./mutex.ts";
import { AGENT_STOPPED_ALERT, EvaInbox, EvaNotifier, type EvaDeps } from "./eva.ts";
import { postMessage, SocketMode, type SocketDeps } from "./slack.ts";
import { lastAssistantText, readTimeline } from "./transcript.ts";
import { sessionPermissions } from "./permissions.ts";
import { baseDeployPrompt, deployInstructions, hasDeploySection, readClaudeMds } from "./deploy.ts";
import { localHost, shq, type Host } from "./host.ts";
import { makeMirror } from "./mirror.ts";
import { sshReviewers, type Reviewers } from "./reviewers.ts";
import { coderMessage, REVIEW_ALERTS, REVIEW_ERROR_ALERT, REVIEW_ROUNDS_ALERT, REVIEW_UNFIXED_ALERT, reviewAllowsShip, REVIEWER_NAMES, ReviewGate } from "./reviews.ts";

export interface Deps {
  linear: LinearApi;
  /** The session runner the agents run in: in-process on the Mac, over the tunnel on the dev VM. */
  sessions: Sessions;
  /** The machine the agents run on: worktrees and session files. Defaults to this one. */
  host?: Host;
  git?: Git;
  gh?: typeof realGh;
  /** Runs a shell command on the agent host, writing its output to logFile (on this machine). Resolves with exit code. */
  shell?: (cmd: string, cwd: string, logFile: string, env: Record<string, string>) => Promise<number>;
  home?: string;
  sleep?: (ms: number) => Promise<void>;
  /** Where to clone a project named by its GitHub "owner/name" from; defaults to https://github.com/owner/name.git. */
  cloneUrl?: (slug: string) => string;
  /** Posts in the Slack channel (thread given its parent ts); defaults to chat.postMessage with the bot token. */
  slackPost?: (text: string, threadTs: string | null) => Promise<string>;
  /** Builds the Socket Mode listener for Slack replies; defaults to SocketMode. */
  slackSocket?: (d: SocketDeps) => SlackSocket;
  /** Runs one reviewer on one commit; defaults to the review VM over SSH. Used only with a `review:` config. */
  reviewers?: Reviewers;
}

export interface SlackSocket {
  start(): void;
  stop(): void;
  connected: boolean;
  lastError: string | null;
}

export interface CmdResult {
  ok: boolean;
  message: string;
}

export interface Snapshot {
  tickets: (Omit<Ticket, "deployable"> & { pendingNudges: number; deployable: boolean; holdsDeploy: boolean; deployQueuePos: number | null; deployUrl: string | null })[];
  leases: { repo: string; holder: string | null }[];
  nextPollAt: number;
  lastPollError: string | null;
  codingCount: number;
  maxConcurrentAgents: number;
  events: { ticket: string | null; kind: string; detail: string; at: number }[];
}

export { AGENT_STOPPED_ALERT, REVIEW_ERROR_ALERT, REVIEW_ROUNDS_ALERT, REVIEW_UNFIXED_ALERT };
/** How a turn ended: on its own, by the board's Stop, or with an error result. */
type StopKind = "normal" | "interrupted" | "error";

/** The error text of an SDK result that failed: its `result`, else its `errors`, else its subtype; clipped. */
function resultError(msg: any): string {
  const errors = Array.isArray(msg?.errors) ? msg.errors.filter((x: unknown) => typeof x === "string" && x).join("; ") : "";
  const text = (typeof msg?.result === "string" && msg.result.trim()) || errors || String(msg?.subtype ?? "unknown error");
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

/** How many times per stage an agent that stopped is told to carry on before the stop is flagged. */
const CARRY_ON_MAX = 2;

/** What an agent that stopped mid-work is told (ASC-109): Michael is needed only at ship. */
export const CARRY_ON_WORKING = `You stopped before the work reached review. Michael is needed only at ship, so don't wait for him:
- If you offered to do something (deploy, run checks, open the PR) or asked something you can settle from the ticket, the code or sensible defaults, decide, note the assumption for your review message, and carry on.
- If the work is done: make sure tests and typecheck pass, commit, and run \`harness ready\`.
- Only if something truly blocks you (a decision only Michael can make, missing access, a failure you can't fix) say exactly what you need from him in one or two lines and stop.`;

/** What an agent that stopped while holding the deploy slot is told. */
export const CARRY_ON_DEPLOYING = `You stopped without reporting the deploy. Deploy now by following this repo's CLAUDE.md (don't ask first), then run \`harness deployed <url> "<result>"\` (or \`harness no-deploy "<why>"\` if CLAUDE.md says this change needs none). If it can't be done, run \`harness deploy-failed "<reason>"\` and say what went wrong.`;

/** How the agent closes a stage that reached review: the review post Michael reads before he says ship. */
const REVIEW_MESSAGE = (where: string) =>
  `Now write the review message, short, for Michael: what is live (${where}), what to look at and how to check it, and any assumptions or decisions you made on your own. Don't ask whether to deploy or ship.`;

/** What a resumed session is told when its agent was mid-stage (it resumes with no prompt, so it would sit idle). */
export const CARRY_ON_RESTARTED = "Your session was restarted. Carry on where you left off.";
/** Added for an agent that holds the deploy slot: the same report CARRY_ON_DEPLOYING asks for. */
const CARRY_ON_RESTARTED_DEPLOYING = `${CARRY_ON_RESTARTED} You were deploying: finish the deploy by following this repo's CLAUDE.md, then report it with \`harness deployed <url> "<result>"\`, \`harness no-deploy "<why>"\` or \`harness deploy-failed "<reason>"\`.`;
/** States where the agent acts on its own, so a restart tells it to carry on; in the others it waits for Michael or the harness. */
const RESTART_CARRY_ON_STATES: TicketState[] = ["working", "deploying"];

export const DEPLOY_UNREPORTED_ALERT = "Stopped without reporting the deploy (harness deployed / no-deploy / deploy-failed)";
export const DEPLOY_FAILED_PREFIX = "Deploy failed: ";
/** The review post's deploy line for a repo with no Deploy section in its CLAUDE.md. */
export const NO_DEPLOY_SECTION = "Not deployed: this repo's CLAUDE.md has no Deploy section, so there is nothing to deploy. Verify from the PR or locally.";
export const SESSION_DOWN_ALERT = "Claude session is not running (Restart on the board)";
const MAX_REVIEW_ROUNDS = 3;
const FIX_FINDINGS = "Fix these, commit, then run `harness ready`. If a finding is wrong, say which and why, and stop.";

/** States whose session is stopped on purpose (or never matters): its `exited` raises nothing. */
const NO_SESSION_STATES: TicketState[] = ["done", "abandoned", "failed", "merging"];
/** The note on a ticket whose turn the board's Stop ended. */
export const STOPPED_FROM_BOARD = "Stopped from the board";
/** What a failed agent/sendMessage says when the runner (the agents' VM) is out of reach. */
export const RUNNER_UNREACHABLE = "Can't reach the agents' VM right now; try again in a moment.";
const unreachable = (e: unknown) => /runner unreachable/.test((e as Error)?.message ?? "");

export interface AskQuestion {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}
/**
 * A prompt the agent is blocked on: the runner's open ask (`requestId`, answered through sessions.answer).
 * A `blocked` permission is one auto mode denied (the SDK's permission_denied, ASC-104): there is no
 * open ask, the agent stopped instead, so the answer is typed in as Michael's message.
 */
export type Ask =
  | { kind: "question"; questions: AskQuestion[]; requestId: string; at: number }
  | { kind: "permission"; tool: string; input: Record<string, unknown>; requestId?: string; at: number; blocked?: boolean; reason?: string };

/** The choices for a blocked permission, shaped like a dialog's so the board and Eva answer it the same way. */
export const BLOCKED_CHOICES = [
  { n: 1, label: "Yes" },
  { n: 2, label: "No" },
];

export const blockedAlert = (tool: string) => `Auto mode blocked ${tool}; needs your OK`;

/** The alert an ask raises. */
function askAlert(ask: Ask): string {
  if (ask.kind === "question") return "Has a question";
  return ask.blocked ? blockedAlert(ask.tool) : `Needs permission to use ${ask.tool}`;
}

/** What is sent to the session when Michael answers a blocked permission. */
export function blockedAnswer(ask: { tool: string; input: Record<string, unknown> }, allow: boolean, message?: string): string {
  const cmd = ask.tool === "Bash" && typeof ask.input.command === "string" ? `\`${ask.input.command.trim()}\`` : `the ${ask.tool} call auto mode blocked`;
  if (allow) return `Yes, I approve: run ${cmd} now, this once. (Auto mode blocked it and I have reviewed it.) Then carry on.`;
  return `No, don't run ${cmd}.${message?.trim() ? ` ${message.trim()}` : " Tell me what you'll do instead."}`;
}

export function parseAsk(t: Pick<Ticket, "ask">): Ask | null {
  if (!t.ask) return null;
  try {
    return JSON.parse(t.ask) as Ask;
  } catch {
    return null;
  }
}

/** PATH on the dev VM after the harness CLI: the harness doesn't know the runner's own PATH there (node is /bin/node). */
const DEV_PATH = "/usr/local/bin:/usr/bin:/bin";

/** The model named in claude.extraArgs (`--model X` or `--model=X`), and the flags a session can't take. */
export function claudeArgs(extraArgs: string[]): { model?: string; ignored: string[] } {
  let model: string | undefined;
  const ignored: string[] = [];
  for (let i = 0; i < extraArgs.length; i++) {
    const a = extraArgs[i];
    if (a === "--model" && i + 1 < extraArgs.length) model = extraArgs[++i];
    else if (a.startsWith("--model=")) model = a.slice("--model=".length);
    else ignored.push(a);
  }
  return { model, ignored };
}

/** The same sign-in on one line, for the headless base redeploy on the dev VM. The token is read there, never sent. */
/** kv key: repo → BaseDeployFailure, the post-merge redeploys that failed and nobody has dealt with yet. */
const BASE_FAILURES_KV = "deploy_main_failed";

export interface BaseDeployFailure {
  repo: string;
  /** The repo's folder name, as the board shows it. */
  name: string;
  /** The ticket whose merge started the redeploy. */
  after: string | null;
  reason: string;
  /** The redeploy's log on the control machine ("" if it never started). */
  log: string;
  at: number;
}

const DEV_TOKEN_LINE = `if [ -f ~/.agent-works/claude-oauth-token ]; then export CLAUDE_CODE_OAUTH_TOKEN="$(cat ~/.agent-works/claude-oauth-token)"; fi; `;

/** Runs `bash -lc cmd` on the host; the command, its output and exit code go to the (local) log file. */
async function hostShell(host: Host, cmd: string, cwd: string, logFile: string, env: Record<string, string>): Promise<number> {
  mkdirSync(dirname(logFile), { recursive: true });
  appendFileSync(logFile, `$ ${cmd}\n# cwd: ${cwd} on ${host.name}\n# ${new Date().toISOString()}\n`);
  const r = await host.exec("bash", ["-lc", cmd], { cwd, env, timeoutMs: 30 * 60_000 });
  // stdout last, so the log's tail is claude's final message (the DEPLOYED / DEPLOY FAILED line), not stderr noise.
  appendFileSync(logFile, `${r.stderr}${r.stdout}\n# exit ${r.code}\n`);
  return r.code;
}

function tail(file: string, lines = 40): string {
  try {
    return readFileSync(file, "utf8").split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/** `harness deployed <url> "<result>"`: the URL, then what the deploy checks showed. */
export function parseDeployed(text: string): { url: string; result: string } | null {
  const m = text.trim().match(/^(\S+)\s+([\s\S]*\S)$/);
  const url = m && parseDeployUrl(m[1]);
  return url ? { url, result: m![2].trim() } : null;
}

/** A deploy URL the agent reports must be a plain http(s) URL. */
export function parseDeployUrl(text: string): string | null {
  const s = text.trim();
  return /^https?:\/\/[^\s'"<>]+$/.test(s) ? s : null;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

export class Harness {
  readonly linear: LinearApi;
  readonly sessions: Sessions;
  /** The agents' machine: every worktree, session file and agent command goes through it. */
  readonly host: Host;
  readonly git: Git;
  readonly gh: typeof realGh;
  readonly shell: NonNullable<Deps["shell"]>;
  readonly home: string;
  readonly sleep: (ms: number) => Promise<void>;
  private cloneUrl: (slug: string) => string;
  private locks = new KeyedMutex();
  nextPollAt = 0;
  lastPollError: string | null = null;
  /** Set while the agents' machine can't be reached (last tick's error); null when it can. */
  hostError: string | null = null;
  readonly eva: EvaNotifier;
  /** Michael's and Eva's replies in the tickets' Slack threads. */
  readonly evaInbox: EvaInbox;
  /** The reviewers on every push; null without a `review:` config. */
  readonly gate: ReviewGate | null;
  private slackSocket: SlackSocket | null = null;
  private makeSocket: (d: SocketDeps) => SlackSocket;

  constructor(
    public cfg: HarnessConfig,
    public store: Store,
    deps: Deps,
  ) {
    this.linear = deps.linear;
    this.sessions = deps.sessions;
    this.host = deps.host ?? localHost;
    this.git = deps.git ?? makeGit(this.host);
    this.gh = deps.gh ?? realGh;
    this.shell = deps.shell ?? ((cmd, cwd, logFile, env) => hostShell(this.host, cmd, cwd, logFile, env));
    this.home = deps.home ?? HARNESS_HOME;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.cloneUrl = deps.cloneUrl ?? ((slug) => `https://github.com/${slug}.git`);
    this.gate = cfg.review ? this.makeGate(deps.reviewers ?? sshReviewers(cfg.review)) : null;
    const botToken = () => process.env.AGENT_WORKS_SLACK_BOT_TOKEN;
    const evaDeps: EvaDeps = {
      cfg: () => this.cfg.slack,
      botToken,
      now: Date.now,
      setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
      clearTimer: (t) => clearTimeout(t as NodeJS.Timeout),
      ticket: (id) => this.store.getTicket(id),
      tickets: () => this.store.allTickets(),
      save: (id, patch) => void this.store.updateTicket(id, patch),
      lastWords: (t) => lastAssistantText(readTimeline(this.transcriptFile(t))),
      findings: (t) => (t.last_pushed_sha ? (this.gate?.runs(t.identifier, t.last_pushed_sha) ?? []) : []).flatMap((r) => r.issues).map((i) => `${i.title} (${i.file})`),
      post: deps.slackPost ?? ((text, thread) => postMessage(botToken()!, this.cfg.slack.channel!, text, thread)),
      log: (ticket, kind, detail) => this.store.log(ticket, kind, detail),
    };
    this.makeSocket = deps.slackSocket ?? ((d) => new SocketMode(d));
    this.eva = new EvaNotifier(evaDeps);
    this.evaInbox = new EvaInbox(evaDeps, {
      answerQuestion: (id, a) => this.answerQuestion(id, a),
      answerPermission: (id, n, msg) => this.answerPermission(id, n, msg),
      permissionChoices: (id) => this.permissionChoices(id),
      ship: (id) => this.ship(id),
      sendMessage: (id, text) => this.sendMessage(id, text),
      live: async (id) => {
        const status = (await this.sessions.list())[id];
        return status !== undefined && status !== "exited";
      },
    });
  }

  // ------------------------------------------------------------------ reviewers (ASC-118)

  private makeGate(reviewers: Reviewers): ReviewGate {
    const mirror = makeMirror(join(this.home, "review-mirrors"));
    return new ReviewGate(() => this.cfg.review!, {
      store: this.store,
      reviewers,
      logDir: join(this.home, "logs", "reviews"),
      sleep: this.sleep,
      prepare: async (t) => {
        const project = this.project(t);
        const slug = await this.slug(project);
        return mirror.prepare(slug, this.cloneUrl(slug), t.branch, t.last_pushed_sha!, project.baseBranch);
      },
      context: async (t) => ({ description: (await this.linear.getIssue(t.linear_id)).description, ci: await this.ciState(t) }),
      setReview: (id, review, sha) => {
        const t = this.store.getTicket(id);
        if (!t || t.last_pushed_sha !== sha || t.review === review) return;
        const over = review !== "fail" && review !== "error" && t.alert && REVIEW_ALERTS.includes(t.alert);
        this.set(id, { review, ...(over ? { alert: null } : {}) });
        this.store.log(id, "review", `${sha.slice(0, 7)} ${review}`);
      },
      onSettled: (id, sha) => this.reviewSettled(id, sha),
    });
  }

  private async ciState(t: Ticket): Promise<string> {
    if (!t.pr_number) return "unknown";
    const c = await this.gh.checks(await this.slug(this.project(t)), t.pr_number).catch(() => null);
    if (!c) return "unknown";
    return { pass: "passed", pending: "still running", none: "none", fail: `failed:\n${c.status === "fail" ? c.summary : ""}` }[c.status];
  }

  /** What pushing `head` changes on the ticket: a commit not reviewed yet starts its review. */
  private reviewPatch(t: Ticket, head: string): Partial<Ticket> {
    return this.gate && (head !== t.last_pushed_sha || !t.review) ? { review: "running" } : {};
  }

  private async reviewSettled(id: string, sha: string): Promise<void> {
    const t = this.store.getTicket(id);
    // While shipping, the merge itself waits for the verdict and acts on it.
    if (!t || t.last_pushed_sha !== sha || ["merge_queued", "merging", "done", "abandoned"].includes(t.state)) return;
    if (t.review === "fail" && this.gate!.failedRounds(id) < MAX_REVIEW_ROUNDS) {
      this.nudge(id, `${this.reviewFindings(t)}\n\n${FIX_FINDINGS}`);
      await this.deliverNudges(id);
    } else if (!t.busy) this.flagReview(id);
  }

  private reviewFindings(t: Ticket): string {
    return `Independent reviewers checked ${t.last_pushed_sha!.slice(0, 7)}.\n${coderMessage(this.gate!.runs(t.identifier, t.last_pushed_sha!))}`;
  }

  /** Raises the reviewer trouble Michael has to settle, if any. A busy agent's next step would clear it, so its stop raises it. */
  private flagReview(id: string): boolean {
    const t = this.ticket(id);
    if (t.state !== "verifying" || t.alert) return false;
    const rounds = t.review === "fail" && this.gate!.failedRounds(id) >= MAX_REVIEW_ROUNDS;
    if (t.review !== "error" && !rounds) return false;
    this.set(id, { alert: rounds ? REVIEW_ROUNDS_ALERT : REVIEW_ERROR_ALERT });
    return true;
  }

  /** The board's Run again. */
  async reviewAgain(id: string): Promise<CmdResult> {
    const t = this.ticket(id);
    if (!this.gate) return { ok: false, message: "No reviewers are configured." };
    if (!t.last_pushed_sha) return { ok: false, message: `${id} has nothing pushed to review.` };
    if (["merge_queued", "merging", "done", "abandoned"].includes(t.state)) return { ok: false, message: `${id} is ${t.state}.` };
    this.gate.again(id);
    return { ok: true, message: "The reviewers are checking it again." };
  }

  /** The board's Ship anyway: ships without a pass, keeping Michael's reason. Never offered to agents or in Slack. */
  async shipOverride(id: string, reason: string, sha: string): Promise<CmdResult> {
    const t = this.ticket(id);
    if (!reason.trim()) return { ok: false, message: "Say why it should ship without the reviewers' pass." };
    if (sha !== t.last_pushed_sha) return { ok: false, message: `${id} has a new commit since you looked. Check it, then decide again.` };
    if (!this.gate || reviewAllowsShip(t)) return this.ship(id);
    if (["merge_queued", "merging", "done", "abandoned", "failed", "paused"].includes(t.state)) return { ok: false, message: `${id} is ${t.state}; cannot ship.` };
    this.gate.override(id, reason);
    this.store.log(id, "review-override", `${t.last_pushed_sha!.slice(0, 7)} ${reason.trim()}`);
    await this.linearSafe("comment", id, () => this.linear.comment(t.linear_id, `🤖 Shipping without the reviewers' pass. Reason: ${reason.trim()}`));
    return this.ship(id);
  }

  // ------------------------------------------------------------------ slack

  /**
   * (Re)starts listening for replies in Slack with the current AGENT_WORKS_SLACK_APP_TOKEN, or stops
   * if there is none. Called at startup and when Settings saves a new app token.
   */
  restartSlackListener(): void {
    this.slackSocket?.stop();
    this.slackSocket = null;
    const appToken = process.env.AGENT_WORKS_SLACK_APP_TOKEN;
    if (!appToken) return;
    this.slackSocket = this.makeSocket({
      appToken,
      onMessage: (m) => void this.evaInbox.handle(m).catch((e) => this.store.log(null, "eva-error", `inbox: ${(e as Error).message}`)),
      log: (kind, detail) => this.store.log(null, kind, detail),
    });
    this.slackSocket.start();
  }

  /** Whether replies can reach Agent Works right now. */
  slackListening(): { running: boolean; connected: boolean; error: string | null } {
    const s = this.slackSocket;
    return { running: !!s, connected: !!s?.connected, error: s?.lastError ?? null };
  }

  // ------------------------------------------------------------------ helpers

  /** Set when a hand edit left config.yaml unreadable; the harness keeps running on the last good config. */
  configError: string | null = null;

  /**
   * Applies a new config to the running harness. Everything takes effect now except the settings in
   * RESTART_FIELDS, which keep their running values; those names are returned. The config objects are
   * updated in place because the poll loop and the Linear client hold references to them.
   */
  applyConfig(next: HarnessConfig): string[] {
    const restart: string[] = (["port", "publicHost", "worktreeRoot"] as const).filter(
      (k) => next[k] !== this.cfg[k],
    );
    // agentPort defaults to port + 1; when it only follows a port change, `port` already says restart.
    if (next.agentPort !== this.cfg.agentPort && !restart.includes("port")) restart.push("agentPort");
    // Project repos are expanded against dev.userHome, so they stay with the running dev until restart.
    const devChanged = JSON.stringify(next.dev) !== JSON.stringify(this.cfg.dev);
    if (devChanged) restart.push("dev", "projects");
    if (JSON.stringify(next.review) !== JSON.stringify(this.cfg.review)) restart.push("review");
    const runningProjects = this.cfg.projects;
    const { port, agentPort, publicHost, dev, worktreeRoot, review } = this.cfg;
    Object.assign(this.cfg.claude, next.claude);
    Object.assign(this.cfg.linearStates, next.linearStates);
    Object.assign(this.cfg.slack, next.slack);
    const { claude: _c, linearStates: _l, slack: _s, ...rest } = next;
    Object.assign(this.cfg, rest, { port, agentPort, publicHost, dev, worktreeRoot, review });
    if (devChanged) this.cfg.projects = runningProjects;
    return restart;
  }

  private slugs = new Map<string, string>();

  /**
   * Make sure the project's repo is a git clone on the agents' machine: a project named by its GitHub repo is cloned
   * into its folder the first time it's needed. Throws with a message for the user.
   */
  async ensureRepo(project: ProjectConfig): Promise<void> {
    const { repo } = project;
    if (await this.host.exists(join(repo, ".git"))) return;
    // Node reports a missing cwd as "spawn git ENOENT", which looks like git isn't installed: say what's wrong.
    if (!project.github) throw new Error(`${repo} is not a git repo (set the GitHub repo for "${project.linearProject}" in Settings, or clone it there)`);
    await this.locks.run(`clone:${repo}`, async () => {
      if (await this.host.exists(join(repo, ".git"))) return;
      if (await this.host.exists(repo)) {
        const r = await this.host.exec("ls", ["-A", repo]);
        if (r.code !== 0 || r.stdout.trim()) throw new Error(`${repo} exists but isn't a git repo, so ${project.github} can't be cloned there`);
      }
      await this.host.run("mkdir", ["-p", dirname(repo)]);
      const r = await this.host.exec("git", ["clone", "-q", this.cloneUrl(project.github!), repo]);
      if (r.code !== 0) throw new Error(`git clone ${project.github} failed: ${(r.stderr || r.stdout).trim().split("\n").at(-1)}`);
      this.store.log(null, "repo-cloned", `${project.github} → ${repo}`);
    });
  }

  /** The project's GitHub "owner/name": configured, else parsed once from the repo's origin. */
  async slug(project: ProjectConfig): Promise<string> {
    if (project.github) return project.github;
    const cached = this.slugs.get(project.repo);
    if (cached) return cached;
    const url = (await this.git.run(project.repo, "remote", "get-url", "origin")).trim();
    const slug = parseSlug(url);
    if (!slug) throw new Error(`Can't tell the GitHub repo from origin ${url}`);
    this.slugs.set(project.repo, slug);
    return slug;
  }

  project(t: Ticket): ProjectConfig {
    const p = projectFor(this.cfg, t.project);
    if (!p) throw new Error(`ticket ${t.identifier}: project "${t.project}" is no longer in the config`);
    return p;
  }

  private ticket(id: string): Ticket {
    const t = this.store.getTicket(id);
    if (!t) throw new Error(`unknown ticket ${id}`);
    return t;
  }

  private set(id: string, patch: Partial<Ticket>): Ticket {
    const before = this.store.getTicket(id);
    const t = this.store.updateTicket(id, patch);
    if (patch.state && before?.state !== patch.state) this.store.log(id, "state", `${before?.state} → ${patch.state}`);
    this.eva.onChange(before, t);
    return t;
  }

  /** Where a ticket's session files live, on the agent host. */
  sessionDir(id: string) {
    return join(this.host.paths.harnessHome, "sessions", id);
  }

  logFile(id: string, kind: string) {
    return join(this.home, "logs", id, `${kind}-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
  }

  private async linearSafe(what: string, id: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (e) {
      this.store.log(id, "linear-error", `${what}: ${(e as Error).message}`);
    }
  }

  nudge(id: string, text: string) {
    this.store.addNudge(id, `[harness] ${text}`);
    this.store.log(id, "nudge-queued", text.split("\n")[0]);
  }

  siblings(t: Ticket): SiblingInfo[] {
    return this.store
      .activeTickets()
      .filter((s) => s.repo === t.repo && s.identifier !== t.identifier)
      .map((s) => ({ identifier: s.identifier, title: s.title, state: s.state, branch: s.branch, touched: JSON.parse(s.touched) }));
  }

  /** Stops the ticket's session; a runner out of reach is logged, never thrown. */
  private async stopSession(t: Ticket) {
    try {
      await this.sessions.stop(t.identifier);
    } catch (e) {
      this.store.log(t.identifier, "session-stop-failed", (e as Error).message);
    }
  }

  // ------------------------------------------------------------------ polling

  async pollOnce(): Promise<void> {
    this.nextPollAt = Date.now() + this.cfg.pollIntervalSec * 1000;
    try {
      await this.watchTracked();
      for (const project of this.cfg.projects) {
        const issues = await this.linear.listIssuesInState(project.linearProject, this.cfg.linearStates.todo);
        for (const issue of issues) {
          const existing = this.store.getTicket(issue.identifier);
          if (existing && !["abandoned", "done"].includes(existing.state)) continue;
          if (existing) {
            // Moved back to Todo after being abandoned/finished: start fresh.
            for (const sql of ["DELETE FROM tickets WHERE identifier = ?", "DELETE FROM reviews WHERE ticket = ?", "DELETE FROM review_overrides WHERE ticket = ?"]) {
              this.store.db.prepare(sql).run(issue.identifier);
            }
          }
          if (!this.hasCapacity()) return;
          await this.startTicket(issue, project);
        }
      }
      this.lastPollError = null;
    } catch (e) {
      this.lastPollError = (e as Error).message;
      this.store.log(null, "poll-error", this.lastPollError);
    }
  }

  hasCapacity(): boolean {
    const active = this.store.activeTickets();
    const coding = active.filter((t) => CODING_STATES.includes(t.state)).length;
    const live = active.filter((t) => !["failed"].includes(t.state)).length;
    return coding < this.cfg.maxConcurrentAgents && live < this.cfg.maxLiveSessions;
  }

  /** Re-read tracked tickets: react to cancellation / external Done / description edits. */
  private async watchTracked() {
    for (const t of this.store.activeTickets()) {
      if (["failed", "paused", "merging"].includes(t.state)) continue;
      let issue: LinearIssue;
      try {
        issue = await this.linear.getIssue(t.linear_id);
      } catch {
        continue;
      }
      if (issue.stateType === "canceled") {
        this.set(t.identifier, { state: "paused", alert: "Ticket was canceled in Linear (x abandon / r resume)" });
        this.nudge(t.identifier, "This ticket was canceled in Linear. Stop working on it and wait for the user.");
      } else if (issue.stateType === "completed" && t.state !== "merge_queued") {
        this.set(t.identifier, { state: "paused", alert: "Ticket was marked Done in Linear outside the harness" });
      } else {
        const h = hash(issue.title + "\n" + issue.description);
        if (t.desc_hash && h !== t.desc_hash) {
          this.nudge(t.identifier, `The ticket was updated in Linear. New title: ${issue.title}\n\nNew description:\n${issue.description}`);
        }
        if (h !== t.desc_hash) this.set(t.identifier, { desc_hash: h, title: issue.title });
      }
    }
  }

  // ------------------------------------------------------------------ start / restart

  async startTicket(issue: LinearIssue, project: ProjectConfig): Promise<Ticket> {
    const id = issue.identifier;
    const worktree = join(this.cfg.worktreeRoot, basename(project.repo), id);
    const t = this.store.insertTicket({
      identifier: id,
      linear_id: issue.id,
      team_id: issue.teamId,
      project: project.linearProject,
      repo: project.repo,
      title: issue.title,
      url: issue.url,
      branch: issue.branchName || `harness/${id.toLowerCase()}`,
      worktree,
      state: "starting",
      alert: null,
      busy: 1,
      ready: 0,
      session_id: randomUUID(),
      pr_number: null,
      pr_url: null,
      last_deployed_sha: null,
      deploy_url: null,
      deploy_result: null,
      review: null,
      pane_id: null,
      transcript_path: null,
      ask: null,
      denied: null,
      slack_ts: null,
      slack_ask_ref: null,
      slack_posted_at: null,
      last_pushed_sha: null,
      touched: "[]",
      deployable: 0,
      desc_hash: hash(issue.title + "\n" + issue.description),
      note: "starting session",
      queued_at: null,
      last_stop_at: null,
    });
    this.store.log(id, "pickup", issue.title);
    try {
      await this.ensureRepo(project);
      await this.git.fetch(project.repo);
      await this.host.run("mkdir", ["-p", dirname(worktree)]);
      await this.git.addWorktree(project.repo, worktree, t.branch, project.baseBranch);
      const mds = await readClaudeMds(this.host, worktree);
      const hasDeploy = mds.some(hasDeploySection);
      this.store.updateTicket(id, { deployable: hasDeploy ? 1 : 0 });
      const comments = await this.linear.comments(issue.id).catch(() => []);
      await this.writeSessionFiles(t, buildBrief({ ticket: t, issue, comments, project, siblings: this.siblings(t), hasDeploy, remote: this.cfg.dev !== null, reviewed: !!this.gate, ...(this.cfg.dev ? { browserTools: join(this.cfg.dev.userHome, ".agent-works", "tools", "playwright") } : {}) }), mds);
      await this.launchSession(t, false);
      // A tick that raced the start may have flagged the session down before it was listed.
      this.set(id, { state: "working", note: null, alert: null });
      await this.linearSafe("set In Progress", id, () => this.linear.setState(issue.id, issue.teamId, "inProgress"));
      await this.linearSafe("comment", id, () =>
        this.linear.comment(issue.id, `🤖 Picked up by Agent Works. Working on branch \`${t.branch}\`.`),
      );
    } catch (e) {
      this.set(id, { state: "failed", busy: 0, alert: `Start failed: ${(e as Error).message}` });
    }
    return this.ticket(id);
  }

  /**
   * The session's settings.json: the repo's documented deploy and check commands are pre-approved, so auto mode never
   * stops the agent on them (ASC-109). Rewritten on every launch, so resumed sessions pick up CLAUDE.md changes. No
   * hooks: the runner reports what the session does.
   */
  private async writeSettings(t: Ticket, claudeMds?: string[]) {
    const permissions = sessionPermissions(claudeMds ?? (await readClaudeMds(this.host, t.worktree)));
    await this.host.writeFile(join(this.sessionDir(t.identifier), "settings.json"), JSON.stringify({ permissions }, null, 2));
  }

  private async writeSessionFiles(t: Ticket, brief: string, claudeMds: string[]) {
    await this.writeSettings(t, claudeMds);
    await this.host.writeFile(join(this.sessionDir(t.identifier), "brief.md"), brief);
  }

  /** claude.extraArgs whose ignored flags were last logged, so each set is logged once. */
  private ignoredArgsLogged: string | null = null;

  /** Starts the ticket's session in the runner (a live one is replaced), or resumes it: same session id, no new prompt. */
  private async launchSession(t: Ticket, resume: boolean): Promise<void> {
    const dir = this.sessionDir(t.identifier);
    if (resume) await this.writeSettings(t);
    // The brief is the system prompt on every launch; a resumed session doesn't keep it.
    const brief = (await this.host.readFile(join(dir, "brief.md")).catch(() => null)) ?? undefined;
    const { model, ignored } = claudeArgs(this.cfg.claude.extraArgs);
    const ignoredText = ignored.join(" ");
    if (ignored.length && ignoredText !== this.ignoredArgsLogged) this.store.log(null, "config", `claude.extraArgs ignored: ${ignoredText}`);
    this.ignoredArgsLogged = ignored.length ? ignoredText : null;
    const bin = join(this.host.paths.agentWorks, "bin");
    const opts: StartOpts = {
      id: t.identifier,
      sessionId: t.session_id,
      resume,
      cwd: t.worktree,
      ...(resume ? {} : { prompt: kickoffPrompt(t.identifier) }),
      ...(brief !== undefined ? { appendSystemPrompt: brief } : {}),
      settingsPath: join(dir, "settings.json"),
      permissionMode: this.cfg.claude.permissionMode,
      ...(model ? { model } : {}),
      env: {
        HARNESS_TICKET: t.identifier,
        HARNESS_PORT: String(this.cfg.agentPort),
        // The runner merges its own environment first; on the dev VM the harness doesn't know that PATH, so it sends a fixed one.
        PATH: `${bin}:${this.cfg.dev ? DEV_PATH : (process.env.PATH ?? "")}`,
      },
    };
    await this.sessions.start(opts);
    this.boardStops.delete(t.identifier); // a new or resumed session: no Stop of the board's applies to it
  }

  async restart(id: string): Promise<CmdResult> {
    const t = this.ticket(id);
    if (t.state === "failed") {
      // Clean up the partial start; next poll picks it up again from Todo.
      await this.git.removeWorktree(t.repo, t.worktree, t.branch).catch(() => {});
      await this.stopSession(t);
      this.store.db.prepare("DELETE FROM tickets WHERE identifier = ?").run(id);
      this.store.log(id, "retry", "will be picked up again on next poll if still in Todo");
      return { ok: true, message: `${id} reset; it will be picked up again if it is still in Todo.` };
    }
    // Read before launchSession, which forgets the board's Stop: a Stopped ticket stays stopped across a restart.
    const boardStopped = this.boardStops.has(id);
    await this.launchSession(t, true);
    const state: TicketState = t.state === "paused" ? (t.ready ? "verifying" : "working") : t.state;
    this.set(id, { alert: null, busy: 0, state });
    // A resumed session gets no prompt, so a mid-stage agent would sit idle. Not when it was waiting for Michael: an
    // open ask, or a flag other than the session being down / ending in an error (what a restart is for).
    const waiting = !!t.ask || (!!t.alert && t.state !== "paused" && t.alert !== SESSION_DOWN_ALERT && !t.alert.startsWith("Claude stopped with an error"));
    if (RESTART_CARRY_ON_STATES.includes(state) && !boardStopped && !waiting) {
      this.nudge(id, state === "deploying" ? CARRY_ON_RESTARTED_DEPLOYING : CARRY_ON_RESTARTED);
      await this.deliverNudges(id);
    } else if (boardStopped) {
      this.boardStops.set(id, "stopped"); // the turn it interrupted is gone; queued messages keep waiting
    }
    // The session-down alert replaced any reviewer alert, and this cleared it. Someone still has to act on the verdict.
    if (this.gate && state === "verifying" && !t.ask && !this.flagReview(id) && this.ticket(id).review === "fail") {
      if (boardStopped) this.set(id, { alert: REVIEW_UNFIXED_ALERT });
      else if (!this.store.pendingNudges(id).length) this.nudge(id, `${this.reviewFindings(this.ticket(id))}\n\n${FIX_FINDINGS}`);
      await this.deliverNudges(id);
    }
    return { ok: true, message: `Resumed claude session for ${id}.` };
  }

  // ------------------------------------------------------------------ session events

  /** The ticket's activity log on this machine: every runner event of its session, one JSON line each. */
  transcriptFile(t: Ticket): string {
    return join(this.home, "sessions", t.identifier, "activity.jsonl");
  }

  /**
   * Reads the runner's events for as long as `signal` allows and hands each to onSessionEvent, in order.
   * The cursor (the last seq handled) is kept in kv `runner_cursor`, so a restarted daemon carries on where it left off.
   */
  async pumpEvents(signal: AbortSignal): Promise<void> {
    let cursor = Number(this.store.getKv("runner_cursor") ?? 0) || 0;
    let failing: string | null = null;
    while (!signal.aborted) {
      let batch: SessionEvent[];
      try {
        batch = await this.sessions.events(cursor, 25_000);
        if (!batch.length && cursor > 0 && !signal.aborted && !(await this.sessions.events(Math.max(0, cursor - 1), 0)).length) {
          // Not even the event at the cursor is there: the runner's log was reset. Start over from its beginning.
          this.store.log(null, "runner-reset", `the runner's event log no longer reaches #${cursor}; reading it from the start`);
          cursor = 0;
          this.store.setKv("runner_cursor", "0");
          continue;
        }
      } catch (e) {
        if (signal.aborted) break;
        const msg = (e as Error).message;
        if (failing !== msg) this.store.log(null, "runner-events-error", msg);
        failing = msg;
        await this.sleep(5000);
        continue;
      }
      if (failing !== null) this.store.log(null, "runner-events", "reading events again");
      failing = null;
      for (const e of batch) {
        if (signal.aborted) break;
        if (e.seq <= cursor) continue;
        try {
          await this.onSessionEvent(e);
        } catch (err) {
          this.store.log(e.id ?? null, "event-error", `#${e.seq} ${e.kind}: ${(err as Error).message}`);
        }
        cursor = e.seq;
        // Saved per event: a crash mid-batch handles at most this one again.
        try {
          this.store.setKv("runner_cursor", String(cursor));
        } catch (err) {
          this.store.log(null, "runner-cursor-error", (err as Error).message);
        }
      }
    }
  }

  /** Tool calls seen in assistant messages, by tool_use id, so a permission_denied can say what was denied. */
  private toolUses = new Map<string, { tool: string; input: Record<string, unknown> }>();

  /** The last activity-log append error per ticket, so each is logged once. */
  private activityErrors = new Map<string, string>();

  /** One event from the session runner: what Claude's hooks used to report. Events of unknown tickets are skipped. */
  async onSessionEvent(e: SessionEvent): Promise<void> {
    const t = this.store.getTicket(e.id);
    if (!t) return;
    const id = t.identifier;
    // The activity log is for the board; a failed append must not cost the event itself.
    try {
      const file = this.transcriptFile(t);
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, JSON.stringify(e) + "\n");
      this.activityErrors.delete(id);
    } catch (err) {
      const msg = (err as Error).message;
      if (this.activityErrors.get(id) !== msg) this.store.log(id, "activity-error", msg);
      this.activityErrors.set(id, msg);
    }
    switch (e.kind) {
      case "sdk":
        return this.onSdkMessage(t, e.msg);
      case "ask": {
        const current = parseAsk(t);
        // Already the ticket's ask (the same event read again): nothing new to tell anyone.
        if (current && "requestId" in current && current.requestId === e.requestId) return;
        const at = e.at ?? Date.now();
        if (e.tool === "AskUserQuestion") {
          const questions = Array.isArray(e.input?.questions) ? (e.input.questions as AskQuestion[]) : [];
          const ask: Ask = { kind: "question", questions, requestId: e.requestId, at };
          this.set(id, { ask: JSON.stringify(ask), alert: "Has a question", busy: 1 });
        } else {
          const ask: Ask = { kind: "permission", tool: e.tool, input: e.input ?? {}, requestId: e.requestId, at };
          this.set(id, { ask: JSON.stringify(ask), alert: `Needs permission to use ${e.tool}`, busy: 1 });
        }
        return;
      }
      case "ask-resolved": {
        const current = parseAsk(t);
        if (!current || !("requestId" in current) || current.requestId !== e.requestId) return;
        this.set(id, { ask: null, ...(t.alert === askAlert(current) ? { alert: null } : {}) });
        return;
      }
      case "exited": {
        // A finished, failed or merging ticket's session is stopped on purpose (ship, abandon): that isn't "down".
        const quiet = (x: Ticket | undefined) => !x || NO_SESSION_STATES.includes(x.state) || x.alert === SESSION_DOWN_ALERT;
        if (quiet(t)) return;
        // A replaced session exits after its successor started: only a ticket with no live session is down.
        const status = (await this.sessions.list().catch(() => ({}) as Record<string, SessionStatus>))[id];
        if (status === "running" || status === "idle") return;
        const now = this.store.getTicket(id); // it may have changed while the runner answered
        if (quiet(now)) return;
        this.set(id, { alert: SESSION_DOWN_ALERT, busy: 0 });
        return;
      }
    }
  }

  private async onSdkMessage(t: Ticket, msg: any): Promise<void> {
    const id = t.identifier;
    const content: any[] = Array.isArray(msg?.message?.content) ? msg.message.content : [];
    switch (msg?.type) {
      case "system":
        if (msg.subtype === "init") {
          // A turn starts (the SDK sends init ahead of each turn): what UserPromptSubmit and SessionStart reported.
          this.store.log(id, "session-start", msg.session_id ?? "");
          this.set(id, { busy: 1, alert: null, ask: null, denied: null });
        } else if (msg.subtype === "permission_denied" && typeof msg.tool_name === "string") {
          // Auto mode refused a call; Claude carries on (usually to stop and ask). Kept until it stops.
          const call = this.toolUses.get(msg.tool_use_id);
          const reason = typeof msg.decision_reason === "string" && msg.decision_reason ? msg.decision_reason : null;
          this.set(id, { denied: JSON.stringify({ tool: msg.tool_name, input: call?.input ?? {}, reason }) });
        }
        return;
      case "assistant": {
        const uses = content.filter((b) => b?.type === "tool_use");
        for (const b of uses) this.rememberToolUse(b.id, b.name, b.input);
        if (uses.length) this.didWork(id);
        return;
      }
      case "user":
        if (content.some((b) => b?.type === "tool_result")) {
          for (const b of content) if (b?.type === "tool_result") this.toolUses.delete(b.tool_use_id);
          this.didWork(id);
        }
        return;
      case "result": {
        // The board's Stop ended this turn: no carry-on, no flag (the user stopped it on purpose).
        const mark = this.boardStops.get(id);
        if (mark === "pending" || mark === "resumed") {
          if (mark === "pending") this.boardStops.set(id, "stopped");
          else this.boardStops.delete(id);
          this.onStop(id, "interrupted");
          return;
        }
        if (msg.is_error === true || (typeof msg.subtype === "string" && msg.subtype !== "success")) {
          this.onStop(id, "error", resultError(msg));
          return;
        }
        this.onStop(id);
        return;
      }
    }
  }

  private rememberToolUse(toolUseId: unknown, tool: unknown, input: unknown) {
    if (typeof toolUseId !== "string") return;
    this.toolUses.set(toolUseId, { tool: String(tool ?? ""), input: input && typeof input === "object" ? (input as Record<string, unknown>) : {} });
    // Results normally remove them; keep the map small whatever happens.
    if (this.toolUses.size > 500) this.toolUses.delete(this.toolUses.keys().next().value!);
  }

  /** The agent used a tool (what PostToolUse reported): it is working, and a carry-on since then was heeded. */
  private didWork(id: string) {
    const c = this.carriedOn.get(id);
    if (c) c.worked = true;
    const t = this.ticket(id);
    const ask = parseAsk(t);
    // An open runner ask stays until the runner closes it (ask-resolved); a blocked one is over once the agent works again.
    if (ask && "requestId" in ask && ask.requestId) {
      if (!t.busy) this.set(id, { busy: 1 });
      return;
    }
    if (t.alert || !t.busy || t.ask) this.set(id, { busy: 1, alert: null, ask: null });
  }

  /** Follow-ups of stops still running (git over SSH, nudges, merges), so tests and shutdown can wait for them. */
  private followUps = new Set<Promise<void>>();

  /** For tests: resolves once every stop follow-up started so far has finished. */
  async settled(): Promise<void> {
    while (this.followUps.size) await Promise.all([...this.followUps]);
  }

  /**
   * The agent's turn ended. The ticket's state changes now; the follow-ups that reach the network (touched files, push
   * after feedback, nudges, the merge queue) run in the background, one ticket's in order, so a slow push never holds
   * up the events of other tickets.
   */
  private onStop(id: string, kind: StopKind = "normal", error?: string): void {
    const stop = this.stopState(id);
    if (kind === "interrupted") this.set(id, { note: STOPPED_FROM_BOARD });
    if (kind === "error") this.set(id, { alert: `Claude stopped with an error: ${error}` });
    const job = this.locks
      .run(`stop:${id}`, () => this.afterStop(id, stop, kind))
      .catch((e) => this.store.log(id, "stop-error", (e as Error).message))
      .finally(() => this.followUps.delete(job));
    this.followUps.add(job);
  }

  /**
   * Tickets the board's Stop interrupted: "pending" until the interrupted turn's result arrives, then "stopped"
   * ("stopped" at once if no turn was running). "resumed": a message went in before that result arrived, so the
   * result is still the Stop's, but nothing is held after it. Meanwhile queued nudges wait (the user said stop).
   */
  private boardStops = new Map<string, "pending" | "resumed" | "stopped">();

  /** Something was sent to the session: a Stop whose turn already ended no longer holds; one still ending is "resumed". */
  private afterSend(id: string) {
    if (this.boardStops.get(id) === "pending") this.boardStops.set(id, "resumed");
    else this.boardStops.delete(id);
  }

  /**
   * The harness starts a stage for the user (deploy slot granted, ship needs a commit, ship halted): its instructions
   * go through whatever the board's Stop held. Carry-ons stay held.
   */
  private releaseBoardStop(id: string) {
    if (this.boardStops.get(id) === "stopped") this.boardStops.delete(id);
    else if (this.boardStops.get(id) === "pending") this.boardStops.set(id, "resumed");
  }

  /** Each ticket's stops, counted, so a stop's follow-up can tell whether a later turn has begun since. */
  private stops = new Map<string, number>();

  /** Applies a stop's state changes; returns the stop's number. */
  private stopState(id: string): number {
    const stop = (this.stops.get(id) ?? 0) + 1;
    this.stops.set(id, stop);
    const before = this.ticket(id);
    // Auto mode denied a call this turn: the agent stopped for want of it, so it becomes a permission prompt.
    const denied = before.denied ? (JSON.parse(before.denied) as { tool: string; input: Record<string, unknown>; reason: string | null }) : null;
    const blocked: Ask | null = denied
      ? { kind: "permission", tool: denied.tool, input: denied.input, at: Date.now(), blocked: true, ...(denied.reason ? { reason: denied.reason } : {}) }
      : null;
    let t = this.set(id, {
      busy: 0,
      last_stop_at: Date.now(),
      denied: null,
      ask: blocked ? JSON.stringify(blocked) : null,
      ...(blocked ? { alert: blockedAlert(blocked.tool) } : {}),
    });
    if (t.state === "starting") t = this.set(id, { state: "working" });
    return stop;
  }

  private async afterStop(id: string, stop: number, kind: StopKind = "normal") {
    // The agent took up work again (a message, a new turn) or stopped again while this ran: what to tell it or flag
    // is no longer this stop's to decide.
    const resumed = () => this.stops.get(id) !== stop || !!this.ticket(id).busy;
    let t = this.ticket(id);
    await this.refreshTouched(t).catch(() => {});
    t = this.ticket(id);

    if (kind !== "normal") {
      // Stopped from the board, or by an error (flagged in onStop): nobody tells it to carry on. New commits still go up.
      if (["verifying", "waiting_deploy", "deploying"].includes(t.state)) {
        await this.syncAfterFeedback(id).catch((e) => this.set(id, { note: `push failed: ${(e as Error).message}` }));
      }
      void this.processMergeQueue(t.repo);
      return;
    }
    if (resumed()) {
      // Only the follow-ups that don't judge the stop: a push of new commits, and the merge queue.
      if (["verifying", "waiting_deploy", "deploying"].includes(t.state)) {
        await this.syncAfterFeedback(id).catch((e) => this.set(id, { note: `push failed: ${(e as Error).message}` }));
      }
    } else if (t.state === "working" && !t.alert) {
      // Mid-ticket stops are usually an offer or a question the agent can settle itself; it is told once to decide
      // and carry on. Stopping again without doing anything in between is a real stop (ASC-109).
      if (!this.carryOn(id, t.state, CARRY_ON_WORKING)) this.set(id, { alert: AGENT_STOPPED_ALERT });
    } else if (["verifying", "waiting_deploy", "deploying"].includes(t.state)) {
      await this.syncAfterFeedback(id).catch((e) => this.set(id, { note: `push failed: ${(e as Error).message}` }));
      // Asked to deploy but stopped without reporting back (and no deploy request is still waiting to be delivered).
      t = this.ticket(id);
      if (!resumed() && t.state === "deploying" && !t.alert && !this.store.pendingNudges(id).length && !this.carryOn(id, t.state, CARRY_ON_DEPLOYING)) {
        this.set(id, { alert: DEPLOY_UNREPORTED_ALERT });
      }
      if (this.gate && !resumed() && !this.flagReview(id)) {
        t = this.ticket(id);
        // Told about the findings (nothing is waiting to be delivered), and it stopped on the same commit.
        if (t.state === "verifying" && t.review === "fail" && !t.alert && !this.store.pendingNudges(id).length && (await this.git.head(t.worktree)) === t.last_pushed_sha) {
          this.set(id, { alert: REVIEW_UNFIXED_ALERT });
        }
      }
    }
    await this.deliverNudges(id);
    void this.processMergeQueue(t.repo);
  }

  /**
   * Tells an agent that stopped mid-stage to carry on, unless it was already told since it last did any work, or
   * has been told CARRY_ON_MAX times in this stage. Returns whether it was told.
   */
  private carryOn(id: string, state: TicketState, text: string): boolean {
    const c = this.carriedOn.get(id);
    const n = c && c.state === state ? c.count : 0;
    if (c?.state === state && !c.worked) return false;
    if (n >= CARRY_ON_MAX) return false;
    this.carriedOn.set(id, { state, count: n + 1, worked: false });
    this.nudge(id, text);
    this.store.log(id, "carry-on", `${state} #${n + 1}`);
    return true;
  }

  /** After the agent responded to feedback: push new commits and redeploy if it holds the repo's deploy slot. */
  private async syncAfterFeedback(id: string) {
    const t = this.ticket(id);
    const head = await this.git.head(t.worktree);
    if (head === t.last_pushed_sha) return;
    await this.git.pushBranch(t.worktree, t.branch);
    // Shipped or closed while the push was under way: the merge pushes and records its own head.
    if (["merge_queued", "merging", "done", "abandoned"].includes(this.ticket(id).state)) return;
    this.set(id, { last_pushed_sha: head, note: "updated after feedback", ...this.reviewPatch(t, head) });
    this.gate?.start(id);
    // Mid-deploy commits are the agent fixing its own deploy; it reports when that's done.
    if (this.store.leaseHolder(t.repo) === id && t.state !== "deploying" && head !== t.last_deployed_sha) {
      void this.deployTicket(id);
    } else if (this.store.leaseHolder(t.repo) !== id && t.state === "verifying" && t.ready && t.deployable) {
      // Not holding the slot (no deploy was needed, or it was taken): the new commits go through the deploy stage again.
      void this.requestDeploy(id);
    }
  }

  private async refreshTouched(t: Ticket) {
    const project = this.project(t);
    const files = await this.git.touchedFiles(t.worktree, project.baseBranch);
    this.store.updateTicket(t.identifier, { touched: JSON.stringify(files) });
    for (const s of this.store.activeTickets()) {
      if (s.repo !== t.repo || s.identifier === t.identifier) continue;
      const theirs = new Set<string>(JSON.parse(s.touched));
      const overlap = files.filter((f) => theirs.has(f));
      const known = new Set(this.store.getOverlap(t.identifier, s.identifier));
      const fresh = overlap.filter((f) => !known.has(f));
      if (fresh.length) {
        const list = fresh.map((f) => `- ${f}`).join("\n");
        this.nudge(t.identifier, `Heads up: ${s.identifier} ("${s.title}") is also changing:\n${list}\nKeep edits there minimal and mention the overlap to the user.`);
        this.nudge(s.identifier, `Heads up: ${t.identifier} ("${t.title}") is also changing:\n${list}\nKeep edits there minimal and mention the overlap to the user.`);
      }
      if (overlap.length !== known.size || fresh.length) this.store.setOverlap(t.identifier, s.identifier, overlap);
    }
    await this.refreshDeployable(t);
  }

  // ------------------------------------------------------------------ nudges

  async deliverNudges(id: string, force = false): Promise<boolean> {
    const t = this.store.getTicket(id);
    if (!t) return false;
    const pending = this.store.pendingNudges(id);
    if (!pending.length) return false;
    if (!force) {
      if (t.busy || t.alert || t.state === "merging" || this.boardStops.has(id)) return false;
    }
    // No terminal to type over any more, so no quiet wait; a session that isn't live refuses the message.
    try {
      await this.sessions.send(id, pending.map((n) => n.text).join("\n\n"));
    } catch {
      return false;
    }
    this.afterSend(id);
    this.store.markNudgesDelivered(pending.map((n) => n.id));
    this.set(id, { busy: 1, alert: null });
    this.store.log(id, "nudge-delivered", `${pending.length} message(s)`);
    return true;
  }

  // ------------------------------------------------------------------ ready / publish

  async ready(id: string): Promise<CmdResult> {
    return this.locks.run(`ticket:${id}`, async () => {
      const t = this.ticket(id);
      const project = this.project(t);
      if (["merge_queued", "merging", "done", "abandoned"].includes(t.state)) {
        return { ok: false, message: `${id} is ${t.state}; nothing to do.` };
      }
      if (!(await this.git.isClean(t.worktree))) {
        return { ok: false, message: "You have uncommitted changes. Commit them, then run `harness ready` again." };
      }
      await this.git.fetch(project.repo).catch(() => {});
      if ((await this.git.commitsAhead(t.worktree, project.baseBranch)) === 0) {
        return { ok: false, message: `No commits ahead of origin/${project.baseBranch}. Commit your work first.` };
      }
      const prevState = t.state;
      this.set(id, { state: "publishing", alert: null, note: "pushing + draft PR" });
      try {
        await this.git.pushBranch(t.worktree, t.branch);
        const head = await this.git.head(t.worktree);
        const pr = await this.gh.ensureDraftPr(
          await this.slug(project),
          t.branch,
          project.baseBranch,
          `[${id}] ${t.title}`,
          `Linear: ${t.url}\n\nOpened by Agent Works. Will be squash-merged after the user verifies and CI passes.`,
        );
        const firstTime = !t.pr_number;
        const review = this.reviewPatch(t, head);
        this.set(id, { pr_number: pr.number, pr_url: pr.url, last_pushed_sha: head, ready: 1, note: null, ...review });
        if (review.review) this.gate!.start(id);
        const reviewers = !this.gate ? "" : review.review || t.review !== "fail"
          ? "\nTwo independent reviewers check each push; problems reach you as a [harness] message, so don't wait for them."
          : "\nThe reviewers already failed this commit: fix their findings and commit first.";
        const deployable = await this.needsDeploy(this.ticket(id));
        if (firstTime) {
          await this.linearSafe("comment", id, () => this.linear.comment(t.linear_id, `🤖 Draft PR opened: ${pr.url}`));
          // With deploy instructions, the ticket moves to In Review once the branch is actually deployed.
          if (!deployable) await this.linearSafe("set In Review", id, () => this.linear.setState(t.linear_id, t.team_id, "inReview"));
        }
        await this.refreshTouched(this.ticket(id)).catch(() => {});
        if (deployable) {
          const msg = await this.requestDeploy(id, true);
          return {
            ok: true,
            message: `Pushed. Draft PR: ${pr.url}${reviewers}\n${msg}\nDon't tell the user it's ready to review, or offer to deploy, until \`harness deployed\` or \`harness no-deploy\` has succeeded.`,
          };
        }
        // Not silent (ASC-102/107): the review post says why nothing was deployed.
        this.set(id, { state: "verifying", deploy_result: NO_DEPLOY_SECTION });
        return { ok: true, message: `Pushed. Draft PR: ${pr.url}${reviewers}\n${REVIEW_MESSAGE("the change is in the draft PR (this repo has no deploy)")} Then stop and wait for feedback.` };
      } catch (e) {
        this.set(id, { state: prevState === "publishing" ? "working" : prevState, note: `publish failed` });
        return { ok: false, message: `Publish failed: ${(e as Error).message}` };
      }
    });
  }

  private async needsDeploy(t: Ticket): Promise<boolean> {
    return this.refreshDeployable(t);
  }

  /** Re-reads whether the worktree's CLAUDE.md has a Deploy section (on the agent host) and caches it on the ticket. */
  private async refreshDeployable(t: Ticket): Promise<boolean> {
    const deployable = (await readClaudeMds(this.host, t.worktree)).some(hasDeploySection);
    if (deployable !== !!t.deployable) this.store.updateTicket(t.identifier, { deployable: deployable ? 1 : 0 });
    return deployable;
  }

  // ------------------------------------------------------------------ deploy slot (one deployed branch per repo) + deploy
  //
  // Deploys are repo-defined: the ticket's agent follows the Deploy section of the repo's CLAUDE.md when its branch
  // gets the slot, then reports back with `harness deployed <url>` (or `harness deploy-failed`). "deploying" means
  // the agent has been asked to deploy and the harness is waiting for that report.

  /** Agents told to carry on after a stop in a stage (see carryOn); `worked` = it used a tool since. */
  private carriedOn = new Map<string, { state: TicketState; count: number; worked: boolean }>();

  /** Repos whose base branch is being redeployed by a headless claude right now. */
  private baseDeploys = new Set<string>();

  /**
   * Take the repo's deploy slot if free (and ask the agent to deploy), else queue. With `reply`, the caller is the
   * agent itself, so the deploy instructions come back in the returned message instead of a [harness] message.
   */
  async requestDeploy(id: string, reply = false): Promise<string> {
    const t = this.ticket(id);
    const holder = this.store.leaseHolder(t.repo);
    if (!holder || holder === id) {
      this.store.setLease(t.repo, id);
      // While the base branch is being redeployed, wait for it in the background rather than blocking the agent.
      if (reply && !this.baseDeploys.has(t.repo)) return (await this.deployTicket(id, { reply: true })).message;
      void this.deployTicket(id);
      return "This branch holds the deploy slot. The harness will message you with deploy instructions shortly.";
    }
    this.set(id, { state: "waiting_deploy", queued_at: Date.now(), note: `waiting to deploy (${holder} is deployed)` });
    return `${holder} is currently deployed for verification; queued. The harness will message you when it's this branch's turn to deploy, or the user takes the slot. If this repo's CLAUDE.md says this change needs no deploy, run \`harness no-deploy "<why>"\` now instead of waiting.`;
  }

  async takeDeploy(id: string): Promise<CmdResult> {
    const t = this.ticket(id);
    if (!(await this.refreshDeployable(t))) return { ok: false, message: `${id}'s repo has no Deploy section in CLAUDE.md.` };
    if (!t.ready) return { ok: false, message: `${id} hasn't been published yet (agent must run harness ready).` };
    const holder = this.store.leaseHolder(t.repo);
    if (holder && holder !== id) {
      const h = this.store.getTicket(holder);
      if (h && ["verifying", "deploying"].includes(h.state)) {
        this.set(holder, { state: "waiting_deploy", queued_at: 0, note: `deploy slot taken by ${id}` });
      }
    }
    this.store.setLease(t.repo, id);
    void this.deployTicket(id);
    return { ok: true, message: `${id} now holds the deploy slot; its agent has been asked to deploy.` };
  }

  /** Ask the slot holder's agent to deploy its branch (see deployInstructions). */
  async deployTicket(id: string, opts: { reply?: boolean } = {}): Promise<CmdResult> {
    const t0 = this.ticket(id);
    return this.locks.run(`deploy:${t0.repo}`, async () => {
      const t = this.ticket(id);
      if (!(await this.refreshDeployable(t))) return { ok: false, message: "This repo's CLAUDE.md has no Deploy section, so there is nothing to deploy." };
      if (this.store.leaseHolder(t.repo) !== id) return { ok: false, message: `${id} does not hold the deploy slot.` };
      const head = await this.git.head(t.worktree);
      this.set(id, { state: "deploying", queued_at: null, deploy_result: null, note: `deploying ${head.slice(0, 7)}` });
      this.store.log(id, "deploy-requested", head.slice(0, 7));
      const text = deployInstructions(t.branch, head);
      if (opts.reply) return { ok: true, message: text };
      this.nudge(id, text);
      this.releaseBoardStop(id);
      void this.deliverNudges(id);
      return { ok: true, message: `${id}'s agent has been asked to deploy ${head.slice(0, 7)}.` };
    });
  }

  /** The agent reports its deploy is live, with what its checks showed (that goes in the review post). */
  async deployed(id: string, args: string): Promise<CmdResult> {
    const t = this.ticket(id);
    const holder = this.store.leaseHolder(t.repo);
    if (holder !== id) {
      return { ok: false, message: `This branch doesn't hold the deploy slot (${holder ?? "nobody"} does). Stop; the harness will tell you when it's your turn.` };
    }
    const parsed = parseDeployed(args);
    if (!parsed) {
      return {
        ok: false,
        message: `Usage: harness deployed <url> "<result>": the http(s) URL where the user should try the change, then one or two lines on what the deploy checks and the "confirm it landed" steps showed. Run those checks first if you haven't.`,
      };
    }
    const { url, result } = parsed;
    const head = await this.git.head(t.worktree);
    const firstDeploy = !t.last_deployed_sha;
    const state: TicketState = t.state === "deploying" || t.state === "working" ? "verifying" : t.state;
    this.set(id, { state, alert: null, last_deployed_sha: head, deploy_url: url, deploy_result: result, note: `deployed ${head.slice(0, 7)} → ${url}` });
    this.store.log(id, "deployed", `${url} ${result}`);
    await this.linearSafe("comment", id, () => this.linear.comment(t.linear_id, `🤖 Deployed \`${head.slice(0, 7)}\` for verification: ${url}\n\n${result}`));
    if (firstDeploy) await this.linearSafe("set In Review", id, () => this.linear.setState(t.linear_id, t.team_id, "inReview"));
    return {
      ok: true,
      message: `Recorded ${head.slice(0, 7)} as deployed at ${url}. ${REVIEW_MESSAGE(`it's live at ${url}`)} Don't start other work.`,
    };
  }

  /**
   * The agent reports it couldn't deploy. The ticket stays in the deploy stage, flagged, rather than going on to
   * review as if it were done (ASC-107): a failed deploy must never look like a finished one.
   */
  async deployFailed(id: string, reason: string): Promise<CmdResult> {
    const t = this.ticket(id);
    const why = reason.trim() || "no reason given";
    this.set(id, { alert: `${DEPLOY_FAILED_PREFIX}${why}`, deploy_result: `Deploy failed: ${why}`, note: `deploy failed: ${why}` });
    this.store.log(id, "deploy-failed", why);
    await this.linearSafe("comment", id, () => this.linear.comment(t.linear_id, `🤖 Deploy failed, so this is not ready to review yet: ${why}`));
    return {
      ok: true,
      message: `Recorded and flagged; the ticket stays in the deploy stage. Tell the user in a few lines what blocked the deploy and exactly what's needed to unblock it, then stop. Once it's unblocked, deploy and run \`harness deployed <url> "<result>"\`.`,
    };
  }

  /** The agent decided, from the repo's CLAUDE.md, that this change needs no deploy. */
  async noDeploy(id: string, reason: string): Promise<CmdResult> {
    const t = this.ticket(id);
    const why = reason.trim();
    if (!why) return { ok: false, message: 'Usage: harness no-deploy "<why>": which rule in CLAUDE.md says this change needs no deploy.' };
    if (!["deploying", "waiting_deploy"].includes(t.state)) {
      return { ok: false, message: `${id} isn't in the deploy stage (it is ${t.state}); nothing to skip.` };
    }
    const holds = this.store.leaseHolder(t.repo) === id;
    this.set(id, { state: "verifying", alert: null, queued_at: null, deploy_result: `No deploy needed: ${why}`, note: "no deploy needed" });
    this.store.log(id, "no-deploy", why);
    await this.linearSafe("comment", id, () => this.linear.comment(t.linear_id, `🤖 No deploy needed: ${why}`));
    if (!t.last_deployed_sha) await this.linearSafe("set In Review", id, () => this.linear.setState(t.linear_id, t.team_id, "inReview"));
    // Nothing of this branch is live, so the slot goes to whoever is next, and the base branch needs no redeploy.
    if (holds && !t.last_deployed_sha) await this.releaseDeploy(t.repo, { redeployBase: false });
    return { ok: true, message: `Recorded: no deploy needed. ${REVIEW_MESSAGE(`nothing deployed: ${why}`)}` };
  }

  /** Post-merge base redeploys that failed, newest first, until one succeeds for that repo or Michael dismisses it. */
  baseDeployFailures(): BaseDeployFailure[] {
    return Object.values(this.readBaseFailures()).sort((a, b) => b.at - a.at);
  }

  dismissBaseDeployFailure(repo: string): CmdResult {
    const all = this.readBaseFailures();
    if (!all[repo]) return { ok: false, message: "No failed deploy to dismiss for that repo." };
    delete all[repo];
    this.store.setKv(BASE_FAILURES_KV, JSON.stringify(all));
    this.store.log(null, "deploy-main-dismissed", basename(repo));
    return { ok: true, message: `Dismissed the failed deploy of ${basename(repo)}.` };
  }

  private readBaseFailures(): Record<string, BaseDeployFailure> {
    try {
      return JSON.parse(this.store.getKv(BASE_FAILURES_KV) ?? "{}") as Record<string, BaseDeployFailure>;
    } catch {
      return {};
    }
  }

  /** The base redeploy's outcome: a failure stays on the board (and goes to Eva) until a later one succeeds. */
  private recordBaseDeploy(repo: string, after: string | undefined, failure: { reason: string; log: string } | null) {
    const all = this.readBaseFailures();
    if (failure) {
      all[repo] = { repo, name: basename(repo), after: after ?? null, reason: failure.reason, log: failure.log, at: Date.now() };
      // Slack gets a fixed category, never the model's own words or the log path: a verdict can quote diagnostics.
      // The reason stays on the board, behind its login, next to the transcripts that already show the same output.
      const category = /native build/i.test(failure.reason) ? "it needs a new native build" : "see the board for the reason";
      if (after && this.store.getTicket(after)) this.eva.progress(after, `ALERT: the deploy of ${basename(repo)}'s base branch after this merge failed (${category}). What was merged is not live.`);
    } else if (all[repo]) delete all[repo];
    else return;
    this.store.setKv(BASE_FAILURES_KV, JSON.stringify(all));
  }

  /**
   * Free the repo's deploy slot: hand it to the next queued ticket, else redeploy the base branch. `after` is the
   * ticket whose merge freed it, named in the alert if that redeploy fails.
   */
  async releaseDeploy(repo: string, opts: { redeployBase?: boolean; after?: string } = {}): Promise<void> {
    this.store.setLease(repo, null);
    const next = this.store
      .activeTickets()
      .filter((t) => t.state === "waiting_deploy" && t.repo === repo)
      .sort((a, b) => (a.queued_at ?? 0) - (b.queued_at ?? 0))[0];
    if (next) {
      this.store.setLease(repo, next.identifier);
      void this.deployTicket(next.identifier);
      return;
    }
    if (opts.redeployBase === false) return;
    const project = this.cfg.projects.find((p) => p.repo === repo);
    if (!project) return;
    this.baseDeploys.add(repo);
    try {
      await this.locks.run(`deploy:${repo}`, async () => {
        // No agent is left to do this, so a headless claude follows the base branch's own deploy instructions,
        // from a scratch worktree so the user's main checkout is untouched.
        await this.git.fetch(repo).catch(() => {});
        const dir = join(this.host.paths.harnessHome, "deploy-main", basename(repo));
        const merged = opts.after !== undefined;
        await this.git.exec(repo, "worktree", "remove", "--force", dir).catch(() => {});
        const add = await this.git.exec(repo, "worktree", "add", "--detach", dir, `origin/${project.baseBranch}`);
        if (add.code !== 0) {
          this.recordBaseDeploy(repo, opts.after, { reason: `couldn't check out origin/${project.baseBranch}: ${add.stderr.trim().split("\n")[0] ?? ""}`.trim(), log: "" });
          return;
        }
        try {
          const mds = await readClaudeMds(this.host, dir);
          if (!mds.some(hasDeploySection)) return;
          const log = this.logFile("_main", basename(repo));
          // The same documented commands a ticket's session has pre-approved (and the same eas denials), so auto
          // mode doesn't block the deploy CLAUDE.md describes. Kept outside the checkout: the deploy mustn't see it.
          const settings = `${dir}.settings.json`;
          await this.host.writeFile(settings, JSON.stringify({ permissions: sessionPermissions(mds, { harness: false }) }, null, 2));
          const cmd =
            (this.cfg.dev ? DEV_TOKEN_LINE : "") +
            ["claude", "-p", shq(baseDeployPrompt(project.baseBranch, project.devices ?? [], merged)), "--settings", shq(settings), "--permission-mode", this.cfg.claude.permissionMode, ...this.cfg.claude.extraArgs].join(" ");
          const code = await this.shell(cmd, dir, log, { HARNESS_BRANCH: project.baseBranch, HARNESS_BASE_BRANCH: project.baseBranch, HARNESS_MODE: "main" });
          // claude's last verdict line decides. Only whole lines count: the logged `$ claude -p '…'` line quotes
          // both phrases from the prompt, and a short log keeps it inside the tail.
          const verdict = tail(log, 20)
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => /^(DEPLOYED\b|DEPLOY FAILED)/.test(l))
            .pop();
          const ok = code === 0 && verdict !== undefined && verdict.startsWith("DEPLOYED");
          this.store.log(null, ok ? "deploy-main" : "deploy-main-failed", `${basename(repo)} exit ${code}; log ${log}`);
          const reason = verdict?.startsWith("DEPLOY FAILED") ? verdict.replace(/^DEPLOY FAILED:?\s*/, "").slice(0, 300) || "no reason given" : code !== 0 ? `claude exited ${code}` : "claude never said DEPLOYED";
          this.recordBaseDeploy(repo, opts.after, ok ? null : { reason, log });
        } finally {
          await this.git.exec(repo, "worktree", "remove", "--force", dir).catch(() => {});
        }
      });
    } finally {
      this.baseDeploys.delete(repo);
    }
  }

  // ------------------------------------------------------------------ ship / merge queue

  async ship(id: string): Promise<CmdResult> {
    let t = this.ticket(id);
    if (["merge_queued", "merging"].includes(t.state)) return { ok: true, message: `${id} is already ${t.state}.` };
    if (["done", "abandoned", "failed", "paused"].includes(t.state)) return { ok: false, message: `${id} is ${t.state}; cannot ship.` };
    if (!t.pr_number) {
      const r = await this.ready(id);
      if (!r.ok) return r;
      t = this.ticket(id);
    }
    if (!reviewAllowsShip(t)) return { ok: false, message: this.reviewRefusal(t) };
    this.set(id, { state: "merge_queued", queued_at: Date.now(), alert: null, note: "queued for merge" });
    await this.linearSafe("comment", id, () => this.linear.comment(t.linear_id, "🤖 Verified by the user; shipping (rebase → CI → squash-merge)."));
    void this.processMergeQueue(t.repo);
    return {
      ok: true,
      message: `Queued ${id} for merge. Stop now and do not modify the worktree — the harness will rebase, wait for CI, and merge. It will message you here if anything fails.`,
    };
  }

  /** Why a ticket can't ship yet, naming the reviewer. */
  reviewRefusal(t: Ticket): string {
    if (t.review === "running") return `Not yet: the reviewers are still checking ${t.identifier}.`;
    const runs = this.gate?.runs(t.identifier, t.last_pushed_sha!) ?? [];
    const named = (s: string) => runs.filter((r) => r.status === s).map((r) => REVIEWER_NAMES[r.reviewer]).join(" and ");
    if (t.review === "fail") return `Not shipped: the ${named("fail")} reviewer found problems in ${t.identifier}. The board shows them, with Run again and Ship anyway.`;
    return `Not shipped: the ${named("error") || "independent"} reviewer couldn't check ${t.identifier}. Use Run again or Ship anyway on the board.`;
  }

  private mergeRuns = new Map<string, { promise: Promise<void>; again: boolean }>();

  /** Process the repo's merge queue. Concurrent calls coalesce: one runner per repo, re-run once if poked meanwhile. */
  processMergeQueue(repo: string): Promise<void> {
    const existing = this.mergeRuns.get(repo);
    if (existing) {
      existing.again = true;
      return existing.promise;
    }
    const entry = { promise: Promise.resolve(), again: false };
    entry.promise = (async () => {
      try {
        do {
          entry.again = false;
          await this.drainMergeQueue(repo);
        } while (entry.again);
      } finally {
        this.mergeRuns.delete(repo);
      }
    })();
    this.mergeRuns.set(repo, entry);
    return entry.promise;
  }

  private drainMergeQueue(repo: string): Promise<void> {
    return this.locks.run(`merge:${repo}`, async () => {
      for (;;) {
        const head = this.store
          .activeTickets()
          .filter((t) => t.repo === repo && (t.state === "merge_queued" || t.state === "merging"))
          .sort((a, b) => (a.queued_at ?? 0) - (b.queued_at ?? 0))[0];
        if (!head) return;
        if (head.busy) return; // wait for the agent's Stop
        if (!(await this.git.isClean(head.worktree))) {
          if (head.note !== "waiting for clean tree") {
            this.set(head.identifier, { note: "waiting for clean tree" });
            this.nudge(head.identifier, "You have uncommitted changes and the user asked to ship. Commit them (or discard if they're junk), then stop.");
            this.releaseBoardStop(head.identifier);
            await this.deliverNudges(head.identifier);
          }
          return;
        }
        await this.mergeOne(head.identifier);
      }
    });
  }

  private async mergeOne(id: string) {
    const t = this.ticket(id);
    const project = this.project(t);
    const base = project.baseBranch;
    const fail = async (note: string, nudge: string, back: TicketState) => {
      this.set(id, { state: back, note, queued_at: null });
      this.nudge(id, nudge);
      this.releaseBoardStop(id);
      await this.linearSafe("comment", id, () => this.linear.comment(t.linear_id, `🤖 Ship halted: ${note}`));
    };
    try {
      this.set(id, { state: "merging", note: "rebasing" });
      await this.git.fetch(project.repo);
      const rb = await this.git.rebase(t.worktree, base);
      if (!rb.ok) {
        await fail(
          "rebase conflict",
          `Shipping stopped: rebasing onto origin/${base} conflicts.\n${rb.output.slice(-1500)}\nRun \`git fetch && git rebase origin/${base}\`, resolve the conflicts, run the tests, and tell the user. They will ask you to ship again.`,
          "verifying",
        );
        return;
      }
      await this.git.pushBranch(t.worktree, t.branch);
      const head = await this.git.head(t.worktree);
      this.set(id, { last_pushed_sha: head, note: "waiting for CI", ...this.reviewPatch(t, head) });
      const slug = await this.slug(project);
      await this.gh.markReady(slug, t.pr_number!);

      if (this.gate) {
        this.set(id, { note: "reviewers checking the rebased commit" });
        const verdict = await this.gate.carryOrRun(id, head);
        if (this.ticket(id).state !== "merging") return; // abandoned meanwhile
        if (verdict === "fail") {
          await fail(
            "reviewers found problems after the rebase",
            `Shipping stopped: after rebasing onto origin/${base} the change is different, and it failed review.\n${this.reviewFindings(this.ticket(id))}\n\n${FIX_FINDINGS} The user will ask you to ship again.`,
            "verifying",
          );
          this.flagReview(id);
          return;
        }
        if (verdict !== "pass" && verdict !== "overridden") {
          const note = "the reviewers couldn't check the rebased commit";
          this.set(id, { state: "verifying", note, queued_at: null, alert: REVIEW_ERROR_ALERT });
          await this.linearSafe("comment", id, () => this.linear.comment(t.linear_id, `🤖 Ship halted: ${note}`));
          return;
        }
        this.set(id, { note: "waiting for CI" });
      }

      const deadline = Date.now() + this.cfg.ciTimeoutMin * 60_000;
      const graceUntil = Date.now() + 60_000; // checks can take a moment to register
      await this.sleep(10_000);
      for (;;) {
        const c = await this.gh.checks(slug, t.pr_number!);
        if (c.status === "pass" || (c.status === "none" && Date.now() > graceUntil)) break;
        if (c.status === "fail") {
          const logTail = await this.gh.failedLogTail(slug, t.branch).catch(() => "");
          await fail(
            "CI failed",
            `CI failed on PR ${t.pr_url}:\n${c.summary}\n${logTail ? "Failed log tail:\n" + logTail : ""}\nFix it, commit, and tell the user. They will ask you to ship again.`,
            "verifying",
          );
          return;
        }
        if (Date.now() > deadline) {
          await fail("CI timed out", `CI did not finish within ${this.cfg.ciTimeoutMin} minutes on ${t.pr_url}. Tell the user.`, "verifying");
          return;
        }
        await this.sleep(20_000);
      }

      if (this.gate) {
        // The last word: exactly this commit has a pass (or Michael's override), whatever happened while CI ran.
        const now = this.ticket(id);
        if (now.state !== "merging") return;
        if (now.last_pushed_sha !== head || !reviewAllowsShip({ review: this.gate.verdict(id, head) })) {
          await fail("the branch changed while shipping", `Shipping stopped: the commit being merged is not the one the reviewers passed. Commit your work and tell the user. They will ask you to ship again.`, "verifying");
          return;
        }
      }
      this.set(id, { note: "merging" });
      const sha = await this.gh.squashMerge(slug, t.pr_number!, head);
      this.store.log(id, "merged", sha);
      await this.linearSafe("comment", id, () =>
        this.linear.comment(t.linear_id, `🤖 Merged ${t.pr_url}${sha ? ` as \`${sha.slice(0, 7)}\`` : ""}.`),
      );
      await this.linearSafe("set Done", id, () => this.linear.setState(t.linear_id, t.team_id, "done"));
      await this.finish(id, "done");
      for (const s of this.siblings(t)) {
        this.nudge(
          s.identifier,
          `${id} ("${t.title}") was just merged into ${base}. Please rebase: \`git fetch && git rebase origin/${base}\`, resolve any conflicts, re-run the relevant tests, and commit.`,
        );
        void this.deliverNudges(s.identifier);
      }
    } catch (e) {
      const { review, last_pushed_sha } = this.ticket(id);
      // The rebased commit still needs its verdict, or the ticket would wait for reviewers that never started.
      if (this.gate && review === "running" && last_pushed_sha) {
        void this.gate.carryOrRun(id, last_pushed_sha).catch((err) => this.store.log(id, "review-error", (err as Error).message));
      }
      await fail(`ship error: ${(e as Error).message}`, `Shipping hit an error: ${(e as Error).message}. Tell the user.`, "verifying");
    }
  }

  /** Close out a ticket: release the deploy slot, stop the session, remove worktree. */
  private async finish(id: string, state: "done" | "abandoned") {
    const t = this.ticket(id);
    this.gate?.stop(id);
    this.set(id, { state, alert: null, busy: 0, note: null, queued_at: null });
    await this.stopSession(t);
    if (state === "done") {
      await this.git.removeWorktree(t.repo, t.worktree, t.branch).catch(() => {});
      await this.git.deleteRemoteBranch(t.repo, t.branch).catch(() => {});
    } else {
      // Keep the branch so abandoned work is recoverable.
      await this.git.exec(t.repo, "worktree", "remove", "--force", t.worktree).catch(() => {});
    }
    // Only a merge puts new code on the base branch; an abandoned ticket's failed redeploy isn't "after merging" it.
    if (this.store.leaseHolder(t.repo) === id) await this.releaseDeploy(t.repo, state === "done" ? { after: id } : {});
  }

  async abandon(id: string): Promise<CmdResult> {
    const t = this.ticket(id);
    await this.finish(id, "abandoned");
    await this.linearSafe("comment", id, () =>
      this.linear.comment(t.linear_id, `🤖 Abandoned by the user in Agent Works. Branch \`${t.branch}\` kept locally.`),
    );
    return { ok: true, message: `${id} abandoned (branch ${t.branch} kept).` };
  }

  // ------------------------------------------------------------------ misc commands

  /** A milestone: a Linear comment, and a progress post to Eva in the ticket's Slack thread. */
  async note(id: string, text: string): Promise<CmdResult> {
    const t = this.ticket(id);
    if (!text.trim()) return { ok: false, message: "Nothing to post." };
    const slack = this.eva.progress(id, text);
    await this.linear.comment(t.linear_id, `🤖 ${text}`);
    return { ok: true, message: slack ? "Posted to Linear; Eva gets it in Slack." : "Posted to Linear." };
  }

  /** A short update for Eva only (her status checks, quieter milestones): the ticket's Slack thread. */
  progress(id: string, text: string): CmdResult {
    this.ticket(id);
    if (!text.trim()) return { ok: false, message: "Nothing to post." };
    if (!this.eva.progress(id, text)) return { ok: true, message: "Slack isn't set up, so nothing was posted." };
    return { ok: true, message: "Eva gets it in the ticket's Slack thread." };
  }

  status(id: string): CmdResult {
    const t = this.ticket(id);
    const holder = this.store.leaseHolder(t.repo);
    return {
      ok: true,
      message: [
        `${id}: ${t.state}${t.note ? ` (${t.note})` : ""}`,
        t.pr_url ? `PR: ${t.pr_url}` : "PR: none yet",
        t.deployable
          ? `Deploy: ${holder === id ? `this branch holds the deploy slot${t.deploy_url ? " (live at " + t.deploy_url + ")" : ""}` : `slot held by ${holder ?? "nobody"}`}`
          : "Deploy: none (CLAUDE.md has no Deploy section)",
      ].join("\n"),
    };
  }

  siblingsText(id: string): CmdResult {
    return { ok: true, message: formatSiblings(this.siblings(this.ticket(id))) };
  }

  // ------------------------------------------------------------------ periodic + recovery

  /** Called on daemon start: make in-flight work re-entrant. */
  async recover(): Promise<void> {
    for (const t of this.store.activeTickets()) {
      if (t.state === "merging") this.set(t.identifier, { state: "merge_queued", busy: 0 });
      if (t.state === "publishing") this.set(t.identifier, { state: "working", alert: "Publish was interrupted; ask the agent to run `harness ready` again" });
      // "deploying" is left alone: the agent runs the deploy in its own session, which outlives the daemon.
      // Tickets from before the deployable column existed (or whose CLAUDE.md changed meanwhile) catch up here.
      if (t.state !== "failed") await this.refreshDeployable(t).catch(() => {});
    }
    if (this.gate) this.gate.recover();
    else {
      // The gate was turned off: nothing would ever settle these verdicts, so they stop holding their tickets.
      for (const t of this.store.activeTickets().filter((t) => t.review)) {
        this.set(t.identifier, { review: null, ...(t.alert && REVIEW_ALERTS.includes(t.alert) ? { alert: null } : {}) });
      }
    }
  }

  async tick(): Promise<void> {
    let sessions: Record<string, SessionStatus>;
    try {
      sessions = await this.sessions.list();
    } catch (e) {
      // The runner is out of reach (tunnel or dev VM down): say so once, and leave every ticket as it is until it's back.
      const msg = (e as Error).message;
      if (this.hostError === null) this.store.log(null, "host-unreachable", msg);
      this.hostError = msg;
      return;
    }
    if (this.hostError !== null) {
      this.store.log(null, "host-reachable", this.host.name);
      this.hostError = null;
    }
    const repos = new Set<string>();
    for (const t of this.store.activeTickets()) {
      // A starting ticket's session isn't listed until its start finishes.
      if (t.state === "failed" || t.state === "starting") continue;
      const status = sessions[t.identifier];
      if (status === undefined || status === "exited") {
        const msg = SESSION_DOWN_ALERT;
        if (t.alert !== msg && t.state !== "merging") this.set(t.identifier, { alert: msg, busy: 0 });
        continue;
      }
      await this.deliverNudges(t.identifier).catch(() => {});
      if (t.state === "merge_queued") repos.add(t.repo);
    }
    this.eva.heartbeats();
    for (const r of repos) void this.processMergeQueue(r);
  }

  // ------------------------------------------------------------------ talking to the session (web UI, Eva)

  /** Sends a user message into the ticket's live session. */
  private async sendToSession(id: string, text: string): Promise<void> {
    this.ticket(id);
    try {
      await this.sessions.send(id, text);
    } catch (e) {
      if (unreachable(e)) throw new Error(RUNNER_UNREACHABLE);
      throw new Error(`${id} has no running Claude session (${(e as Error).message}). Restart it first.`);
    }
    this.afterSend(id); // a new turn: its stop is an ordinary one
  }

  /**
   * Hands Michael's answer to the runner's open ask, then clears the ask itself (a later ask-resolved
   * for it is a no-op). False from the runner: the ask is gone (answered elsewhere), so the stale card
   * goes too. A throw: no live session to answer, so the ask stays for after a restart.
   */
  private async answerAsk(id: string, ask: Ask, a: PermissionAnswer, gone: string): Promise<CmdResult | null> {
    let found: boolean;
    try {
      found = await this.sessions.answer(id, ask.requestId!, a);
    } catch (e) {
      if (unreachable(e)) return { ok: false, message: RUNNER_UNREACHABLE };
      return { ok: false, message: `${id} has no running Claude session. Restart it first.` };
    }
    // Only the ask that was answered is cleared: a newer one may have arrived while the runner answered.
    const t = this.ticket(id);
    const same = parseAsk(t)?.requestId === ask.requestId;
    const clear = same ? { ask: null, ...(t.alert === askAlert(ask) ? { alert: null } : {}) } : {};
    if (!found) {
      if (same) this.set(id, clear);
      return { ok: false, message: gone };
    }
    this.set(id, { ...clear, busy: 1 });
    return null;
  }

  /**
   * Answer a pending AskUserQuestion, one answer per question: an option (1-based), several options
   * for a multi-select question, or text. Claude gets them keyed by the question text.
   */
  async answerQuestion(id: string, answers: { option?: number; options?: number[]; text?: string }[]): Promise<CmdResult> {
    const ask = parseAsk(this.ticket(id));
    const gone = "That question has already been answered.";
    if (!ask || ask.kind !== "question") return { ok: false, message: gone };
    const out: Record<string, string> = {};
    for (const [i, q] of ask.questions.entries()) {
      const a = answers[i] ?? {};
      // Each option once, in the question's order.
      const picks = [...new Set(a.options?.length ? a.options : a.option !== undefined ? [a.option] : [])].sort((x, y) => x - y);
      if (picks.length) {
        if (picks.length > 1 && !q.multiSelect) return { ok: false, message: `"${q.question}" takes one answer.` };
        const bad = picks.find((n) => !q.options[n - 1]);
        if (bad !== undefined) return { ok: false, message: `"${q.question}" has no option ${bad}.` };
        out[q.question] = picks.map((n) => q.options[n - 1].label).join(", ");
      } else if (a.text?.trim()) out[q.question] = a.text.trim();
      else return { ok: false, message: `No answer given for "${q.question}".` };
    }
    const failed = await this.answerAsk(id, ask, { behavior: "allow", updatedInput: { questions: ask.questions, answers: out } }, gone);
    if (failed) return failed;
    const said = Object.values(out).join("; ");
    this.store.log(id, "answered", said.slice(0, 200));
    return { ok: true, message: `Answered: ${said}` };
  }

  /** The choices for a permission ask: Yes (this once) or No, for the runner's asks and blocked calls alike. */
  async permissionChoices(_id: string): Promise<{ n: number; label: string }[]> {
    return BLOCKED_CHOICES;
  }

  /** Answer a permission ask; for a "No", an optional message tells Claude what to do instead. */
  async answerPermission(id: string, option: number, message?: string): Promise<CmdResult> {
    const ask = parseAsk(this.ticket(id));
    const gone = "That request has already been answered.";
    if (!ask || ask.kind !== "permission") return { ok: false, message: gone };
    const choice = BLOCKED_CHOICES.find((c) => c.n === option);
    if (!choice) return { ok: false, message: "Pick Yes or No." };
    if (ask.blocked) {
      await this.sendToSession(id, blockedAnswer(ask, option === 1, message));
      this.set(id, { ask: null, alert: null, busy: 1 });
      this.store.log(id, "permission", `${ask.tool} (blocked by auto mode): ${choice.label}`);
      return { ok: true, message: choice.label };
    }
    // Never updatedPermissions: a yes is for this call only.
    const answer: PermissionAnswer =
      option === 1 ? { behavior: "allow" } : { behavior: "deny", message: message?.trim() || "Michael said no. Tell me what you'll do instead." };
    const failed = await this.answerAsk(id, ask, answer, gone);
    if (failed) return failed;
    this.store.log(id, "permission", `${ask.tool}: ${choice.label}`);
    return { ok: true, message: choice.label };
  }

  /** Send a message to the agent now (the user is talking, so no idle checks). */
  async sendMessage(id: string, text: string): Promise<CmdResult> {
    if (!text.trim()) return { ok: false, message: "Nothing to send." };
    await this.sendToSession(id, text.trim());
    this.set(id, { alert: null, busy: 1 });
    this.store.log(id, "message", text.trim().slice(0, 120));
    return { ok: true, message: "Sent." };
  }

  /** Stop the agent's current turn (the board's Stop); the session stays up for the next message. */
  async interrupt(id: string): Promise<CmdResult> {
    const t = this.ticket(id);
    // Marked first: the interrupted turn's result can arrive before the runner answers. No turn running: no result comes.
    const before = this.boardStops.get(id);
    this.boardStops.set(id, t.busy ? "pending" : "stopped");
    try {
      await this.sessions.interrupt(id);
    } catch (e) {
      if (before) this.boardStops.set(id, before); else this.boardStops.delete(id);
      if (unreachable(e)) return { ok: false, message: RUNNER_UNREACHABLE };
      return { ok: false, message: `${id} has no running Claude session (${(e as Error).message}).` };
    }
    this.store.log(id, "interrupted", "");
    return { ok: true, message: "Stopped." };
  }

  snapshot(): Snapshot {
    const active = this.store.activeTickets();
    const recentDone = this.store
      .allTickets()
      .filter((t) => t.state === "done" || t.state === "abandoned")
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, 3);
    const leases = this.store.allLeases();
    return {
      tickets: [...active, ...recentDone].map((t) => {
        const queue = active
          .filter((x) => x.state === "waiting_deploy" && x.repo === t.repo)
          .sort((a, b) => (a.queued_at ?? 0) - (b.queued_at ?? 0));
        const pos = queue.findIndex((x) => x.identifier === t.identifier);
        return {
          ...t,
          pendingNudges: this.store.pendingNudges(t.identifier).length,
          deployable: t.state !== "done" && t.state !== "abandoned" && !!t.deployable,
          holdsDeploy: this.store.leaseHolder(t.repo) === t.identifier,
          deployQueuePos: pos >= 0 ? pos + 1 : null,
          deployUrl: t.deploy_url,
        };
      }),
      leases,
      nextPollAt: this.nextPollAt,
      lastPollError: this.lastPollError,
      codingCount: active.filter((t) => CODING_STATES.includes(t.state)).length,
      maxConcurrentAgents: this.cfg.maxConcurrentAgents,
      events: this.store.recentEvents(8).map(({ ticket, kind, detail, at }) => ({ ticket, kind, detail, at })),
    };
  }
}
