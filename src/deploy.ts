import { join } from "node:path";
import type { Host } from "./host.ts";

/**
 * Deploys are defined by each repo, in prose, for Claude: a repo opts in by giving its CLAUDE.md a
 * heading that starts with "Deploy" ("## Deploy", "## Deployment", "### Deploying to exe.dev", ...).
 * The ticket's agent follows those instructions when the harness hands it the repo's deploy slot.
 */
export const CLAUDE_MD_PATHS = ["CLAUDE.md", join(".claude", "CLAUDE.md")];

const DEPLOY_HEADING = /^#{1,6}[ \t]+deploy/im;

export function hasDeploySection(markdown: string): boolean {
  return DEPLOY_HEADING.test(markdown);
}

/** The contents of the checkout's CLAUDE.md files (CLAUDE_MD_PATHS) that exist, read on the host that holds it. */
export async function readClaudeMds(host: Host, dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const p of CLAUDE_MD_PATHS) {
    const md = await host.readFile(join(dir, p));
    if (md !== null) out.push(md);
  }
  return out;
}

/**
 * What the agent is told when its branch gets the repo's deploy slot. The deploy is the agent's job, not the
 * user's (ASC-107): it decides, runs it, confirms it landed and reports, and never offers to deploy or moves on
 * to review without one of the three reports.
 */
export function deployInstructions(branch: string, head: string): string {
  return `You now hold this repo's deploy slot. Deploy stage for branch \`${branch}\` (HEAD ${head.slice(0, 7)}, already pushed):
1. Read the deploy section(s) of this repo's CLAUDE.md and decide whether this change needs a deploy (they may say which paths do).
2. If it does, run the deploy yourself now, every step: the checks before it, the deploy itself, and the steps that confirm it landed. Deploy only this branch; don't merge or push anything else. Merging does not deploy, so don't leave it for later.
3. Report, then stop. Exactly one of:
   - \`harness deployed <url> "<result>"\`: it's live and confirmed. <result> is one or two lines on what the checks and the confirmation showed (it goes in the review post).
   - \`harness no-deploy "<why>"\`: per CLAUDE.md this change needs no deploy (say which rule).
   - \`harness deploy-failed "<why>"\`: you couldn't deploy or confirm it (blocked, missing access, failing check). If the code is at fault, fix it, commit, and deploy again first.
Don't offer to deploy, ask whether to deploy, or tell the user it's ready to review before one of those commands succeeds. Deploying is your job here, not the user's.`;
}

/** Prompt for the headless `claude -p` that puts the base branch back after a merge. */
export function baseDeployPrompt(base: string): string {
  return `You are running headless inside Agent Works, on a detached checkout of origin/${base} that was just updated by a merge. Deploy the \`${base}\` branch by following the deploy instructions in this repo's CLAUDE.md, so the deployed app matches ${base} again. Don't edit files, commit, or push. Finish with one line: \`DEPLOYED <url>\` on success, or \`DEPLOY FAILED: <reason>\`.`;
}
