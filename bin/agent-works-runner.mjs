#!/usr/bin/env node
// The runner (ASC-122): Agent SDK sessions behind an HTTP API on 127.0.0.1, for the dev VM.
import { register } from "tsx/esm/api";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
register();
const { HARNESS_HOME } = await import("../src/config.ts");
const { SessionRunner } = await import("../src/sessions.ts");
const { runnerServer } = await import("../src/runner-http.ts");

const home = HARNESS_HOME ?? join(homedir(), ".agent-works");
const tokenPath = join(home, "runner-token");
if (!existsSync(tokenPath)) {
  console.error(`agent-works-runner: ${tokenPath} is missing. Create it with a long random token (chmod 600).`);
  process.exit(1);
}
if ((statSync(tokenPath).mode & 0o077) !== 0) {
  console.error(`agent-works-runner: ${tokenPath} must be mode 0600 (chmod 600 ${tokenPath}).`);
  process.exit(1);
}
const token = readFileSync(tokenPath, "utf8").trim();
if (!token) {
  console.error(`agent-works-runner: ${tokenPath} is empty.`);
  process.exit(1);
}
const runner = new SessionRunner({ logFile: join(home, "runner", "events.jsonl"), tokenFile: join(home, "claude-oauth-token") });
const port = Number(process.env.AW_RUNNER_PORT ?? 7880);
runnerServer(runner, token).listen(port, "127.0.0.1", () => console.log(`agent-works-runner listening on 127.0.0.1:${port}`));
