import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { normalizeConfig, type HarnessConfig } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { Harness, AGENT_STOPPED_ALERT, DEPLOY_UNREPORTED_ALERT, NO_DEPLOY_SECTION } from "../src/harness.ts";
import { runCommand } from "../src/daemon.ts";
import { hasDeploySection } from "../src/deploy.ts";
import { viewTicket } from "../src/view.ts";
import { parseTranscript, lastAssistantText, type TimelineEvent } from "../src/transcript.ts";
import { webState, sameOrigin, readSettings, saveSettings, savedMessage } from "../src/web.ts";
import { readForm } from "../src/settings.ts";
import type { LinearApi, LinearIssue, StateKey } from "../src/linear.ts";
import type { Tmux } from "../src/tmux.ts";
import { gh as realGh, parseSlug, type ChecksResult } from "../src/gh.ts";
import { localHost, type Host } from "../src/host.ts";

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

class FakeTmux implements Tmux {
  panes = new Map<string, { name: string; cwd: string; command: string }>();
  pasted: { name: string; text: string }[] = [];
  screenText = "";
  keys: { name: string; keys: string[] }[] = [];
  typed: { name: string; text: string }[] = [];
  gridded: string[] = [];
  private next = 1;
  get windows() {
    return new Map([...this.panes.values()].map((p) => [p.name, p]));
  }
  async hasSession() {
    return true;
  }
  async windowExists() {
    return false;
  }
  async killWindow() {}
  async newAgentPane(o: { name: string; cwd: string; command: string }) {
    const id = `%${this.next++}`;
    this.panes.set(id, o);
    return id;
  }
  async paneStatus(pane: string) {
    return this.panes.has(pane) ? ("alive" as const) : ("missing" as const);
  }
  async activity() {
    return 0;
  }
  async paste(pane: string, text: string) {
    this.pasted.push({ name: this.panes.get(pane)!.name, text });
  }
  async capture() {
    return this.screenText;
  }
  async sendKeys(pane: string, keys: string[]) {
    this.keys.push({ name: this.panes.get(pane)!.name, keys });
  }
  async sendText(pane: string, text: string) {
    this.typed.push({ name: this.panes.get(pane)!.name, text });
  }
  async screen() {
    return { text: this.screenText, cursorX: 0, cursorY: 0, width: 80, height: 24 };
  }
  async killPane(pane: string) {
    this.panes.delete(pane);
  }
  async focus() {}
  async grid(_s: string, panes: { pane: string; name: string }[]) {
    this.gridded = panes.map((p) => p.name);
  }
  async ungrid() {
    this.gridded = [];
  }
}

let root: string;
let remote: string;
let repo: string;
let cfg: HarnessConfig;
let linear: FakeLinear;
let tmuxF: FakeTmux;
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
  tmuxF = new FakeTmux();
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
    async squashMerge(slug, pr) {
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
  h = new Harness(cfg, store, {
    linear,
    tmux: tmuxF,
    gh: fakeGh,
    host: hostF,
    home: join(root, "home"),
    sleep: async () => {},
    slackPost: async (text, thread) => (slackPosts.push({ text, thread }), `${1000 + slackPosts.length}`),
    slackSocket: (d) => {
      const s = { appToken: d.appToken, started: false, stopped: false };
      sockets.push(s);
      return { start: () => void (s.started = true), stop: () => void (s.stopped = true), connected: false, lastError: null };
    },
  });
});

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

