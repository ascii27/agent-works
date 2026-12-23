import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, type ReviewRun } from "../src/store.ts";

const row = (p: Partial<ReviewRun> = {}): Omit<ReviewRun, "id"> => ({ ticket: "T-1", reviewer: "sec", sha: "s1", base: "b", patch_id: "p", status: "running",
  issues: [], error: null, meta: {}, carried_from: null, started_at: 1, finished_at: null, ...p });

test("store: an older database gains the review column", () => {
  const f = join(mkdtempSync(join(tmpdir(), "aw-st-")), "h.db");
  new Store(f).db.close();
  const db = new DatabaseSync(f); db.exec("ALTER TABLE tickets DROP COLUMN review"); db.close();
  const cols = new Store(f).db.prepare("PRAGMA table_info(tickets)").all() as { name: string }[];
  assert.ok(cols.some((c) => c.name === "review"));
});

test("store: review runs round-trip, newest first; overrides belong to one commit", () => {
  const s = new Store(":memory:");
  const issues = [{ severity: "high" as const, file: "a", line: 1, title: "t", detail: "d" }];
  const a = s.addReview(row()); const b = s.addReview(row({ reviewer: "qual" }));
  const done = s.updateReview(a.id, { status: "fail", issues, meta: { notes: ["n"] }, finished_at: 9 });
  assert.deepEqual(done.issues, issues); assert.deepEqual(done.meta, { notes: ["n"] }); assert.equal(done.finished_at, 9);
  assert.deepEqual(s.reviewsFor("T-1").map((r) => r.id), [b.id, a.id]); assert.deepEqual(s.reviewsFor("T-2"), []);
  s.addOverride("T-1", "s1", "false alarm");
  assert.equal(s.overrideFor("T-1", "s1"), "false alarm"); assert.equal(s.overrideFor("T-1", "s2"), null);
});
