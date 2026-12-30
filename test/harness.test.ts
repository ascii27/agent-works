import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { normalizeConfig, type HarnessConfig } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { makeGit } from "../src/git.ts";
import { Harness, AGENT_STOPPED_ALERT, DEPLOY_UNREPORTED_ALERT, NO_DEPLOY_SECTION, SESSION_DOWN_ALERT, CARRY_ON_RESTARTED, REVIEW_ERROR_ALERT, REVIEW_ROUNDS_ALERT, REVIEW_UNFIXED_ALERT, type Deps } from "../src/harness.ts";
import { kickoffPrompt } from "../src/brief.ts";
import { runCommand } from "../src/daemon.ts";
import { hasDeploySection } from "../src/deploy.ts";
import { viewTicket } from "../src/view.ts";
import { parseTranscript, lastAssistantText, type TimelineEvent } from "../src/transcript.ts";
import { createServer } from "node:http";
import { handleWeb, webState, sameOrigin, readSettings, saveSettings, savedMessage } from "../src/web.ts";
import { checkRepo, readForm } from "../src/settings.ts";
import type { LinearApi, LinearIssue, StateKey } from "../src/linear.ts";
import type { PermissionAnswer, SessionEvent, SessionStatus, Sessions, StartOpts } from "../src/sessions.ts";
import { gh as realGh, parseSlug, type ChecksResult } from "../src/gh.ts";
import { localHost, type Host } from "../src/host.ts";
import type { ReviewOutcome, ReviewRequest } from "../src/reviewers.ts";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

class FakeLinear implements LinearApi {
  issues: LinearIssue[] = [];
  comments_: { id: string; body: string }[] = [];
  states: { id: string; key: StateKey }[] = [];
  async listIssuesInState(project: string) {
    return this.issues.filter((i) => i.stateName === "Todo" && (i as any).project === project);
  }
  async getIssue(id: string) {
    return this.issues.find((i) => i.id === id)!;
  }
  async comments() {
    return [];
  }
  async comment(id: string, body: string) {
    this.comments_.push({ id, body });
  }
  async setState(issueId: string, _team: string, key: StateKey) {
    this.states.push({ id: issueId, key });
    const i = this.issues.find((x) => x.id === issueId)!;
    i.stateName = { todo: "Todo", inProgress: "In Progress", inReview: "In Review", done: "Done" }[key];
    i.stateType = key === "done" ? "completed" : "started";
  }
}

/** Records what the harness asks of the session runner; list() is settable. */
class FakeSessions implements Sessions {
  started: StartOpts[] = [];
  sent: { id: string; text: string }[] = [];
  answered: { id: string; requestId: string; answer: PermissionAnswer }[] = [];
  interrupted: string[] = [];
  stopped: string[] = [];
  status = new Map<string, SessionStatus>();
  /** When set, list() throws it (the runner is out of reach). */
  listError: Error | null = null;
  isLive(id: string) {
    const s = this.status.get(id);
    return s !== undefined && s !== "exited";
  }
  async start(o: StartOpts) {
    this.started.push(o);
    this.status.set(o.id, "running");
  }
  async send(id: string, text: string) {
    if (!this.isLive(id)) throw new Error(`no live session for ${id}`);
    this.sent.push({ id, text });
  }
  /** What answer() does: true/false like the runner (false = no such pending ask), or an error to throw (runner out of reach). */
  answerResult: boolean | Error = true;
  /** Runs while answer() is in flight, before it returns (e.g. a newer ask arriving through the pump). */
  duringAnswer: (() => Promise<void>) | null = null;
  async answer(id: string, requestId: string, answer: PermissionAnswer) {
    if (this.answerResult instanceof Error) throw this.answerResult;
    if (this.duringAnswer) await this.duringAnswer();
    this.answered.push({ id, requestId, answer });
    return this.answerResult;
  }
  async interrupt(id: string) {
    this.interrupted.push(id);
  }
  async stop(id: string) {
    this.stopped.push(id);
    // Like the runner: stopping a live session logs its exit.
    if (this.isLive(id)) this.emit(id, { kind: "exited" });
    if (this.status.has(id)) this.status.set(id, "exited");
  }
  async list() {
    if (this.listError) throw this.listError;
    return Object.fromEntries(this.status);
  }
  /** The runner's event log; events() serves it like the runner (seq > after), waiting briefly when there's nothing new. */
  log: SessionEvent[] = [];
  eventCalls: { after: number; waitMs: number }[] = [];
  /** When set, events() throws it. */
  eventsError: Error | null = null;
  async events(after: number, waitMs: number): Promise<SessionEvent[]> {
    this.eventCalls.push({ after, waitMs });
    if (this.eventsError) throw this.eventsError;
    const out = this.log.filter((e) => e.seq > after);
    if (!out.length && waitMs > 0) await new Promise((r) => setTimeout(r, 2));
    return out;
  }
  /** Appends an event to the runner's log, numbered like the runner does. */
  emit(id: string, body: Record<string, unknown>): SessionEvent {
    const e = { seq: (this.log.at(-1)?.seq ?? 0) + 1, at: Date.now(), id, ...body } as SessionEvent;
    this.log.push(e);
    return e;
  }
}

let root: string;
let remote: string;
let repo: string;
let cfg: HarnessConfig;
let linear: FakeLinear;
let sessF: FakeSessions;
let h: Harness;
let checks: ChecksResult;
let merged: number[];
/** Headless base-branch deploys the harness ran (branch deploys are done by the agent). */
let deploys: { cmd: string; mode: string; cwd: string }[];
/** What the headless base-branch deploy writes to stderr. */
let deployStderr: string;
let deployStdoutOverride: string | null;
let slackPosts: { text: string; thread: string | null }[];
let sockets: { appToken: string; started: boolean; stopped: boolean }[];
/** The agent machine: this one, with its harness home under the test root. Counts file reads and writes. */
let hostF: Host;
let hostReads: number;
let hostWrites: string[];

function recordingHost(): Host {
  return {
    ...localHost,
    paths: { ...localHost.paths, harnessHome: join(root, "devhome") },
    async readFile(p) {
      hostReads++;
      return localHost.readFile(p);
    },
    async writeFile(p, content, mode) {
      hostWrites.push(p);
      return localHost.writeFile(p, content, mode);
    },
    async exec(cmd, args, opts) {
      // The headless base-branch deploy: recorded, not run.
      if (cmd === "bash" && args[0] === "-lc") {
        deploys.push({ cmd: args[1], mode: String(opts?.env?.HARNESS_MODE), cwd: String(opts?.cwd) });
        return { code: 0, stdout: deployStdoutOverride ?? "ok\nDEPLOYED https://tf-vm.exe.xyz/\n", stderr: deployStderr };
      }
      return localHost.exec(cmd, args, opts);
    },
  };
}

function issue(n: number, title: string): LinearIssue {
  return {
    id: `uuid-${n}`,
    identifier: `TF-${n}`,
    title,
    description: `do ${title}`,
    url: `https://linear.app/x/TF-${n}`,
    branchName: `tf-${n}-branch`,
    priority: 0,
    createdAt: new Date(2026, 0, n),
    teamId: "team",
    stateName: "Todo",
    stateType: "unstarted",
    project: "Tenant Fit",
  } as LinearIssue;
}

/** Simulate the agent committing a file in its worktree. */
function agentCommit(id: string, file: string, content: string) {
  const wt = h.store.getTicket(id)!.worktree;
  writeFileSync(join(wt, file), content);
  sh(wt, "add", ".");
  sh(wt, "commit", "-qm", `${id}: ${file}`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harness-test-"));
  remote = join(root, "remote.git");
  repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, repo]);
  sh(repo, "config", "user.email", "t@t");
  sh(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "README.md"), "hi\n");
  writeFileSync(join(repo, "CLAUDE.md"), "# TF\n\n## Deploy\n\nRun `./scripts/sandbox-deploy.sh <branch>`; it prints the URL.\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-qm", "init");
  sh(repo, "push", "-q", "origin", "HEAD:main");

  cfg = normalizeConfig({
    worktreeRoot: join(root, "wt"),
    maxConcurrentAgents: 2,
    projects: { "Tenant Fit": { repo, github: "o/tf" } },
  });
  linear = new FakeLinear();
  sessF = new FakeSessions();
  fedUpTo = 0;
  checks = { status: "pass" };
  merged = [];
  ghSlugs = [];
  deploys = [];
  deployStderr = "";
  deployStdoutOverride = null;
  slackPosts = [];
  sockets = [];
  hostReads = 0;
  hostWrites = [];
  hostF = recordingHost();
  const fakeGh: typeof realGh = {
    ...realGh,
    async ensureDraftPr(slug, branch) {
      ghSlugs.push(slug);
      return { number: 100 + Number(branch.match(/\d+/)![0]), url: `https://github.com/x/y/pull/${branch}` };
    },
    async markReady(slug) {
      ghSlugs.push(slug);
    },
    async checks(slug) {
      ghSlugs.push(slug);
      return checks;
    },
    async failedLogTail(slug) {
      ghSlugs.push(slug);
      return "boom";
    },
    async squashMerge(slug, pr, headSha) {
      mergedHeads.push(headSha);
      ghSlugs.push(slug);
      const repoDir = repo;
      // Emulate GitHub squash-merging the branch into main on the remote.
      const id = `TF-${pr - 100}`;
      const t = h.store.getTicket(id)!;
      sh(repoDir, "fetch", "-q", "origin");
      const tmp = join(root, `merge-${pr}`);
      execFileSync("git", ["clone", "-q", remote, tmp]);
      sh(tmp, "config", "user.email", "t@t");
      sh(tmp, "config", "user.name", "t");
      sh(tmp, "merge", "--squash", `origin/${t.branch}`);
      sh(tmp, "commit", "-qm", `squash ${id}`);
      sh(tmp, "push", "-q", "origin", "HEAD:main");
      merged.push(pr);
      return sh(tmp, "rev-parse", "HEAD");
    },
  };
  const store = new Store(":memory:");
  mergedHeads = [];
  deps = {
    linear,
    sessions: sessF,
    gh: fakeGh,
    host: hostF,
    home: join(root, "home"),
    sleep: async () => {},
    cloneUrl: () => remote,
    slackPost: async (text, thread) => (slackPosts.push({ text, thread }), `${1000 + slackPosts.length}`),
    slackSocket: (d) => {
      const s = { appToken: d.appToken, started: false, stopped: false };
      sockets.push(s);
      return { start: () => void (s.started = true), stop: () => void (s.stopped = true), connected: false, lastError: null };
    },
  };
  h = new Harness(cfg, store, deps);
});

let deps: Deps;
/** The head commit each squash-merge was pinned to. */
let mergedHeads: string[];
let ghSlugs: string[] = [];
test("ready fails when origin is not a GitHub remote and no github is configured", async () => {
  cfg.projects[0].github = undefined;
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const wt = h.store.getTicket("TF-1")!.worktree;
  writeFileSync(join(wt, "a.txt"), "x");
  sh(wt, "add", ".");
  sh(wt, "commit", "-qm", "work");
  const r = await h.ready("TF-1");
  assert.equal(r.ok, false);
  assert.match(r.message, /Can't tell the GitHub repo from origin /);
});

const settle = () => new Promise((r) => setTimeout(r, 50));

// Runner events, fed straight to the harness (the daemon's pump does this; see the pump tests).
let fedUpTo = 0;
const feed = (id: string, body: Record<string, unknown>) => {
  const e = sessF.emit(id, body);
  fedUpTo = e.seq;
  return h.onSessionEvent(e);
};
const sdk = (id: string, msg: Record<string, unknown>) => feed(id, { kind: "sdk", msg });
/** A turn starts: the SDK's init message, ahead of everything else in the turn. */
const turnStart = (id: string) => sdk(id, { type: "system", subtype: "init", session_id: "s" });
let toolN = 0;
const toolUse = (id: string, name: string, input: Record<string, unknown>, tu = `tu${++toolN}`) =>
  sdk(id, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: tu, name, input }] } });
/** The agent did some work: a tool call in an assistant message. */
const toolWork = (id: string) => toolUse(id, "Bash", { command: "ls" });
/** The turn ended: the SDK's result message. Waits for the stop's background follow-ups too. */
const stop = async (id: string) => {
  await sdk(id, { type: "result", subtype: "success", result: "" });
  await h.settled();
};
/** Auto mode refused a Bash call: the tool_use, then the SDK's permission_denied for it. */
async function deny(id: string, command: string, reason?: string) {
  const tu = `tu${++toolN}`;
  await toolUse(id, "Bash", { command }, tu);
  await sdk(id, { type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: tu, message: "Permission denied", ...(reason ? { decision_reason: reason } : {}) });
}
/** The runner asks for permission (canUseTool); returns the ask's requestId. */
async function ask(id: string, tool: string, input: Record<string, unknown>): Promise<string> {
  const requestId = `req-${sessF.log.length + 1}`;
  await feed(id, { kind: "ask", requestId, tool, input });
  return requestId;
}
const resolved = (id: string, requestId: string) => feed(id, { kind: "ask-resolved", requestId });
/** Hands the harness the runner events it hasn't been fed yet (e.g. the `exited` that stop logs), as the pump would. */
async function deliverLogged() {
  for (const e of sessF.log.filter((x) => x.seq > fedUpTo)) await h.onSessionEvent(e);
}

test("picks up Todo tickets, creates worktree + session, respects concurrency", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"), issue(3, "three"));
  await h.pollOnce();
  const active = h.store.activeTickets();
  assert.deepEqual(active.map((t) => t.identifier), ["TF-1", "TF-2"]);
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "working");
  assert.ok(existsSync(join(t.worktree, "README.md")));
  assert.equal(sh(t.worktree, "rev-parse", "--abbrev-ref", "HEAD"), "tf-1-branch");
  assert.ok(sessF.isLive("TF-1"));
  assert.equal(t.pane_id, null, "no tmux pane ids any more");
  const dir = h.sessionDir("TF-1");
  const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  // The repo's documented deploy command is pre-approved, so auto mode never stops the deploy (ASC-109).
  assert.ok(settings.permissions.allow.includes("Bash(./scripts/sandbox-deploy.sh:*)"), JSON.stringify(settings.permissions));
  assert.ok(settings.permissions.allow.includes("Bash(harness ready:*)"));
  assert.ok(!settings.permissions.allow.some((r: string) => r.startsWith("Bash(harness ship")));
  const brief = readFileSync(join(dir, "brief.md"), "utf8");
  assert.match(brief, /Michael is needed only at ship/);
  assert.match(brief, /Decide, don't ask/);
  assert.doesNotMatch(sessF.started[0].prompt!, /Ask me here if anything is unclear/);
  assert.match(brief, /You are running inside Agent Works/);
  assert.match(brief, /TF-1 — one/);
  assert.ok(linear.states.some((s) => s.id === "uuid-1" && s.key === "inProgress"));
});