test("picks up Todo tickets, creates worktree + session, respects concurrency", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"), issue(3, "three"));
  await h.pollOnce();
  const active = h.store.activeTickets();
  assert.deepEqual(active.map((t) => t.identifier), ["TF-1", "TF-2"]);
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "working");
  assert.ok(existsSync(join(t.worktree, "README.md")));
  assert.equal(sh(t.worktree, "rev-parse", "--abbrev-ref", "HEAD"), "tf-1-branch");
  assert.ok(tmuxF.windows.has("TF-1"));
  const dir = h.sessionDir("TF-1");
  const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.ok(settings.hooks.Stop[0].hooks[0].command.includes("HARNESS_TICKET=TF-1"));
  // The repo's documented deploy command is pre-approved, so auto mode never stops the deploy (ASC-109).
  assert.ok(settings.permissions.allow.includes("Bash(./scripts/sandbox-deploy.sh:*)"), JSON.stringify(settings.permissions));
  assert.ok(settings.permissions.allow.includes("Bash(harness ready:*)"));
  assert.ok(!settings.permissions.allow.some((r: string) => r.startsWith("Bash(harness ship")));
  const brief = readFileSync(join(dir, "brief.md"), "utf8");
  assert.match(brief, /Michael is needed only at ship/);
  assert.match(brief, /Decide, don't ask/);
  assert.doesNotMatch(readFileSync(join(dir, "kickoff.txt"), "utf8"), /Ask me here if anything is unclear/);
  assert.match(readFileSync(join(dir, "brief.md"), "utf8"), /You are running inside Agent Works/);
  assert.match(readFileSync(join(dir, "brief.md"), "utf8"), /TF-1 — one/);
  assert.match(readFileSync(join(dir, "launch.sh"), "utf8"), /--session-id/);
  assert.ok(linear.states.some((s) => s.id === "uuid-1" && s.key === "inProgress"));
});

test("session files land on the agent host", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const dir = join(root, "devhome", "sessions", "TF-1");
  assert.equal(h.sessionDir("TF-1"), dir);
  const launch = readFileSync(join(dir, "launch.sh"), "utf8");
  assert.match(launch, /--permission-mode auto/);
  // Mac mode keeps Michael's own login, even if the token file exists here.
  assert.doesNotMatch(launch, /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.ok(launch.includes(`export PATH='${localHost.paths.agentWorks}/bin':"$PATH"`), launch);
  assert.ok(hostWrites.includes(join(dir, "launch.sh")) && hostWrites.includes(join(dir, "settings.json")), hostWrites.join("\n"));
  const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  for (const ev of ["Stop", "PreToolUse", "PermissionDenied"]) {
    const cmd: string = settings.hooks[ev][0].hooks[0].command;
    assert.ok(cmd.includes(`HARNESS_PORT=${cfg.agentPort} `), cmd);
    assert.ok(cmd.includes(`${localHost.paths.agentWorks}/bin/harness-hook.mjs`), cmd);
  }
  const pane = [...tmuxF.panes.values()][0] as any;
  assert.equal(pane.env.HARNESS_PORT, String(cfg.agentPort));
  assert.ok(pane.env.PATH.startsWith(`${localHost.paths.agentWorks}/bin:`));
});

