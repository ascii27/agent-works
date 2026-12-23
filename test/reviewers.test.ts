import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sshReviewers, type ReviewRequest } from "../src/reviewers.ts";

const bundle = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256));
const req: ReviewRequest = { reviewer: "sec", model: "m", ticket: { id: "T-1", title: "é", description: "d" }, ci: "none", prepared: { sha: "s", base: "b", patchId: "p", bundle } };
const cfg = { host: "rev.example", keyDir: "/keys", models: { sec: "m", qual: "q" }, timeoutMin: 1, maxConcurrent: 2 };
const RESULT = { type: "result", issues: [{ severity: "high", file: "a", line: 1, title: "t", detail: "d" }], dropped: 1, promptVersion: "v", tools: { g: "1" }, notes: ["n"] };

/** Runs `sh` in place of ssh; `$IN` is where it can keep stdin. */
function fake(sh: string, over: Partial<typeof cfg> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aw-ssh-")); const calls: { cmd: string; args: string[] }[] = [];
  const spawnFn = ((cmd: string, args: string[], opts: object) => { calls.push({ cmd, args }); return spawn("sh", ["-c", sh], { ...opts, env: { ...process.env, IN: join(dir, "in") } }); }) as unknown as typeof spawn;
  const steps: string[] = [];
  return { r: sshReviewers({ ...cfg, ...over }, spawnFn), dir, calls, steps, go(signal = new AbortController().signal) { return this.r.run(req, (s) => steps.push(s), signal); } };
}
const say = (...o: unknown[]) => o.map((x) => `printf '%s\\n' '${JSON.stringify(x)}'`).join("; ");
const drain = "cat > /dev/null; ";

describe("ssh reviewers", { concurrency: 4 }, () => {
  test("the header and bundle arrive byte for byte, over the reviewer's own key", async () => {
    const f = fake(`cat > "$IN"; ${say(RESULT)}`);
    const o = await f.go();
    assert.deepEqual(o, { ok: true, issues: RESULT.issues, dropped: 1, promptVersion: "v", tools: { g: "1" }, notes: ["n"] });
    const got = readFileSync(join(f.dir, "in")); const nl = got.indexOf(10);
    assert.deepEqual(JSON.parse(got.subarray(0, nl).toString()), { v: 1, reviewer: "sec", model: "m", sha: "s", base: "b", ticket: req.ticket, ci: "none" });
    const h = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    assert.equal(h(got.subarray(nl + 1)), h(bundle));
    assert.equal(f.calls[0].cmd, "ssh");
    const a = f.calls[0].args.join(" ");
    assert.match(a, /BatchMode=yes/); assert.match(a, /IdentitiesOnly=yes/); assert.match(a, /-i \/keys\/aw-review-sec sec@rev\.example$/);
  });

  test("steps stream in order before the result", async () => {
    const f = fake(`${drain}${say({ type: "step", text: "one" }, { type: "step", text: "two" }, RESULT)}`);
    assert.equal((await f.go()).ok, true); assert.deepEqual(f.steps, ["one", "two"]);
  });

  const bad: [string, string, RegExp][] = [
    ["ssh can't connect", "echo 'no route to host' >&2; exit 255", /unreachable.*no route/],
    ["no result line", `${drain}${say({ type: "step", text: "x" })}`, /without a result/],
    ["failure after a result", `${drain}${say(RESULT)}; exit 1`, /exit 1/],
    ["the script's own error", `${drain}${say({ type: "error", message: "change too large" })}; exit 1`, /change too large/],
    ["an unknown severity", `${drain}${say({ ...RESULT, issues: [{ ...RESULT.issues[0], severity: "critical" }] })}`, /malformed/],
    ["a missing field", `${drain}${say({ ...RESULT, notes: undefined })}`, /malformed/],
    ["output that isn't JSON", `${drain}echo hello; ${say(RESULT)}`, /malformed/],
    ["two results", `${drain}${say(RESULT, RESULT)}`, /malformed/],
    ["endless output", `${drain}yes '{"type":"step","text":"${"x".repeat(1000)}"}'`, /too much output/],
  ];
  for (const [name, sh, re] of bad) {
    test(`not a verdict: ${name}`, async () => {
      const o = await fake(sh).go();
      assert.equal(o.ok, false); assert.match((o as { error: string }).error, re);
    });
  }

  test("a run that never ends is killed at the timeout, and on abort", async () => {
    const late = await fake("exec sleep 30", { timeoutMin: 0.005 }).go();
    assert.match((late as { error: string }).error, /timed out/);
    const c = new AbortController(); setTimeout(() => c.abort(), 100);
    assert.match(((await fake("exec sleep 30").go(c.signal)) as { error: string }).error, /aborted/);
    assert.match(((await fake("exec sleep 30").go(AbortSignal.abort())) as { error: string }).error, /aborted/);
  });

  test("a missing ssh binary is an error, not a crash", async () => {
    const o = await sshReviewers(cfg, ((_c: string, _a: string[], o: object) => spawn("/nonexistent/ssh", [], o)) as unknown as typeof spawn).run(req, () => {}, new AbortController().signal);
    assert.equal(o.ok, false);
  });
});
