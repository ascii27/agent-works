// Settings editing for the web board. config.yaml stays the source of truth: we edit it in place
// (keeping the user's comments) and the daemon applies what it can without a restart.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, parseDocument, isMap } from "yaml";
import { CLAUDE_MD_PATHS, hasDeploySection, readClaudeMds } from "./deploy.ts";
import { deployVmName } from "./deployvm.ts";
import type { Host } from "./host.ts";
import { defaultRepoPath, deviceList, expandPath, githubSlug, normalizeConfig, HARNESS_HOME, type HarnessConfig, type LinearStateNames, type SlackConfig, type UserConfig } from "./config.ts";

/** What the settings form edits. Paths are kept as the user wrote them (e.g. with ~). */
export interface SettingsForm {
  /**
   * `github` is "owner/name"; `repo` is the clone's folder on the agents' machine, "" = the default for github;
   * `deployVm` is the exe.dev VM its deploys go to, "" = none; `devices` are the devices its app is installed on.
   */
  projects: { name: string; github: string; repo: string; baseBranch: string; deployVm: string; devices?: string[] }[];
  pollIntervalSec: number;
  maxConcurrentAgents: number;
  maxLiveSessions: number;
  ciTimeoutMin: number;
  permissionMode: string;
  extraArgs: string[];
  linearStates: LinearStateNames;
  port: number;
  worktreeRoot: string;
  /** Talking with Eva in Slack. Empty strings in the form mean "not set". */
  slack: { enabled: boolean; channel: string; eva: string; michael: string; settleSec: number; progressMin: number };
}

/** Settings the running daemon can't change; they take effect on the next `harness start`. */
export const RESTART_FIELDS = ["port", "worktreeRoot"] as const;

export const PERMISSION_MODES = ["auto", "default", "acceptEdits", "plan", "bypassPermissions"];

const NUMBERS: Record<string, [min: number, max: number]> = {
  pollIntervalSec: [5, 3600],
  maxConcurrentAgents: [1, 20],
  maxLiveSessions: [1, 50],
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
    projects: Object.entries(user.projects).map(([name, p]) => ({ name, github: p.github ?? "", repo: p.repo ?? "", baseBranch: p.baseBranch ?? "main", deployVm: p.deployVm ?? "", devices: deviceList(p.devices) })),
    pollIntervalSec: c.pollIntervalSec,
    maxConcurrentAgents: c.maxConcurrentAgents,
    maxLiveSessions: c.maxLiveSessions,
    ciTimeoutMin: c.ciTimeoutMin,
    permissionMode: c.claude.permissionMode,
    extraArgs: c.claude.extraArgs,
    linearStates: { ...c.linearStates },
    port: c.port,
    worktreeRoot: user.worktreeRoot ?? defaultWorktreeRoot(),
    slack: { enabled: c.slack.enabled, channel: c.slack.channel ?? "", eva: c.slack.eva ?? "", michael: c.slack.michael ?? "", settleSec: c.slack.settleSec, progressMin: c.slack.progressMin },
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
  form.worktreeRoot = String(f.worktreeRoot ?? "").trim();
  if (!form.worktreeRoot) throw new Error("Choose a folder for worktrees.");
  const states = f.linearStates ?? {};
  form.linearStates = { todo: "", inProgress: "", inReview: "", done: "" };
  for (const k of Object.keys(form.linearStates) as (keyof LinearStateNames)[]) {
    const v = String(states[k] ?? "").trim();
    if (!v) throw new Error(`Fill in the Linear state name for "${LABELS[k]}".`);
    form.linearStates[k] = v;
  }
  form.slack = validateSlack(f.slack);
  if (!Array.isArray(f.projects) || !f.projects.length) throw new Error("Add at least one project.");
  const seen = new Set<string>();
  form.projects = f.projects.map((p: any) => {
    const name = String(p?.name ?? "").trim();
    const repo = String(p?.repo ?? "").trim();
    const githubIn = String(p?.github ?? "").trim();
    const github = githubIn ? githubSlug(githubIn) : "";
    const baseBranch = String(p?.baseBranch ?? "").trim() || "main";
    const deployVm = deployVmName(String(p?.deployVm ?? ""));
    const devices = deviceList(p?.devices);
    if (!name) throw new Error("Every project needs its Linear project name.");
    if (seen.has(name)) throw new Error(`"${name}" is listed twice.`);
    seen.add(name);
    if (github === null) throw new Error(`The GitHub repo for "${name}" should look like owner/name.`);
    if (!github && !repo) throw new Error(`Fill in the GitHub repo (owner/name) for "${name}".`);
    if (deployVm === null) throw new Error(`The deploy VM for "${name}" should be an exe.dev VM name, like my-app (from my-app.exe.xyz).`);
    if (devices.some((d) => d.length > 80)) throw new Error(`Keep each device name for "${name}" under 80 characters.`);
    return { name, github, repo, baseBranch, deployVm, devices };
  });
  return { form, config: normalizeConfig(toUserConfig(form)) };
}

