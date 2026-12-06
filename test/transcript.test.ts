import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastAssistantText, readTimeline, timelineSig } from "../src/transcript.ts";

const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
let seq = 0;
const ev = (body: Record<string, unknown>, at = T0) => ({ seq: ++seq, at, id: "ASC-1", ...body });
const sdk = (msg: unknown, at = T0) => ev({ kind: "sdk", msg }, at);
const init = sdk({ type: "system", subtype: "init", cwd: "/work/asc-1", session_id: "s" });
const assistant = (content: unknown[], at = T0) => sdk({ type: "assistant", message: { role: "assistant", content }, parent_tool_use_id: null }, at);
const toolResult = (id: string, isError = false) =>
  sdk({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "x" }] }, parent_tool_use_id: null });

function file(lines: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "transcript-"));
  const f = join(dir, "activity.jsonl");
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return f;
}

test("sdk assistant text and tool_use become assistant and tools steps", () => {
  const f = file([
    init,
    assistant([{ type: "text", text: "Looking at the code." }], T0 + 1000),
    assistant([
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/work/asc-1/src/app.ts" } },
      { type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test", description: "Run the tests" } },
    ]),
  ]);
  const events = readTimeline(f);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { kind: "assistant", at: new Date(T0 + 1000).toISOString(), text: "Looking at the code." });
  assert.equal(events[1].kind, "tools");
  if (events[1].kind !== "tools") return;
  assert.deepEqual(
    events[1].tools.map((t) => [t.name, t.summary, t.code, t.ok]),
    [
      ["Read", "Read", "src/app.ts", null],
      ["Bash", "Run the tests", "npm test", null],
    ],
  );
});

test("a tool_result marks its step ok or failed", () => {
  const f = file([
    init,
    assistant([
      { type: "tool_use", id: "a", name: "Read", input: { file_path: "/x" } },
      { type: "tool_use", id: "b", name: "Bash", input: { command: "false" } },
      { type: "tool_use", id: "c", name: "Grep", input: { pattern: "foo" } },
    ]),
    toolResult("a"),
    toolResult("b", true),
  ]);
  const [tools] = readTimeline(f);
  assert.equal(tools.kind, "tools");
  if (tools.kind !== "tools") return;
  assert.deepEqual(tools.tools.map((t) => t.ok), [true, false, null]);
});

test("ask and ask-resolved become harness steps", () => {
  const f = file([
    ev({ kind: "ask", requestId: "r1", tool: "Bash", input: { command: "rm -rf build" } }),
    ev({ kind: "ask-resolved", requestId: "r1" }),
    ev({ kind: "ask", requestId: "r2", tool: "AskUserQuestion", input: { questions: [{ question: "Which colour?", options: [] }] } }),
    ev({ kind: "ask-resolved", requestId: "r2" }),
    ev({ kind: "exited", error: "boom" }),
  ]);
  assert.deepEqual(
    readTimeline(f).map((e) => [e.kind, "text" in e ? e.text : ""]),
    [
      ["harness", "Asked: Bash"],
      ["harness", "Answered"],
      ["harness", "Asked: Which colour?"],
      ["harness", "Answered"],
      ["harness", "Session ended: boom"],
    ],
  );
});

test("a line repeated after a cursor reset is read once", () => {
  const a = assistant([{ type: "text", text: "Once." }]);
  const f = file([a, a, ev({ kind: "exited" })]);
  assert.deepEqual(
    readTimeline(f).map((e) => ("text" in e ? e.text : "")),
    ["Once.", "Session ended"],
  );
});

