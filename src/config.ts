import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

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

export interface HarnessConfig {
  port: number;
  pollIntervalSec: number;
  maxConcurrentAgents: number;
  maxLiveSessions: number;
  /** Seconds a pane must be quiet before the harness types a nudge into it. */
  nudgeQuietSec: number;
  worktreeRoot: string;
  tmuxSession: string;
  claude: { permissionMode: string; extraArgs: string[] };
  linearStates: LinearStateNames;
  ciTimeoutMin: number;
  slack: SlackConfig;
  projects: ProjectConfig[];
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
/** Shape of config.yaml: `projects` maps Linear project name → { repo, baseBranch? }. */
export type UserConfig = DeepPartial<Omit<HarnessConfig, "projects">> & {
  projects: Record<string, { repo: string; baseBranch?: string }>;
};

export function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

export function normalizeConfig(user: UserConfig): HarnessConfig {
  const entries = Object.entries(user?.projects ?? {});
  if (!entries.length) throw new Error("harness config: `projects` must map at least one Linear project name to a repo");
  for (const [name, p] of entries) {
    if (!p?.repo) throw new Error(`harness config: project "${name}" needs a \`repo:\` path`);
  }
  return {
    port: user.port ?? 7878,
    pollIntervalSec: user.pollIntervalSec ?? 30,
    maxConcurrentAgents: user.maxConcurrentAgents ?? 3,
    maxLiveSessions: user.maxLiveSessions ?? 8,
    nudgeQuietSec: user.nudgeQuietSec ?? 15,
    worktreeRoot: resolve(expandHome(user.worktreeRoot ?? join(HARNESS_HOME, "worktrees"))),
    tmuxSession: user.tmuxSession ?? "harness",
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
      progressMin: user.slack?.progressMin ?? 30,
    },
    projects: entries.map(([linearProject, p]) => ({
      linearProject,
      repo: resolve(expandHome(p.repo)),
      baseBranch: p.baseBranch ?? "main",
    })),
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
