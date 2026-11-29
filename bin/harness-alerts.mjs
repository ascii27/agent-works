#!/usr/bin/env node
// Tiny, fast status-line helper for tmux: prints "⚠ N need you" or nothing.
const port = process.env.HARNESS_PORT || process.argv[2] || "7878";
try {
  const res = await fetch(`http://127.0.0.1:${port}/alerts`, { signal: AbortSignal.timeout(800) });
  process.stdout.write(await res.text());
} catch {
  process.stdout.write("harness down");
}