test("on the dev VM, launch.sh signs Claude in with the copied token", async () => {
  cfg.dev = { ssh: "aw-dev", userHome: join(root, "devuser"), node: "node", runnerPort: 7880 };
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const launch = readFileSync(join(root, "devhome", "sessions", "TF-1", "launch.sh"), "utf8");
  assert.match(launch, /export CLAUDE_CODE_OAUTH_TOKEN="\$\(cat ~\/\.agent-works\/claude-oauth-token\)"/);
  assert.match(launch, /^if \[ -f ~\/\.agent-works\/claude-oauth-token \]; then$/m);
  // tmux doesn't expand $PATH, so the harness CLI goes on PATH in launch.sh only.
  assert.equal(([...tmuxF.panes.values()][0] as any).env.PATH, undefined);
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

test("an unreachable dev VM is one daemon-level log, not a session-down alert on every ticket", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  h.store.updateTicket("TF-1", { busy: 1 });
  const real = tmuxF.paneStatus.bind(tmuxF);
  tmuxF.paneStatus = async () => {
    throw new Error("aw-dev unreachable: Connection timed out");
  };
  await h.tick();
  await h.tick();
  for (const id of ["TF-1", "TF-2"]) assert.equal(h.store.getTicket(id)!.alert, null, id);
  assert.equal(h.store.getTicket("TF-1")!.busy, 1);
  const down = h.store.recentEvents(50).filter((e) => e.kind === "host-unreachable");
  assert.equal(down.length, 1);
  assert.match(down[0].detail ?? "", /unreachable/);
  assert.equal(h.hostError, "aw-dev unreachable: Connection timed out");
  // Back: logged once, and the ticks go on as before.
  tmuxF.paneStatus = real;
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

  await h.onHook("TF-1", "UserPromptSubmit", {});
  // A stop mid-work is first answered by the harness: decide and carry on (ASC-109).
  await h.onHook("TF-1", "Stop", {});
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
  assert.match(tmuxF.pasted.at(-1)!.text, /^\[harness\] You stopped before the work reached review\. Michael is needed only at ship/);
  // It did some work and stopped again: told once more.
  await h.onHook("TF-1", "PostToolUse", {});
  await h.onHook("TF-1", "Stop", {});
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
  assert.equal(tmuxF.pasted.filter((p) => /You stopped before/.test(p.text)).length, 2);
  // Stopping again without doing anything is a real stop: flagged for Michael.
  await h.onHook("TF-1", "Stop", {});
  assert.equal(h.store.getTicket("TF-1")!.alert, AGENT_STOPPED_ALERT);
  await h.onHook("TF-1", "UserPromptSubmit", {});
  assert.equal(h.store.getTicket("TF-1")!.alert, null);

  const wt = h.store.getTicket("TF-1")!.worktree;
  execFileSync("mkdir", ["-p", join(wt, "web")]);
  writeFileSync(join(wt, "web/app.ts"), "x");
  let r = await h.ready("TF-1");
  assert.equal(r.ok, false);
  assert.match(r.message, /uncommitted/);

  sh(wt, "add", ".");
  sh(wt, "commit", "-qm", "work");
  await h.onHook("TF-1", "UserPromptSubmit", {});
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
  assert.match(readFileSync(join(root, "devhome", "sessions/TF-1/launch.sh"), "utf8"), /--permission-mode auto/);
  assert.match(readFileSync(join(root, "devhome", "sessions/TF-1/brief.md"), "utf8"), /CLAUDE\.md has deploy instructions/);
  assert.equal(sh(remote, "rev-parse", "tf-1-branch"), sh(wt, "rev-parse", "HEAD"));

  // Stopping without reporting the deploy: told to deploy (no asking first); stopping again is flagged.
  await h.onHook("TF-1", "Stop", {});
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
  assert.match(tmuxF.pasted.at(-1)!.text, /^\[harness\] You stopped without reporting the deploy\. Deploy now/);
  await h.onHook("TF-1", "Stop", {});
  assert.equal(h.store.getTicket("TF-1")!.alert, DEPLOY_UNREPORTED_ALERT);
  await h.onHook("TF-1", "UserPromptSubmit", {});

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
  await h.onHook("TF-1", "Stop", {});
  assert.equal(h.store.getTicket("TF-1")!.alert, null);

  // Feedback round: agent commits again, Stop → auto push + the agent is asked to redeploy, no alert.
  await h.onHook("TF-1", "UserPromptSubmit", {});
  writeFileSync(join(wt, "web/app.ts"), "y");
  sh(wt, "commit", "-qam", "feedback");
  await h.onHook("TF-1", "Stop", {});
  await settle();
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, null);
  assert.equal(t.state, "deploying");
  assert.equal(sh(remote, "rev-parse", "tf-1-branch"), sh(wt, "rev-parse", "HEAD"));
  const told = [...h.store.pendingNudges("TF-1").map((n) => n.text), ...tmuxF.pasted.map((p) => p.text)].join("\n");
  assert.match(told, /\[harness\] You now hold this repo's deploy slot\. Deploy stage for branch `tf-1-branch`/);
  r = await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches");
  assert.equal(h.store.getTicket("TF-1")!.state, "verifying");

  // Ship (agent busy during the call, then Stop triggers merge).
  await h.onHook("TF-1", "UserPromptSubmit", {});
  r = await h.ship("TF-1");
  assert.equal(r.ok, true);
  assert.equal(h.store.getTicket("TF-1")!.state, "merge_queued");
  await h.onHook("TF-1", "Stop", {});
  await settle();
  await h.processMergeQueue(repo);
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "done", t.note ?? "");
  assert.deepEqual(merged, [101]);
  assert.ok(ghSlugs.length >= 4 && ghSlugs.every((g) => g === "o/tf"), ghSlugs.join());
  assert.ok(!tmuxF.windows.has("TF-1"));
  assert.ok(!existsSync(t.worktree));
  assert.equal(h.store.leaseHolder(repo), null);
  // No agent is left after the merge, so a headless claude redeploys main from a scratch worktree.
  assert.equal(deploys.length, 1);
  assert.equal(deploys[0].mode, "main");
  assert.match(deploys[0].cmd, /^claude -p '.*CLAUDE\.md.*' --permission-mode auto$/s);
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
  await h.onHook("TF-1", "Stop", {});
  await h.processMergeQueue(repo);
  await settle();
  assert.equal(h.store.getTicket("TF-1")!.state, "done");
  assert.equal(h.store.leaseHolder(repo), "TF-2");
  assert.equal(h.store.getTicket("TF-2")!.state, "deploying");
  assert.equal(deploys.length, 0, "slot went to TF-2, so main isn't redeployed");
  const all = [...tmuxF.pasted.filter((p) => p.name === "TF-2").map((p) => p.text), ...h.store.pendingNudges("TF-2").map((n) => n.text)];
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

  // `harness deploy` from inside the agent's pane answers with the instructions directly.
  const r = await runCommand(h, "deploy", "TF-2", [], true);
  assert.match(r.message, /Deploy stage for branch `tf-2-branch`/);
  assert.equal(h.store.getTicket("TF-2")!.state, "deploying");
});

