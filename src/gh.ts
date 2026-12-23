import { exec, run } from "./exec.ts";

export type ChecksResult = { status: "pass" } | { status: "pending" } | { status: "none" } | { status: "fail"; summary: string };

/** "owner/name" from a git remote URL (scp-style ssh, https, ssh://, git://); null for local paths and the like. */
export function parseSlug(remoteUrl: string): string | null {
  const u = remoteUrl.trim();
  const m =
    u.match(/^[\w.-]+@[\w.-]+:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/) ??
    u.match(/^(?:https?|ssh|git):\/\/[^/]+\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

export const gh = {
  /** Find an existing open PR for the branch, or create a draft one. */
  async ensureDraftPr(slug: string, branch: string, base: string, title: string, body: string) {
    const existing = await exec("gh", ["pr", "view", branch, "-R", slug, "--json", "number,url,state"]);
    if (existing.code === 0) {
      const pr = JSON.parse(existing.stdout);
      if (pr.state === "OPEN") return { number: pr.number as number, url: pr.url as string };
    }
    const url = await run(
      "gh",
      ["pr", "create", "-R", slug, "--draft", "--head", branch, "--base", base, "--title", title, "--body", body],
    );
    const view = JSON.parse(await run("gh", ["pr", "view", branch, "-R", slug, "--json", "number,url"]));
    return { number: view.number as number, url: (view.url as string) ?? url };
  },

  async markReady(slug: string, pr: number) {
    const r = await exec("gh", ["pr", "ready", String(pr), "-R", slug]);
    if (r.code !== 0 && !/already|not a draft/i.test(r.stderr)) throw new Error(r.stderr.trim());
  },

  async checks(slug: string, pr: number): Promise<ChecksResult> {
    const r = await exec("gh", ["pr", "checks", String(pr), "-R", slug, "--json", "name,bucket,link"]);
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

  async failedLogTail(slug: string, branch: string): Promise<string> {
    const list = await exec("gh", ["run", "list", "-R", slug, "--branch", branch, "--limit", "1", "--json", "databaseId"]);
    const id = JSON.parse(list.stdout || "[]")[0]?.databaseId;
    if (!id) return "";
    const log = await exec("gh", ["run", "view", String(id), "-R", slug, "--log-failed"], { timeoutMs: 30_000 });
    return log.stdout.split("\n").slice(-60).join("\n");
  },

  /** Squash-merge, only if the PR's head is still `headSha`: what was checked is what merges. */
  async squashMerge(slug: string, pr: number, headSha: string) {
    await run("gh", ["pr", "merge", String(pr), "-R", slug, "--squash", "--match-head-commit", headSha]);
    const view = JSON.parse(await run("gh", ["pr", "view", String(pr), "-R", slug, "--json", "mergeCommit"]));
    return (view.mergeCommit?.oid as string | undefined) ?? "";
  },

};
