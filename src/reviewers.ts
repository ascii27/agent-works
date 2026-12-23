import { spawn } from "node:child_process";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ReviewConfig } from "./config.ts";
import type { Issue, Reviewer } from "./store.ts";
import type { Prepared } from "./mirror.ts";

export interface ReviewRequest {
  reviewer: Reviewer;
  model: string;
  ticket: { id: string; title: string; description: string };
  /** What CI says about the commit, in words. */
  ci: string;
  prepared: Prepared;
}
export type ReviewOutcome =
  | { ok: true; issues: Issue[]; dropped: number; promptVersion: string; tools: Record<string, string>; notes: string[] }
  | { ok: false; error: string };
export interface Reviewers {
  /** Never rejects: anything short of a well-formed verdict is `ok: false`. */
  run(r: ReviewRequest, onStep: (text: string) => void, signal: AbortSignal): Promise<ReviewOutcome>;
}

const MAX_OUTPUT = 5_000_000;
const isStr = (x: unknown): x is string => typeof x === "string";
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function parseIssue(x: unknown): Issue | null {
  if (!isObj(x) || !isStr(x.file) || !isStr(x.title) || !isStr(x.detail) || !Number.isInteger(x.line)) return null;
  if (x.severity !== "high" && x.severity !== "medium" && x.severity !== "low") return null;
  return { severity: x.severity, file: x.file, line: x.line as number, title: x.title, detail: x.detail };
}

function parseResult(x: Record<string, unknown>): ReviewOutcome | null {
  if (!Array.isArray(x.issues) || !Number.isInteger(x.dropped) || !isStr(x.promptVersion)) return null;
  if (!Array.isArray(x.notes) || !x.notes.every(isStr) || !isObj(x.tools) || !Object.values(x.tools).every(isStr)) return null;
  const issues = x.issues.map(parseIssue);
  if (issues.some((i) => !i)) return null;
  return { ok: true, issues: issues as Issue[], dropped: x.dropped as number, promptVersion: x.promptVersion, tools: x.tools as Record<string, string>, notes: x.notes };
}

/** Runs deploy/review/aw-review.py on the review VM: the reviewer's key logs in as its user, whose shell is the script. */
export function sshReviewers(cfg: ReviewConfig, spawnFn: typeof spawn = spawn): Reviewers {
  return {
    run: (r, onStep, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve({ ok: false, error: "aborted" });
        const p = spawnFn(
          "ssh",
          ["-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10",
            "-o", "ServerAliveInterval=15", "-i", join(cfg.keyDir, `aw-review-${r.reviewer}`), `${r.reviewer}@${cfg.host}`],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        let over = false;
        const end = (o: ReviewOutcome) => {
          if (over) return;
          over = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          resolve(o);
        };
        /** Ends the run without waiting for the process: something it started may still hold the pipes. */
        const stop = (error: string) => {
          end({ ok: false, error });
          p.kill("SIGKILL");
          p.stdout!.destroy();
          p.stderr!.destroy();
        };
        const abort = () => stop("aborted");
        signal.addEventListener("abort", abort);
        const timer = setTimeout(() => stop(`timed out after ${cfg.timeoutMin} min`), cfg.timeoutMin * 60_000);

        let result: ReviewOutcome | null = null, failure: string | null = null, malformed = false, size = 0, rest = "", err = "";
        const line = (l: string) => {
          if (!l.trim()) return;
          let x: unknown;
          try {
            x = JSON.parse(l);
          } catch {
            malformed = true;
            return;
          }
          if (!isObj(x)) malformed = true;
          else if (x.type === "step" && isStr(x.text)) onStep(x.text.slice(0, 500));
          else if (x.type === "error" && isStr(x.message)) failure = x.message.slice(0, 500);
          else if (x.type === "result" && !result && (result = parseResult(x))) return;
          else malformed = true;
        };
        const utf8 = new StringDecoder("utf8");
        p.stdout!.on("data", (d: Buffer) => {
          if (over) return;
          if ((size += d.length) > MAX_OUTPUT) return stop("too much output from the reviewer");
          const lines = (rest + utf8.write(d)).split("\n");
          rest = lines.pop()!;
          lines.forEach(line);
        });
        p.stderr!.on("data", (d: Buffer) => { err = (err + d.toString("utf8")).slice(-2000); });
        p.on("error", (e) => end({ ok: false, error: e.message }));
        p.on("close", (code) => {
          if (over) return;
          line(rest + utf8.end());
          const why = err.trim().split("\n").at(-1) ?? "";
          if (failure) end({ ok: false, error: failure });
          else if (code === 255) end({ ok: false, error: `review VM unreachable: ${why}` });
          else if (code !== 0) end({ ok: false, error: `the reviewer failed (exit ${code}) ${why}`.trim() });
          else if (malformed) end({ ok: false, error: "malformed output from the reviewer" });
          else end(result ?? { ok: false, error: "the reviewer ended without a result" });
        });
        p.stdin!.on("error", () => {}); // the script may refuse before it has read the bundle; its exit says why
        const { sha, base, bundle } = r.prepared;
        p.stdin!.write(JSON.stringify({ v: 1, reviewer: r.reviewer, model: r.model, sha, base, ticket: r.ticket, ci: r.ci }) + "\n");
        p.stdin!.end(bundle);
      }),
  };
}
