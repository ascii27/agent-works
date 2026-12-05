import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localHost } from "../src/host.ts";
import { TranscriptMirror } from "../src/mirror.ts";
import { readTimeline } from "../src/transcript.ts";

const line = (text: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  const m = new TranscriptMirror(localHost, join(dir, "transcripts"));
  return { dir, m, remote: join(dir, "remote.jsonl") };
}

test("appends only new bytes on the second sync", async () => {
  const { dir, remote } = setup();
  const reads: number[] = [];
  const m = new TranscriptMirror({ ...localHost, readFrom: async (p, f) => (reads.push(f), localHost.readFrom(p, f)) }, join(dir, "t"));
  writeFileSync(remote, line("one"));
  await m.sync("A-1", remote);
  appendFileSync(remote, line("two"));
  await m.sync("A-1", remote);
  await m.sync("A-1", remote); // nothing new: no read
  assert.deepEqual(reads, [0, Buffer.byteLength(line("one"))]);
  assert.equal(readFileSync(m.localPath("A-1"), "utf8"), line("one") + line("two"));
});

test("a different remote path restarts and replaces the local file", async () => {
  const { dir, m, remote } = setup();
  writeFileSync(remote, line("one") + line("two"));
  await m.sync("A-1", remote);
  const other = join(dir, "other.jsonl");
  writeFileSync(other, line("three"));
  await m.sync("A-1", other);
  assert.equal(readFileSync(m.localPath("A-1"), "utf8"), line("three"));
});

test("a shrunken remote file restarts from 0", async () => {
  const { m, remote } = setup();
  writeFileSync(remote, line("one") + line("two"));
  await m.sync("A-1", remote);
  writeFileSync(remote, line("x"));
  await m.sync("A-1", remote);
  assert.equal(readFileSync(m.localPath("A-1"), "utf8"), line("x"));
});

test("a missing remote file leaves the local file as is", async () => {
  const { dir, m, remote } = setup();
  writeFileSync(remote, line("one"));
  await m.sync("A-1", remote);
  await m.sync("A-1", join(dir, "gone.jsonl"));
  assert.equal(readFileSync(m.localPath("A-1"), "utf8"), line("one"));
});

test("multi-byte characters and partial lines survive across syncs", async () => {
  const { m, remote } = setup();
  const full = line("café 😀") + line("naïve");
  const bytes = Buffer.from(full);
  const cut = Buffer.from(line("café 😀")).indexOf(0xf0) + 2; // mid-emoji
  writeFileSync(remote, bytes.subarray(0, cut));
  await m.sync("A-1", remote);
  assert.equal(readFileSync(m.localPath("A-1"), "utf8"), "");
  writeFileSync(remote, bytes);
  await m.sync("A-1", remote);
  assert.equal(readFileSync(m.localPath("A-1"), "utf8"), full);
  assert.ok(JSON.stringify(readTimeline(m.localPath("A-1"))).includes("café 😀"));
});

test("readTimeline parses the mirrored content", async () => {
  const { m, remote } = setup();
  writeFileSync(remote, line("hello"));
  await m.sync("A-1", remote);
  const ev = readTimeline(m.localPath("A-1"));
  assert.ok(JSON.stringify(ev).includes("hello"));
});
