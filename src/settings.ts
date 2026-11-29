// Settings editing for the web board. config.yaml stays the source of truth: we edit it in place
// (keeping the user's comments) and the daemon applies what it can without a restart.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync, accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parse as parseYaml, parseDocument, isMap } from "yaml";
import { expandHome, normalizeConfig, HARNESS_HOME, type HarnessConfig, type LinearStateNames, type UserConfig } from "./config.ts";

/** What the settings form edits. Paths are kept as the user wrote them (e.g. with ~). */
export interface SettingsForm {
  projects: { name: string; repo: string; baseBranch: string }[];
  pollIntervalSec: number;
  maxConcurrentAgents: number;
  maxLiveSessions: number;
  nudgeQuietSec: number;
  ciTimeoutMin: number;
  permissionMode: string;
  extraArgs: string[];
  linearStates: LinearStateNames;
  port: number;
  tmuxSession: string;
  worktreeRoot: string;
}

/** Settings the running daemon can't change; they take effect on the next `harness start`. */
export const RESTART_FIELDS = ["port", "tmuxSession", "worktreeRoot"] as const;

export const PERMISSION_MODES = ["auto", "default", "acceptEdits", "plan", "bypassPermissions"];

const NUMBERS: Record<string, [min: number, max: number]> = {
  pollIntervalSec: [5, 3600],
  maxConcurrentAgents: [1, 20],
  maxLiveSessions: [1, 50],
  nudgeQuietSec: [0, 600],
  ciTimeoutMin: [1, 600],
  port: [1024, 65535],
};

export function tildify(p: string): string {
  const home = homedir();
  return p === home || p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}

function defaultWorktreeRoot() {
  return tildify(join(HARNESS_HOME, "worktrees"));
}

/** The form's view of a config file, with defaults filled in. */
export function readForm(file: string): SettingsForm {
  const user = (parseYaml(readFileSync(file, "utf8")) ?? {}) as UserConfig;
  const c = normalizeConfig(user);
  return {
    projects: Object.entries(user.projects).map(([name, p]) => ({ name, repo: p.repo, baseBranch: p.baseBranch ?? "main" })),
    pollIntervalSec: c.pollIntervalSec,
    maxConcurrentAgents: c.maxConcurrentAgents,
    maxLiveSessions: c.maxLiveSessions,
    nudgeQuietSec: c.nudgeQuietSec,
    ciTimeoutMin: c.ciTimeoutMin,
    permissionMode: c.claude.permissionMode,
    extraArgs: c.claude.extraArgs,
    linearStates: { ...c.linearStates },
    port: c.port,
    tmuxSession: c.tmuxSession,
    worktreeRoot: user.worktreeRoot ?? defaultWorktreeRoot(),
  };
}

