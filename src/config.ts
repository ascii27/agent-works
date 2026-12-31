import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { deployVmName } from "./deployvm.ts";

/** Data folder. ~/.agent-works, or the pre-rename ~/.local-harness if that's the only one that exists. */
export const HARNESS_HOME =
  process.env.HARNESS_HOME ??
  (!existsSync(join(homedir(), ".agent-works")) && existsSync(join(homedir(), ".local-harness"))
    ? join(homedir(), ".local-harness")
    : join(homedir(), ".agent-works"));

export interface ProjectConfig {
  /** Linear project name (the key under `projects:` in config.yaml). */
  linearProject: string;
  repo: string;
  baseBranch: string;
  /** "owner/name" on GitHub; overrides detecting it from the repo's origin. */
  github?: string;
  /** exe.dev VM the repo's CLAUDE.md deploys to; with a dev VM, agents reach it with its own key (src/deployvm.ts). */
  deployVm?: string;
  /**
   * The devices this project's app is installed on, as Michael names them ("Eva's desk iPhone"). An over-the-air
   * update reaches them at once, so with any listed, agents publish only from the post-merge deploy (ASC-200).
   */
  devices?: string[];
}

/** A device list from config.yaml or the form: a list or one comma/line-separated string; blanks and repeats dropped. */
export function deviceList(v: unknown): string[] {
  const items = Array.isArray(v) ? v.map((x) => String(x ?? "")) : typeof v === "string" ? v.split(/[,\n]/) : [];
  return [...new Set(items.map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean))];
}

export interface LinearStateNames {
  todo: string;
  inProgress: string;
  inReview: string;
  done: string;
}

/**
 * Talking with Eva over Slack (ASC-95). Agent Works is its own Slack app: AGENT_WORKS_SLACK_BOT_TOKEN
 * (xoxb-, to post) and AGENT_WORKS_SLACK_APP_TOKEN (xapp-, Socket Mode, to hear replies) live in
 * the environment or .env.
 */
export interface SlackConfig {
  enabled: boolean;
  /** Channel id of #agent-works, where each ticket gets a thread. Null = off. */
  channel: string | null;
  /** Eva's (hermes') Slack user id: mentioned to wake her, and her directives are accepted. */
  eva: string | null;
  /** Michael's Slack user id: his directives are accepted. */
  michael: string | null;
  /** Events wait this long and go out as one message per ticket. */
  settleSec: number;
  /** A busy agent with nothing posted for this many minutes gets a heartbeat post to Eva; 0 = never. */
  progressMin: number;
}

/** The review VM (ASC-114): two reviewers check every push, and a ticket ships only after both pass. */
export interface ReviewConfig {
  host: string;
  /** Folder of the trigger keys, aw-review-sec and aw-review-qual. */
  keyDir: string;
  models: { sec: string; qual: string };
  timeoutMin: number;
  /** Reviewer runs at once, over all tickets. */
  maxConcurrent: number;
}

