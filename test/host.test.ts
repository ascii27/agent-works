import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../src/exec.ts";
import type { ExecOpts, ExecResult } from "../src/exec.ts";
import { localHost, sshHost, remoteCommand } from "../src/host.ts";

type Call = { cmd: string; args: string[]; opts?: ExecOpts };
function recorder(result: ExecResult = { code: 0, stdout: "", stderr: "" }) {
  const calls: Call[] = [];
  const fn = async (cmd: string, args: string[], opts?: ExecOpts) => {
    calls.push({ cmd, args, opts });
    return result;
  };
  return { calls, fn };
}

test("remoteCommand quotes every argument", async () => {
  const cwd = join(mkdtempSync(join(tmpdir(), "host-")), "a b");
  mkdirSync(cwd);
  const s = remoteCommand("printf", ["%s|", "a b", "it's", "$HOME", "x\ny"], { cwd, env: { K: "v w" } });
  assert.ok(s.startsWith(`cd '${cwd}' && env 'K=v w' `));
  const r = await exec("/bin/sh", ["-c", s]);
  assert.equal(r.stdout, "a b|it's|$HOME|x\ny|");
});

test("sshHost runs ssh with ControlMaster and BatchMode", async () => {
  const rec = recorder();
  const h = sshHost({ dest: "dev.example", userHome: "/home/u", exec: rec.fn });
  await h.exec("git", ["status"], { cwd: "/w" });
  const { cmd, args } = rec.calls[0];
  assert.equal(cmd, "ssh");
  const has = (o: string) => args.some((a, i) => a === "-o" && args[i + 1] === o);
  for (const o of ["BatchMode=yes", "ControlMaster=auto", "ControlPersist=600", "ServerAliveInterval=15"]) assert.ok(has(o), o);
  const d = args.indexOf("dev.example");
  assert.ok(d > 0);
  assert.equal(args[d + 1], "--");
  assert.equal(args[d + 2], remoteCommand("git", ["status"], { cwd: "/w" }));
});

test("sshHost passes input through stdin", async () => {
  const rec = recorder();
  const h = sshHost({ dest: "dev.example", userHome: "/home/u", exec: rec.fn });
  await h.writeFile("/p/f", "x'y\n", 0o600);
  assert.equal(rec.calls.length, 1);
  assert.equal(rec.calls[0].opts?.input, "x'y\n");
  assert.ok(rec.calls[0].args.at(-1)!.includes("mkdir -p '/p' && umask 077 && cat > '/p/f' && chmod 600 '/p/f'"));
});

test("sshHost connection failure names the host", async () => {
  const rec = recorder({ code: 255, stdout: "", stderr: "Connection refused" });
  const h = sshHost({ dest: "dev.example", userHome: "/home/u", exec: rec.fn });
  await assert.rejects(h.run("true", []), /dev\.example unreachable/);
  assert.equal(h.paths.harnessHome, "/home/u/.agent-works");
  assert.equal(h.paths.agentWorks, "/home/u/agent-works");
  assert.equal(h.paths.node, "node");
});

test("localHost readFile/writeFile/size/readFrom/exists/rm round-trip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-"));
  const f = join(dir, "sub", "f.txt");
  assert.equal(await localHost.readFile(f), null);
  assert.equal(await localHost.size(f), null);
  assert.equal(await localHost.exists(f), false);
  await localHost.writeFile(f, "abcdef", 0o600);
  assert.equal(await localHost.readFile(f), "abcdef");
  assert.equal(await localHost.size(f), 6);
  assert.equal(await localHost.readFrom(f, 3), "def");
  assert.equal(await localHost.exists(f), true);
  await localHost.rm(f);
  assert.equal(await localHost.exists(f), false);
  assert.equal(await localHost.run("echo", ["hi"]), "hi");
});