function validateSlack(s: any): SettingsForm["slack"] {
  const id = (v: unknown, re: RegExp, what: string) => {
    const x = String(v ?? "").trim().toUpperCase();
    if (x && !re.test(x)) throw new Error(what);
    return x;
  };
  const settle = Number(s?.settleSec ?? 60);
  if (!Number.isInteger(settle) || settle < 0 || settle > 3600) throw new Error("The Slack delay must be a whole number from 0 to 3600 seconds.");
  const progress = Number(s?.progressMin ?? 5);
  if (!Number.isInteger(progress) || progress < 0 || progress > 1440) throw new Error("The update interval must be a whole number of minutes from 0 (never) to 1440.");
  return {
    enabled: s?.enabled !== false,
    channel: id(s?.channel, /^[CG][A-Z0-9]{6,}$/, "The Slack channel id starts with C (or G) followed by letters and digits, e.g. C0B7ZEBTVK6. It's at the bottom of the channel's About tab."),
    eva: id(s?.eva, /^[UW][A-Z0-9]{6,}$/, "Eva's Slack user id starts with U, e.g. U0BNNMQS9CM. Open her profile → ⋮ → Copy member ID."),
    michael: id(s?.michael, /^[UW][A-Z0-9]{6,}$/, "Your Slack user id starts with U. Open your profile → ⋮ → Copy member ID."),
    settleSec: settle,
    progressMin: progress,
  };
}

const LABELS: Record<string, string> = {
  pollIntervalSec: "Check Linear every",
  maxConcurrentAgents: "Agents coding at once",
  maxLiveSessions: "Open sessions",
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
    ciTimeoutMin: f.ciTimeoutMin,
    worktreeRoot: f.worktreeRoot,
    claude: { permissionMode: f.permissionMode, extraArgs: f.extraArgs },
    linearStates: f.linearStates,
    slack: { enabled: f.slack.enabled, channel: f.slack.channel || null, eva: f.slack.eva || null, michael: f.slack.michael || null, settleSec: f.slack.settleSec, progressMin: f.slack.progressMin } as Partial<SlackConfig>,
    projects: Object.fromEntries(
      f.projects.map((p) => [p.name, { ...(p.github ? { github: p.github } : {}), ...(p.repo ? { repo: p.repo } : {}), baseBranch: p.baseBranch, ...(p.deployVm ? { deployVm: p.deployVm } : {}), ...(p.devices?.length ? { devices: p.devices } : {}) }]),
    ),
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
    for (const k of ["github", "repo"] as const) {
      if (p[k]) doc.setIn(["projects", p.name, k], p[k]);
      else if (doc.hasIn(["projects", p.name, k])) doc.deleteIn(["projects", p.name, k]);
    }
    put(["projects", p.name, "baseBranch"], p.baseBranch, "main");
    if (p.deployVm) doc.setIn(["projects", p.name, "deployVm"], p.deployVm);
    else if (doc.hasIn(["projects", p.name, "deployVm"])) doc.deleteIn(["projects", p.name, "deployVm"]);
    if (p.devices?.length) doc.setIn(["projects", p.name, "devices"], doc.createNode(p.devices, { flow: true }));
    else if (doc.hasIn(["projects", p.name, "devices"])) doc.deleteIn(["projects", p.name, "devices"]);
  }

  put(["pollIntervalSec"], f.pollIntervalSec, defaults.pollIntervalSec);
  put(["maxConcurrentAgents"], f.maxConcurrentAgents, defaults.maxConcurrentAgents);
  put(["maxLiveSessions"], f.maxLiveSessions, defaults.maxLiveSessions);
  put(["ciTimeoutMin"], f.ciTimeoutMin, defaults.ciTimeoutMin);
  put(["port"], f.port, defaults.port);
  put(["worktreeRoot"], f.worktreeRoot, defaultWorktreeRoot());
  put(["claude", "permissionMode"], f.permissionMode, defaults.claude.permissionMode);
  put(["claude", "extraArgs"], f.extraArgs, defaults.claude.extraArgs);
  for (const k of Object.keys(f.linearStates) as (keyof LinearStateNames)[]) {
    put(["linearStates", k], f.linearStates[k], defaults.linearStates[k]);
  }

  put(["slack", "enabled"], f.slack.enabled, defaults.slack.enabled);
  for (const k of ["channel", "eva", "michael"] as const) {
    if (f.slack[k]) doc.setIn(["slack", k], f.slack[k]);
    else if (doc.hasIn(["slack", k])) doc.deleteIn(["slack", k]);
  }
  put(["slack", "settleSec"], f.slack.settleSec, defaults.slack.settleSec);
  put(["slack", "progressMin"], f.slack.progressMin, defaults.slack.progressMin);

  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, String(doc), { mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o644 });
  renameSync(tmp, file);
}