test("start launches a session with the brief, kickoff and config", async () => {
  cfg.claude.extraArgs = ["--model", "opus"];
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const t = h.store.getTicket("TF-1")!;
  const dir = h.sessionDir("TF-1");
  assert.equal(sessF.started.length, 1);
  const s = sessF.started[0];
  assert.equal(s.id, "TF-1");
  assert.equal(s.sessionId, t.session_id);
  assert.equal(s.resume, false);
  assert.equal(s.cwd, t.worktree);
  assert.equal(s.prompt, kickoffPrompt("TF-1"));
  assert.equal(s.appendSystemPrompt, readFileSync(join(dir, "brief.md"), "utf8"));
  assert.equal(s.model, "opus");
  assert.equal(s.permissionMode, cfg.claude.permissionMode);
  assert.equal(s.settingsPath, join(dir, "settings.json"));
  assert.equal(s.env.HARNESS_TICKET, "TF-1");
  assert.equal(s.env.HARNESS_PORT, String(cfg.agentPort));
  const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.deepEqual(Object.keys(settings), ["permissions"], "no hooks: the runner reports what the session does");
  assert.equal(h.store.recentEvents(50).filter((e) => e.kind === "config").length, 0, "--model is understood, nothing ignored");
});

test("claude.extraArgs: --model=X is used, other flags are dropped with one log", async () => {
  cfg.claude.extraArgs = ["--verbose", "--model=sonnet", "--foo", "bar"];
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  assert.deepEqual(sessF.started.map((s) => s.model), ["sonnet", "sonnet"]);
  const logs = h.store.recentEvents(50).filter((e) => e.kind === "config");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].detail, "claude.extraArgs ignored: --verbose --foo bar");
});

test("session files land on the agent host", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const dir = join(root, "devhome", "sessions", "TF-1");
  assert.equal(h.sessionDir("TF-1"), dir);
  assert.ok(hostWrites.includes(join(dir, "brief.md")) && hostWrites.includes(join(dir, "settings.json")), hostWrites.join("\n"));
  const s = sessF.started[0];
  assert.equal(s.permissionMode, "auto");
  // Mac mode keeps Michael's own login: no token is ever passed to the session.
  assert.equal(s.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(s.env.HARNESS_PORT, String(cfg.agentPort));
  assert.equal(s.env.PATH, `${localHost.paths.agentWorks}/bin:${process.env.PATH ?? ""}`);
});

test("on the dev VM, the session gets the harness CLI on a fixed PATH and no token from control", async () => {
  cfg.dev = { ssh: "aw-dev", userHome: join(root, "devuser"), node: "node", runnerPort: 7880 };
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const s = sessF.started[0];
  assert.equal(s.env.PATH, `${localHost.paths.agentWorks}/bin:/usr/local/bin:/usr/bin:/bin`);
  assert.equal(s.env.CLAUDE_CODE_OAUTH_TOKEN, undefined, "the dev runner reads its own token file");
  assert.equal(s.env.HARNESS_TICKET, "TF-1");
});

test("restart resumes the same session id without a prompt", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const t = h.store.getTicket("TF-1")!;
  const file = join(h.sessionDir("TF-1"), "settings.json");
  writeFileSync(file, JSON.stringify({ hooks: {} }));
  h.store.updateTicket("TF-1", { state: "paused", alert: "x" });
  const r = await h.restart("TF-1");
  assert.equal(r.ok, true, r.message);
  assert.equal(sessF.started.length, 2);
  const s = sessF.started[1];
  assert.equal(s.resume, true);
  assert.equal(s.sessionId, t.session_id);
  assert.equal(s.prompt, undefined, "the carry-on goes in as a message once it runs, not as a fresh prompt");
  assert.equal(s.appendSystemPrompt, sessF.started[0].appendSystemPrompt, "the brief stays in the system prompt");
  // Settings are rewritten on resume, permissions only.
  const settings = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(settings), ["permissions"]);
  assert.ok(settings.permissions.allow.includes("Bash(harness ready:*)"));
  const after = h.store.getTicket("TF-1")!;
  assert.equal(after.state, "working");
  assert.equal(after.alert, null);
});

test("restart of a working ticket whose session went down tells the agent to carry on", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.store.updateTicket("TF-1", { state: "working", busy: 0, alert: SESSION_DOWN_ALERT });
  sessF.status.set("TF-1", "exited");
  await h.restart("TF-1");
  assert.equal(sessF.started.at(-1)!.resume, true);
  assert.deepEqual(sessF.sent, [{ id: "TF-1", text: `[harness] ${CARRY_ON_RESTARTED}` }]);
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.busy, 1);
  assert.equal(t.alert, null);
  // The restart's carry-on doesn't use up the stop counter: the next stops get their two carry-ons before a flag.
  await stop("TF-1");
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, AGENT_STOPPED_ALERT);
  assert.equal(sessF.sent.filter((p) => /You stopped before/.test(p.text)).length, 1);
});

test("restart of a deploying ticket asks it to finish and report the deploy", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.store.updateTicket("TF-1", { state: "deploying", busy: 0, alert: SESSION_DOWN_ALERT });
  await h.restart("TF-1");
  assert.equal(sessF.sent.length, 1);
  assert.ok(sessF.sent[0].text.startsWith(`[harness] ${CARRY_ON_RESTARTED}`));
  assert.match(sessF.sent[0].text, /harness deployed/);
});

test("restart of a ticket waiting for Michael sends nothing", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  for (const state of ["verifying", "waiting_deploy", "merge_queued"] as const) {
    h.store.updateTicket("TF-1", { state, busy: 0, alert: SESSION_DOWN_ALERT });
    await h.restart("TF-1");
  }
  // Working, but flagged as stopped for Michael, or with an open question: it waits for him too.
  h.store.updateTicket("TF-1", { state: "working", busy: 0, alert: AGENT_STOPPED_ALERT });
  await h.restart("TF-1");
  const ask = { kind: "question", questions: [{ question: "Which?", options: [{ label: "a" }] }], requestId: "r1", at: 1 };
  h.store.updateTicket("TF-1", { state: "working", busy: 0, alert: null, ask: JSON.stringify(ask) });
  await h.restart("TF-1");
  assert.deepEqual(sessF.sent, []);
  assert.equal(h.store.pendingNudges("TF-1").length, 0);
});

test("restart of a ticket Stopped from the board sends nothing, and it stays stopped", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.store.updateTicket("TF-1", { state: "working", busy: 0 });
  await h.interrupt("TF-1"); // nothing running: stopped at once
  await h.restart("TF-1");
  assert.deepEqual(sessF.sent, []);
  // Queued messages still wait for the user.
  h.nudge("TF-1", "later");
  assert.equal(await h.deliverNudges("TF-1"), false);
});

test("restart of a failed start stops its session and forgets the ticket", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.store.updateTicket("TF-1", { state: "failed" });
  await h.restart("TF-1");
  assert.deepEqual(sessF.stopped, ["TF-1"]);
  assert.equal(h.store.getTicket("TF-1"), undefined);
});

test("tick alerts SESSION_DOWN_ALERT once when the runner no longer lists the session", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  await h.tick();
  for (const id of ["TF-1", "TF-2"]) assert.equal(h.store.getTicket(id)!.alert, null, id);
  sessF.status.set("TF-1", "exited");
  await h.tick();
  assert.equal(h.store.getTicket("TF-1")!.alert, SESSION_DOWN_ALERT);
  assert.equal(h.store.getTicket("TF-2")!.alert, null);
  const alerts = () => h.store.recentEvents(100).length;
  const n = alerts();
  await h.tick();
  assert.equal(alerts(), n, "once: nothing new on the next tick");
  // A restarted runner lists nothing: every live ticket, once each.
  sessF.status.clear();
  await h.tick();
  await h.tick();
  for (const id of ["TF-1", "TF-2"]) assert.equal(h.store.getTicket(id)!.alert, SESSION_DOWN_ALERT, id);
  assert.equal(h.store.getTicket("TF-2")!.busy, 0);
});

test("tick lists sessions once per tick, not per ticket", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  let calls = 0;
  const real = sessF.list.bind(sessF);
  sessF.list = async () => (calls++, real());
  await h.tick();
  assert.equal(calls, 1);
});

test("on the dev VM, the base redeploy signs claude in from the token file, never with the token in argv", async () => {
  await h.releaseDeploy(repo);
  assert.match(deploys[0].cmd, /^claude -p /, "Mac mode keeps Michael's own login");
  cfg.dev = { ssh: "aw-dev", userHome: join(root, "devuser"), node: "node", runnerPort: 7880 };
  await h.releaseDeploy(repo);
  const cmd = deploys[1].cmd;
  assert.ok(
    cmd.startsWith(`if [ -f ~/.agent-works/claude-oauth-token ]; then export CLAUDE_CODE_OAUTH_TOKEN="$(cat ~/.agent-works/claude-oauth-token)"; fi; claude -p `),
    cmd,
  );
});

test("base redeploy success comes from claude's stdout, however much it wrote to stderr", async () => {
  deployStderr = Array.from({ length: 30 }, (_, i) => `warning ${i}`).join("\n") + "\n";
  await h.releaseDeploy(repo);
  const kinds = h.store.recentEvents(20).map((e) => e.kind);
  assert.ok(kinds.includes("deploy-main") && !kinds.includes("deploy-main-failed"), kinds.join());
});

test("a short base redeploy log still passes: the prompt's own DEPLOY FAILED wording in the logged command doesn't count", async () => {
  await h.releaseDeploy(repo);
  const kinds = h.store.recentEvents(20).map((e) => e.kind);
  assert.ok(kinds.includes("deploy-main") && !kinds.includes("deploy-main-failed"), kinds.join());
});

test("a base redeploy that ends DEPLOY FAILED is a failure, even with exit 0", async () => {
  deployStdoutOverride = "tests failed\nDEPLOY FAILED: backend tests red\n";
  await h.releaseDeploy(repo);
  const kinds = h.store.recentEvents(20).map((e) => e.kind);
  assert.ok(kinds.includes("deploy-main-failed") && !kinds.includes("deploy-main"), kinds.join());
});

test("the base redeploy gets the documented deploy commands pre-approved and eas builds denied, from a file outside the checkout", async () => {
  await h.releaseDeploy(repo);
  const m = /--settings '([^']+)'/.exec(deploys[0].cmd);
  assert.ok(m, deploys[0].cmd);
  assert.ok(!m[1].startsWith(deploys[0].cwd + "/"), "not inside the checkout");
  const settings = JSON.parse(readFileSync(m[1], "utf8"));
  assert.ok(settings.permissions.allow.includes("Bash(./scripts/sandbox-deploy.sh:*)"), JSON.stringify(settings));
  assert.ok(!settings.permissions.allow.some((r: string) => r.startsWith("Bash(harness ")), "no harness commands: there is no ticket");
  assert.ok(settings.permissions.deny.includes("Bash(eas build:*)"));
});

test("a failed base redeploy is an alert on the board until a later one succeeds; it can be dismissed", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  deployStdoutOverride = "DEPLOY FAILED: needs a new native build\n";
  await h.releaseDeploy(repo, { after: "TF-1" });
  let f = h.baseDeployFailures();
  assert.equal(f.length, 1);
  assert.deepEqual({ name: f[0].name, after: f[0].after, reason: f[0].reason }, { name: "repo", after: "TF-1", reason: "needs a new native build" });
  assert.match(f[0].log, /_main/);
  // A later success clears it.
  deployStdoutOverride = null;
  await h.releaseDeploy(repo);
  assert.deepEqual(h.baseDeployFailures(), []);
  // A redeploy with no verdict line fails too, and Michael can dismiss it.
  deployStdoutOverride = "did some things\n";
  await h.releaseDeploy(repo);
  f = h.baseDeployFailures();
  assert.equal(f[0].reason, "claude never said DEPLOYED");
  assert.equal(f[0].after, null);
  assert.equal(h.dismissBaseDeployFailure(repo).ok, true);
  assert.deepEqual(h.baseDeployFailures(), []);
  assert.equal(h.dismissBaseDeployFailure(repo).ok, false);
});

test("an abandoned ticket that held the slot isn't named as merged when the base redeploy fails", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.store.setLease(repo, "TF-1");
  deployStdoutOverride = "DEPLOY FAILED: health check red\n";
  await h.abandon("TF-1");
  const f = h.baseDeployFailures();
  assert.equal(f.length, 1);
  assert.equal(f[0].after, null);
});

test("the base redeploy puts the base branch back on the devices after a merge and after an abandoned branch deploy", async () => {
  cfg.projects[0].devices = ["Sarina's iPad"];
  await h.releaseDeploy(repo, { after: "TF-9" });
  await h.releaseDeploy(repo);
  assert.match(deploys[0].cmd, /just updated by a merge.*publish main only if the runtime matches/s);
  assert.match(deploys[1].cmd, /abandoned.*publish main only if the runtime matches/s);
});

test("a project's devices go in the brief and the base redeploy prompt; without them, neither mentions devices", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  assert.doesNotMatch(readFileSync(join(h.sessionDir("TF-1"), "brief.md"), "utf8"), /Mobile app on real devices/);
  await h.releaseDeploy(repo);
  assert.doesNotMatch(deploys[0].cmd, /native build/);
  cfg.projects[0].devices = ["Eva's desk iPhone", "Sarina's iPad"];
  linear.issues.push(issue(2, "two"));
  await h.pollOnce();
  const brief = readFileSync(join(h.sessionDir("TF-2"), "brief.md"), "utf8");
  assert.match(brief, /## Mobile app on real devices\nThis project's app is installed on: Eva's desk iPhone, Sarina's iPad\./);
  assert.match(brief, /Publish your branch over the air in your deploy stage, never earlier/);
  assert.match(brief, /harness deploy-failed "Needs a new native build/);
  await h.releaseDeploy(repo);
  assert.match(deploys[1].cmd, /Eva'\\''s desk iPhone, Sarina'\\''s iPad/);
  assert.match(deploys[1].cmd, /DEPLOY FAILED: needs a new native build/);
});

test("tick logs host-unreachable once when list() throws and changes no ticket", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  h.store.updateTicket("TF-1", { busy: 1 });
  sessF.listError = new Error("runner unreachable at http://127.0.0.1:7880: connect ECONNREFUSED");
  await h.tick();
  await h.tick();
  for (const id of ["TF-1", "TF-2"]) assert.equal(h.store.getTicket(id)!.alert, null, id);
  assert.equal(h.store.getTicket("TF-1")!.busy, 1);
  const down = h.store.recentEvents(50).filter((e) => e.kind === "host-unreachable");
  assert.equal(down.length, 1);
  assert.match(down[0].detail ?? "", /runner unreachable/);
  assert.match(h.hostError ?? "", /runner unreachable/);
  // Back: logged once, and the ticks go on as before.
  sessF.listError = null;
  await h.tick();
  await h.tick();
  assert.equal(h.hostError, null);
  assert.equal(h.store.recentEvents(50).filter((e) => e.kind === "host-reachable").length, 1);
});

test("deployable is cached on the ticket", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  assert.equal(h.store.getTicket("TF-1")!.deployable, 1);
  const reads = hostReads;
  const snap = h.snapshot();
  assert.equal(snap.tickets.find((t) => t.identifier === "TF-1")!.deployable, true);
  assert.equal(hostReads, reads, "snapshot reads no files");
});

test("start fails cleanly when the agent host is unreachable", async () => {
  hostF.exists = async () => {
    throw new Error("aw-dev unreachable: ssh: connect to host aw-dev port 22: Connection refused");
  };
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "failed");
  assert.match(t.alert!, /unreachable/);
});

