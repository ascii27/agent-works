import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// deploy/vm/eas.sh as dev-setup.sh installs it, with a fake eas-cli that prints what it was given (ASC-200).
function install() {
  const dir = mkdtempSync(join(tmpdir(), "eas-wrapper-"));
  const fake = join(dir, "eas-cli");
  writeFileSync(fake, `#!/usr/bin/env bash\necho "token=\${EXPO_TOKEN:-none} args=$*"\n`);
  chmodSync(fake, 0o755);
  const token = join(dir, "expo-token");
  const wrapper = join(dir, "eas");
  writeFileSync(wrapper, readFileSync("deploy/vm/eas.sh", "utf8").replaceAll("@EAS@", fake).replaceAll("@TOKEN@", token));
  chmodSync(wrapper, 0o755);
  const run = (env: Record<string, string> = {}) => {
    const { EXPO_TOKEN: _drop, HARNESS_MODE: _mode, HARNESS_TICKET: _ticket, ...base } = process.env;
    const r = spawnSync(wrapper, ["update", "--channel", "preview"], { env: { ...base, ...env }, encoding: "utf8" });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  return { token, run };
}

test("the eas wrapper sets EXPO_TOKEN from the token file only for harness work, and passes the arguments through", () => {
  const { token, run } = install();
  writeFileSync(token, "robot-token-123\n", { mode: 0o600 });
  // The base redeploy, and a ticket session (its deploy stage publishes the branch for Michael to try).
  const harnessWork: Record<string, string>[] = [{ HARNESS_MODE: "main" }, { HARNESS_TICKET: "SAR-1" }];
  for (const env of harnessWork) {
    assert.deepEqual(run(env), { code: 0, out: "token=robot-token-123 args=update --channel preview", err: "" }, JSON.stringify(env));
  }
  // Any other shell on dev (Michael's, a cron job) gets no token.
  const sessions: Record<string, string>[] = [{}, { HARNESS_MODE: "branch" }];
  for (const env of sessions) {
    const r = run(env);
    assert.equal(r.out, "token=none args=update --channel preview", JSON.stringify(env));
    assert.match(r.err, /no Expo token outside/);
  }
  // A token already in the environment wins.
  assert.equal(run({ EXPO_TOKEN: "by-hand" }).out, "token=by-hand args=update --channel preview");
});

test("the eas wrapper refuses a token file others can read, and runs without a token when there is no file", () => {
  const { token, run } = install();
  let r = run({ HARNESS_MODE: "main" });
  assert.equal(r.code, 0);
  assert.equal(r.out, "token=none args=update --channel preview");
  assert.match(r.err, /no Expo token/);
  writeFileSync(token, "robot-token-123\n");
  chmodSync(token, 0o644);
  r = run({ HARNESS_MODE: "main" });
  assert.equal(r.code, 1);
  assert.equal(r.out, "");
  assert.match(r.err, /mode 0600/);
});