test("overlapping files nudge both agents once", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  // Agents that already used up their carry-on (stopped twice while working) are alerted, so nudges stay queued.
  for (const id of ["TF-1", "TF-2"]) {
    await h.onHook(id, "Stop", {});
    await h.onHook(id, "Stop", {});
  }
  agentCommit("TF-1", "shared.ts", "a");
  await h.onHook("TF-1", "Stop", {});
  agentCommit("TF-2", "shared.ts", "b");
  await h.onHook("TF-2", "Stop", {});
  assert.equal(h.store.pendingNudges("TF-1").length, 1);
  assert.equal(h.store.pendingNudges("TF-2").length, 1);
  assert.match(h.store.pendingNudges("TF-2")[0].text, /shared\.ts/);
  await h.onHook("TF-2", "Stop", {});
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
  await h.onHook("TF-1", "Stop", {});
  await h.processMergeQueue(repo);
  const t = h.store.getTicket("TF-1")!;
  assert.equal(t.state, "verifying");
  assert.equal(t.note, "CI failed");
  assert.ok(tmuxF.pasted.some((p) => /CI failed/.test(p.text)) || h.store.pendingNudges("TF-1").some((n) => /CI failed/.test(n.text)));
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

test("tick flags a folder-trust prompt that blocks before hooks fire", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  tmuxF.screenText = "Quick safety check: Is this a project you created or one you trust?\n Yes, I trust this folder";
  await h.tick();
  assert.match(h.store.getTicket("TF-1")!.alert ?? "", /trust the worktree folder/);
  await h.onHook("TF-1", "SessionStart", {});
  await h.onHook("TF-1", "UserPromptSubmit", {});
  assert.equal(h.store.getTicket("TF-1")!.alert, null);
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
  await h.onHook("TF-1", "Stop", {});
  await h.processMergeQueue(repo);
  await settle();
  assert.equal(h.store.getTicket("TF-2")!.state, "deploying");
  await h.noDeploy("TF-2", "only tests changed");
  await settle();
  assert.equal(h.store.getTicket("TF-2")!.state, "verifying");
  assert.equal(h.store.leaseHolder(repo), null);
  assert.equal(deploys.length, 0, "nothing of TF-2 was live, so main needs no redeploy");

  // Feedback on TF-3 brings new commits: they go through the deploy stage again, not straight back to review.
  await h.onHook("TF-3", "UserPromptSubmit", {});
  agentCommit("TF-3", "web.ts", "now it runs");
  await h.onHook("TF-3", "Stop", {});
  await settle();
  t3 = h.store.getTicket("TF-3")!;
  assert.equal(t3.state, "deploying");
  assert.equal(t3.deploy_result, null, "the old result doesn't carry over");
  assert.equal(h.store.leaseHolder(repo), "TF-3");
});