test("[harness] user text is a harness step; other user text is the user's", () => {
  const user = (text: string) => sdk({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
  const f = file([user("[harness] Your turn to deploy."), user("Please also fix the typo.")]);
  assert.deepEqual(
    readTimeline(f).map((e) => [e.kind, "text" in e ? e.text : ""]),
    [
      ["harness", "Your turn to deploy."],
      ["user", "Please also fix the typo."],
    ],
  );
});

test("a missing file is an empty timeline", () => {
  assert.deepEqual(readTimeline(join(tmpdir(), "no-such-dir-xyz", "activity.jsonl")), []);
  assert.deepEqual(readTimeline(null), []);
});

test("lastAssistantText reads the last assistant text from an activity file", () => {
  const f = file([
    init,
    assistant([{ type: "text", text: "First." }]),
    assistant([{ type: "tool_use", id: "t", name: "Read", input: { file_path: "/x" } }]),
    toolResult("t"),
    assistant([{ type: "text", text: "Deployed. Check the login page." }]),
    sdk({ type: "result", subtype: "success", result: "Deployed. Check the login page." }),
    ev({ kind: "ask", requestId: "r", tool: "Bash", input: {} }),
  ]);
  assert.equal(lastAssistantText(readTimeline(f)), "Deployed. Check the login page.");
});

test("a result ends a turn: the next turn's text is a new message", () => {
  const f = file([
    init,
    assistant([{ type: "text", text: "A: turn one is done." }]),
    sdk({ type: "result", subtype: "success", result: "A" }), // the only thing between the two turns
    assistant([{ type: "text", text: "B: turn two." }]),
  ]);
  const events = readTimeline(f);
  assert.deepEqual(events.map((e) => ("text" in e ? e.text : "")), ["A: turn one is done.", "B: turn two."]);
  assert.equal(lastAssistantText(events), "B: turn two.");
});

const pushed = (text: string) => sdk({ type: "user", message: { role: "user", content: text }, pushed: true });

test("pushed messages appear: [harness] ones as harness steps, others as the user's", () => {
  const f = file([pushed("Work on ASC-1"), assistant([{ type: "text", text: "On it." }]), pushed("[harness] Carry on.")]);
  assert.deepEqual(
    readTimeline(f).map((e) => [e.kind, "text" in e ? e.text : ""]),
    [
      ["user", "Work on ASC-1"],
      ["assistant", "On it."],
      ["harness", "Carry on."],
    ],
  );
});

test("an SDK echo of the message just pushed is not shown twice", () => {
  const echo = sdk({ type: "user", message: { role: "user", content: "fix the typo" }, parent_tool_use_id: null });
  const f = file([pushed("fix the typo"), echo, assistant([{ type: "text", text: "Done." }])]);
  assert.deepEqual(
    readTimeline(f).map((e) => [e.kind, "text" in e ? e.text : ""]),
    [
      ["user", "fix the typo"],
      ["assistant", "Done."],
    ],
  );
});

test("bad lines are skipped, never thrown", () => {
  const f = file([
    assistant([{ type: "text", text: 42 }, { type: "text", text: { nested: true } }, null, { type: "tool_use", id: 7, name: null, input: "x" }]),
    sdk({ type: "assistant", message: { content: [{ type: "text", text: "late" }] } }, 1e20),
    ev({ kind: "ask", requestId: "r", tool: { odd: 1 }, input: null }, Number.NaN),
    ev({ kind: "exited", error: { code: 1 } }),
    { seq: "x", kind: "sdk", msg: "not an object" },
    null,
    "a string line",
    sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: {} }] } }),
    assistant([{ type: "text", text: "Still fine." }]),
  ]);
  let events: ReturnType<typeof readTimeline> = [];
  assert.doesNotThrow(() => (events = readTimeline(f)));
  assert.equal(lastAssistantText(events), "Still fine.");
  for (const e of events) assert.equal(typeof e.at, "string");
});

test("timelineSig changes when a line lands even if the step count doesn't (a tool result flips … to ✓)", () => {
  const f = file([assistant([{ type: "tool_use", id: "z", name: "Read", input: { file_path: "/x" } }])]);
  const before = timelineSig(f);
  const n = readTimeline(f).length;
  appendFileSync(f, JSON.stringify(toolResult("z")) + "\n");
  assert.equal(readTimeline(f).length, n);
  assert.notEqual(timelineSig(f), before);
  assert.equal(timelineSig(join(tmpdir(), "no-such-dir-xyz", "activity.jsonl")), "");
  assert.equal(timelineSig(null), "");
});
