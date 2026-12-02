import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

/** Whether the checkout at `dir` has deploy instructions in its CLAUDE.md. */
export function hasDeployInstructions(dir: string): boolean {
  return CLAUDE_MD_PATHS.some((p) => {
    const f = join(dir, p);
    try {
      return existsSync(f) && hasDeploySection(readFileSync(f, "utf8"));
    } catch {
      return false;
    }
  });
}

/** What the agent is told when its branch gets the repo's deploy slot. */
export function deployInstructions(branch: string, head: string): string {
  return `You now hold this repo's deploy slot. Deploy branch \`${branch}\` (HEAD ${head.slice(0, 7)}, already pushed) by following the deploy instructions in this repo's CLAUDE.md. Deploy only this branch; don't merge or push anything else.
- When it's live, run \`harness deployed <url>\` with the URL where the user should try it.
- If it fails because of the code, fix it, commit, and deploy again. If you can't get it deployed, run \`harness deploy-failed "<short reason>"\` and tell the user what went wrong.`;
}

/** Prompt for the headless `claude -p` that puts the base branch back after a merge. */
export function baseDeployPrompt(base: string): string {
  return `You are running headless inside Agent Works, on a detached checkout of origin/${base} that was just updated by a merge. Deploy the \`${base}\` branch by following the deploy instructions in this repo's CLAUDE.md, so the deployed app matches ${base} again. Don't edit files, commit, or push. Finish with one line: \`DEPLOYED <url>\` on success, or \`DEPLOY FAILED: <reason>\`.`;
}