export interface HarnessConfig {
  port: number;
  pollIntervalSec: number;
  maxConcurrentAgents: number;
  maxLiveSessions: number;
  worktreeRoot: string;
  claude: { permissionMode: string; extraArgs: string[] };
  linearStates: LinearStateNames;
  ciTimeoutMin: number;
  slack: SlackConfig;
  /** Remote dev VM the agents run on; null = agents run locally. */
  dev: { ssh: string; userHome: string; node: string; runnerPort: number } | null;
  /** Port of the agent-facing listener (agent commands). Default port + 1. */
  agentPort: number;
  /** Extra Host the board accepts (e.g. "aw-control.exe.xyz"); null = loopback only. */
  publicHost: string | null;
  /** Null = no reviewers and no gate. */
  review: ReviewConfig | null;
  projects: ProjectConfig[];
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
/** Shape of config.yaml: `projects` maps Linear project name → { github and/or repo, baseBranch? }. */
export type UserConfig = DeepPartial<Omit<HarnessConfig, "projects" | "dev" | "publicHost" | "review">> & {
  dev?: { ssh?: string; userHome?: string; node?: string; runnerPort?: number } | null;
  publicHost?: string | null;
  review?: DeepPartial<ReviewConfig> | null;
  projects: Record<string, { repo?: string; baseBranch?: string; github?: string; deployVm?: string; devices?: string[] | string }>;
};

/** "owner/name" from "owner/name", a GitHub URL or a git remote; null if it isn't one. */
export function githubSlug(s: string): string | null {
  const u = s.trim().replace(/^github\.com[/:]/, "");
  if (/^[\w.-]+\/[\w.-]+$/.test(u)) return u.replace(/\.git$/, "");
  const m =
    u.match(/^[\w.-]+@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/) ??
    u.match(/^(?:https?|ssh|git):\/\/(?:[\w.-]+@)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Where a project's clone goes when config.yaml names only its GitHub repo, as written in the config (with ~). */
export function defaultRepoPath(slug: string): string {
  return `~/.agent-works/repos/${slug.split("/")[1]}`;
}

export function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

/** `~` against the dev VM's home (POSIX, no local resolve) or, locally, against this machine's. */
export function expandPath(p: string, userHome: string | null): string {
  if (userHome === null) return resolve(expandHome(p));
  return p === "~" ? userHome : p.startsWith("~/") ? `${userHome.replace(/\/$/, "")}/${p.slice(2)}` : p;
}

export function normalizeConfig(user: UserConfig): HarnessConfig {
  const entries = Object.entries(user?.projects ?? {});
  if (!entries.length) throw new Error("harness config: `projects` must map at least one Linear project name to a repo");
  for (const [name, p] of entries) {
    if (!p?.repo && !p?.github) throw new Error(`harness config: project "${name}" needs a \`github:\` repo (owner/name) or a \`repo:\` path`);
    if (p.github && !githubSlug(p.github)) throw new Error(`harness config: project "${name}": github should look like owner/name`);
    if (p.deployVm && !deployVmName(String(p.deployVm))) throw new Error(`harness config: project "${name}": deployVm should be an exe.dev VM name like my-app`);
    if (p.devices !== undefined && p.devices !== null && !Array.isArray(p.devices) && typeof p.devices !== "string") throw new Error(`harness config: project "${name}": devices should be a list of device names`);
    if (deviceList(p.devices).some((d) => d.length > 80)) throw new Error(`harness config: project "${name}": keep each device name under 80 characters`);
  }
  let dev: HarnessConfig["dev"] = null;
  if (user.dev) {
    const ssh = user.dev.ssh?.trim();
    const userHome = user.dev.userHome?.trim();
    if (!ssh || !userHome) throw new Error("harness config: dev needs ssh and userHome");
    const runnerPort = user.dev.runnerPort ?? 7880;
    if (!Number.isInteger(runnerPort) || runnerPort < 1 || runnerPort > 65535) {
      throw new Error("harness config: dev.runnerPort must be an integer port (1-65535)");
    }
    dev = { ssh, userHome, node: user.dev.node?.trim() || "node", runnerPort };
  }
  let review: ReviewConfig | null = null;
  if (user.review) {
    const host = user.review.host?.trim();
    if (!host) throw new Error("harness config: review needs host");
    review = {
      host,
      keyDir: expandHome(user.review.keyDir ?? "~/.ssh"),
      models: { sec: user.review.models?.sec ?? "gpt-6.2-sol", qual: user.review.models?.qual ?? "gpt-6-luna" },
      timeoutMin: user.review.timeoutMin ?? 10,
      maxConcurrent: user.review.maxConcurrent ?? 2,
    };
  }
  const home = dev ? dev.userHome : null;
  const port = user.port ?? 7878;
  return {
    port,
    agentPort: user.agentPort ?? port + 1,
    publicHost: user.publicHost?.trim() || null,
    dev,
    review,
    pollIntervalSec: user.pollIntervalSec ?? 30,
    maxConcurrentAgents: user.maxConcurrentAgents ?? 3,
    maxLiveSessions: user.maxLiveSessions ?? 8,
    worktreeRoot: user.worktreeRoot
      ? expandPath(user.worktreeRoot, home)
      : dev
        ? `${dev.userHome.replace(/\/$/, "")}/.agent-works/worktrees`
        : resolve(join(HARNESS_HOME, "worktrees")),
    claude: {
      permissionMode: user.claude?.permissionMode ?? "auto",
      extraArgs: (user.claude?.extraArgs as string[] | undefined) ?? [],
    },
    linearStates: {
      todo: user.linearStates?.todo ?? "Todo",
      inProgress: user.linearStates?.inProgress ?? "In Progress",
      inReview: user.linearStates?.inReview ?? "In Review",
      done: user.linearStates?.done ?? "Done",
    },
    ciTimeoutMin: user.ciTimeoutMin ?? 60,
    slack: {
      enabled: user.slack?.enabled ?? true,
      channel: user.slack?.channel?.trim() || null,
      eva: user.slack?.eva?.trim() || null,
      michael: user.slack?.michael?.trim() || null,
      settleSec: user.slack?.settleSec ?? 60,
      progressMin: user.slack?.progressMin ?? 5,
    },
    projects: entries.map(([linearProject, p]) => {
      const github = p.github ? githubSlug(p.github)! : undefined;
      const deployVm = p.deployVm ? deployVmName(String(p.deployVm))! : undefined;
      const devices = deviceList(p.devices);
      return {
        linearProject,
        repo: expandPath(p.repo || defaultRepoPath(github!), home),
        baseBranch: p.baseBranch ?? "main",
        github,
        ...(deployVm ? { deployVm } : {}),
        ...(devices.length ? { devices } : {}),
      };
    }),
  };
}

export function configPath(): string {
  const candidates = [
    process.env.HARNESS_CONFIG,
    join(HARNESS_HOME, "config.yaml"),
    join(HARNESS_HOME, "config.yml"),
  ].filter(Boolean) as string[];
  const found = candidates.find((c) => existsSync(c));
  if (!found) {
    throw new Error(
      `No harness config found. Copy config.example.yaml to ${join(HARNESS_HOME, "config.yaml")} (or set HARNESS_CONFIG).`,
    );
  }
  return found;
}

export async function loadConfig(): Promise<HarnessConfig> {
  const file = configPath();
  try {
    return normalizeConfig(parseYaml(readFileSync(file, "utf8")) as UserConfig);
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
}

export function projectFor(config: HarnessConfig, linearProject: string): ProjectConfig | undefined {
  return config.projects.find((p) => p.linearProject === linearProject);
}