test("grid tiles live agent panes; panes are tracked by id", async () => {
  linear.issues.push(issue(1, "one"), issue(2, "two"));
  await h.pollOnce();
  assert.match(h.store.getTicket("TF-1")!.pane_id ?? "", /^%\d+$/);
  const r = await h.grid();
  assert.equal(r.ok, true);
  assert.deepEqual(tmuxF.gridded, ["TF-1", "TF-2"]);
  await h.restart("TF-1"); // relaunch gets a fresh pane, old one killed
  assert.equal(tmuxF.panes.size, 2);
  await h.ungrid();
  assert.deepEqual(tmuxF.gridded, []);
});

test("questions from Claude become cards and are answered by keystroke", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const questions = [{ question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red" }, { label: "Blue (Recommended)" }] }];
  await h.onHook("TF-1", "PermissionRequest", { tool_name: "AskUserQuestion", tool_input: { questions }, transcript_path: "/tmp/x.jsonl" });
  let t = h.store.getTicket("TF-1")!;
  assert.equal(t.transcript_path, "/tmp/x.jsonl");
  assert.equal(t.alert, "Has a question");
  const v = viewTicket(t, { lastMessage: null, permissionOptions: [], deployHolder: null });
  assert.equal(v.face, "alert");
  assert.equal(v.card?.kind, "question");
  // A later Notification must not overwrite the detailed ask.
  await h.onHook("TF-1", "Notification", { message: "Claude needs your permission" });
  assert.equal(h.store.getTicket("TF-1")!.alert, "Has a question");

  const r = await h.answerQuestion("TF-1", [{ option: 2 }]);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(tmuxF.keys.at(-1), { name: "TF-1", keys: ["2"] });
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.ask, null);
  assert.equal(t.alert, null);

  // Free text picks "Type something." (options + 1), types, then Enter.
  await h.onHook("TF-1", "PreToolUse", { tool_name: "AskUserQuestion", tool_input: { questions } });
  await h.answerQuestion("TF-1", [{ text: "green" }]);
  assert.deepEqual(tmuxF.keys.slice(-2).map((k) => k.keys), [["3"], ["Enter"]]);
  assert.deepEqual(tmuxF.typed.at(-1), { name: "TF-1", text: "green" });
  // Answering again is refused rather than typing into whatever is on screen now.
  assert.equal((await h.answerQuestion("TF-1", [{ option: 1 }])).ok, false);
});

