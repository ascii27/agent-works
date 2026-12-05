import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../src/exec.ts";
import type { ExecOpts, ExecResult } from "../src/exec.ts";
import { localHost, sshHost, remoteCommand } from "../src/host.ts";
import type { Host } from "../src/host.ts";
import { makeGit } from "../src/git.ts";
import { makeTmux } from "../src/tmux.ts";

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

function fakeHost(): { host: Host; calls: Call[] } {
  const calls: Call[] = [];
  const ok = { code: 0, stdout: "", stderr: "" };
  const host = {
    name: "fake",
    exec: async (cmd: string, args: string[], opts?: ExecOpts) => (calls.push({ cmd, args, opts }), ok),
    run: async (cmd: string, args: string[], opts?: ExecOpts) => (calls.push({ cmd, args, opts }), ""),
  } as unknown as Host;
  return { host, calls };
}

test("makeGit issues git through the host", async () => {
  const { host, calls } = fakeHost();
  await makeGit(host).pushBranch("/w", "b");
  assert.deepEqual(calls, [
    { cmd: "git", args: ["push", "--force-with-lease", "-u", "origin", "HEAD:refs/heads/b"], opts: { cwd: "/w" } },
  ]);
});

test("makeTmux paste loads a buffer, pastes it, then presses Enter, all through the host", async () => {
  const { host, calls } = fakeHost();
  await makeTmux(host).paste("%1", "hi\nthere");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args.slice(0, 2), ["load-buffer", "-b"]);
  assert.equal(calls[0].args[3], "-");
  assert.equal(calls[0].opts?.input, "hi\nthere");
  assert.deepEqual(calls[1].args.slice(0, 3), ["paste-buffer", "-p", "-d"]);
  assert.equal(calls[1].args[4], calls[0].args[2]);
  assert.deepEqual(calls[2].args, ["send-keys", "-t", "%1", "Enter"]);
  assert.ok(calls.every((c) => c.cmd === "tmux"));
});

/** A host whose answers depend on the command; records every call. */
function scriptedHost(answer: (cmd: string, args: string[]) => ExecResult): { host: Host; calls: Call[] } {
  const calls: Call[] = [];
  const host = {
    name: "fake",
    exec: async (cmd: string, args: string[], opts?: ExecOpts) => (calls.push({ cmd, args, opts }), answer(cmd, args)),
    run: async (cmd: string, args: string[], opts?: ExecOpts) => {
      calls.push({ cmd, args, opts });
      const r = answer(cmd, args);
      if (r.code !== 0) throw new Error(`${cmd} failed (${r.code})`);
      return r.stdout.trim();
    },
  } as unknown as Host;
  return { host, calls };
}

test("makeTmux newAgentPane creates the tmux session first when it is missing (fresh dev VM, reboot)", async () => {
  for (const exists of [false, true]) {
    const { host, calls } = scriptedHost((_c, args) => {
      if (args[0] === "has-session") return { code: exists ? 0 : 1, stdout: "", stderr: "" };
      if (args[0] === "new-window") return { code: 0, stdout: "%7\n", stderr: "" };
      if (args[0] === "list-windows") return { code: 0, stdout: "TF-1\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    });
    const pane = await makeTmux(host).newAgentPane({ session: "aw", name: "TF-1", cwd: "/w", command: "launch.sh" });
    assert.equal(pane, "%7");
    const verbs = calls.map((c) => c.args[0]);
    const created = verbs.indexOf("new-session");
    if (exists) assert.equal(created, -1, verbs.join());
    else {
      assert.deepEqual(calls[created].args, ["new-session", "-d", "-s", "aw"]);
      assert.ok(created < verbs.indexOf("new-window"), verbs.join());
    }
  }
});

test("makeTmux paneStatus throws when the host is unreachable instead of calling the pane missing", async () => {
  const { host } = scriptedHost(() => ({ code: 255, stdout: "", stderr: "aw-dev unreachable: Connection timed out" }));
  await assert.rejects(makeTmux(host).paneStatus("%1"), /unreachable/);
  // No tmux server at all (exit 1) still means the pane is gone.
  const none = scriptedHost(() => ({ code: 1, stdout: "", stderr: "no server running" }));
  assert.equal(await makeTmux(none.host).paneStatus("%1"), "missing");
});

test("git rebase and touchedFiles throw when the host is unreachable", async () => {
  const { host, calls } = scriptedHost(() => ({ code: 255, stdout: "", stderr: "aw-dev unreachable: Connection timed out" }));
  const g = makeGit(host);
  await assert.rejects(g.rebase("/w", "main"), /unreachable/);
  assert.ok(!calls.some((c) => c.args.includes("--abort")), "no abort on a rebase that never ran");
  await assert.rejects(g.touchedFiles("/w", "main"), /unreachable/);
  // A real conflict is still reported as one.
  const conflict = scriptedHost(() => ({ code: 1, stdout: "CONFLICT", stderr: "" }));
  assert.deepEqual(await makeGit(conflict.host).rebase("/w", "main"), { ok: false, output: "CONFLICT" });
});

test("sshHost sets a ConnectTimeout so a dead VM fails fast", async () => {
  const rec = recorder();
  await sshHost({ dest: "dev.example", userHome: "/home/u", exec: rec.fn }).exec("true", []);
  const args = rec.calls[0].args;
  assert.ok(args.some((a, i) => a === "-o" && args[i + 1] === "ConnectTimeout=10"), args.join(" "));
});

test("exec decodes a multi-byte character split across output chunks", async () => {
  // The child writes the first two bytes of 😀, pauses, then the rest: two separate chunks.
  const script = `const b=Buffer.from("a😀b\\n");process.stdout.write(b.subarray(0,3));setTimeout(()=>process.stdout.write(b.subarray(3)),100);`;
  const r = await exec(process.execPath, ["-e", script]);
  assert.equal(r.stdout, "a😀b\n");
});

test("mirror over ssh keeps multi-byte text intact and offsets in bytes", async () => {
  const { TranscriptMirror } = await import("../src/mirror.ts");
  const { readFileSync, writeFileSync, appendFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "mirror-ssh-"));
  const remote = join(dir, "remote.jsonl");
  // "ssh" runs the remote shell line here, with output arriving in pipe-sized chunks.
  const ssh = sshHost({ dest: "dev.example", userHome: dir, exec: (_c, args, opts) => exec("/bin/sh", ["-c", args.at(-1)!], opts) });
  // (GNU `stat -c` is not on macOS; the size check is not what this test is about.)
  const host: Host = { ...ssh, size: (p) => localHost.size(p) };
  const m = new TranscriptMirror(host, join(dir, "t"));
  // Emojis start 2 bytes off a 4-byte boundary, so every pipe-sized chunk boundary lands mid-character.
  const line = (n: number) => JSON.stringify({ t: "😀".repeat(50_000), n }) + "\n";
  const full = [1, 2, 3, 4].map(line).join("");
  writeFileSync(remote, line(1) + line(2));
  await m.sync("A-1", remote);
  appendFileSync(remote, line(3) + line(4));
  await m.sync("A-1", remote);
  assert.equal(readFileSync(m.localPath("A-1"), "utf8"), full);
});
