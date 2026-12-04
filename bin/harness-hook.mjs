#!/usr/bin/env node
// Claude Code hook → Agent Works daemon. Plain JS (no tsx) so it starts fast.
// Usage (set in the generated session settings): HARNESS_TICKET=.. HARNESS_PORT=.. node harness-hook.mjs <Event>
// Never fails the hook: if the daemon is down, the event is spooled to disk and replayed on daemon start.
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const event = process.argv[2];
const ticket = process.env.HARNESS_TICKET;
const port = process.env.HARNESS_PORT || "7878";
const legacy = join(homedir(), ".local-harness");
const home =
  process.env.HARNESS_HOME || (!existsSync(join(homedir(), ".agent-works")) && existsSync(legacy) ? legacy : join(homedir(), ".agent-works"));

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let payload = {};
try {
  payload = raw ? JSON.parse(raw) : {};
} catch {}

// Keep only what the harness uses; tool payloads can be large, so long strings are clipped.
const clip = (v, depth = 0) => {
  if (typeof v === "string") return v.length > 4000 ? v.slice(0, 4000) + "…" : v;
  if (Array.isArray(v)) return depth > 4 ? [] : v.slice(0, 50).map((x) => clip(x, depth + 1));
  if (v && typeof v === "object") return depth > 4 ? {} : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x, depth + 1)]));
  return v;
};
const wantsTool = event === "PermissionRequest" || event === "PreToolUse" || event === "PermissionDenied";
const slim = {
  message: payload.message,
  source: payload.source,
  session_id: payload.session_id,
  transcript_path: payload.transcript_path,
  notification_type: payload.notification_type,
  tool_name: payload.tool_name,
  tool_input: wantsTool ? clip(payload.tool_input) : undefined,
  // Why auto mode denied the call (PermissionDenied).
  reason: event === "PermissionDenied" ? clip(payload.reason) : undefined,
};
const body = JSON.stringify({ ticket, event, payload: slim, at: Date.now() });

if (ticket && event) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) throw new Error(String(res.status));
  } catch {
    try {
      mkdirSync(join(home, "spool"), { recursive: true });
      appendFileSync(join(home, "spool", "events.jsonl"), body + "\n");
    } catch {}
  }
}
process.exit(0);
