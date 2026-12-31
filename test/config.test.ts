import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { deviceList, normalizeConfig, HARNESS_HOME } from "../src/config.ts";

const projects = { P: { repo: "~/dev/x" } };

test("no dev block: local mode, agentPort follows port", () => {
  const c = normalizeConfig({ projects });
  assert.equal(c.dev, null);
  assert.equal(c.agentPort, 7879);
  assert.equal(c.publicHost, null);
  assert.equal(c.projects[0].repo, join(homedir(), "dev/x"));
  assert.equal(c.worktreeRoot, join(HARNESS_HOME, "worktrees"));
  assert.equal(normalizeConfig({ projects, port: 9000 }).agentPort, 9001);
  assert.equal(normalizeConfig({ projects, agentPort: 9100 }).agentPort, 9100);
});

test("dev block: paths expand against the VM home", () => {
  const c = normalizeConfig({ projects, dev: { ssh: "exedev@aw-dev.exe.xyz", userHome: "/home/exedev" } });
  assert.deepEqual(c.dev, { ssh: "exedev@aw-dev.exe.xyz", userHome: "/home/exedev", node: "node", runnerPort: 7880 });
  assert.equal(c.projects[0].repo, "/home/exedev/dev/x");
  assert.equal(c.worktreeRoot, "/home/exedev/.agent-works/worktrees");
  const d = normalizeConfig({ projects, dev: { ssh: "a@b", userHome: "/h", node: "/opt/node" }, worktreeRoot: "~/wt" });
  assert.equal(d.dev?.node, "/opt/node");
  assert.equal(d.worktreeRoot, "/h/wt");
});

test("runnerPort defaults to 7880 and reads dev.runnerPort", () => {
  assert.equal(normalizeConfig({ projects, dev: { ssh: "a@b", userHome: "/h" } }).dev?.runnerPort, 7880);
  assert.equal(normalizeConfig({ projects, dev: { ssh: "a@b", userHome: "/h", runnerPort: 7990 } }).dev?.runnerPort, 7990);
  for (const bad of [0, 70000, 78.5, "7880" as never]) {
    assert.throws(() => normalizeConfig({ projects, dev: { ssh: "a@b", userHome: "/h", runnerPort: bad } }), /dev\.runnerPort/);
  }
});

test("dev without ssh or userHome throws", () => {
  assert.throws(() => normalizeConfig({ projects, dev: { ssh: "a@b" } as never }), /harness config: dev needs ssh and userHome/);
  assert.throws(() => normalizeConfig({ projects, dev: { userHome: "/h" } as never }), /dev needs ssh and userHome/);
});

test("publicHost is trimmed; empty or missing is null", () => {
  assert.equal(normalizeConfig({ projects, publicHost: "  aw-control.exe.xyz " }).publicHost, "aw-control.exe.xyz");
  assert.equal(normalizeConfig({ projects, publicHost: "  " }).publicHost, null);
  assert.equal(normalizeConfig({ projects }).publicHost, null);
});

test("retired tmuxSession and nudgeQuietSec keys in an old config.yaml are ignored", async () => {
  const { parse } = await import("yaml");
  const c = normalizeConfig(parse("tmuxSession: harness\nnudgeQuietSec: 15\nprojects:\n  P: { repo: /r }\n"));
  assert.equal(c.projects[0].repo, "/r");
  assert.ok(!("tmuxSession" in c) && !("nudgeQuietSec" in c));
});

test("a project can name only its GitHub repo: the clone goes under ~/.agent-works/repos", () => {
  const c = normalizeConfig({
    dev: { ssh: "dev", userHome: "/home/exedev" },
    projects: { Eva: { github: "git@github.com:ascii27/eva.git" }, TF: { github: "ascii27/tenant-fit", repo: "~/tf" } },
  });
  assert.deepEqual(
    c.projects.map((p) => [p.github, p.repo]),
    [["ascii27/eva", "/home/exedev/.agent-works/repos/eva"], ["ascii27/tenant-fit", "/home/exedev/tf"]],
  );
  assert.throws(() => normalizeConfig({ projects: { X: {} } }), /needs a `github:` repo/);
  assert.throws(() => normalizeConfig({ projects: { X: { github: "nope" } } }), /owner\/name/);
});

test("review: off without a block, defaults with a host, an error without one", () => {
  assert.equal(normalizeConfig({ projects }).review, null);
  assert.deepEqual(normalizeConfig({ projects, review: { host: " aw-review.exe.xyz " } }).review, {
    host: "aw-review.exe.xyz", keyDir: join(homedir(), ".ssh"), models: { sec: "gpt-6.2-sol", qual: "gpt-6-luna" }, timeoutMin: 10, maxConcurrent: 2,
  });
  assert.equal(normalizeConfig({ projects, review: { host: "h", models: { qual: "m" } } }).review!.models.qual, "m");
  assert.throws(() => normalizeConfig({ projects, review: {} }), /harness config: review needs host/);
});

test("devices: a list or a comma-separated string, tidied; absent when empty; anything else refused", () => {
  assert.deepEqual(deviceList(" Eva's desk iPhone ,, Sarina's  iPad\nEva's desk iPhone"), ["Eva's desk iPhone", "Sarina's iPad"]);
  assert.deepEqual(deviceList(["a", " ", "b"]), ["a", "b"]);
  assert.deepEqual(deviceList(undefined), []);
  assert.deepEqual(normalizeConfig({ projects: { P: { repo: "/x", devices: ["iPad"] } } }).projects[0].devices, ["iPad"]);
  assert.equal(normalizeConfig({ projects: { P: { repo: "/x", devices: [] } } }).projects[0].devices, undefined);
  assert.throws(() => normalizeConfig({ projects: { P: { repo: "/x", devices: { a: 1 } as any } } }), /devices should be a list/);
  assert.throws(() => normalizeConfig({ projects: { P: { repo: "/x", devices: ["x".repeat(81)] } } }), /under 80/);
});
