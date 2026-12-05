import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentedCommands, sessionAllowRules, HARNESS_ALLOW } from "../src/permissions.ts";
import { readClaudeMds } from "../src/deploy.ts";
import { localHost } from "../src/host.ts";

test("deploy commands come from a Deploy section's code block, without comments", () => {
  const md = `# App

## exe.dev — deploy and live testing

The app runs on the VM.

\`\`\`bash
bash scripts/deploy.sh    # pushes the current branch, then on the VM:
                          # checkout + reset --hard, npm ci
\`\`\`

## Other

\`\`\`bash
docker system prune -a
\`\`\`
`;
  assert.deepEqual(documentedCommands(md), ["bash scripts/deploy.sh"]);
});

test("inline deploy commands count; warnings and placeholders don't widen them", () => {
  const md = `## Deploy target

Runs at **https://app.exe.xyz** (private; never \`share set-public\`). Deploy = rsync the tree to \`~/app\` on the VM, then \`docker compose up -d --build\`, then \`ssh exe.dev share port app 8000\`. Report with \`harness deployed <url>\`.
`;
  assert.deepEqual(documentedCommands(md), ["docker compose up -d --build", "ssh exe.dev share port app 8000", "harness deployed"]);
});

test("a warning in bold or italics is still a warning", () => {
  const md = `## Deploy

Do **not** run \`ssh exe.dev share port app 8001\` to expose the second app. _Never_ run \`npm run nuke\`. Then run \`./scripts/deploy.sh\`.
`;
  assert.deepEqual(documentedCommands(md), ["./scripts/deploy.sh"]);
});

test("a deploy mentioned in a paragraph elsewhere counts; checks count anywhere; other commands don't", () => {
  const md = `# Repo

The wallboard has its own tests (\`node:test\`) and deploy (\`npm run deploy\` from inside it).

- Run \`npm test\` and \`npm run typecheck\` before committing.
- Reset with \`git clean -fdx\` if needed.
- Preview builds: \`eas build --profile preview\`.
- Edit \`config.yaml\` by hand.
`;
  assert.deepEqual(documentedCommands(md), ["npm run deploy", "npm test", "npm run typecheck"]);
});

test("destructive or compound commands are never pre-approved, even in a deploy section", () => {
  const md = "## Deploy\n\n```sh\nrm -rf dist\ngit push --force origin main\nnpm run build && npm run deploy\nsudo systemctl restart app\n./deploy.sh [branch]\ndeploy.sh\n```\n";
  assert.deepEqual(documentedCommands(md), ["./deploy.sh"]);
});

test("session rules: harness's own commands (never ship) plus the repo's documented ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "perm-"));
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, "CLAUDE.md"), "# X\n\nRun `npm test` before committing.\n");
  writeFileSync(join(dir, ".claude", "CLAUDE.md"), "## Deploy\n\nRun `npm run deploy`.\n");
  const rules = sessionAllowRules(await readClaudeMds(localHost, dir));
  assert.deepEqual(rules, [...HARNESS_ALLOW, "Bash(npm test:*)", "Bash(npm run deploy:*)"]);
  assert.ok(!rules.some((r) => /harness (ship|deploy:)/.test(r)), "shipping and taking the deploy slot need Michael");
  assert.deepEqual(await readClaudeMds(localHost, join(dir, "missing")), []);
  assert.deepEqual(sessionAllowRules([]), HARNESS_ALLOW);
  assert.ok(HARNESS_ALLOW.includes("Bash(harness no-deploy:*)"));
});
