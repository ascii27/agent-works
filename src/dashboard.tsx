import React, { useEffect, useState } from "react";
import { render, Box, Text, useApp, useInput } from "ink";
import { spawnSync } from "node:child_process";
import { loadConfig } from "./config.ts";
import type { Snapshot } from "./harness.ts";

type Row = Snapshot["tickets"][number];

const STATE_COLOR: Record<string, string> = {
  starting: "gray",
  working: "cyan",
  publishing: "blue",
  waiting_vm: "magenta",
  deploying: "blue",
  verifying: "green",
  merge_queued: "yellow",
  merging: "yellow",
  done: "gray",
  paused: "red",
  failed: "red",
  abandoned: "gray",
};

const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));

function age(ms: number) {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function deployCell(r: Row) {
  if (r.holdsDeploy) return "● deployed";
  if (r.deployQueuePos) return `queued(${r.deployQueuePos})`;
  return r.deployable ? "·" : "—";
}

function stateLabel(r: Row) {
  if (r.alert) return "⚠ NEEDS YOU";
  if (r.state === "verifying") return "✓ verify";
  return r.state;
}

function Dashboard({ port, session }: { port: number; session: string }) {
  const { exit } = useApp();
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sel, setSel] = useState(0);
  const [flash, setFlash] = useState<string>("");
  const [confirmAbandon, setConfirmAbandon] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/state`);
        if (alive) {
          setSnap((await res.json()) as Snapshot);
          setErr(null);
        }
      } catch {
        if (alive) setErr("daemon not reachable — run `harness start`");
      }
    };
    void load();
    const t = setInterval(load, 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [port]);

  const rows = snap?.tickets ?? [];
  const current = rows[Math.min(sel, rows.length - 1)];

  const cmd = async (name: string, ticket: string) => {
    setFlash(`${name} ${ticket}…`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/cmd`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cmd: name, ticket, args: [] }),
      });
      const r = (await res.json()) as { ok: boolean; message: string };
      setFlash((r.ok ? "✓ " : "✗ ") + r.message.split("\n")[0]);
    } catch (e) {
      setFlash(`✗ ${(e as Error).message}`);
    }
  };

  useInput((input, key) => {
    if (input === "q") return exit();
    if (key.upArrow || input === "k") return setSel((s) => Math.max(0, s - 1));
    if (key.downArrow || input === "j") return setSel((s) => Math.min(rows.length - 1, s + 1));
    if (input === "p") return void cmd("poll", "");
    if (input === "g") return void cmd("grid", "");
    if (input === "G") return void cmd("ungrid", "");
    if (!current) return;
    const id = current.identifier;
    if (input !== "x") setConfirmAbandon(null);
    if (key.return) {
      if (current.pane_id) {
        spawnSync("tmux", ["select-window", "-t", current.pane_id]);
        spawnSync("tmux", ["select-pane", "-t", current.pane_id]);
      }
      return;
    }
    if (input === "s") return void cmd("ship", id);
    if (input === "v") return void cmd("take-deploy", id);
    if (input === "d") return void cmd("deploy", id);
    if (input === "r") return void cmd("restart", id);
    if (input === "n") return void cmd("nudge", id);
    if (input === "x") {
      if (confirmAbandon === id) {
        setConfirmAbandon(null);
        return void cmd("abandon", id);
      }
      setConfirmAbandon(id);
      setFlash(`press x again to abandon ${id}`);
    }
  });

  const nextPoll = snap ? Math.max(0, Math.round((snap.nextPollAt - Date.now()) / 1000)) : 0;
  const alerts = rows.filter((r) => r.alert).length;

  return (
    <Box flexDirection="column">
      <Text>
        <Text bold color="cyan">local-harness</Text>
        <Text>{snap ? `  ${snap.codingCount}/${snap.maxConcurrentAgents} coding · next poll ${nextPoll}s` : ""}</Text>
        {alerts > 0 ? <Text bold color="yellow">{`  ⚠ ${alerts} need you`}</Text> : null}
        {err ? <Text color="red">{`  ${err}`}</Text> : null}
      </Text>
      {snap?.lastPollError ? <Text color="red">{`poll error: ${snap.lastPollError.slice(0, 120)}`}</Text> : null}
      <Text> </Text>
      <Text dimColor>{"  " + pad("TICKET", 10) + pad("PROJECT", 16) + pad("STATE", 14) + pad("AGE", 6) + pad("PR", 7) + pad("DEPLOY", 14) + "NOTE"}</Text>
      {rows.length === 0 && <Text dimColor>  No tickets yet — move a Linear ticket to Todo in a configured project.</Text>}
      {rows.map((r, i) => {
        const selected = i === sel;
        const note = r.alert ?? r.note ?? "";
        const nudges = r.pendingNudges ? ` [${r.pendingNudges} msg queued — n]` : "";
        return (
          <Box key={r.identifier}>
            <Text color={selected ? "cyan" : undefined}>{selected ? "▶ " : "  "}</Text>
            <Text bold={selected}>{pad(r.identifier, 10)}</Text>
            <Text>{pad(r.project, 16)}</Text>
            <Text color={r.alert ? "yellow" : STATE_COLOR[r.state]} bold={!!r.alert}>
              {pad(stateLabel(r), 14)}
            </Text>
            <Text>{pad(age(r.created_at), 6)}</Text>
            <Text>{pad(r.pr_number ? `#${r.pr_number}` : "—", 7)}</Text>
            <Text color={r.holdsDeploy ? "green" : undefined}>{pad(deployCell(r), 14)}</Text>
            <Text color={r.alert ? "yellow" : "gray"}>{note.split("\n")[0].slice(0, 70) + nudges}</Text>
          </Box>
        );
      })}
      <Text> </Text>
      {current && (
        <Box flexDirection="column">
          <Text dimColor>{`${current.identifier}: ${current.title}`}</Text>
          {current.pr_url && <Text dimColor>{`PR ${current.pr_url}`}</Text>}
          {current.deployUrl && <Text dimColor>{`Deployed at ${current.deployUrl}`}</Text>}
        </Box>
      )}
      <Text> </Text>
      <Text dimColor>{"─".repeat(60)}</Text>
      <Text dimColor>enter jump · s ship · v deploy this one · d redeploy · n send queued msgs · r restart · x abandon · g grid / G ungrid · p poll · q quit UI</Text>
      {flash && <Text>{flash}</Text>}
      {snap && snap.events.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {snap.events.slice(0, 5).map((e, i) => (
            <Text key={i} dimColor>{`${new Date(e.at).toLocaleTimeString()}  ${e.ticket ?? "-"}  ${e.kind}  ${e.detail.split("\n")[0].slice(0, 80)}`}</Text>
          ))}
        </Box>
      )}
    </Box>
  );
}

export async function runDashboard() {
  const cfg = await loadConfig();
  const { waitUntilExit } = render(<Dashboard port={cfg.port} session={cfg.tmuxSession} />);
  await waitUntilExit();
}