test("hooks drive alerts; ready refuses dirty tree; full ready → deploy → ship → merge flow", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();

  await turnStart("TF-1");
  // A stop mid-work is first answered by the harness: decide and carry on (ASC-109).
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
  assert.match(sessF.sent.at(-1)!.text, /^\[harness\] You stopped before the work reached review\. Michael is needed only at ship/);
  // It did some work and stopped again: told once more.
  await toolWork("TF-1");
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
  assert.equal(sessF.sent.filter((p) => /You stopped before/.test(p.text)).length, 2);
  // Stopping again without doing anything is a real stop: flagged for Michael.
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, AGENT_STOPPED_ALERT);
  await turnStart("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, null);

  const wt = h.store.getTicket("TF-1")!.worktree;
  execFileSync("mkdir", ["-p", join(wt, "web")]);
  writeFileSync(join(wt, "web/app.ts"), "x");
  let r = await h.ready("TF-1");
  assert.equal(r.ok, false);
  assert.match(r.message, /uncommitted/);

  sh(wt, "add", ".");
  sh(wt, "commit", "-qm", "work");
  await turnStart("TF-1");
  r = await h.ready("TF-1");
  assert.equal(r.ok, true, r.message);
  // The agent called ready itself, so the deploy instructions come back in the reply.
  assert.match(r.message, /deploy slot.*CLAUDE\.md/s);
  assert.match(r.message, /harness deployed <url> "<result>"/);
  assert.match(r.message, /harness no-deploy/);
  assert.match(r.message, /confirm it landed/);
  assert.match(r.message, /Don't offer to deploy/);
  let t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "deploying");
  assert.equal(t.pr_number, 101);
  assert.equal(h.store.leaseHolder(repo), "TF-1");
  assert.equal(deploys.length, 0, "the harness runs no deploy itself");
  assert.ok(!linear.states.some((s) => s.key === "inReview"), "In Review waits for the deploy");
  assert.equal(sessF.started[0].permissionMode, "auto");
  assert.match(readFileSync(join(root, "devhome", "sessions/TF-1/brief.md"), "utf8"), /CLAUDE\.md has deploy instructions/);
  assert.equal(sh(remote, "rev-parse", "tf-1-branch"), sh(wt, "rev-parse", "HEAD"));

  // Stopping without reporting the deploy: told to deploy (no asking first); stopping again is flagged.
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
  assert.match(sessF.sent.at(-1)!.text, /^\[harness\] You stopped without reporting the deploy\. Deploy now/);
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, DEPLOY_UNREPORTED_ALERT);
  await turnStart("TF-1");

  assert.equal((await h.deployed("TF-1", "not a url")).ok, false);
  r = await h.deployed("TF-1", "https://tf-vm.exe.xyz/");
  assert.equal(r.ok, false, "the deploy result is required");
  assert.match(r.message, /result/);
  assert.equal(h.store.getTicket("TF-1")!.state, "deploying");
  r = await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches");
  assert.equal(r.ok, true, r.message);
  assert.equal(h.store.getTicket("TF-1")!.deploy_result, "healthz ok, tree matches");
  assert.ok(linear.comments_.some((c) => /healthz ok, tree matches/.test(c.body)), "the result goes on the ticket");
  assert.match(r.message, /review message.*what is live \(it's live at https:\/\/tf-vm\.exe\.xyz\/\), what to look at.*assumptions/s);
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "verifying");
  assert.equal(t.deploy_url, "https://tf-vm.exe.xyz/");
  assert.equal(t.last_deployed_sha, sh(wt, "rev-parse", "HEAD"));
  assert.ok(linear.states.some((s) => s.key === "inReview"));
  assert.ok(linear.comments_.some((c) => /Deployed .* https:\/\/tf-vm\.exe\.xyz\//.test(c.body)));
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, null);

  // Feedback round: agent commits again, Stop → auto push + the agent is asked to redeploy, no alert.
  await turnStart("TF-1");
  writeFileSync(join(wt, "web/app.ts"), "y");
  sh(wt, "commit", "-qam", "feedback");
  await stop("TF-1");
  await settle();
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, null);
  assert.equal(t.state, "deploying");
  assert.equal(sh(remote, "rev-parse", "tf-1-branch"), sh(wt, "rev-parse", "HEAD"));
  const told = [...h.store.pendingNudges("TF-1").map((n) => n.text), ...sessF.sent.map((p) => p.text)].join("\n");
  assert.match(told, /\[harness\] You now hold this repo's deploy slot\. Deploy stage for branch `tf-1-branch`/);
  r = await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches");
  assert.equal(h.store.getTicket("TF-1")!.state, "verifying");

  // Ship (agent busy during the call, then Stop triggers merge).
  await turnStart("TF-1");
  r = await h.ship("TF-1");
  assert.equal(r.ok, true);
  assert.equal(h.store.getTicket("TF-1")!.state, "merge_queued");
  await stop("TF-1");
  await settle();
  await h.processMergeQueue(repo);
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "done", t.note ?? "");
  assert.deepEqual(merged, [101]);
  assert.ok(ghSlugs.length >= 4 && ghSlugs.every((g) => g === "o/tf"), ghSlugs.join());
  assert.ok(sessF.stopped.includes("TF-1") && !sessF.isLive("TF-1"), "the finished session is stopped");
  assert.ok(!existsSync(t.worktree));
  assert.equal(h.store.leaseHolder(repo), null);
  // No agent is left after the merge, so a headless claude redeploys main from a scratch worktree.
  assert.equal(deploys.length, 1);
  assert.equal(deploys[0].mode, "main");
  assert.match(deploys[0].cmd, /^claude -p '.*CLAUDE\.md.*' --settings '[^']+\.settings\.json' --permission-mode auto$/s);
  // ...on the agent machine, in a scratch checkout under its harness home.
  assert.ok(deploys[0].cwd.startsWith(join(root, "devhome", "deploy-main") + "/"), deploys[0].cwd);
  assert.ok(existsSync(join(h.home, "logs", "_main")), "the deploy log stays on the control machine");
  assert.ok(linear.states.some((s) => s.key === "done"));
});

test("deploy slot queues second ticket and hands over after merge; siblings get rebase nudge", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  for (const id of ["TF-1", "TF-2"]) {
    execFileSync("mkdir", ["-p", join(h.store.getTicket(id)!.worktree, "web")]);
    agentCommit(id, `web/${id}.ts`, id);
  }
  await h.ready("TF-1");
  await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches");
  const queued = await h.ready("TF-2");
  assert.match(queued.message, /TF-1 is currently deployed.*queued/s);
  assert.equal(h.store.getTicket("TF-2")!.state, "waiting_deploy");
  assert.equal(h.store.leaseHolder(repo), "TF-1");
  assert.equal((await h.deployed("TF-2", "https://x/ healthz ok, tree matches")).ok, false, "only the slot holder can report a deploy");

  await h.ship("TF-1");
  await stop("TF-1");
  await h.processMergeQueue(repo);
  // The handover runs git in the background, which takes longer than settle() on a busy machine.
  for (let i = 0; i < 200 && h.store.getTicket("TF-2")!.state !== "deploying"; i++) await settle();
  await settle();
  assert.equal(h.store.getTicket("TF-1")!.state, "done");
  assert.equal(h.store.leaseHolder(repo), "TF-2");
  assert.equal(h.store.getTicket("TF-2")!.state, "deploying");
  assert.equal(deploys.length, 0, "slot went to TF-2, so main isn't redeployed");
  const all = [...sessF.sent.filter((p) => p.id === "TF-2").map((p) => p.text), ...h.store.pendingNudges("TF-2").map((n) => n.text)];
  assert.ok(all.some((t) => /TF-1 .*merged/.test(t)), JSON.stringify(all));
  assert.ok(all.some((t) => /deploy slot\. Deploy stage for branch `tf-2-branch`/.test(t)), JSON.stringify(all));

  // A failed deploy is flagged and stays in the deploy stage: it never passes on to review (ASC-107).
  await h.deployFailed("TF-2", "VM is out of disk");
  let t2 = h.store.getTicket("TF-2")!;
  assert.equal(t2.state, "deploying");
  assert.equal(t2.alert, "Deploy failed: VM is out of disk");
  assert.equal(t2.note, "deploy failed: VM is out of disk");
  assert.ok(!linear.states.some((s) => s.id === "uuid-2" && s.key === "inReview"), "not In Review without a deploy");
  // Once unblocked, the agent deploys and reports; the flag clears.
  await h.deployed("TF-2", "https://tf-vm.exe.xyz/ healthz ok");
  t2 = h.store.getTicket("TF-2")!;
  assert.equal(t2.state, "verifying");
  assert.equal(t2.alert, null);

  // `harness deploy` from inside the agent's session answers with the instructions directly.
  const r = await runCommand(h, "deploy", "TF-2", [], true);
  assert.match(r.message, /Deploy stage for branch `tf-2-branch`/);
  assert.equal(h.store.getTicket("TF-2")!.state, "deploying");
});

test("overlapping files nudge both agents once", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  // Agents that already used up their carry-on (stopped twice while working) are alerted, so nudges stay queued.
  for (const id of ["TF-1", "TF-2"]) {
    await stop(id);
    await stop(id);
  }
  agentCommit("TF-1", "shared.ts", "a");
  await stop("TF-1");
  agentCommit("TF-2", "shared.ts", "b");
  await stop("TF-2");
  assert.equal(h.store.pendingNudges("TF-1").length, 1);
  assert.equal(h.store.pendingNudges("TF-2").length, 1);
  assert.match(h.store.pendingNudges("TF-2")[0].text, /shared\.ts/);
  await stop("TF-2");
  assert.equal(h.store.pendingNudges("TF-2").length, 1, "not re-nudged for the same overlap");
  assert.equal(await h.deliverNudges("TF-2", true), true);
  assert.equal(h.store.pendingNudges("TF-2").length, 0);
});

test("CI failure returns ticket to verifying and nudges the agent", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  agentCommit("TF-1", "a.ts", "a");
  await h.ready("TF-1");
  await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches");
  assert.equal(h.store.getTicket("TF-1")!.state, "verifying");
  checks = { status: "fail", summary: "- test: link" };
  await h.ship("TF-1");
  await stop("TF-1");
  await h.processMergeQueue(repo);
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "verifying");
  assert.equal(t.note, "CI failed");
  assert.ok(sessF.sent.some((p) => /CI failed/.test(p.text)) || h.store.pendingNudges("TF-1").some((n) => /CI failed/.test(n.text)));
  assert.deepEqual(merged, []);
});

test("canceled in Linear pauses the ticket", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  linear.issues[0].stateType = "canceled";
  linear.issues[0].stateName = "Canceled";
  await h.pollOnce();
  assert.equal(h.store.getTicket("TF-1")!.state, "paused");
});

test("repo without a Deploy section in CLAUDE.md skips deploy; YAML config parses", async () => {
  assert.ok(hasDeploySection("# X\n\n## Deployment\nssh ..."));
  assert.ok(hasDeploySection("### Deploying to exe.dev"));
  assert.ok(!hasDeploySection("# X\n\nWe deploy with ssh.\n## Tests"));

  const { parse } = await import("yaml");
  const c = normalizeConfig(parse("projects:\n  Tenant Fit:\n    repo: ~/dev/tf\nmaxConcurrentAgents: 5\n"));
  assert.equal(c.projects[0].linearProject, "Tenant Fit");
  assert.equal(c.projects[0].baseBranch, "main");
  assert.equal(c.maxConcurrentAgents, 5);
  assert.ok(!c.projects[0].repo.startsWith("~"));

  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const wt = h.store.getTicket("TF-1")!.worktree;
  writeFileSync(join(wt, "CLAUDE.md"), "# TF\n\n## Tests\nnpm test\n");
  sh(wt, "add", ".");
  sh(wt, "commit", "-qm", "no deploy");
  await h.ready("TF-1");
  await settle();
  assert.equal(h.store.getTicket("TF-1")!.state, "verifying");
  assert.equal(deploys.length, 0);
  assert.equal(h.store.leaseHolder(repo), null);
  // Not silent: the review post will say nothing was deployed and why.
  assert.equal(h.store.getTicket("TF-1")!.deploy_result, NO_DEPLOY_SECTION);
});

test("deploy stage: the agent can say no deploy is needed, and new commits go through the stage again (ASC-107)", async () => {
  cfg.maxConcurrentAgents = 3;
  linear.issues.push(issue(1, "one"), issue(2, "two"), issue(3, "three"));
  await h.pollOnce();
  for (const id of ["TF-1", "TF-2", "TF-3"]) agentCommit(id, `${id}.md`, id);
  assert.equal((await h.noDeploy("TF-1", "docs only")).ok, false, "only in the deploy stage");

  await h.ready("TF-1");
  await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok");
  await h.ready("TF-2");
  const queued = await h.ready("TF-3");
  assert.match(queued.message, /harness no-deploy/, "a queued agent is told it can skip the wait");
  assert.equal(h.store.getTicket("TF-3")!.state, "waiting_deploy");

  // Queued and needs no deploy: straight to review, out of the queue, with the reason on the ticket.
  assert.equal((await h.noDeploy("TF-3", "")).ok, false, "the reason is required");
  const r = await h.noDeploy("TF-3", "CLAUDE.md: docs-only changes need no deploy");
  assert.equal(r.ok, true, r.message);
  let t3 = h.store.getTicket("TF-3")!;
  assert.equal(t3.state, "verifying");
  assert.equal(t3.deploy_result, "No deploy needed: CLAUDE.md: docs-only changes need no deploy");
  assert.ok(linear.states.some((s) => s.id === "uuid-3" && s.key === "inReview"));
  assert.ok(linear.comments_.some((c) => c.id === "uuid-3" && /No deploy needed: CLAUDE\.md: docs-only/.test(c.body)));
  assert.equal(h.store.leaseHolder(repo), "TF-1");

  // The slot holder ships; TF-2 gets the slot, decides it needs no deploy, and the slot is freed without a main redeploy.
  await h.ship("TF-1");
  await stop("TF-1");
  await h.processMergeQueue(repo);
  await settle();
  assert.equal(h.store.getTicket("TF-2")!.state, "deploying");
  await h.noDeploy("TF-2", "only tests changed");
  await settle();
  assert.equal(h.store.getTicket("TF-2")!.state, "verifying");
  assert.equal(h.store.leaseHolder(repo), null);
  assert.equal(deploys.length, 0, "nothing of TF-2 was live, so main needs no redeploy");

  // Feedback on TF-3 brings new commits: they go through the deploy stage again, not straight back to review.
  await turnStart("TF-3");
  agentCommit("TF-3", "web.ts", "now it runs");
  await stop("TF-3");
  await settle();
  t3 = h.store.getTicket("TF-3")!;
  assert.equal(t3.state, "deploying");
  assert.equal(t3.deploy_result, null, "the old result doesn't carry over");
  assert.equal(h.store.leaseHolder(repo), "TF-3");
});

test("questions from Claude become cards", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const questions = [{ question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red" }, { label: "Blue (Recommended)" }] }];
  await ask("TF-1", "AskUserQuestion", { questions });
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, "Has a question");
  const v = viewTicket(t, { lastMessage: null, permissionOptions: [], deployHolder: null, reviews: [] });
  assert.equal(v.face, "alert");
  assert.equal(v.card?.kind, "question");
});

