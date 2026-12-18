import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addCommand, checkDeployVm, deployVmName, ensureDeployKey, forbiddenVms } from "../src/deployvm.ts";
import { localHost, type Host } from "../src/host.ts";
import { normalizeConfig } from "../src/config.ts";
import { readForm, validateForm, writeForm } from "../src/settings.ts";
import type { ExecResult } from "../src/exec.ts";

test("deployVmName takes a VM name, its host or its URL", () => {
  assert.equal(deployVmName("sarina-app"), "sarina-app");
  assert.equal(deployVmName(" Sarina-App.exe.xyz "), "sarina-app");
  assert.equal(deployVmName("https://sarina-app.exe.xyz/"), "sarina-app");
  assert.equal(deployVmName(""), "");
  for (const bad of ["-app", "app-", "my_app", "a b", "x.example.com", "a;rm -rf ~"]) assert.equal(deployVmName(bad), null, bad);
});

test("forbiddenVms names the dev VM and the board's VM", () => {
  assert.deepEqual(forbiddenVms({ ssh: "exedev@aw-dev.exe.xyz" }, "aw-control.exe.xyz"), ["aw-dev", "aw-control"]);
  assert.deepEqual(forbiddenVms(null, null), []);
});

test("addCommand scopes the key to the one VM", () => {
  assert.equal(addCommand("sarina-app", "ssh-ed25519 AAAA aw-dev-deploy-sarina-app"), "ssh exe.dev ssh-key add --vm=sarina-app 'ssh-ed25519 AAAA aw-dev-deploy-sarina-app'");
});

/** This machine, with HOME pointed at a temp folder so the real key script never touches ~/.ssh. */
function tempHome(): { host: Host; home: string; done: () => void } {
  const home = mkdtempSync(join(tmpdir(), "aw-deployvm-"));
  const host: Host = {
    ...localHost,
    name: "temp",
    exec: (cmd, args, opts = {}) => localHost.exec(cmd, args, { ...opts, env: { ...process.env, ...opts.env, HOME: home } }),
    paths: { ...localHost.paths, home },
  };
  return { host, home, done: () => rmSync(home, { recursive: true, force: true }) };
}

test("ensureDeployKey makes a key for the VM and puts its ssh config ahead of the shared key", async () => {
  const { host, home, done } = tempHome();
  try {
    mkdirSync(join(home, ".ssh"), { mode: 0o700 });
    const shared = "Host *.exe.xyz\n  IdentityFile ~/.ssh/deploy\n  IdentitiesOnly yes\n";
    writeFileSync(join(home, ".ssh", "config"), shared, { mode: 0o600 });

    const pub = await ensureDeployKey(host, "sarina-app");
    assert.match(pub, /^ssh-ed25519 \S+ aw-dev-deploy-sarina-app$/);
    assert.equal(readFileSync(join(home, ".ssh", "deploy-sarina-app.pub"), "utf8").trim(), pub);
    const cfg = readFileSync(join(home, ".ssh", "config"), "utf8");
    assert.equal(cfg, `Include config.d/aw-deploy-*.conf\n\n${shared}`);
    assert.equal(
      readFileSync(join(home, ".ssh", "config.d", "aw-deploy-sarina-app.conf"), "utf8"),
      "Host sarina-app.exe.xyz\n  IdentityFile ~/.ssh/deploy-sarina-app\n  IdentitiesOnly yes\n  StrictHostKeyChecking accept-new\n",
    );

    // Again, and for a second VM: same key, one Include, nothing else changed.
    assert.equal(await ensureDeployKey(host, "sarina-app"), pub);
    const other = await ensureDeployKey(host, "rumi-app");
    assert.notEqual(other, pub);
    assert.equal(readFileSync(join(home, ".ssh", "config"), "utf8"), cfg);
  } finally {
    done();
  }
});

