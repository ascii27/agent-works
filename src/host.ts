import { mkdir, readFile, rm as fsRm, stat, writeFile as fsWriteFile, open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exec as realExec, run as realRun } from "./exec.ts";
import type { ExecOpts, ExecResult } from "./exec.ts";
import { HARNESS_HOME } from "./config.ts";

/** Single-quote a string for POSIX sh. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** One shell line that runs cmd with every argument quoted, optionally in a cwd and with extra env. */
export function remoteCommand(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): string {
  const envPairs = Object.entries(opts.env ?? {}).map(([k, v]) => shq(`${k}=${v}`));
  const body = [...(envPairs.length ? ["env", ...envPairs] : []), shq(cmd), ...args.map(shq)].join(" ");
  return opts.cwd ? `cd ${shq(opts.cwd)} && ${body}` : body;
}

/** Where commands and files live: this machine, or a remote one over one persistent SSH connection. */
export interface Host {
  /** "local" or the ssh destination, for messages. */
  name: string;
  exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult>; // never throws
  run(cmd: string, args: string[], opts?: ExecOpts): Promise<string>; // throws like exec.ts run()
  readFile(path: string): Promise<string | null>; // null if missing
  writeFile(path: string, content: string, mode?: number): Promise<void>; // creates parent dirs
  exists(path: string): Promise<boolean>;
  size(path: string): Promise<number | null>;
  /** Bytes [from, end) of a file, as utf8. */
  readFrom(path: string, from: number): Promise<string>;
  rm(path: string): Promise<void>;
  /** Absolute paths on the host. */
  paths: { home: string; harnessHome: string; agentWorks: string; node: string };
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

export const localHost: Host = {
  name: "local",
  exec: realExec,
  run: realRun,
  async readFile(path) {
    try {
      return await readFile(path, "utf8");
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  },
  async writeFile(path, content, mode) {
    await mkdir(dirname(path), { recursive: true });
    await fsWriteFile(path, content, mode === undefined ? undefined : { mode });
  },
  async exists(path) {
    return (await this.size(path)) !== null;
  },
  async size(path) {
    try {
      return (await stat(path)).size;
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  },
  async readFrom(path, from) {
    const fh = await open(path, "r");
    try {
      const { size } = await fh.stat();
      const buf = Buffer.alloc(Math.max(0, size - from));
      const { bytesRead } = await fh.read(buf, 0, buf.length, from);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }
  },
  async rm(path) {
    await fsRm(path, { force: true });
  },
  paths: { home: homedir(), harnessHome: HARNESS_HOME, agentWorks: REPO_ROOT, node: process.execPath },
};

export function sshHost(o: { dest: string; userHome: string; node?: string; exec?: typeof realExec }): Host {
  const doExec = o.exec ?? realExec;
  const sshArgs = [
    "-o", "BatchMode=yes",
    "-o", "ControlMaster=auto",
    "-o", "ControlPath=~/.ssh/aw-%C",
    "-o", "ControlPersist=600",
    "-o", "ServerAliveInterval=15",
    "-o", "ConnectTimeout=10",
    o.dest,
    "--",
  ];

  /** Run a ready-made shell line on the remote. Exit 255 means ssh itself failed. */
  const sh = async (script: string, opts: ExecOpts = {}): Promise<ExecResult> => {
    // cwd/env are already part of the script; ssh itself runs here with the plain environment.
    const r = await doExec("ssh", [...sshArgs, script], { input: opts.input, timeoutMs: opts.timeoutMs });
    if (r.code === 255) throw new Error(`${o.dest} unreachable: ${(r.stderr || r.stdout).trim()}`);
    return r;
  };

  const remoteEnv = (env?: NodeJS.ProcessEnv) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env ?? {})) if (v !== undefined) out[k] = v;
    return out;
  };

  const host: Host = {
    name: o.dest,
    async exec(cmd, args, opts = {}) {
      try {
        return await sh(remoteCommand(cmd, args, { cwd: opts.cwd, env: remoteEnv(opts.env) }), opts);
      } catch (e) {
        return { code: 255, stdout: "", stderr: (e as Error).message };
      }
    },
    async run(cmd, args, opts = {}) {
      const r = await sh(remoteCommand(cmd, args, { cwd: opts.cwd, env: remoteEnv(opts.env) }), opts);
      if (r.code !== 0) {
        throw new Error(`${cmd} ${args.join(" ")} failed (${r.code}) on ${o.dest}: ${(r.stderr || r.stdout).trim()}`);
      }
      return r.stdout.trim();
    },
    async readFile(path) {
      const r = await sh(remoteCommand("cat", [path]));
      return r.code === 0 ? r.stdout : null;
    },
    async writeFile(path, content, mode) {
      const umask = mode === undefined ? "" : `umask ${(~mode & 0o077).toString(8).padStart(3, "0")} && `;
      const chmod = mode === undefined ? "" : ` && chmod ${mode.toString(8)} ${shq(path)}`;
      const r = await sh(`mkdir -p ${shq(dirname(path))} && ${umask}cat > ${shq(path)}${chmod}`, { input: content });
      if (r.code !== 0) throw new Error(`write ${path} on ${o.dest} failed (${r.code}): ${r.stderr.trim()}`);
    },
    async exists(path) {
      return (await sh(remoteCommand("test", ["-e", path]))).code === 0;
    },
    async size(path) {
      const r = await sh(remoteCommand("stat", ["-c", "%s", path]));
      return r.code === 0 ? Number(r.stdout.trim()) : null;
    },
    async readFrom(path, from) {
      const r = await sh(remoteCommand("tail", ["-c", `+${from + 1}`, path]));
      if (r.code !== 0) throw new Error(`read ${path} on ${o.dest} failed (${r.code}): ${r.stderr.trim()}`);
      return r.stdout;
    },
    async rm(path) {
      await sh(remoteCommand("rm", ["-f", path]));
    },
    paths: {
      home: o.userHome,
      harnessHome: `${o.userHome}/.agent-works`,
      agentWorks: `${o.userHome}/agent-works`,
      node: o.node ?? "node",
    },
  };
  return host;
}