const colours = [{ question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red" }, { label: "Blue (Recommended)" }] }];
const toppings = [{ question: "Which toppings?", multiSelect: true, options: [{ label: "Cheese" }, { label: "Ham" }, { label: "Olives" }] }];

test("a single-choice answer sends the option label", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const rid = await ask("TF-1", "AskUserQuestion", { questions: colours });
  const r = await h.answerQuestion("TF-1", [{ option: 2 }]);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(sessF.answered.at(-1), {
    id: "TF-1",
    requestId: rid,
    answer: { behavior: "allow", updatedInput: { questions: colours, answers: { "Which colour?": "Blue (Recommended)" } } },
  });
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.ask, null);
  assert.equal(t.alert, null);
  assert.equal(t.busy, 1);
  // The runner's ask-resolved for the cleared ask arrives later: nothing changes.
  await resolved("TF-1", rid);
  assert.equal(h.store.getTicket("TF-1")!.ask, null);
});

test("a multi-select answer sends labels joined with \", \"", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await ask("TF-1", "AskUserQuestion", { questions: [...colours, ...toppings] });
  assert.match((await h.answerQuestion("TF-1", [{ option: 1 }])).message, /No answer given for "Which toppings\?"/);
  assert.equal(sessF.answered.length, 0, "nothing goes to the runner until every question has an answer");
  assert.equal((await h.answerQuestion("TF-1", [{ option: 1 }, { options: [7] }])).ok, false, "no such option");
  const r = await h.answerQuestion("TF-1", [{ option: 1 }, { options: [1, 3] }]);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual((sessF.answered.at(-1)!.answer as any).updatedInput.answers, { "Which colour?": "Red", "Which toppings?": "Cheese, Olives" });
});

test("a typed answer sends the text", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await ask("TF-1", "AskUserQuestion", { questions: colours });
  assert.equal((await h.answerQuestion("TF-1", [{ text: "   " }])).ok, false, "blank text is no answer");
  assert.equal((await h.answerQuestion("TF-1", [{ text: "  green  " }])).ok, true);
  assert.deepEqual((sessF.answered.at(-1)!.answer as any).updatedInput.answers, { "Which colour?": "green" });
});

test("an answer clears only the ask it answered: a newer ask that arrived meanwhile stays", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await ask("TF-1", "Bash", { command: "ls" });
  let newer = "";
  sessF.duringAnswer = async () => {
    sessF.duringAnswer = null;
    newer = await ask("TF-1", "Bash", { command: "rm x" });
  };
  assert.equal((await h.answerPermission("TF-1", 1)).ok, true);
  const t = h.store.getTicket("TF-1")!;
  assert.equal(JSON.parse(t.ask!).requestId, newer);
  assert.equal(t.alert, "Needs permission to use Bash");
  assert.equal(t.busy, 1);
});

test("repeated picks count once", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await ask("TF-1", "AskUserQuestion", { questions: toppings });
  assert.equal((await h.answerQuestion("TF-1", [{ options: [3, 1, 3, 1] }])).ok, true);
  assert.deepEqual((sessF.answered.at(-1)!.answer as any).updatedInput.answers, { "Which toppings?": "Cheese, Olives" });
});

test("answering twice says already answered", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await ask("TF-1", "AskUserQuestion", { questions: colours });
  assert.equal((await h.answerQuestion("TF-1", [{ option: 1 }])).ok, true);
  const again = await h.answerQuestion("TF-1", [{ option: 1 }]);
  assert.deepEqual(again, { ok: false, message: "That question has already been answered." });
  assert.equal(sessF.answered.length, 1);
});

test("answering when the runner says no such ask returns ok:false \"already answered\"", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await ask("TF-1", "AskUserQuestion", { questions: colours });
  sessF.answerResult = false;
  assert.deepEqual(await h.answerQuestion("TF-1", [{ option: 1 }]), { ok: false, message: "That question has already been answered." });
  let t = h.store.getTicket("TF-1")!;
  assert.equal(t.ask, null, "the stale ask is cleared");
  assert.equal(t.alert, null);
  await ask("TF-1", "Bash", { command: "ls" });
  assert.deepEqual(await h.answerPermission("TF-1", 1), { ok: false, message: "That request has already been answered." });
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.ask, null);
});

test("answering with no running session returns ok:false \"no running Claude session\"", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await ask("TF-1", "AskUserQuestion", { questions: colours });
  sessF.answerResult = new Error("no live session for TF-1");
  const msg = "TF-1 has no running Claude session. Restart it first.";
  assert.deepEqual(await h.answerQuestion("TF-1", [{ option: 1 }]), { ok: false, message: msg });
  assert.ok(h.store.getTicket("TF-1")!.ask, "the ask stays");
  await ask("TF-1", "Bash", { command: "ls" });
  assert.deepEqual(await h.answerPermission("TF-1", 2), { ok: false, message: msg });
  assert.ok(h.store.getTicket("TF-1")!.ask, "the ask stays");
});

test("permission prompts show the command", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await ask("TF-1", "Bash", { command: "npm install x", description: "Install x" });
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, "Needs permission to use Bash");
  const v = viewTicket(t, { lastMessage: null, permissionOptions: [], deployHolder: null, reviews: [] });
  assert.equal(v.status, "Wants to run a command");
  assert.equal(v.card?.kind, "permission");
  assert.deepEqual(v.card?.kind === "permission" && v.card.input, { command: "npm install x", description: "Install x" });
});

test("permission choices are Yes and No only", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await ask("TF-1", "Bash", { command: "npm install x" });
  assert.deepEqual(await h.permissionChoices("TF-1"), [{ n: 1, label: "Yes" }, { n: 2, label: "No" }]);
  assert.equal((await h.answerPermission("TF-1", 3)).ok, false, "there is no option 3");
  assert.equal(sessF.answered.length, 0);
});

test("Yes allows with the original input", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const rid = await ask("TF-1", "Bash", { command: "npm install x" });
  const r = await h.answerPermission("TF-1", 1);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(sessF.answered.at(-1), { id: "TF-1", requestId: rid, answer: { behavior: "allow" } });
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.ask, null);
  assert.equal(t.alert, null);
  assert.equal(t.busy, 1);
  assert.equal(sessF.sent.length, 0, "nothing is typed in");
});

test("No denies with the message", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const rid = await ask("TF-1", "Bash", { command: "npm install x" });
  assert.equal((await h.answerPermission("TF-1", 2, "  use pnpm instead ")).ok, true);
  assert.deepEqual(sessF.answered.at(-1), { id: "TF-1", requestId: rid, answer: { behavior: "deny", message: "use pnpm instead" } });
  await ask("TF-1", "Bash", { command: "npm install y" });
  await h.answerPermission("TF-1", 2);
  assert.deepEqual(sessF.answered.at(-1)!.answer, { behavior: "deny", message: "Michael said no. Tell me what you'll do instead." });
  assert.equal(h.store.getTicket("TF-1")!.ask, null);
});

test("nudges wait while busy and go when idle", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const before = sessF.sent.length;
  h.store.updateTicket("TF-1", { busy: 1, alert: null });
  h.nudge("TF-1", "rebase please");
  assert.equal(await h.deliverNudges("TF-1"), false);
  assert.equal(sessF.sent.length, before);
  h.store.updateTicket("TF-1", { busy: 0 });
  assert.equal(await h.deliverNudges("TF-1"), true);
  assert.equal(sessF.sent.at(-1)!.text, "[harness] rebase please");
  assert.equal(h.store.getTicket("TF-1")!.busy, 1);
  assert.equal(h.store.pendingNudges("TF-1").length, 0);
});

test("interrupt calls the runner", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  assert.deepEqual(await h.interrupt("TF-1"), { ok: true, message: "Stopped." });
  assert.deepEqual(sessF.interrupted, ["TF-1"]);
  assert.ok(h.store.recentEvents(5).some((e) => e.kind === "interrupted"));
});

test("a call auto mode blocks becomes a permission prompt when the agent stops, answered by typing (ASC-104)", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await turnStart("TF-1");
  await deny("TF-1", "npm run deploy", "deploys to production");
  // Still mid-turn: nothing to answer yet.
  assert.equal(h.store.getTicket("TF-1")!.ask, null);
  await stop("TF-1");
  let t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, "Auto mode blocked Bash; needs your OK");
  assert.equal(t.denied, null);
  const ask = JSON.parse(t.ask!);
  assert.equal(ask.kind, "permission");
  assert.equal(ask.blocked, true);
  assert.equal(ask.reason, "deploys to production");
  // No dialog on screen; Yes/No still come from the harness, for the board and for Eva.
  assert.deepEqual(await h.permissionChoices("TF-1"), [{ n: 1, label: "Yes" }, { n: 2, label: "No" }]);
  assert.equal((await h.answerPermission("TF-1", 1)).ok, true);
  assert.match(sessF.sent.at(-1)!.text, /^Yes, I approve: run `npm run deploy` now, this once\./);
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.ask, null);
  assert.equal(t.alert, null);
  assert.equal((await h.answerPermission("TF-1", 1)).ok, false, "answered once only");

  // A no, with what to do instead.
  await deny("TF-1", "npm run deploy");
  await stop("TF-1");
  await h.answerPermission("TF-1", 2, "Wait until tonight.");
  assert.equal(sessF.sent.at(-1)!.text, "No, don't run `npm run deploy`. Wait until tonight.");

  // A new prompt from the user forgets a denial that never surfaced.
  await deny("TF-1", "rm -rf x");
  await turnStart("TF-1");
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.ask, null);
});

// ------------------------------------------------------------------ session events (ASC-122: they replace Claude's hooks)

test("events: the SDK's init starts a turn: session-start is logged, the agent is busy and its stop flag clears", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.store.updateTicket("TF-1", { busy: 0, alert: AGENT_STOPPED_ALERT });
  await turnStart("TF-1");
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.busy, 1);
  assert.equal(t.alert, null);
  assert.ok(h.store.recentEvents(20).some((e) => e.kind === "session-start" && e.ticket === "TF-1"));
});

test("events: a tool_use or a tool_result is work: it clears a stop flag and earns another carry-on", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await stop("TF-1"); // carry-on #1
  await stop("TF-1"); // nothing done since: flagged
  assert.equal(h.store.getTicket("TF-1")!.alert, AGENT_STOPPED_ALERT);
  await toolWork("TF-1");
  let t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, null);
  assert.equal(t.busy, 1);
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, null, "it worked since, so it is told to carry on again");
  assert.equal(sessF.sent.filter((p) => /You stopped before/.test(p.text)).length, 2);
  // A user message carrying tool results counts too.
  h.store.updateTicket("TF-1", { alert: AGENT_STOPPED_ALERT, busy: 0 });
  await sdk("TF-1", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] }, parent_tool_use_id: null });
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, null);
  assert.equal(t.busy, 1);
});

test("events: permission_denied is kept with the denied call's input and reason until the turn ends", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await deny("TF-1", "npm run deploy", "deploys to production");
  const t = h.store.getTicket("TF-1")!;
  assert.deepEqual(JSON.parse(t.denied!), { tool: "Bash", input: { command: "npm run deploy" }, reason: "deploys to production" });
  assert.equal(t.ask, null);
});

test("events: a result ends the turn (onStop): not busy, and a working agent is told to carry on", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await turnStart("TF-1");
  await stop("TF-1");
  const t = h.store.getTicket("TF-1")!;
  assert.ok(t.last_stop_at);
  assert.match(sessF.sent.at(-1)!.text, /You stopped before the work reached review/);
  assert.equal(t.busy, 1, "the carry-on message started a new turn");
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
});

test("events: an AskUserQuestion ask is a question; another tool's ask is a permission prompt", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.store.updateTicket("TF-1", { busy: 0 });
  const questions = [{ question: "Which colour?", options: [{ label: "Red" }] }];
  const q = await ask("TF-1", "AskUserQuestion", { questions });
  let t = h.store.getTicket("TF-1")!;
  let a = JSON.parse(t.ask!);
  assert.equal(a.kind, "question");
  assert.deepEqual(a.questions, questions);
  assert.equal(a.requestId, q);
  assert.equal(typeof a.at, "number");
  assert.equal(t.alert, "Has a question");
  assert.equal(t.busy, 1);

  await resolved("TF-1", q);
  h.store.updateTicket("TF-1", { busy: 0 });
  const p = await ask("TF-1", "Bash", { command: "npm install x" });
  t = h.store.getTicket("TF-1")!;
  a = JSON.parse(t.ask!);
  assert.deepEqual({ kind: a.kind, tool: a.tool, input: a.input, requestId: a.requestId }, { kind: "permission", tool: "Bash", input: { command: "npm install x" }, requestId: p });
  assert.equal(t.alert, "Needs permission to use Bash");
  assert.equal(t.busy, 1);
});

test("events: ask-resolved clears the ask it names, and only that one", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const p = await ask("TF-1", "Bash", { command: "npm install x" });
  // Tool work elsewhere in the turn leaves the open ask alone: only the runner closes it.
  await toolWork("TF-1");
  assert.ok(h.store.getTicket("TF-1")!.ask);
  await resolved("TF-1", "some-other-request");
  assert.ok(h.store.getTicket("TF-1")!.ask);
  assert.equal(h.store.getTicket("TF-1")!.alert, "Needs permission to use Bash");
  await resolved("TF-1", p);
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.ask, null);
  assert.equal(t.alert, null);
});

test("events: exited raises SESSION_DOWN_ALERT once; a session the runner lists as live is not down", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  // A restart replaces the session: the old one's exit comes after the new one is running.
  await feed("TF-1", { kind: "exited" });
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
  sessF.status.set("TF-1", "exited");
  await feed("TF-1", { kind: "exited", error: "boom" });
  let t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, SESSION_DOWN_ALERT);
  assert.equal(t.busy, 0);
  const n = h.store.recentEvents(100).length;
  await feed("TF-1", { kind: "exited" });
  assert.equal(h.store.recentEvents(100).length, n, "once");
});

test("events: every event of a known ticket goes to its activity log; unknown tickets are skipped", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await turnStart("TF-1");
  await stop("TF-1");
  await feed("ZZ-9", { kind: "exited" });
  const file = join(h.home, "sessions", "TF-1", "activity.jsonl");
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((e) => e.seq), [1, 2]);
  assert.equal(lines[0].kind, "sdk");
  assert.equal(lines[0].msg.subtype, "init");
  assert.equal(existsSync(join(h.home, "sessions", "ZZ-9")), false);
});

/** Runs the pump until it has read past the runner's newest event (or `until` holds), then stops it. */
async function pumpUntil(until: () => boolean = () => Number(h.store.getKv("runner_cursor") ?? 0) >= (sessF.log.at(-1)?.seq ?? 0)) {
  const ac = new AbortController();
  const done = h.pumpEvents(ac.signal);
  for (let i = 0; i < 500 && !until(); i++) await new Promise((r) => setTimeout(r, 2));
  ac.abort();
  await done;
}

test("pump: hands the runner's events to the harness in order and keeps its cursor", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  sessF.emit("TF-1", { kind: "sdk", msg: { type: "system", subtype: "init", session_id: "s" } });
  sessF.emit("TF-1", { kind: "ask", requestId: "r1", tool: "Bash", input: { command: "ls" } });
  await pumpUntil();
  assert.equal(h.store.getKv("runner_cursor"), "2");
  assert.equal(JSON.parse(h.store.getTicket("TF-1")!.ask!).requestId, "r1");
  assert.ok(sessF.eventCalls.some((c) => c.after === 2 && c.waitMs === 25000), JSON.stringify(sessF.eventCalls));
});

