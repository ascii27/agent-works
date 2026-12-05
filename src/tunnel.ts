import { spawn as realSpawn, type ChildProcess } from "node:child_process";

const RESTART_MS = 5000;
const UP_AFTER_MS = 3000;

/**
 * Keeps a reverse SSH tunnel from the dev VM's 127.0.0.1:<agentPort> to the daemon's agent port here,
 * so the agents' hook and `harness` CLI reach the daemon. A dedicated long-lived connection (no ControlMaster).
 * Restarts ssh 5 s after it exits; once a start has held for 3 s, calls onUp (spool replay).
 */
export function superviseTunnel(o: {
  dest: string;
  agentPort: number;
  onUp: () => Promise<void>;
  spawn?: typeof realSpawn;
  log: (s: string) => void;
}): { stop(): void } {
  const spawn = o.spawn ?? realSpawn;
  const args = [
    "-N",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ConnectTimeout=10",
    "-o", "BatchMode=yes",
    "-R", `127.0.0.1:${o.agentPort}:127.0.0.1:${o.agentPort}`,
    o.dest,
  ];
  let child: ChildProcess | null = null;
  let restart: NodeJS.Timeout | null = null;
  let stopped = false;
  let failing = false; // log a run of failed restarts once, not every 5 s

  const start = () => {
    restart = null;
    if (stopped) return;
    const c = spawn("ssh", args, { stdio: ["ignore", "ignore", "pipe"] });
    child = c;
    let stderr = "";
    c.stderr?.on("data", (d) => (stderr = (stderr + d).slice(-1000)));
    const up = setTimeout(() => {
      if (child !== c || stopped) return;
      failing = false;
      o.log(`Agent tunnel to ${o.dest} is up`);
      o.onUp().catch((e) => o.log(`Spool replay from ${o.dest} failed: ${(e as Error).message}`));
    }, UP_AFTER_MS);
    const down = (why: string) => {
      if (child !== c) return; // already handled (error then exit)
      child = null;
      clearTimeout(up);
      if (stopped) return;
      if (!failing) o.log(`Agent tunnel to ${o.dest} is down (${why}${stderr.trim() ? `: ${stderr.trim()}` : ""}); retrying every ${RESTART_MS / 1000}s`);
      failing = true;
      restart = setTimeout(start, RESTART_MS);
    };
    c.once("exit", (code, signal) => down(signal ? `signal ${signal}` : `exit ${code}`));
    c.once("error", (e) => down(e.message));
  };

  start();
  return {
    stop() {
      stopped = true;
      if (restart) clearTimeout(restart);
      restart = null;
      child?.kill();
    },
  };
}
