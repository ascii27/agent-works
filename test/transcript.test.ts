import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastAssistantText, readTimeline } from "../src/transcript.ts";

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