test("permission prompts show the command and the on-screen options", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await h.onHook("TF-1", "PermissionRequest", { tool_name: "Bash", tool_input: { command: "npm install x", description: "Install x" } });
  tmuxF.screenText = [
    " Bash command",
    "   npm install x",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. Yes, and always allow access to /very/long/path",
    "      from this project",
    "   3. No",
    " Esc to cancel · Tab to amend",
  ].join("\n");
  const opts = await h.permissionChoices("TF-1");
  assert.deepEqual(opts, [
    { n: 1, label: "Yes" },
    { n: 2, label: "Yes, and always allow access to /very/long/path from this project" },
    { n: 3, label: "No" },
  ]);
  const v = viewTicket(h.store.getTicket("TF-1")!, { lastMessage: null, permissionOptions: opts, deployHolder: null });
  assert.equal(v.status, "Wants to run a command");
  assert.equal(v.card?.kind, "permission");

  const r = await h.answerPermission("TF-1", 3, "use pnpm instead");
  assert.equal(r.ok, true);
  assert.deepEqual(tmuxF.keys.at(-1)!.keys, ["3"]);
  assert.equal(tmuxF.pasted.at(-1)!.text, "use pnpm instead");
  assert.equal(h.store.getTicket("TF-1")!.ask, null);

  // PostToolUse clears a pending ask (e.g. answered in tmux directly).
  await h.onHook("TF-1", "PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
  await h.onHook("TF-1", "PostToolUse", {});
  assert.equal(h.store.getTicket("TF-1")!.ask, null);
  // Web terminal keys are allow-listed.
  await h.sendKeys("TF-1", [{ text: "hi" }, { key: "Enter" }, { key: "kill-server" }]);
  assert.deepEqual(tmuxF.keys.at(-1)!.keys, ["Enter"]);
  assert.equal(tmuxF.typed.at(-1)!.text, "hi");
});

test("a call auto mode blocks becomes a permission prompt when the agent stops, answered by typing (ASC-104)", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await h.onHook("TF-1", "UserPromptSubmit", {});
  await h.onHook("TF-1", "PermissionDenied", { tool_name: "Bash", tool_input: { command: "npm run deploy" }, reason: "deploys to production" });
  // Still mid-turn: nothing to answer yet.
  assert.equal(h.store.getTicket("TF-1")!.ask, null);
  await h.onHook("TF-1", "Stop", {});
  let t = h.store.getTicket("TF-1")!;
  assert.equal(t.alert, "Auto mode blocked Bash; needs your OK");
  assert.equal(t.denied, null);
  const ask = JSON.parse(t.ask!);
  assert.equal(ask.kind, "permission");
  assert.equal(ask.blocked, true);
  assert.equal(ask.reason, "deploys to production");
  // No dialog on screen; Yes/No still come from the harness, for the board and for Eva.
  tmuxF.screenText = "› ";
  assert.deepEqual(await h.permissionChoices("TF-1"), [{ n: 1, label: "Yes" }, { n: 2, label: "No" }]);
  assert.equal((await h.answerPermission("TF-1", 1)).ok, true);
  assert.match(tmuxF.pasted.at(-1)!.text, /^Yes, I approve: run `npm run deploy` now, this once\./);
  t = h.store.getTicket("TF-1")!;
  assert.equal(t.ask, null);
  assert.equal(t.alert, null);
  assert.equal((await h.answerPermission("TF-1", 1)).ok, false, "answered once only");

  // A no, with what to do instead.
  await h.onHook("TF-1", "PermissionDenied", { tool_name: "Bash", tool_input: { command: "npm run deploy" } });
  await h.onHook("TF-1", "Stop", {});
  await h.answerPermission("TF-1", 2, "Wait until tonight.");
  assert.equal(tmuxF.pasted.at(-1)!.text, "No, don't run `npm run deploy`. Wait until tonight.");

  // A new prompt from the user forgets a denial that never surfaced.
  await h.onHook("TF-1", "PermissionDenied", { tool_name: "Bash", tool_input: { command: "rm -rf x" } });
  await h.onHook("TF-1", "UserPromptSubmit", {});
  await h.onHook("TF-1", "Stop", {});
  assert.equal(h.store.getTicket("TF-1")!.ask, null);
});

test("resumed sessions get the new hook settings, including PermissionRequest", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const file = join(h.sessionDir("TF-1"), "settings.json");
  writeFileSync(file, JSON.stringify({ hooks: {} }));
  await h.restart("TF-1");
  const s = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(s.hooks.PermissionRequest);
  assert.ok(s.hooks.PermissionDenied);
  assert.equal(s.hooks.PreToolUse[0].matcher, "AskUserQuestion");
});

