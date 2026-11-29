import { exec, run } from "./exec.ts";

export type ChecksResult = { status: "pass" } | { status: "pending" } | { status: "none" } | { status: "fail"; summary: string };

export const gh = {
  /** Find an existing open PR for the branch, or create a draft one. */
  async ensureDraftPr(cwd: string, branch: string, base: string, title: string, body: string) {
    const existing = await exec("gh", ["pr", "view", branch, "--json", "number,url,state"], { cwd });
    if (existing.code === 0) {
      const pr = JSON.parse(existing.stdout);
      if (pr.state === "OPEN") return { number: pr.number as number, url: pr.url as string };
    }
    const url = await run(
      "gh",
      ["pr", "create", "--draft", "--head", branch, "--base", base, "--title", title, "--body", body],
      { cwd },
    );
    const view = JSON.parse(await run("gh", ["pr", "view", branch, "--json", "number,url"], { cwd }));
    return { number: view.number as number, url: (view.url as string) ?? url };
  },

  async markReady(cwd: string, pr: number) {
    const r = await exec("gh", ["pr", "ready", String(pr)], { cwd });
    if (r.code !== 0 && !/already|not a draft/i.test(r.stderr)) throw new Error(r.stderr.trim());
  },

  async checks(cwd: string, pr: number): Promise<ChecksResult> {
    const r = await exec("gh", ["pr", "checks", String(pr), "--json", "name,bucket,link"], { cwd });
    if (/no checks reported/i.test(r.stderr + r.stdout)) return { status: "none" };
    let rows: { name: string; bucket: string; link: string }[];
    try {
      rows = JSON.parse(r.stdout || "[]");
    } catch {
      throw new Error(`gh pr checks failed: ${r.stderr.trim()}`);
    }
    if (!rows.length) return { status: "none" };
    const failed = rows.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
    if (failed.length) return { status: "fail", summary: failed.map((c) => `- ${c.name}: ${c.link}`).join("\n") };
    if (rows.some((c) => c.bucket === "pending")) return { status: "pending" };
    return { status: "pass" };
  },

  async failedLogTail(cwd: string, branch: string): Promise<string> {
    const list = await exec("gh", ["run", "list", "--branch", branch, "--limit", "1", "--json", "databaseId"], { cwd });
    const id = JSON.parse(list.stdout || "[]")[0]?.databaseId;
    if (!id) return "";
    const log = await exec("gh", ["run", "view", String(id), "--log-failed"], { cwd, timeoutMs: 30_000 });
    return log.stdout.split("\n").slice(-60).join("\n");
  },

  /** Squash-merge. Run from the main repo dir so gh never touches the worktree checkout. */
  async squashMerge(repo: string, pr: number) {
    await run("gh", ["pr", "merge", String(pr), "--squash"], { cwd: repo });
    const view = JSON.parse(await run("gh", ["pr", "view", String(pr), "--json", "mergeCommit"], { cwd: repo }));
    return (view.mergeCommit?.oid as string | undefined) ?? "";
  },

  async deleteRemoteBranch(repo: string, branch: string) {
    await exec("git", ["push", "origin", "--delete", branch], { cwd: repo });
  },
};
