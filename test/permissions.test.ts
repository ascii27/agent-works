import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentedCommands, easForbidden, sessionAllowRules, sessionPermissions, HARNESS_ALLOW, EAS_DENY } from "../src/permissions.ts";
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

test("eas: publishing and reading count, builds and signing never do, even in a Deploy section (ASC-200)", () => {
  const md = `## Deploy (mobile)

\`\`\`bash
cd mobile
npx expo export --platform ios
eas update --channel preview --environment preview --non-interactive --message "x"
eas update:republish --group
eas fingerprint:compare --build-id
eas build --profile preview --platform ios --non-interactive
npx eas-cli@28 build --profile preview
eas credentials --platform ios
eas update:delete
env EXPO_DEBUG=1 eas build --profile preview
eas
\`\`\`

When a new build is needed, Michael runs \`eas build --profile preview --platform ios\` to deploy it.
`;
  assert.deepEqual(documentedCommands(md), [
    "cd mobile",
    "npx expo export --platform ios",
    `eas update --channel preview --environment preview --non-interactive --message "x"`,
    "eas update:republish --group",
    "eas fingerprint:compare --build-id",
  ]);
  for (const c of ["eas build", "eas build --profile x", "npx eas-cli build", "npx --yes eas-cli@28.5.0 credentials", "eas submit -p ios", "eas device:create", "eas env:create", "eas", "env EAS_BUILD_PROFILE=x eas build --profile preview", "time eas credentials", "./node_modules/.bin/eas build"]) assert.ok(easForbidden(c), c);
  for (const c of ["eas update --auto", "eas build:list --json", "npx eas-cli update", "npx expo export", "easy thing", "pnpm dlx eas-cli fingerprint:generate"]) assert.ok(!easForbidden(c), c);
});

test("session permissions deny eas builds and signing; ticket sessions keep harness commands, the base redeploy doesn't", () => {
  const md = "## Deploy\n\nRun `npm run deploy`.\n";
  const ticket = sessionPermissions([md]);
  assert.deepEqual(ticket.allow, sessionAllowRules([md]));
  assert.deepEqual(ticket.deny, EAS_DENY);
  assert.ok(EAS_DENY.includes("Bash(eas build:*)") && EAS_DENY.includes("Bash(npx eas-cli credentials:*)"));
  assert.ok(EAS_DENY.includes("Bash(npx eas-cli@* build)") && EAS_DENY.includes("Bash(npx eas-cli@* build *)"), "pinned versions too");
  assert.ok(!EAS_DENY.some((r) => r.includes("build:list")));
  assert.ok(!EAS_DENY.some((r) => r.startsWith("Bash(eas update:*")), "publishing isn't denied");
  assert.deepEqual(sessionPermissions([md], { harness: false }).allow, ["Bash(npm run deploy:*)"]);
});