test("transcript parses into a readable timeline", () => {
  const cwd = "/wt/TF-1";
  const lines = [
    { type: "user", timestamp: "t1", cwd, message: { content: "Work on TF-1" } },
    { type: "assistant", timestamp: "t2", cwd, message: { content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Plan: do it." }] } },
    { type: "assistant", timestamp: "t3", cwd, message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: `cd ${cwd} && npm test`, description: "Run tests" } }] } },
    { type: "assistant", timestamp: "t3", cwd, message: { content: [{ type: "tool_use", id: "b", name: "Edit", input: { file_path: `${cwd}/src/a.ts` } }] } },
    { type: "user", timestamp: "t4", cwd, message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: false }, { type: "tool_result", tool_use_id: "b", is_error: true }] } },
    { type: "user", timestamp: "t5", cwd, message: { content: "<system-reminder>noise</system-reminder>" } },
    { type: "user", timestamp: "t6", cwd, message: { content: "[harness] Deployed abc to https://x/" } },
    { type: "assistant", timestamp: "t7", cwd, isSidechain: true, message: { content: [{ type: "text", text: "subagent chatter" }] } },
    { type: "assistant", timestamp: "t8", cwd, message: { content: [{ type: "text", text: "It's live at https://x/." }] } },
  ];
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
  assert.deepEqual(s.checks[0], { exists: true, git: true, branch: true, deploy: true });
  const form = structuredClone(s.form);
  form.maxConcurrentAgents = 5;
  form.pollIntervalSec = 60;
  form.port = 9999;
  form.linearStates.inReview = "Ready for QA";
  form.projects.push({ name: "Eva", repo: "~/dev/eva", baseBranch: "develop" });
  const r = await saveSettings(h, { settings: form }, file);
  assert.equal(r.ok, true);
  assert.deepEqual(r.restart, ["port"]);

  const text = readFileSync(file, "utf8");
  assert.match(text, /^# my harness/);
  assert.match(text, /maxConcurrentAgents: 5 # coding at once/);
  assert.match(text, /Eva:\n    repo: ~\/dev\/eva\n    baseBranch: develop/);
  assert.equal(readForm(file).linearStates.inReview, "Ready for QA");

  // Live: limits, states and projects change now; the port waits for a restart.
  assert.equal(h.cfg.maxConcurrentAgents, 5);
  assert.equal(h.cfg.pollIntervalSec, 60);
  assert.equal(h.cfg.linearStates.inReview, "Ready for QA");
  assert.equal(h.cfg.projects.length, 2);
  assert.equal(h.cfg.port, 7878);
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
  const colour = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] } };
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  await h.onHook("TF-1", "PreToolUse", colour);
  await h.eva.flush();
  assert.equal(slackPosts.length, 0, "off by default");

  Object.assign(cfg.slack, { channel: "C1", eva: "UEVA", michael: "UMIKE" });
  process.env.AGENT_WORKS_SLACK_BOT_TOKEN = "xoxb-test";
  try {
    await h.onHook("TF-1", "UserPromptSubmit", {});
    await h.onHook("TF-1", "PreToolUse", colour);
    await h.eva.flush();
    assert.equal(slackPosts.length, 2);
    assert.match(slackPosts[0].text, /^\*TF-1\* · one \(Tenant Fit\) · <https:\/\/linear\.app\/x\/TF-1\|Linear>/);
    const thread = h.store.getTicket("TF-1")!.slack_ts!;
    assert.equal(thread, "1001");
    assert.equal(slackPosts[1].thread, thread);
    assert.match(slackPosts[1].text, /^<@UEVA> \*TF-1\* has a question/);
    assert.match(slackPosts[1].text, /Q: Which colour\?\n\s+1\. Red\n\s+2\. Blue/);
    const ref = slackPosts[1].text.match(/#(q[0-9a-f]+)/)![1];

    // Michael answers in the thread: the option is picked in the pane and confirmed in Slack.
    await h.evaInbox.handle({ channel: "C1", user: "UMIKE", text: `[[answer 2 #${ref}]]`, ts: "2000", thread_ts: thread });
    assert.deepEqual(tmuxF.keys.at(-1), { name: "TF-1", keys: ["2"] });
    assert.equal(h.store.getTicket("TF-1")!.ask, null);
    assert.equal(slackPosts.at(-1)!.text, "✓ Answered TF-1 for Michael: 2. Blue");
    // Clearing the question is not news.
    await h.eva.flush();
    assert.equal(slackPosts.length, 3);

    // A message from Eva is typed in, labelled, and never counts as ship approval.
    await h.evaInbox.handle({ channel: "C1", user: "UEVA", text: "[[tell: also add a test]]", ts: "2001", thread_ts: thread });
    assert.equal(tmuxF.pasted.at(-1)!.text, "[slack · Eva, for Michael] also add a test");
    await h.evaInbox.handle({ channel: "C1", user: "UEVA", text: "[[ship]]", ts: "2002", thread_ts: thread });
    assert.equal(h.store.getTicket("TF-1")!.state, "working");

    // A question answered before anything goes out is never posted.
    await h.onHook("TF-1", "PreToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Again?", options: [{ label: "Yes" }] }] } });
    await h.onHook("TF-1", "PostToolUse", {});
    const before = slackPosts.length;
    await h.eva.flush();
    assert.equal(slackPosts.length, before);

    // Ready → the agent deploys and reports → verifying is a review event in the same thread, with the URL.
    agentCommit("TF-1", "a.txt", "a");
    assert.equal((await h.ready("TF-1")).ok, true);
    await settle();
    await h.onHook("TF-1", "UserPromptSubmit", {});
    assert.equal((await h.deployed("TF-1", "https://tf-vm.exe.xyz/ healthz ok, tree matches")).ok, true);
    await settle();
    // The agent is still writing its review message: the review post waits for it (ASC-109).
    const posted = slackPosts.length;
    await h.eva.flush();
    assert.equal(slackPosts.length, posted);
    await h.onHook("TF-1", "Stop", {});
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
    await h.onHook("TF-1", "UserPromptSubmit", {});
    await h.evaInbox.handle({ channel: "C1", user: "UEVA", text: "[[status]]", ts: "3000", thread_ts: thread });
    assert.match(tmuxF.pasted.at(-1)!.text, /^\[slack · Eva\] Status check from Eva/);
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
  for (const k of ["port", "agentPort", "publicHost", "dev", "projects", "tmuxSession", "worktreeRoot"]) {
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

test("transcriptFile: Mac mode reads Claude's own file, dev mode reads the mirror", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  const own = join(root, "own.jsonl");
  h.store.updateTicket("TF-1", { transcript_path: own });
  assert.equal(h.transcriptFile(h.store.getTicket("TF-1")!), own);
  h.cfg.dev = { ssh: "a@b", userHome: "/home/a" } as never;
  assert.equal(h.transcriptFile(h.store.getTicket("TF-1")!), join(root, "home", "transcripts", "TF-1.jsonl"));
});

test("dev mode: a hook mirrors the transcript and a mirror failure never throws out of onHook", async () => {
  linear.issues.push(issue(1, "one"));
  await h.pollOnce();
  h.cfg.dev = { ssh: "a@b", userHome: "/home/a" } as never;
  const own = join(root, "own.jsonl");
  writeFileSync(own, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "héllo" }] } }) + "\n");
  await h.onHook("TF-1", "Stop", { transcript_path: own });
  await settle();
  assert.match(readFileSync(h.mirror.localPath("TF-1"), "utf8"), /héllo/);
  const bad = join(root, "bad");
  mkdirSync(bad);
  await h.onHook("TF-1", "Stop", { transcript_path: bad }); // a directory: reading fails
  await settle();
});