/** Checks a form from the browser and turns it into a config. Throws a message meant for the user. */
export function validateForm(f: any): { form: SettingsForm; config: HarnessConfig } {
  if (!f || typeof f !== "object") throw new Error("No settings were sent.");
  const form = { ...f } as SettingsForm;
  for (const [k, [min, max]] of Object.entries(NUMBERS)) {
    const n = Number((f as any)[k]);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${LABELS[k] ?? k} must be a whole number from ${min} to ${max}.`);
    (form as any)[k] = n;
  }
  if (!PERMISSION_MODES.includes(f.permissionMode)) throw new Error(`Permission mode must be one of: ${PERMISSION_MODES.join(", ")}.`);
  form.extraArgs = (Array.isArray(f.extraArgs) ? f.extraArgs : String(f.extraArgs ?? "").split(/\s+/)).map(String).filter(Boolean);
  form.tmuxSession = String(f.tmuxSession ?? "").trim();
  if (!/^[\w.-]+$/.test(form.tmuxSession)) throw new Error("The tmux session name can use letters, digits, dots, dashes and underscores.");
  form.worktreeRoot = String(f.worktreeRoot ?? "").trim();
  if (!form.worktreeRoot) throw new Error("Choose a folder for worktrees.");
  const states = f.linearStates ?? {};
  form.linearStates = { todo: "", inProgress: "", inReview: "", done: "" };
  for (const k of Object.keys(form.linearStates) as (keyof LinearStateNames)[]) {
    const v = String(states[k] ?? "").trim();
    if (!v) throw new Error(`Fill in the Linear state name for "${LABELS[k]}".`);
    form.linearStates[k] = v;
  }
  if (!Array.isArray(f.projects) || !f.projects.length) throw new Error("Add at least one project.");
  const seen = new Set<string>();
  form.projects = f.projects.map((p: any) => {
    const name = String(p?.name ?? "").trim();
    const repo = String(p?.repo ?? "").trim();
    const baseBranch = String(p?.baseBranch ?? "").trim() || "main";
    if (!name) throw new Error("Every project needs its Linear project name.");
    if (seen.has(name)) throw new Error(`"${name}" is listed twice.`);
    seen.add(name);
    if (!repo) throw new Error(`Choose the repo folder for "${name}".`);
    return { name, repo, baseBranch };
  });
  return { form, config: normalizeConfig(toUserConfig(form)) };
}

const LABELS: Record<string, string> = {
  pollIntervalSec: "Check Linear every",
  maxConcurrentAgents: "Agents coding at once",
  maxLiveSessions: "Open sessions",
  nudgeQuietSec: "Quiet time before typing",
  ciTimeoutMin: "CI timeout",
  port: "Port",
  todo: "To do",
  inProgress: "In progress",
  inReview: "In review",
  done: "Done",
};

function toUserConfig(f: SettingsForm): UserConfig {
  return {
    port: f.port,
    pollIntervalSec: f.pollIntervalSec,
    maxConcurrentAgents: f.maxConcurrentAgents,
    maxLiveSessions: f.maxLiveSessions,
    nudgeQuietSec: f.nudgeQuietSec,
    ciTimeoutMin: f.ciTimeoutMin,
    tmuxSession: f.tmuxSession,
    worktreeRoot: f.worktreeRoot,
    claude: { permissionMode: f.permissionMode, extraArgs: f.extraArgs },
    linearStates: f.linearStates,
    projects: Object.fromEntries(f.projects.map((p) => [p.name, { repo: p.repo, baseBranch: p.baseBranch }])),
  };
}

/** Writes the form into the YAML file, editing it in place so comments and order survive. */
export function writeForm(file: string, f: SettingsForm): void {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const doc = parseDocument(text);
  const defaults = normalizeConfig({ projects: { x: { repo: "/" } } });
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  // Only write a key that's already in the file or differs from the default, so the file stays short.
  const put = (path: string[], value: unknown, def: unknown) => {
    if (doc.hasIn(path) || !same(value, def)) doc.setIn(path, Array.isArray(value) ? doc.createNode(value, { flow: true }) : value);
  };

  if (!isMap(doc.get("projects"))) doc.set("projects", doc.createNode({}));
  const projects = doc.get("projects") as any;
  const keep = new Set(f.projects.map((p) => p.name));
  for (const item of [...projects.items]) {
    const name = String(item.key?.value ?? item.key);
    if (!keep.has(name)) projects.delete(item.key);
  }
  for (const p of f.projects) {
    doc.setIn(["projects", p.name, "repo"], p.repo);
    put(["projects", p.name, "baseBranch"], p.baseBranch, "main");
  }

  put(["pollIntervalSec"], f.pollIntervalSec, defaults.pollIntervalSec);
  put(["maxConcurrentAgents"], f.maxConcurrentAgents, defaults.maxConcurrentAgents);
  put(["maxLiveSessions"], f.maxLiveSessions, defaults.maxLiveSessions);
  put(["nudgeQuietSec"], f.nudgeQuietSec, defaults.nudgeQuietSec);
  put(["ciTimeoutMin"], f.ciTimeoutMin, defaults.ciTimeoutMin);
  put(["port"], f.port, defaults.port);
  put(["tmuxSession"], f.tmuxSession, defaults.tmuxSession);
  put(["worktreeRoot"], f.worktreeRoot, defaultWorktreeRoot());
  put(["claude", "permissionMode"], f.permissionMode, defaults.claude.permissionMode);
  put(["claude", "extraArgs"], f.extraArgs, defaults.claude.extraArgs);
  for (const k of Object.keys(f.linearStates) as (keyof LinearStateNames)[]) {
    put(["linearStates", k], f.linearStates[k], defaults.linearStates[k]);
  }

  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, String(doc), { mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o644 });
  renameSync(tmp, file);
}

export interface RepoCheck {
  exists: boolean;
  git: boolean;
  branch: boolean;
  deploy: boolean;
}

/** Quick health check of a project's repo folder, shown next to it in the form. */
export function checkRepo(repo: string, baseBranch: string): RepoCheck {
  const dir = expandHome(repo.trim());
  const exists = !!repo.trim() && existsSync(dir);
  const git = exists && existsSync(join(dir, ".git"));
  const base = baseBranch || "main";
  const git_ = (...args: string[]) => {
    try {
      return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return null;
    }
  };
  // Worktrees branch from the base, so that's where the deploy script has to be (and executable).
  const ref = git ? [`refs/remotes/origin/${base}`, `refs/heads/${base}`].find((r) => git_("rev-parse", "--verify", "--quiet", r) !== null) : undefined;
  let deploy = !!ref && /^100755 /.test(git_("ls-tree", ref, ".harness/deploy") ?? "");
  if (!deploy && !ref) {
    try {
      accessSync(join(dir, ".harness/deploy"), constants.X_OK);
      deploy = true;
    } catch {
      deploy = false;
    }
  }
  return { exists, git, branch: !!ref, deploy };
}

/** The Linear API key, as stored in <data folder>/.env. Replaces any existing line. */
export function writeLinearKey(home: string, apiKey: string): void {
  const key = apiKey.trim();
  if (!/^lin_api_[A-Za-z0-9]+$/.test(key)) throw new Error("That doesn't look like a Linear personal API key (it starts with lin_api_).");
  const file = join(home, ".env");
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => !/^\s*(export\s+)?LINEAR_API_KEY=/.test(l)) : [];
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  lines.push(`LINEAR_API_KEY=${key}`, "");
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, lines.join("\n"), { mode: 0o600 });
  renameSync(tmp, file);
}

/** "lin_api_…abcd" so the form can show which key is set without sending it to the browser. */
export function maskKey(key: string | undefined): string | null {
  return key ? `lin_api_…${key.slice(-4)}` : null;
}