export interface RepoCheck {
  /** The clone's folder as written in the config (with ~), "" if there's nothing to check yet. */
  folder: string;
  exists: boolean;
  git: boolean;
  branch: boolean;
  deploy: boolean;
}

/**
 * Quick health check of a project's repo folder, shown next to it in the form. The repo lives on the agents'
 * machine (`host`); with a dev VM, `~` means its home (`userHome`), as in the config.
 */
export async function checkRepo(host: Host, repo: string, baseBranch: string, userHome: string | null = null, github = ""): Promise<RepoCheck> {
  const slug = githubSlug(github);
  const path = repo.trim() || (slug ? defaultRepoPath(slug) : "");
  const dir = expandPath(path, userHome);
  const exists = !!path && (await host.exists(dir));
  const git = exists && (await host.exists(join(dir, ".git")));
  const base = baseBranch || "main";
  const git_ = async (...args: string[]) => {
    const r = await host.exec("git", ["-C", dir, ...args]);
    return r.code === 0 ? r.stdout : null;
  };
  // Worktrees branch from the base, so that's where the deploy instructions have to be.
  let ref: string | undefined;
  if (git) {
    for (const r of [`refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
      if ((await git_("rev-parse", "--verify", "--quiet", r)) !== null) {
        ref = r;
        break;
      }
    }
  }
  let deploy = false;
  if (ref) {
    for (const p of CLAUDE_MD_PATHS) if (hasDeploySection((await git_("show", `${ref}:${p}`)) ?? "")) deploy = true;
  } else if (exists) {
    deploy = (await readClaudeMds(host, dir)).some(hasDeploySection);
  }
  return { folder: path, exists, git, branch: !!ref, deploy };
}

/** Secrets in <data folder>/.env: what each looks like, so a paste into the wrong box is caught. */
export const SECRETS = {
  LINEAR_API_KEY: { re: /^lin_api_[A-Za-z0-9]+$/, prefix: "lin_api_", what: "a Linear personal API key (it starts with lin_api_)" },
  AGENT_WORKS_SLACK_BOT_TOKEN: { re: /^xoxb-[A-Za-z0-9-]+$/, prefix: "xoxb-", what: "a Slack bot token (it starts with xoxb-)" },
  AGENT_WORKS_SLACK_APP_TOKEN: { re: /^xapp-[A-Za-z0-9-]+$/, prefix: "xapp-", what: "a Slack app-level token (it starts with xapp-)" },
} as const;
export type SecretName = keyof typeof SECRETS;

/** Stores one secret in <data folder>/.env, replacing any existing line for it. */
export function writeSecret(home: string, name: SecretName, value: string): void {
  const v = value.trim();
  if (!SECRETS[name].re.test(v)) throw new Error(`That doesn't look like ${SECRETS[name].what}.`);
  mkdirSync(home, { recursive: true });
  const file = join(home, ".env");
  const line = new RegExp(`^\\s*(export\\s+)?${name}=`);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => !line.test(l)) : [];
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  lines.push(`${name}=${v}`, "");
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, lines.join("\n"), { mode: 0o600 });
  renameSync(tmp, file);
}

/** The Linear API key, as stored in <data folder>/.env. Replaces any existing line. */
export function writeLinearKey(home: string, apiKey: string): void {
  writeSecret(home, "LINEAR_API_KEY", apiKey);
}

/** "lin_api_…abcd" so the form can show which key is set without sending it to the browser. */
export function maskKey(key: string | undefined, prefix = "lin_api_"): string | null {
  return key ? `${prefix}…${key.slice(-4)}` : null;
}