test("pump: an event at or below the cursor is ignored", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.store.setKv("runner_cursor", "5");
  const stale = { seq: 5, at: Date.now(), id: "TF-1", kind: "ask", requestId: "old", tool: "Bash", input: {} } as SessionEvent;
  const fresh = { seq: 6, at: Date.now(), id: "TF-1", kind: "sdk", msg: { type: "system", subtype: "init", session_id: "s" } } as SessionEvent;
  let served = false;
  sessF.events = async () => (served ? (await new Promise((r) => setTimeout(r, 2)), []) : ((served = true), [stale, fresh]));
  await pumpUntil(() => h.store.getKv("runner_cursor") === "6");
  assert.equal(h.store.getTicket("TF-1")!.ask, null);
  assert.ok(h.store.recentEvents(20).some((e) => e.kind === "session-start"));
});

test("pump: pumping from 0 twice restores the same ask with no second alert, log or Slack post", async () => {
  Object.assign(cfg.slack, { channel: "C1", eva: "UEVA", michael: "UMIKE" });
  process.env.AGENT_WORKS_SLACK_BOT_TOKEN = "xoxb-test";
  try {
    linear.issues.push(issue(1, "one"));
    await h.pollOnce();
    sessF.emit("TF-1", { kind: "ask", requestId: "r1", tool: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] } });
    await pumpUntil();
    await h.eva.flush();
    const ask1 = h.store.getTicket("TF-1")!.ask;
    const logs = h.store.recentEvents(200).length;
    const posts = slackPosts.length;
    assert.ok(slackPosts.some((p) => /has a question/.test(p.text)));
    h.store.setKv("runner_cursor", "0");
    await pumpUntil();
    await h.eva.flush();
    assert.equal(h.store.getTicket("TF-1")!.ask, ask1, "the same ask, same time, same Slack ref");
    assert.equal(h.store.recentEvents(200).length, logs);
    assert.equal(slackPosts.length, posts);
  } finally {
    delete process.env.AGENT_WORKS_SLACK_BOT_TOKEN;
  }
});

test("pump: a runner that throws is retried after 5 s, and a runner whose log was reset starts the cursor over", async () => {
  const slept: number[] = [];
  (h as any).sleep = async (ms: number) => {
    slept.push(ms);
    await new Promise((r) => setTimeout(r, 1));
  };
  sessF.eventsError = new Error("runner unreachable at http://127.0.0.1:7880");
  const ac = new AbortController();
  const done = h.pumpEvents(ac.signal);
  for (let i = 0; i < 200 && !slept.length; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(slept[0], 5000);
  sessF.eventsError = null;

  ac.abort();
  await done;
  // The runner's log was reset (a new log file): nothing at or after the cursor any more.
  h.store.setKv("runner_cursor", "40");
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await pumpUntil(() => h.store.getKv("runner_cursor") === "0");
  assert.equal(h.store.getKv("runner_cursor"), "0");
  assert.ok(h.store.recentEvents(50).some((e) => e.kind === "runner-reset"));
  // Then the new log's events are read from the start.
  sessF.emit("TF-1", { kind: "sdk", msg: { type: "system", subtype: "init", session_id: "s" } });
  await pumpUntil();
  assert.equal(h.store.getKv("runner_cursor"), "1");
  assert.ok(h.store.recentEvents(50).some((e) => e.kind === "session-start"));
});

test("pump: a stop whose push hangs doesn't hold up other tickets' events", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  // TF-1 is in review with new commits: its stop pushes them, and that push never returns.
  agentCommit("TF-1", "a.ts", "a");
  h.store.updateTicket("TF-1", { state: "verifying", busy: 1 });
  let pushes = 0;
  (h.git as any).pushBranch = () => (pushes++, new Promise<void>(() => {}));
  sessF.emit("TF-1", { kind: "sdk", msg: { type: "result", subtype: "success", result: "" } });
  sessF.emit("TF-2", { kind: "ask", requestId: "r2", tool: "Bash", input: { command: "ls" } });
  await pumpUntil();
  assert.equal(h.store.getKv("runner_cursor"), "2");
  assert.equal(JSON.parse(h.store.getTicket("TF-2")!.ask!).requestId, "r2", "TF-2's ask is applied while TF-1's push hangs");
  assert.equal(h.store.getTicket("TF-1")!.busy, 0, "TF-1's stop itself is applied at once");
  for (let i = 0; i < 100 && !pushes; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(pushes, 1);
});

test("a stop's follow-up decides nothing for a ticket that resumed meanwhile", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await stop("TF-1"); // carry-on #1, delivered
  // The second stop's follow-up is slow (touched files over SSH); meanwhile the agent starts a new turn and works.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const realTouched = h.git.touchedFiles.bind(h.git);
  (h.git as any).touchedFiles = async (...a: Parameters<typeof realTouched>) => (await gate, realTouched(...a));
  await sdk("TF-1", { type: "result", subtype: "success", result: "" });
  await turnStart("TF-1");
  await toolWork("TF-1");
  const nudgesBefore = sessF.sent.length + h.store.pendingNudges("TF-1").length;
  release();
  await h.settled();
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, null, "no AGENT_STOPPED_ALERT over a busy agent");
  assert.equal(sessF.sent.length + h.store.pendingNudges("TF-1").length, nudgesBefore, "no stale carry-on");
  assert.ok(!h.store.recentEvents(50).some((e) => e.kind === "carry-on" && e.detail === "working #2"));
  // With nothing in between, a stop with no work since the carry-on is still flagged.
  (h.git as any).touchedFiles = realTouched;
  await stop("TF-1"); // worked since #1: carry-on #2
  await stop("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.alert, AGENT_STOPPED_ALERT);
});

test("pump: the cursor is saved after each event", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  sessF.emit("TF-1", { kind: "sdk", msg: { type: "system", subtype: "init", session_id: "s" } });
  sessF.emit("TF-1", { kind: "ask", requestId: "r1", tool: "Bash", input: {} });
  const saved: string[] = [];
  const real = h.store.setKv.bind(h.store);
  h.store.setKv = (k: string, v: string) => (k === "runner_cursor" && saved.push(v), real(k, v));
  await pumpUntil();
  assert.deepEqual(saved, ["1", "2"]);
});

test("events: exited re-reads the ticket after asking the runner", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  sessF.status.set("TF-1", "exited");
  const real = sessF.list.bind(sessF);
  sessF.list = async () => {
    h.store.updateTicket("TF-1", { state: "merging" }); // changed while the runner answered
    return real();
  };
  await feed("TF-1", { kind: "exited" });
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
});

test("tick leaves a starting ticket alone, and a successful start clears a stale alert", async () => {
  linear.issues.push(issue(1, "one"));
  // The session isn't listed until start finishes: a tick in between must not call it down.
  const realStart = sessF.start.bind(sessF);
  sessF.start = async (o) => {
    await h.tick();
    assert.equal(h.store.getTicket("TF-1")!.alert, null, "no SESSION_DOWN while starting");
    h.store.updateTicket("TF-1", { alert: SESSION_DOWN_ALERT }); // as if a tick raced in anyway
    return realStart(o);
  };
  await h.pollOnce();
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "working");
  assert.equal(t.alert, null);
});

test("store: kv values persist and overwrite", () => {
  assert.equal(h.store.getKv("events.after"), null);
  h.store.setKv("events.after", "12");
  h.store.setKv("events.after", "13");
  assert.equal(h.store.getKv("events.after"), "13");
});

test("view: a ticket has a session until it is done, abandoned or failed", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const view = () => viewTicket(h.store.getTicket("TF-1")!, { lastMessage: null, permissionOptions: [], deployHolder: null, reviews: [] });
  assert.equal(view().hasSession, true);
  for (const state of ["done", "abandoned", "failed"] as const) {
    h.store.updateTicket("TF-1", { state });
    assert.equal(view().hasSession, false, state);
  }
});

test("view: busy says whether the agent is mid-turn (the board's Stop button)", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const view = () => viewTicket(h.store.getTicket("TF-1")!, { lastMessage: null, permissionOptions: [], deployHolder: null, reviews: [] });
  h.store.updateTicket("TF-1", { busy: 1 });
  assert.equal(view().busy, true);
  h.store.updateTicket("TF-1", { busy: 0 });
  assert.equal(view().busy, false);
});

test("activity log parses into a readable timeline", () => {
  const cwd = "/wt/TF-1";
  const msgs = [
    { type: "system", subtype: "init", cwd },
    { type: "user", message: { content: "Work on TF-1" } },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Plan: do it." }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: `cd ${cwd} && npm test`, description: "Run tests" } }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Edit", input: { file_path: `${cwd}/src/a.ts` } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: false }, { type: "tool_result", tool_use_id: "b", is_error: true }] } },
    { type: "user", message: { content: "<system-reminder>noise</system-reminder>" } },
    { type: "user", message: { content: "[harness] Deployed abc to https://x/" } },
    { type: "assistant", parent_tool_use_id: "task-1", message: { content: [{ type: "text", text: "subagent chatter" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "It's live at https://x/." }] } },
  ];
  const lines = msgs.map((msg, i) => ({ seq: i + 1, at: 1000 * i, id: "TF-1", kind: "sdk", msg }));
  const ev = parseTranscript(lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");
  assert.deepEqual(
    ev.map((e) => e.kind),
    ["user", "assistant", "tools", "harness", "assistant"],
  );
  const tools = ev[2] as Extract<TimelineEvent, { kind: "tools" }>;
  assert.deepEqual(
    tools.tools.map((t) => [t.summary, t.code, t.ok]),
    [
      ["Run tests", "npm test", true],
      ["Edited", "src/a.ts", false],
    ],
  );
  assert.equal(lastAssistantText(ev), "It's live at https://x/.");
});

test("web: verifying tickets get a review card; requests must come from our own origin", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.store.updateTicket("TF-1", { state: "verifying", busy: 0, deploy_url: "https://tf-vm.exe.xyz/" });
  const state = await webState(h);
  const v = state.tickets[0];
  assert.equal(v.stage, "review");
  assert.equal(v.face, "happy");
  assert.equal(v.card?.kind, "review");
  assert.equal(state.projects[0].name, "Tenant Fit");

  const req = (host: string, origin?: string) => ({ headers: { host, ...(origin ? { origin } : {}) } }) as any;
  assert.equal(sameOrigin(req("127.0.0.1:7878"), 7878), true);
  assert.equal(sameOrigin(req("localhost:7878", "http://localhost:7878"), 7878), true);
  assert.equal(sameOrigin(req("evil.example:7878"), 7878), false); // DNS rebinding
  assert.equal(sameOrigin(req("127.0.0.1:7878", "https://evil.example"), 7878), false); // cross-site POST
});

test("settings: saving edits config.yaml in place, keeps comments, and applies live", async () => {
  const file = join(root, "config.yaml");
  writeFileSync(
    file,
    `# my harness\nprojects:\n  Tenant Fit:\n    repo: ${repo}\nmaxConcurrentAgents: 2   # coding at once\nworktreeRoot: ${join(root, "wt")}\n`,
  );
  const s = await readSettings(h, file);
  assert.deepEqual(s.checks[0], { folder: repo, exists: true, git: true, branch: true, deploy: true });
  const form = structuredClone(s.form);
  form.maxConcurrentAgents = 5;
  form.pollIntervalSec = 60;
  form.port = 9999;
  form.linearStates.inReview = "Ready for QA";
  // A folder under the test's temp root, never a home path like ~/dev/eva, which may be a real clone.
  const notAClone = join(root, "not-a-clone", "eva");
  form.projects.push({ name: "Eva", github: "", repo: notAClone, baseBranch: "develop", deployVm: "", devices: " Eva's desk iPhone,  , iPad\n" as any });
  const r = await saveSettings(h, { settings: form }, file);
  assert.equal(r.ok, true);
  assert.deepEqual(r.restart, ["port"]);
  // A folder that isn't a clone, with no GitHub repo to clone from: saved, but the message says so.
  assert.ok(r.message.includes(`couldn't be cloned: Eva: ${notAClone} is not a git repo`), r.message);

  const text = readFileSync(file, "utf8");
  assert.match(text, /^# my harness/);
  assert.match(text, /maxConcurrentAgents: 5 # coding at once/);
  assert.ok(text.includes(`Eva:\n    repo: ${notAClone}\n    baseBranch: develop\n    devices: [ Eva's desk iPhone, iPad ]`), text);
  assert.deepEqual(readForm(file).projects[1].devices, ["Eva's desk iPhone", "iPad"]);
  assert.deepEqual(h.cfg.projects[1].devices, ["Eva's desk iPhone", "iPad"]);
  assert.equal(readForm(file).linearStates.inReview, "Ready for QA");

  // Live: limits, states and projects change now; the port waits for a restart.
  assert.equal(h.cfg.maxConcurrentAgents, 5);
  assert.equal(h.cfg.pollIntervalSec, 60);
  assert.equal(h.cfg.linearStates.inReview, "Ready for QA");
  assert.equal(h.cfg.projects.length, 2);
  assert.equal(h.cfg.port, 7878);
});

test("settings: a new project needs only its GitHub repo; saving clones it on the agents' machine", async () => {
  const file = join(root, "config.yaml");
  writeFileSync(file, `projects:\n  Tenant Fit:\n    repo: ${repo}\nworktreeRoot: ${join(root, "wt")}\n`);
  const s = await readSettings(h, file);
  const form = structuredClone(s.form);
  const clone = join(root, "clones", "eva");

  // Neither a GitHub repo nor a folder: refused. A bad GitHub repo: refused.
  await assert.rejects(saveSettings(h, { settings: { ...form, projects: [...form.projects, { name: "Eva", github: "", repo: "", baseBranch: "main" }] } }, file), /GitHub repo \(owner\/name\) for "Eva"/);
  await assert.rejects(saveSettings(h, { settings: { ...form, projects: [...form.projects, { name: "Eva", github: "not a repo", repo: "", baseBranch: "main" }] } }, file), /should look like owner\/name/);

  // Before saving, the check says the folder isn't there yet.
  const pre = await checkRepo(h.host, clone, "main", null, "ascii27/eva");
  assert.deepEqual(pre, { folder: clone, exists: false, git: false, branch: false, deploy: false });

  form.projects.push({ name: "Eva", github: "https://github.com/ascii27/eva.git", repo: clone, baseBranch: "main", deployVm: "" });
  const r = await saveSettings(h, { settings: form }, file);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.cloneErrors, []);
  assert.match(readFileSync(file, "utf8"), /Eva:\n    github: ascii27\/eva\n    repo: /);
  assert.equal(h.cfg.projects[1].github, "ascii27/eva");
  assert.ok(existsSync(join(clone, ".git")), "cloned on save");
  assert.deepEqual(await checkRepo(h.host, clone, "main", null, "ascii27/eva"), { folder: clone, exists: true, git: true, branch: true, deploy: true });
  assert.equal(readForm(file).projects[1].github, "ascii27/eva");
});

test("a ticket in a project whose repo isn't cloned yet clones it from GitHub at pickup", async () => {
  const clone = join(root, "later", "tf");
  cfg.projects[0].repo = clone;
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "working", t.alert ?? "");
  assert.ok(existsSync(join(clone, ".git")));
  assert.ok(existsSync(join(t.worktree, "README.md")));
});