test("ensureDeployKey works with no ssh config yet, and refuses a bad name", async () => {
  const { host, home, done } = tempHome();
  try {
    await ensureDeployKey(host, "my-app");
    assert.equal(readFileSync(join(home, ".ssh", "config"), "utf8"), "Include config.d/aw-deploy-*.conf\n\n");
    await assert.rejects(ensureDeployKey(host, "a;b"), /isn't an exe.dev VM name/);
  } finally {
    done();
  }
});

/** A host that answers ssh the way exe.dev does, and has (or lacks) the VM's public key. */
function exeHost(ssh: ExecResult, pub: string | null): { host: Host; calls: string[][] } {
  const calls: string[][] = [];
  const host = {
    name: "aw-dev.exe.xyz",
    paths: { home: "/home/exedev" },
    readFile: async (p: string) => (p === "/home/exedev/.ssh/deploy-sarina-app.pub" ? pub : null),
    exec: async (cmd: string, args: string[]) => (calls.push([cmd, ...args]), ssh),
  } as unknown as Host;
  return { host, calls };
}

test("checkDeployVm reports each state and never makes a key", async () => {
  const pub = "ssh-ed25519 AAAA aw-dev-deploy-sarina-app\n";
  const ok = { code: 0, stdout: "", stderr: "" };

  const refused = { code: 255, stdout: "", stderr: "SSH key permissions restricted to VM" };
  let h = exeHost(refused, null);
  assert.equal((await checkDeployVm(h.host, "sarina-app", true)).state, "missing-key");
  assert.equal(h.calls.length, 1, "only ssh runs: no ssh-keygen");
  // A VM the shared key already reaches is fine without a key of its own.
  h = exeHost(ok, null);
  assert.equal((await checkDeployVm(h.host, "sarina-app", true)).state, "ok");

  h = exeHost(ok, pub);
  const reached = await checkDeployVm(h.host, "sarina-app", true);
  assert.equal(reached.ok, true);
  assert.equal(h.calls[0].at(-2), "sarina-app.exe.xyz");
  assert.ok(h.calls[0].includes("BatchMode=yes"));

  h = exeHost({ code: 1, stdout: "", stderr: "SSH key permissions restricted to VM" }, pub);
  const notAdded = await checkDeployVm(h.host, "sarina-app", true);
  assert.equal(notAdded.state, "not-added");
  assert.equal(notAdded.command, "ssh exe.dev ssh-key add --vm=sarina-app 'ssh-ed25519 AAAA aw-dev-deploy-sarina-app'");

  h = exeHost({ code: 1, stdout: "", stderr: "VM not found" }, pub);
  assert.equal((await checkDeployVm(h.host, "sarina-app", true)).state, "no-vm");

  // On this machine: no key of its own, just whether ssh gets in.
  h = exeHost({ code: 255, stdout: "", stderr: "Permission denied (publickey)." }, null);
  const local = await checkDeployVm(h.host, "sarina-app", false);
  assert.equal(local.state, "not-added");
  assert.equal(local.command, undefined);
});

test("deployVm round-trips through the settings form and config", () => {
  const dir = mkdtempSync(join(tmpdir(), "aw-deployvm-form-"));
  try {
    const file = join(dir, "config.yaml");
    writeFileSync(file, "# mine\nprojects:\n  Sarina App:\n    github: ascii27/sarina-app\n");
    const form = readForm(file);
    assert.equal(form.projects[0].deployVm, "");
    form.projects[0].deployVm = "sarina-app.exe.xyz";
    const { form: checked, config } = validateForm(form);
    assert.equal(checked.projects[0].deployVm, "sarina-app");
    assert.equal(config.projects[0].deployVm, "sarina-app");
    writeForm(file, checked);
    const text = readFileSync(file, "utf8");
    assert.match(text, /# mine/);
    assert.match(text, /deployVm: sarina-app/);
    assert.equal(readForm(file).projects[0].deployVm, "sarina-app");

    checked.projects[0].deployVm = "";
    writeForm(file, checked);
    assert.doesNotMatch(readFileSync(file, "utf8"), /deployVm/);

    assert.throws(() => validateForm({ ...form, projects: [{ ...form.projects[0], deployVm: "not a vm" }] }), /should be an exe.dev VM name/);
    assert.throws(() => normalizeConfig({ projects: { X: { github: "a/b", deployVm: "Bad_Name" } } }), /deployVm should be an exe.dev VM name/);
    assert.equal(normalizeConfig({ projects: { X: { github: "a/b" } } }).projects[0].deployVm, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
