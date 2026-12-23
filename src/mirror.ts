import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KeyedMutex } from "./mutex.ts";

/** What a reviewer is sent: the commits as a git bundle, and what identifies the diff. */
export interface Prepared {
  sha: string;
  /** Merge base with the base branch. */
  base: string;
  patchId: string;
  bundle: Buffer;
}

/** git as raw bytes in and out: diffs and bundles aren't always UTF-8. */
function git(cwd: string, args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 });
    const out: Buffer[] = [], err: Buffer[] = [];
    p.stdout.on("data", (d: Buffer) => out.push(d));
    p.stderr.on("data", (d: Buffer) => err.push(d));
    p.stdin.on("error", () => {});
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git ${args[0]} failed: ${Buffer.concat(err).toString("utf8").trim() || code}`)));
    p.stdin.end(input);
  });
}

/** Bare clones on control, so the review VM needs no access to GitHub. */
export function makeMirror(dir: string) {
  const lock = new KeyedMutex();
  return {
    prepare: (slug: string, url: string, branch: string, sha: string, baseBranch: string): Promise<Prepared> =>
      lock.run(slug, async () => {
        const repo = join(dir, `${slug.replace("/", "__")}.git`);
        if (!existsSync(join(repo, "HEAD"))) {
          mkdirSync(repo, { recursive: true });
          await git(repo, ["init", "-q", "--bare"]);
        }
        // Beats any .gitattributes in the repo: `-diff` there must not hide a change from the patch id.
        mkdirSync(join(repo, "info"), { recursive: true });
        writeFileSync(join(repo, "info/attributes"), "* !diff\n");
        const text = async (...a: string[]) => (await git(repo, a)).toString("utf8").trim();
        await text("fetch", "-q", "--no-tags", url, `+refs/heads/${branch}:refs/heads/${branch}`, `+refs/heads/${baseBranch}:refs/heads/${baseBranch}`);
        await text("merge-base", "--is-ancestor", sha, `refs/heads/${branch}`).catch(() => {
          throw new Error(`${sha.slice(0, 7)} is no longer on ${branch}`);
        });
        const base = await text("merge-base", sha, `refs/heads/${baseBranch}`);
        const diff = await git(repo, ["diff", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", base, sha]);
        const patchId = (await git(repo, ["patch-id", "--verbatim"], diff)).toString("utf8").split(" ")[0]!.trim();
        await text("update-ref", "refs/review/base", base);
        await text("update-ref", "refs/review/head", sha);
        return { sha, base, patchId, bundle: await git(repo, ["bundle", "create", "-q", "-", "refs/review/base", "refs/review/head"]) };
      }),
  };
}