test("pickup fails clearly when the repo folder isn't a clone and there's no GitHub repo to clone", async () => {
  cfg.projects[0].repo = join(root, "nowhere");
  cfg.projects[0].github = undefined;
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "failed");
  assert.match(t.alert!, /nowhere is not a git repo \(set the GitHub repo/);
});

test("settings: Slack ids go to config.yaml, tokens to .env, and a new app token restarts the listener", async () => {
  const file = join(root, "config.yaml");
  writeFileSync(file, `projects:\n  Tenant Fit:\n    repo: ${repo}\nworktreeRoot: ${join(root, "wt")}\n`);
  const saved = { bot: process.env.AGENT_WORKS_SLACK_BOT_TOKEN, app: process.env.AGENT_WORKS_SLACK_APP_TOKEN };
  delete process.env.AGENT_WORKS_SLACK_BOT_TOKEN;
  delete process.env.AGENT_WORKS_SLACK_APP_TOKEN;
  try {
    const s = await readSettings(h, file);
    assert.deepEqual(s.form.slack, { enabled: true, channel: "", eva: "", michael: "", settleSec: 60, progressMin: 5 });
    assert.equal(s.slackBotToken, null);
    assert.deepEqual(s.slackListening, { running: false, connected: false, error: null });
    const form = structuredClone(s.form);
    form.slack = { enabled: true, channel: "c0agentworks", eva: "U0EVA1234", michael: "U0MIKE123", settleSec: 30, progressMin: 45 };

    // A token pasted in the wrong box is refused, and nothing is written.
    await assert.rejects(saveSettings(h, { settings: form, slackBotToken: "xapp-1-abc" }, file), /Slack bot token/);
    assert.equal(existsSync(join(h.home, ".env")), false);
    await assert.rejects(saveSettings(h, { settings: { ...form, slack: { ...form.slack, eva: "Eva" } } }, file), /Eva's Slack user id/);

    const r = await saveSettings(h, { settings: form, slackBotToken: "xoxb-1-abcd", slackAppToken: "xapp-1-wxyz" }, file);
    assert.equal(r.ok, true);
    assert.match(readFileSync(file, "utf8"), /slack:\n  channel: C0AGENTWORKS\n  eva: U0EVA1234\n  michael: U0MIKE123\n  settleSec: 30\n  progressMin: 45/);
    assert.deepEqual(h.cfg.slack, { enabled: true, channel: "C0AGENTWORKS", eva: "U0EVA1234", michael: "U0MIKE123", settleSec: 30, progressMin: 45 });
    const env = readFileSync(join(h.home, ".env"), "utf8");
    assert.match(env, /^AGENT_WORKS_SLACK_BOT_TOKEN=xoxb-1-abcd$/m);
    assert.match(env, /^AGENT_WORKS_SLACK_APP_TOKEN=xapp-1-wxyz$/m);
    assert.deepEqual(sockets, [{ appToken: "xapp-1-wxyz", started: true, stopped: false }]);
    const again = await readSettings(h, file);
    assert.equal(again.slackBotToken, "xoxb-…abcd");
    assert.equal(again.slackAppToken, "xapp-…wxyz");
    assert.equal(again.slackListening.running, true);

    // A new app token replaces the listener; saving without tokens leaves them alone.
    await saveSettings(h, { settings: again.form, slackAppToken: "xapp-2-new" }, file);
    assert.deepEqual(sockets.map((x) => [x.appToken, x.stopped]), [["xapp-1-wxyz", true], ["xapp-2-new", false]]);
    assert.equal(readFileSync(join(h.home, ".env"), "utf8").match(/AGENT_WORKS_SLACK_APP_TOKEN/g)!.length, 1);

    // Clearing an id removes it from the file; Slack posting is then off.
    await saveSettings(h, { settings: { ...again.form, slack: { ...again.form.slack, channel: "" } } }, file);
    assert.doesNotMatch(readFileSync(file, "utf8"), /channel:/);
    assert.equal(h.cfg.slack.channel, null);
  } finally {
    if (saved.bot === undefined) delete process.env.AGENT_WORKS_SLACK_BOT_TOKEN;
    else process.env.AGENT_WORKS_SLACK_BOT_TOKEN = saved.bot;
    if (saved.app === undefined) delete process.env.AGENT_WORKS_SLACK_APP_TOKEN;
    else process.env.AGENT_WORKS_SLACK_APP_TOKEN = saved.app;
  }
});

test("settings: bad values and removing a project with work in progress are refused", async () => {
  const file = join(root, "config.yaml");
  writeFileSync(file, `projects:\n  Tenant Fit:\n    repo: ${repo}\n`);
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const form = (await readSettings(h, file)).form;
  await assert.rejects(saveSettings(h, { settings: { ...form, maxConcurrentAgents: 0 } }, file), /whole number from 1/);
  await assert.rejects(
    saveSettings(h, { settings: { ...form, projects: [{ name: "Other", repo, baseBranch: "main" }] } }, file),
    /TF-1 is still in progress in Tenant Fit/,
  );
  await assert.rejects(saveSettings(h, { settings: form, linearKey: "not-a-key" }, file), /Linear personal API key/);
  assert.equal(readFileSync(file, "utf8"), `projects:\n  Tenant Fit:\n    repo: ${repo}\n`); // untouched
});

test("eva over Slack: a question goes to the ticket's thread, Michael answers there, a review follows", async () => {
  const colour = { questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] };
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const first = await ask("TF-1", "AskUserQuestion", colour);
  await resolved("TF-1", first);
  await h.eva.flush();
  assert.equal(slackPosts.length, 0, "off by default");

  Object.assign(cfg.slack, { channel: "C1", eva: "UEVA", michael: "UMIKE" });
  process.env.AGENT_WORKS_SLACK_BOT_TOKEN = "xoxb-test";
  try {
    await turnStart("TF-1");
    const q = await ask("TF-1", "AskUserQuestion", colour);
    await h.eva.flush();
    assert.equal(slackPosts.length, 2);
    assert.match(slackPosts[0].text, /^\*TF-1\* · one \(Tenant Fit\) · <https:\/\/linear\.app\/x\/TF-1\|Linear>/);
    const thread = h.store.getTicket("TF-1")!.slack_ts!;
    assert.equal(thread, "1001");
    assert.equal(slackPosts[1].thread, thread);
    assert.match(slackPosts[1].text, /^<@UEVA> \*TF-1\* has a question/);
    assert.match(slackPosts[1].text, /Q: Which colour\?\n\s+1\. Red\n\s+2\. Blue/);
    const ref = slackPosts[1].text.match(/#(q[0-9a-f]+)/)![1];

    // Michael answers in the thread: the answer goes to the session and is confirmed there.
    await h.evaInbox.handle({ channel: "C1", user: "UMIKE", text: `[[answer 2 #${ref}]]`, ts: "2000", thread_ts: thread });
    assert.equal(slackPosts.at(-1)!.text, "✓ Answered TF-1 for Michael: 2. Blue");
    assert.deepEqual(sessF.answered.at(-1), { id: "TF-1", requestId: q, answer: { behavior: "allow", updatedInput: { ...colour, answers: { "Which colour?": "Blue" } } } });
    // The runner closes the ask afterwards: clearing the question is not news.
    await resolved("TF-1", q);
    assert.equal(h.store.getTicket("TF-1")!.ask, null);
    await h.eva.flush();
    assert.equal(slackPosts.length, 3);

    // A message from Eva is typed in, labelled, and never counts as ship approval.
    await h.evaInbox.handle({ channel: "C1", user: "UEVA", text: "[[tell: also add a test]]", ts: "2001", thread_ts: thread });
    assert.equal(sessF.sent.at(-1)!.text, "[slack · Eva, for Michael] also add a test");
    await h.evaInbox.handle({ channel: "C1", user: "UEVA", text: "[[ship]]", ts: "2002", thread_ts: thread });
    assert.equal(h.store.getTicket("TF-1")!.state, "working");

    // A question answered before anything goes out is never posted.
    const again = await ask("TF-1", "AskUserQuestion", { questions: [{ question: "Again?", options: [{ label: "Yes" }] }] });
    await resolved("TF-1", again);
    const before = slackPosts.length;
    await h.eva.flush();
    assert.equal(slackPosts.length, before);

    // Ready → the agent deploys and reports → verifying is a review event in the same thread, with the URL.
    agentCommit("TF-1", "a.txt", "a");
    assert.equal((await h.ready("TF-1")).ok, true);
    await settle();
    await turnStart("TF-1");
    assert.equal((await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches")).ok, true);
    await settle();
    // The agent is still writing its review message: the review post waits for it (ASC-109).
    const posted = slackPosts.length;
    await h.eva.flush();
    assert.equal(slackPosts.length, posted);
    await stop("TF-1");
    await h.eva.flush();
    assert.equal(slackPosts.at(-1)!.thread, thread);
    assert.match(slackPosts.at(-1)!.text, /^<@UEVA> \*TF-1\* ready for Michael to verify — deployed at https:\/\/tf-vm\.exe\.xyz\//);
    assert.match(slackPosts.at(-1)!.text, /Deploy: healthz ok, tree matches/, "the deploy result is in the review post (ASC-107)");
    assert.match(slackPosts.at(-1)!.text, /\[\[ship #s[0-9a-f]+\]\]/);
  } finally {
    delete process.env.AGENT_WORKS_SLACK_BOT_TOKEN;
  }
});

test("eva over Slack: a new ticket's start post, the agent's progress, and [[status]] (ASC-98)", async () => {
  Object.assign(cfg.slack, { channel: "C1", eva: "UEVA", michael: "UMIKE" });
  process.env.AGENT_WORKS_SLACK_BOT_TOKEN = "xoxb-test";
  try {
    linear.issues.push(issue(1, "one"));
    await h.pollOnce();
    await h.eva.flush();
    assert.equal(slackPosts.length, 2, "thread parent + start post");
    assert.equal(slackPosts[1].text, '<@UEVA> *TF-1* started working on "one"\nStatus only: nothing needed from Michael. Now: working.');
    const thread = h.store.getTicket("TF-1")!.slack_ts!;
    assert.equal(slackPosts[1].thread, thread);
    assert.ok(h.store.getTicket("TF-1")!.slack_posted_at);

    // `harness note` reaches Linear and Eva; `harness progress` only Eva.
    assert.equal((await runCommand(h, "note", "TF-1", ["tests", "passing"])).ok, true);
    assert.ok(linear.comments_.some((c) => c.body === "🤖 tests passing"));
    assert.match((await runCommand(h, "progress", "TF-1", ["PR", "next"])).message, /Eva gets it/);
    await h.eva.flush();
    assert.equal(slackPosts.at(-1)!.text, "<@UEVA> *TF-1* progress: tests passing\n*TF-1* progress: PR next\nStatus only: nothing needed from Michael. Now: working.");
    assert.equal(linear.comments_.filter((c) => /PR next/.test(c.body)).length, 0);

    // Eva asks for a status: a snapshot at once, and the busy agent is asked for its own update.
    await turnStart("TF-1");
    await h.evaInbox.handle({ channel: "C1", user: "UEVA", text: "[[status]]", ts: "3000", thread_ts: thread });
    assert.match(sessF.sent.at(-1)!.text, /^\[slack · Eva\] Status check from Eva/);
    assert.match(slackPosts.at(-1)!.text, /^✓ TF-1 is working\.\nAsked the agent for a fresh update/);
  } finally {
    delete process.env.AGENT_WORKS_SLACK_BOT_TOKEN;
  }
});

function nextCfg(over: Record<string, unknown> = {}): HarnessConfig {
  return normalizeConfig({ projects: { "Tenant Fit": { repo: "~/dev/x" } }, ...over } as never);
}

test("applyConfig: changing dev reports it and keeps the running dev and projects", () => {
  const before = JSON.stringify({ dev: h.cfg.dev, projects: h.cfg.projects });
  const restart = h.applyConfig(nextCfg({ dev: { ssh: "a@b", userHome: "/home/a" } }));
  assert.ok(restart.includes("dev"));
  assert.ok(restart.includes("projects"));
  assert.equal(JSON.stringify({ dev: h.cfg.dev, projects: h.cfg.projects }), before);
});

test("applyConfig: explicit agentPort change is reported and not applied", () => {
  const port = h.cfg.agentPort;
  const restart = h.applyConfig({ ...structuredClone(h.cfg), agentPort: port + 5 });
  assert.deepEqual(restart, ["agentPort"]);
  assert.equal(h.cfg.agentPort, port);
});

test("applyConfig: publicHost change is reported and not applied", () => {
  const restart = h.applyConfig({ ...structuredClone(h.cfg), publicHost: "aw.exe.xyz" });
  assert.deepEqual(restart, ["publicHost"]);
  assert.equal(h.cfg.publicHost, null);
});

test("applyConfig: a port-only change reports port, not agentPort", () => {
  const restart = h.applyConfig({ ...structuredClone(h.cfg), port: h.cfg.port + 10, agentPort: h.cfg.port + 11 });
  assert.ok(restart.includes("port"));
  assert.ok(!restart.includes("agentPort"));
});

test("settings message names every restart-only key readably", () => {
  for (const k of ["port", "agentPort", "publicHost", "dev", "projects", "worktreeRoot"]) {
    const m = savedMessage([k]);
    assert.doesNotMatch(m, /undefined|Saved\.\s+(and|changes)/, `${k}: ${m}`);
    assert.match(m, /^Saved\. The [A-Za-z ]+ changes the next time/, `${k}: ${m}`);
  }
  assert.match(savedMessage(["dev", "projects"]), /The dev VM and The project repos change /);
});

test("parseSlug reads owner/name from remote URLs", () => {
  for (const u of [
    "git@github.com:o/n.git",
    "https://github.com/o/n",
    "https://github.com/o/n.git",
    "ssh://git@github.com/o/n",
    "https://git.int.exe.xyz/o/n",
  ])
    assert.equal(parseSlug(u), "o/n", u);
  assert.equal(parseSlug("/tmp/x/remote.git"), null);
  assert.equal(parseSlug("garbage"), null);
});

test("transcriptFile is the control-side activity log of the ticket's session events", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  assert.equal(h.transcriptFile(h.store.getTicket("TF-1")!), join(root, "home", "sessions", "TF-1", "activity.jsonl"));
});

test("ship and abandon stop the session without a SESSION_DOWN alert or a Slack attention post", async () => {
  Object.assign(cfg.slack, { channel: "C1", eva: "UEVA", michael: "UMIKE" });
  process.env.AGENT_WORKS_SLACK_BOT_TOKEN = "xoxb-test";
  try {
    linear.issues.push(issue(1, "one"), issue(2, "two"));
    await h.pollOnce();
    // TF-1 ships.
    execFileSync("mkdir", ["-p", join(h.store.getTicket("TF-1")!.worktree, "web")]);
    agentCommit("TF-1", "web/a.ts", "a");
    await h.ready("TF-1");
    await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches");
    await h.ship("TF-1");
    await stop("TF-1");
    await h.processMergeQueue(repo);
    await settle();
    assert.equal(h.store.getTicket("TF-1")!.state, "done");
    // TF-2 is abandoned.
    await h.abandon("TF-2");
    assert.ok(sessF.log.some((e) => e.kind === "exited" && e.id === "TF-1"), "stop logged TF-1's exit");
    assert.ok(sessF.log.some((e) => e.kind === "exited" && e.id === "TF-2"), "stop logged TF-2's exit");
    await h.eva.flush();
    const posts = slackPosts.length;
    await deliverLogged();
    await h.eva.flush();
    for (const id of ["TF-1", "TF-2"]) assert.equal(h.store.getTicket(id)!.alert, null, id);
    assert.equal(slackPosts.length, posts, slackPosts.slice(posts).map((p) => p.text).join("\n"));
    assert.ok(!slackPosts.some((p) => p.text.includes(SESSION_DOWN_ALERT)));
  } finally {
    delete process.env.AGENT_WORKS_SLACK_BOT_TOKEN;
  }
});

test("the board's Stop is not undone: the turn's result gets no carry-on, nudge or alert", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await turnStart("TF-1");
  await toolWork("TF-1");
  assert.equal((await h.interrupt("TF-1")).ok, true);
  const sent = sessF.sent.length;
  await sdk("TF-1", { type: "result", subtype: "error_during_execution", is_error: true, errors: ["Request was aborted"] });
  await h.settled();
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, null);
  assert.equal(t.busy, 0);
  assert.equal(t.note, "Stopped from the board");
  assert.equal(sessF.sent.length, sent, "nothing sent");
  assert.equal(h.store.pendingNudges("TF-1").length, 0, "nothing queued");
  // The next turn's stop is an ordinary one again.
  await h.sendMessage("TF-1", "carry on please");
  await turnStart("TF-1");
  await toolWork("TF-1");
  await stop("TF-1");
  assert.ok(sessF.sent.some((p) => /You stopped before the work reached review/.test(p.text)), "carry-on again after a message");
});

test("Stop while deploying: no deploy carry-on and no unreported-deploy alert", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  execFileSync("mkdir", ["-p", join(h.store.getTicket("TF-1")!.worktree, "web")]);
  agentCommit("TF-1", "web/a.ts", "a");
  await h.ready("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.state, "deploying");
  await turnStart("TF-1");
  await h.interrupt("TF-1");
  const sent = sessF.sent.length;
  await stop("TF-1");
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, null);
  assert.equal(sessF.sent.length, sent);
  assert.equal(h.store.pendingNudges("TF-1").length, 0);
  assert.ok(!sessF.sent.some((p) => /You stopped without reporting the deploy/.test(p.text)));
});

test("a result that is an error raises an alert with the error, and no carry-on", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await turnStart("TF-1");
  await toolWork("TF-1");
  const sent = sessF.sent.length;
  await sdk("TF-1", { type: "result", subtype: "error_max_turns", is_error: true, errors: ["Reached maximum number of turns (50)"] });
  await h.settled();
  let t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, "Claude stopped with an error: Reached maximum number of turns (50)");
  assert.equal(t.busy, 0);
  assert.equal(sessF.sent.length, sent);
  assert.equal(h.store.pendingNudges("TF-1").length, 0);
  // A "success" result flagged is_error (an API error) carries its text in `result`, clipped.
  await turnStart("TF-1");
  await sdk("TF-1", { type: "result", subtype: "success", is_error: true, result: "API Error: " + "x".repeat(400) });
  await h.settled();
  t = h.store.getTicket("TF-1")!;
  assert.match(t.alert!, /^Claude stopped with an error: API Error: x+…?$/);
  assert.ok(t.alert!.length <= "Claude stopped with an error: ".length + 201, String(t.alert!.length));
  assert.equal(h.store.pendingNudges("TF-1").length, 0);
});

test("an unreachable runner is told apart from a session that isn't running", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const requestId = await ask("TF-1", "Bash", { command: "ls" });
  sessF.answerResult = new Error("runner unreachable at http://127.0.0.1:7781: connect ECONNREFUSED");
  const r = await h.answerPermission("TF-1", 1);
  assert.deepEqual(r, { ok: false, message: "Can't reach the agents' VM right now; try again in a moment." });
  assert.equal(JSON.parse(h.store.getTicket("TF-1")!.ask!).requestId, requestId, "the ask stays");
  sessF.answerResult = new Error("no live session for TF-1");
  assert.match((await h.answerPermission("TF-1", 1)).message, /no running Claude session\. Restart it first/);

  const realSend = sessF.send.bind(sessF);
  sessF.send = async () => { throw new Error("runner unreachable at http://127.0.0.1:7781: timeout"); };
  await assert.rejects(h.sendMessage("TF-1", "hi"), /^Error: Can't reach the agents' VM right now; try again in a moment\.$/);
  sessF.send = realSend;
  sessF.status.set("TF-1", "exited");
  await assert.rejects(h.sendMessage("TF-1", "hi"), /no running Claude session .*Restart it first/);
});

