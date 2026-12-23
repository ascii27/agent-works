import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeMirror } from "../src/mirror.ts";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "aw-mir-")); const origin = join(dir, "origin");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: origin, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  const commit = (f: string, c: string | Buffer) => { writeFileSync(join(origin, f), c); git("add", "-A"); git("commit", "-qm", f); return git("rev-parse", "HEAD"); };
  return { dir, origin, git, commit, mirror: makeMirror(join(dir, "mirrors")) };
}

test("the bundle holds the merge base and the head", async () => {
  const r = repo(); const base = r.commit("a.py", "a\n"); r.git("checkout", "-qb", "feat"); const sha = r.commit("b.py", "b\n");
  r.git("checkout", "-q", "main"); r.commit("c.py", "c\n");
  const p = await r.mirror.prepare("o/n", r.origin, "feat", sha, "main");
  assert.equal(p.base, base); assert.equal(p.sha, sha);
  const f = join(r.dir, "b.bundle"); writeFileSync(f, p.bundle);
  const heads = execFileSync("git", ["ls-remote", f], { encoding: "utf8" });
  assert.match(heads, new RegExp(`${base}\\s+refs/review/base`)); assert.match(heads, new RegExp(`${sha}\\s+refs/review/head`));
  execFileSync("git", ["clone", "-q", "--bare", f, join(r.dir, "clone")]);
});

test("the patch id survives a rebase onto unrelated work and changes with the content", async () => {
  const r = repo(); r.commit("a.py", "if x:\n    a()\n    b()\n"); r.git("checkout", "-qb", "feat");
  const one = r.commit("a.py", "if x:\n    a()\n    b()\n    c()\n");
  const id = async (sha: string) => (await r.mirror.prepare("o/n", r.origin, "feat", sha, "main")).patchId;
  const before = await id(one);
  r.git("checkout", "-q", "main"); r.commit("other.py", "x\n"); r.git("checkout", "-q", "feat"); r.git("rebase", "-q", "main");
  assert.equal(await id(r.git("rev-parse", "HEAD")), before);
  const indented = await id(r.commit("a.py", "if x:\n    a()\n    b()\nc()\n"));
  assert.notEqual(indented, before);
});

test("the patch id sees changes git's text diff would hide: binaries, modes, -diff files, odd bytes", async () => {
  const r = repo(); r.commit("a", "a\n"); r.git("checkout", "-qb", "feat");
  const ids: string[] = [];
  const add = async (sha: string) => { ids.push((await r.mirror.prepare("o/n", r.origin, "feat", sha, "main")).patchId); };
  await add(r.commit("bin", Buffer.from([0, 1, 2]))); await add(r.commit("bin", Buffer.from([0, 1, 3])));
  await add(r.commit("latin", Buffer.from([0x61, 0xe9, 0x0a]))); await add(r.commit("latin", Buffer.from([0x61, 0xe8, 0x0a])));
  await add(r.commit(".gitattributes", "*.js -diff\n")); await add(r.commit("x.js", "one\n")); await add(r.commit("x.js", "two\n"));
  chmodSync(join(r.origin, "x.js"), 0o755); r.git("add", "-A"); r.git("commit", "-qm", "mode"); await add(r.git("rev-parse", "HEAD"));
  assert.equal(new Set(ids).size, ids.length);
});

test("a commit that isn't on the branch is refused", async () => {
  const r = repo(); r.commit("a", "a\n"); r.git("checkout", "-qb", "feat"); const gone = r.commit("b", "b\n");
  r.git("commit", "-q", "--amend", "-m", "again");
  await assert.rejects(r.mirror.prepare("o/n", r.origin, "feat", "0".repeat(40), "main"));
  await assert.rejects(r.mirror.prepare("o/n", r.origin, "feat", gone, "main"), /no longer/);
});
