import { localHost } from "./host.ts";
import type { Host } from "./host.ts";

/** Exit 255 is ssh failing to reach the host (git itself never exits 255): an error, not an answer. */
function reached<T extends { code: number; stderr: string }>(host: Host, r: T): T {
  if (r.code === 255) throw new Error(r.stderr.trim() || `${host.name} unreachable`);
  return r;
}

export function makeGit(host: Host) {
  const git = {
    run: (cwd: string, ...args: string[]) => host.run("git", args, { cwd }),
    exec: (cwd: string, ...args: string[]) => host.exec("git", args, { cwd }),

    async fetch(repo: string) {
      await host.run("git", ["fetch", "--prune", "origin"], { cwd: repo });
    },

    async branchExists(repo: string, branch: string) {
      return (await host.exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo })).code === 0;
    },

    async remoteBranchExists(repo: string, branch: string) {
      return (await host.exec("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], { cwd: repo })).code === 0;
    },

    /** Create (or reuse) a worktree for `branch` at `path`, based on origin/<base>. */
    async addWorktree(repo: string, path: string, branch: string, base: string) {
      if (await git.branchExists(repo, branch)) {
        await host.run("git", ["worktree", "add", path, branch], { cwd: repo });
      } else if (await git.remoteBranchExists(repo, branch)) {
        await host.run("git", ["worktree", "add", "-b", branch, path, `origin/${branch}`], { cwd: repo });
      } else {
        await host.run("git", ["worktree", "add", "--no-track", "-b", branch, path, `origin/${base}`], { cwd: repo });
      }
    },

    async removeWorktree(repo: string, path: string, branch: string) {
      await host.exec("git", ["worktree", "remove", "--force", path], { cwd: repo });
      await host.exec("git", ["worktree", "prune"], { cwd: repo });
      await host.exec("git", ["branch", "-D", branch], { cwd: repo });
    },

    head: (cwd: string) => host.run("git", ["rev-parse", "HEAD"], { cwd }),

    async isClean(cwd: string) {
      return (await host.run("git", ["status", "--porcelain"], { cwd })) === "";
    },

    async commitsAhead(cwd: string, base: string) {
      return Number(await host.run("git", ["rev-list", "--count", `origin/${base}..HEAD`], { cwd }));
    },

    /** Files changed on this branch vs base, plus uncommitted/untracked changes. */
    async touchedFiles(cwd: string, base: string): Promise<string[]> {
      const files = new Set<string>();
      const committed = reached(host, await host.exec("git", ["diff", "--name-only", `origin/${base}...HEAD`], { cwd }));
      const status = reached(host, await host.exec("git", ["status", "--porcelain"], { cwd }));
      committed.stdout.split("\n").filter(Boolean).forEach((f) => files.add(f));
      status.stdout
        .split("\n")
        .filter(Boolean)
        .forEach((l) => files.add(l.slice(3).split(" -> ").pop()!));
      return [...files].sort();
    },

    async pushBranch(cwd: string, branch: string) {
      await host.run("git", ["push", "--force-with-lease", "-u", "origin", `HEAD:refs/heads/${branch}`], { cwd });
    },

    async deleteRemoteBranch(repo: string, branch: string) {
      await host.exec("git", ["push", "origin", "--delete", branch], { cwd: repo });
    },

    /** Rebase onto origin/base. Returns false (and aborts) on conflict. */
    async rebase(cwd: string, base: string): Promise<{ ok: boolean; output: string }> {
      const r = reached(host, await host.exec("git", ["rebase", `origin/${base}`], { cwd }));
      if (r.code === 0) return { ok: true, output: r.stdout };
      await host.exec("git", ["rebase", "--abort"], { cwd });
      return { ok: false, output: (r.stdout + r.stderr).trim() };
    },
  };
  return git;
}

export type Git = ReturnType<typeof makeGit>;

export const git = makeGit(localHost);