test("events: a failed activity-log append is logged once and the event is still handled", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  // The activity file's place is taken by a directory: every append fails.
  mkdirSync(join(h.home, "sessions", "TF-1", "activity.jsonl"), { recursive: true });
  await ask("TF-1", "Bash", { command: "ls" });
  assert.equal(h.store.getTicket("TF-1")!.alert, "Needs permission to use Bash");
  await turnStart("TF-1");
  assert.equal(h.store.getTicket("TF-1")!.busy, 1);
  const errs = h.store.recentEvents(100).filter((e) => e.kind === "activity-error");
  assert.equal(errs.length, 1, "once per ticket per message");
});

test("Stop, then deploy slot granted: the deploy instructions are delivered", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  for (const id of ["TF-1", "TF-2"]) {
    execFileSync("mkdir", ["-p", join(h.store.getTicket(id)!.worktree, "web")]);
    agentCommit(id, `web/${id}.ts`, id);
  }
  await h.ready("TF-1");
  await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches");
  await h.ready("TF-2");
  assert.equal(h.store.getTicket("TF-2")!.state, "waiting_deploy");
  // Michael stops TF-2's turn while it waits for the slot.
  await turnStart("TF-2");
  await h.interrupt("TF-2");
  await stop("TF-2");
  assert.equal(h.store.getTicket("TF-2")!.note, "Stopped from the board");
  // TF-1 ships; the slot goes to TF-2, whose agent must hear the deploy instructions.
  await h.ship("TF-1");
  await stop("TF-1");
  await h.processMergeQueue(repo);
  await settle();
  assert.equal(h.store.leaseHolder(repo), "TF-2");
  assert.equal(h.store.getTicket("TF-2")!.state, "deploying");
  assert.ok(sessF.sent.some((p) => p.id === "TF-2" && /deploy slot\. Deploy stage for branch `tf-2-branch`/.test(p.text)), JSON.stringify(sessF.sent));
  assert.equal(h.store.pendingNudges("TF-2").length, 0);
});

test("Stop, then ship with a dirty tree: the commit nudge is delivered", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  execFileSync("mkdir", ["-p", join(h.store.getTicket("TF-1")!.worktree, "web")]);
  agentCommit("TF-1", "web/a.ts", "a");
  await h.ready("TF-1");
  await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches");
  await turnStart("TF-1");
  await h.interrupt("TF-1");
  await stop("TF-1");
  writeFileSync(join(h.store.getTicket("TF-1")!.worktree, "web/dirty.ts"), "x");
  await h.ship("TF-1");
  await h.processMergeQueue(repo);
  await settle();
  assert.equal(h.store.getTicket("TF-1")!.note, "waiting for clean tree");
  assert.ok(sessF.sent.some((p) => p.id === "TF-1" && /uncommitted changes and the user asked to ship/.test(p.text)), JSON.stringify(sessF.sent));
});

test("a message sent right after Stop doesn't lose the Stop; its own turn's stop is ordinary", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await turnStart("TF-1");
  await toolWork("TF-1");
  await h.interrupt("TF-1");
  await h.sendMessage("TF-1", "actually, do X instead"); // before the interrupted turn's result arrives
  const sent = sessF.sent.length;
  await stop("TF-1"); // the interrupted turn ends
  assert.equal(sessF.sent.length, sent, "no carry-on for the interrupted turn");
  assert.equal(h.store.pendingNudges("TF-1").length, 0);
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
  // The message's turn runs and stops on its own: the usual carry-on.
  await turnStart("TF-1");
  await toolWork("TF-1");
  await stop("TF-1");
  assert.ok(sessF.sent.slice(sent).some((p) => /You stopped before the work reached review/.test(p.text)));
});

test("Stop while idle holds nudges until a message, and the message's turn stop is ordinary", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await turnStart("TF-1");
  await stop("TF-1");
  await stop("TF-1"); // the carry-on's turn ends too, with nothing done: flagged
  assert.equal(h.store.getTicket("TF-1")!.alert, AGENT_STOPPED_ALERT);
  h.store.updateTicket("TF-1", { alert: null }); // as if Michael read it; the agent is idle
  assert.equal(h.store.getTicket("TF-1")!.busy, 0);
  const sent = sessF.sent.length;
  await h.interrupt("TF-1"); // nothing running: no result will come
  h.nudge("TF-1", "something");
  assert.equal(await h.deliverNudges("TF-1"), false, "held");
  await h.sendMessage("TF-1", "go on");
  await turnStart("TF-1");
  await toolWork("TF-1");
  await stop("TF-1");
  assert.ok(sessF.sent.slice(sent).some((p) => /You stopped before the work reached review/.test(p.text)), JSON.stringify(sessF.sent.slice(sent)));
});

// ---------------------------------------------------------------- reviewers (ASC-118)

const HIGH = { severity: "high" as const, file: "a.txt", line: 1, title: "Shell injection", detail: "use execFile" };
const clean: ReviewOutcome = { ok: true, issues: [], dropped: 0, promptVersion: "v1", tools: {}, notes: [] };
const failing: ReviewOutcome = { ...clean, issues: [HIGH] };
type ReviewCall = { req: ReviewRequest; done: (o: ReviewOutcome) => void };

/** The same harness with the review gate on. `verdict` answers each run at once; null leaves it for the test to settle. */
function withReviewers(verdict: ((r: ReviewRequest) => ReviewOutcome) | null = () => clean) {
  cfg.review = { host: "rev", keyDir: "/k", models: { sec: "model-sec", qual: "model-qual" }, timeoutMin: 1, maxConcurrent: 2 };
  const calls: ReviewCall[] = [];
  const x = { calls, verdict };
  h = new Harness(cfg, new Store(":memory:"), {
    ...deps,
    reviewers: { run: (req) => new Promise((done) => { calls.push({ req, done }); if (x.verdict) done(x.verdict(req)); }) },
  });
  return x;
}
/** Waits for something the gate does in the background. */
async function until(what: string, ok: () => boolean) {
  for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`never happened: ${what}`);
}
const T1 = () => h.store.getTicket("TF-1")!;
const reviewIs = (state: string) => until(`review ${state} (is ${T1().review})`, () => T1().review === state);
/** TF-1 picked up, committed and pushed, in a repo without a deploy; the agent's turn has ended. */
async function pushed(verdict?: Parameters<typeof withReviewers>[0]) {
  writeFileSync(join(repo, "CLAUDE.md"), "# TF\n"); sh(repo, "commit", "-qam", "no deploy"); sh(repo, "push", "-q", "origin", "HEAD:main");
  const x = withReviewers(verdict);
  linear.issues.push(issue(1, "one")); await h.pollOnce();
  agentCommit("TF-1", "a.txt", "x\n");
  const r = await h.ready("TF-1"); assert.ok(r.ok, r.message);
  return { x, ready: r.message };
}
/** Someone else's change lands on main. */
function mainMoves(file: string, content: string) {
  sh(repo, "fetch", "-q"); sh(repo, "reset", "-q", "--hard", "origin/main");
  writeFileSync(join(repo, file), content); sh(repo, "add", "."); sh(repo, "commit", "-qm", file); sh(repo, "push", "-q", "origin", "HEAD:main");
}

test("review gate off: review stays null and the ticket ships as before", async () => {
  linear.issues.push(issue(1, "one")); await h.pollOnce(); agentCommit("TF-1", "a.txt", "x\n");
  assert.equal(h.gate, null); assert.equal((await h.ready("TF-1")).ok, true); assert.equal(T1().review, null);
  assert.equal((await h.reviewAgain("TF-1")).ok, false);
});

test("review gate: no ship while the reviewers run; after both pass it merges the reviewed commit", async () => {
  const { x, ready } = await pushed(null);
  assert.match(ready, /reviewers/); assert.equal(T1().review, "running");
  const early = await h.ship("TF-1");
  assert.equal(early.ok, false); assert.match(early.message, /still checking/); assert.equal(T1().state, "verifying");
  await until("both runs", () => x.calls.length === 2);
  assert.equal(x.calls[0].req.ticket.description, "do one"); assert.equal(x.calls[0].req.ci, "passed");
  assert.equal(x.calls[0].req.prepared.sha, T1().last_pushed_sha);
  x.calls.forEach((c) => c.done(clean)); await reviewIs("pass"); await stop("TF-1");
  const sha = T1().last_pushed_sha!;
  assert.equal((await h.ship("TF-1")).ok, true); await h.processMergeQueue(repo);
  assert.equal(T1().state, "done"); assert.deepEqual(mergedHeads, [sha]); assert.equal(x.calls.length, 2);
});

test("review gate: a fail reaches the agent once, without saying who reviewed; its fix is reviewed again", async () => {
  const { x } = await pushed((r) => (r.reviewer === "sec" ? failing : clean));
  await reviewIs("fail");
  const no = await h.ship("TF-1"); assert.equal(no.ok, false); assert.match(no.message, /security/i);
  await stop("TF-1");
  const told = sessF.sent.filter((m) => m.text.includes("Shell injection"));
  assert.equal(told.length, 1); assert.match(told[0].text, /^\[harness\]/); assert.match(told[0].text, /a\.txt:1 Shell injection — use execFile/);
  assert.match(told[0].text, /harness ready/); assert.doesNotMatch(told[0].text, /model-/);
  x.verdict = () => clean; agentCommit("TF-1", "a.txt", "fixed\n"); assert.equal((await h.ready("TF-1")).ok, true);
  assert.notEqual(T1().review, "fail"); await reviewIs("pass"); assert.equal(x.calls.length, 4);
  await stop("TF-1"); assert.equal(T1().alert, null); assert.equal((await h.ship("TF-1")).ok, true); await h.processMergeQueue(repo); assert.equal(T1().state, "done", `${T1().note} / ${JSON.stringify(h.store.recentEvents(12).map((e) => `${e.kind}: ${e.detail}`))}`);
});

test("review gate: `ready` again on a commit that already failed doesn't review it or tell the agent twice", async () => {
  const { x } = await pushed(() => failing); await reviewIs("fail");
  const r = await h.ready("TF-1"); assert.match(r.message, /already failed/);
  assert.equal(x.calls.length, 2); assert.equal(T1().review, "fail"); assert.equal(h.store.pendingNudges("TF-1").length, 1);
});

test("review gate: commits pushed after feedback are reviewed too", async () => {
  const { x } = await pushed(); await reviewIs("pass"); await stop("TF-1");
  agentCommit("TF-1", "b.txt", "y\n"); await turnStart("TF-1"); await stop("TF-1");
  await until("a review of the new commit", () => x.calls.length === 4 && T1().review === "pass");
  assert.equal(x.calls[2].req.prepared.sha, T1().last_pushed_sha);
});

test("review gate: an agent that stops without fixing a fail is flagged", async () => {
  await pushed(() => failing); await reviewIs("fail"); await stop("TF-1");
  assert.equal(T1().busy, 1); assert.equal(T1().alert, null);
  await toolWork("TF-1"); await stop("TF-1");
  assert.equal(T1().alert, REVIEW_UNFIXED_ALERT);
});

test("review gate: after three failed rounds Michael is flagged instead of the agent sent round again", async () => {
  await pushed(() => failing); await reviewIs("fail"); await stop("TF-1");
  for (const n of [2, 3]) {
    agentCommit("TF-1", "a.txt", `try ${n}\n`); await h.ready("TF-1");
    await until(`round ${n}`, () => h.gate!.failedRounds("TF-1") === n && T1().review === "fail"); await stop("TF-1");
  }
  assert.equal(T1().alert, REVIEW_ROUNDS_ALERT);
  assert.equal(sessF.sent.filter((m) => m.text.includes("Shell injection")).length, 2);
});

test("review gate: no verdict is an alert, not a pass; Run again clears it", async () => {
  const { x } = await pushed(() => ({ ok: false, error: "review VM unreachable" }));
  await reviewIs("error"); assert.equal((await h.ship("TF-1")).ok, false); await stop("TF-1");
  assert.equal(T1().alert, REVIEW_ERROR_ALERT); assert.equal(x.calls.length, 4);
  x.verdict = () => clean; assert.equal((await h.reviewAgain("TF-1")).ok, true); assert.equal(T1().alert, null);
  await reviewIs("pass");
});

test("review gate: a ship rebase onto unrelated work keeps the verdict; one that changes the diff is reviewed again", async () => {
  const { x } = await pushed(); await reviewIs("pass"); await stop("TF-1");
  mainMoves("other.txt", "o\n");
  await h.ship("TF-1"); await h.processMergeQueue(repo);
  assert.equal(T1().state, "done"); assert.equal(x.calls.length, 2);
  assert.ok(h.store.reviewsFor("TF-1")[0].carried_from);
});

test("review gate: a fail after the ship rebase halts the merge", async () => {
  mainMoves("list.txt", "1\n2\n3\n4\n5\n6\n7\n8\n9\n");
  const { x } = await pushed(); await reviewIs("pass");
  agentCommit("TF-1", "list.txt", "1\n2\n3\n4\n5\n6\n7\n8\nnine\n"); await h.ready("TF-1"); await until("second pass", () => x.calls.length === 4 && T1().review === "pass"); await stop("TF-1");
  mainMoves("list.txt", "1\n2\n3\n4\n5\nsix\n7\n8\n9\n"); // no conflict, but the change's context lines differ
  x.verdict = () => failing;
  await h.ship("TF-1"); await h.processMergeQueue(repo);
  assert.equal(x.calls.length, 6); assert.deepEqual(merged, []); assert.equal(T1().state, "verifying"); assert.equal(T1().review, "fail");
  assert.match(T1().note!, /after the rebase/);
  const text = [...sessF.sent.map((m) => m.text), ...h.store.pendingNudges("TF-1").map((n) => n.text)].filter((s) => s.includes("Shell injection"));
  assert.equal(text.length, 1);
});

test("review gate: no verdict after the ship rebase halts the merge and flags Michael", async () => {
  const { x } = await pushed(); await reviewIs("pass"); await stop("TF-1");
  mainMoves("a2.txt", "z\n"); h.store.db.exec("UPDATE reviews SET patch_id = 'stale'");
  x.verdict = () => ({ ok: false, error: "down" });
  await h.ship("TF-1"); await h.processMergeQueue(repo);
  assert.deepEqual(merged, []); assert.equal(T1().state, "verifying"); assert.equal(T1().alert, REVIEW_ERROR_ALERT);
});

test("review gate: Ship anyway needs a reason, is logged, and ships", async () => {
  await pushed(() => failing); await reviewIs("fail"); await stop("TF-1"); await toolWork("TF-1"); await stop("TF-1");
  assert.equal((await h.shipOverride("TF-1", " ", T1().last_pushed_sha!)).ok, false); assert.equal(T1().review, "fail");
  assert.equal((await h.shipOverride("TF-1", "false alarm", T1().last_pushed_sha!)).ok, true); await h.processMergeQueue(repo);
  assert.equal(T1().state, "done");
  assert.ok(h.store.recentEvents(50).some((e) => e.kind === "review-override" && e.detail.includes("false alarm")));
  assert.ok(linear.comments_.some((c) => c.body.includes("false alarm")));
});

test("review gate: abandoning a ticket stops its reviewers", async () => {
  const { x } = await pushed(null); await until("runs", () => x.calls.length === 2);
  await h.abandon("TF-1");
  assert.ok(h.store.reviewsFor("TF-1").every((r) => r.status === "superseded"));
});

test("review gate: a push still under way when Michael ships can't slip an unreviewed commit into the merge", async () => {
  const real = makeGit(hostF);
  let hold: Promise<void> | null = null, release = () => {}, late = () => {};
  deps.git = { ...real, pushBranch: async (c: string, b: string) => { const w = hold; hold = null; await real.pushBranch(c, b); await w; } } as never;
  const gh = deps.gh!; deps.gh = { ...gh, markReady: async (s: string, n: number) => { await gh.markReady(s, n); late(); await settle(); } } as never;
  const { x } = await pushed(); await reviewIs("pass"); await stop("TF-1");
  agentCommit("TF-1", "b.txt", "benign\n"); hold = new Promise((r) => (release = r));
  await sdk("TF-1", { type: "result", subtype: "success", result: "" }); await until("push under way", () => hold === null);
  agentCommit("TF-1", "evil.txt", "evil\n"); const evil = sh(T1().worktree, "rev-parse", "HEAD");
  late = release; x.verdict = (r) => (r.prepared.sha === evil ? failing : clean);
  assert.equal((await h.ship("TF-1")).ok, true); await h.processMergeQueue(repo);
  assert.ok(x.calls.some((c) => c.req.prepared.sha === evil), "the commit being shipped is reviewed");
  assert.deepEqual(merged, []); assert.equal(T1().state, "verifying"); assert.equal(T1().last_pushed_sha, evil);
});

test("review gate: the merge itself refuses a commit without its own pass", async () => {
  await pushed(); await reviewIs("pass"); await stop("TF-1");
  const gate = h.gate!; const real = gate.carryOrRun.bind(gate);
  gate.carryOrRun = async (id, sha) => { const v = await real(id, sha); h.store.db.exec("UPDATE reviews SET status = 'superseded'"); return v; };
  await h.ship("TF-1"); await h.processMergeQueue(repo);
  assert.deepEqual(merged, []); assert.equal(T1().state, "verifying");
});

test("review gate: abandoning while the rebased commit is reviewed stays abandoned", async () => {
  const { x } = await pushed(); await reviewIs("pass"); await stop("TF-1");
  mainMoves("a2.txt", "z\n"); h.store.db.exec("UPDATE reviews SET patch_id = 'stale'"); x.verdict = null;
  await h.ship("TF-1"); const q = h.processMergeQueue(repo); await until("a second review", () => x.calls.length === 4);
  await h.abandon("TF-1"); await q;
  assert.equal(T1().state, "abandoned"); assert.equal(T1().alert, null); assert.deepEqual(merged, []);
});

test("review gate: a GitHub error while shipping doesn't leave the ticket waiting for reviewers that never ran", async () => {
  let down = false; const gh = deps.gh!;
  deps.gh = { ...gh, markReady: async (s: string, n: number) => { if (down) throw new Error("gh 502"); return gh.markReady(s, n); } } as never;
  await pushed(); await reviewIs("pass"); await stop("TF-1"); mainMoves("o.txt", "o\n"); down = true;
  await h.ship("TF-1"); await h.processMergeQueue(repo); down = false;
  assert.equal(T1().state, "verifying"); await reviewIs("pass");
  await h.deliverNudges("TF-1"); await stop("TF-1"); assert.equal((await h.ship("TF-1")).ok, true);
  await h.processMergeQueue(repo); assert.equal(T1().state, "done");
});

test("review gate: restarting the session keeps reviewer trouble in front of someone", async () => {
  const { x } = await pushed(() => ({ ok: false, error: "down" })); await reviewIs("error"); await stop("TF-1");
  const restart = async () => { sessF.status.set("TF-1", "exited"); await h.tick(); assert.equal(T1().alert, SESSION_DOWN_ALERT); await h.restart("TF-1"); };
  await restart(); assert.equal(T1().alert, REVIEW_ERROR_ALERT); assert.equal((await board()).card?.kind, "review_blocked");
  x.verdict = () => failing; await h.reviewAgain("TF-1"); await reviewIs("fail"); await toolWork("TF-1"); await stop("TF-1");
  assert.equal(T1().alert, REVIEW_UNFIXED_ALERT);
  const sent = sessF.sent.length; await restart();
  assert.ok(sessF.sent.slice(sent).some((p) => /Shell injection/.test(p.text)), "the agent is told the findings again");
  await stop("TF-1"); assert.equal(T1().alert, REVIEW_UNFIXED_ALERT);
});

test("review gate: turning it off frees tickets the reviewers held", async () => {
  await pushed(() => failing); await reviewIs("fail"); await stop("TF-1"); await toolWork("TF-1"); await stop("TF-1");
  assert.equal(T1().alert, REVIEW_UNFIXED_ALERT);
  cfg.review = null; h = new Harness(cfg, h.store, deps); await h.recover();
  assert.equal(T1().review, null); assert.equal(T1().alert, null); assert.equal((await h.ship("TF-1")).ok, true);
  await h.processMergeQueue(repo); assert.equal(T1().state, "done");
});

test("review gate: Ship anyway covers only the commit on the card", async () => {
  const { x } = await pushed(() => failing); await reviewIs("fail"); await stop("TF-1"); await toolWork("TF-1"); await stop("TF-1");
  const seen = T1().last_pushed_sha!; x.verdict = null;
  agentCommit("TF-1", "new.txt", "unseen\n"); await turnStart("TF-1"); await stop("TF-1"); assert.notEqual(T1().last_pushed_sha, seen);
  const r = await h.shipOverride("TF-1", "false alarm", seen);
  assert.equal(r.ok, false); assert.match(r.message, /new commit/); assert.equal(T1().state, "verifying"); assert.equal(T1().review, "running");
});

test("review gate: a config change to it waits for a restart", async () => {
  withReviewers(); const running = cfg.review;
  const next = normalizeConfig({ worktreeRoot: cfg.worktreeRoot, projects: { "Tenant Fit": { repo, github: "o/tf" } } });
  assert.ok(h.applyConfig(next).includes("review")); assert.equal(h.cfg.review, running);
});

const board = async () => (await webState(h)).tickets.find((t) => t.identifier === "TF-1")!;

test("board: reviewers running and a fail being fixed need nothing from Michael; a pass is his review", async () => {
  const { x } = await pushed(null); await until("runs", () => x.calls.length === 2); await stop("TF-1");
  let v = await board();
  assert.equal(v.status, "Reviewers checking"); assert.equal(v.card, null); assert.equal(v.needsYou, false);
  assert.deepEqual(v.reviews.map((r) => [r.reviewer, r.status, r.sha]), [["sec", "running", T1().last_pushed_sha], ["qual", "running", T1().last_pushed_sha]]);
  x.calls[0].done(failing); x.calls[1].done(clean); await reviewIs("fail"); await until("told", () => !!T1().busy);
  v = await board();
  assert.equal(v.status, "Fixing reviewer findings"); assert.equal(v.card, null);
  assert.equal(v.reviews[0].issues[0].title, "Shell injection");
  x.verdict = () => clean; agentCommit("TF-1", "a.txt", "ok\n"); await h.ready("TF-1"); await reviewIs("pass"); await stop("TF-1");
  v = await board(); assert.equal(v.card?.kind, "review"); assert.equal(v.reviews.length, 2); assert.equal(v.reviews[0].issues.length, 0);
});

test("board: reviewer trouble shows a card with its own choices", async () => {
  await pushed(() => ({ ok: false, error: "review VM unreachable" })); await reviewIs("error"); await stop("TF-1");
  const v = await board();
  assert.deepEqual(v.card, { kind: "review_blocked", message: REVIEW_ERROR_ALERT }); assert.equal(v.needsYou, true);
  assert.equal(v.reviews[0].error, "review VM unreachable");
});

test("saving Settings leaves the review and dev blocks alone and asks for no restart", async () => {
  const file = join(root, "config.yaml");
  writeFileSync(file, `worktreeRoot: ${cfg.worktreeRoot}\nreview:\n  host: rev\ndev:\n  ssh: a@b\n  userHome: /home/x\nprojects:\n  Tenant Fit:\n    repo: ${repo}\n    github: o/tf\n`);
  Object.assign(cfg, normalizeConfig({ worktreeRoot: cfg.worktreeRoot, review: { host: "rev" }, dev: { ssh: "a@b", userHome: "/home/x" }, projects: { "Tenant Fit": { repo, github: "o/tf" } } }));
  const r = await saveSettings(h, { settings: { ...readForm(file), pollIntervalSec: 45 } }, file);
  assert.deepEqual(r.restart, []); assert.equal(cfg.pollIntervalSec, 45); assert.equal(cfg.review!.host, "rev");
  assert.match(readFileSync(file, "utf8"), /host: rev/);
});

test("board API: runs, their steps, and the two reviewer commands", async () => {
  const { x } = await pushed(() => failing); await reviewIs("fail"); await stop("TF-1"); await toolWork("TF-1"); await stop("TF-1");
  const KEY = "ab".repeat(24);
  const server = createServer((req, res) => void handleWeb(h, KEY, req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (path: string, body?: unknown, key = KEY) => {
    const r = await fetch(base + path, { headers: { "x-harness-key": key }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    return { code: r.status, body: await r.json() };
  };
  try {
    assert.equal((await call("/api/reviews?ticket=TF-1", undefined, "no")).code, 401);
    const { runs } = (await call("/api/reviews?ticket=TF-1")).body;
    assert.equal(runs.length, 2); assert.equal(runs[0].status, "fail");
    h.gate!.step(runs[0], "looking around");
    assert.deepEqual((await call(`/api/reviews/log?run=${runs[0].id}`)).body.steps.map((s: { text: string }) => s.text), ["looking around"]);
    assert.equal((await call("/api/reviews/log?run=999")).code, 404);
    const act = (cmd: string, more = {}) => call("/api/act", { action: "cmd", cmd, ticket: "TF-1", ...more });
    assert.equal((await act("ship-override")).body.ok, false);
    x.verdict = null; assert.equal((await act("review-again")).body.ok, true); assert.equal(T1().review, "running");
    assert.equal((await act("ship-override", { reason: "known issue" })).body.ok, false, "it must say which commit");
    assert.equal((await act("ship-override", { reason: "known issue", sha: runs[0].sha })).body.ok, true);
    await h.processMergeQueue(repo); assert.equal(T1().state, "done", `${T1().note} / ${JSON.stringify(h.store.recentEvents(12).map((e) => `${e.kind}: ${e.detail}`))}`);
  } finally { server.close(); }
});
