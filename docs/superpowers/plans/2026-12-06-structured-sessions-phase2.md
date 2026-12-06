# Cloud Agents, Phase 2: structured sessions and the activity view — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Coding agents run as Agent SDK sessions owned by a runner on the dev VM instead of interactive Claude in tmux, and the board shows a live activity view instead of a terminal (ASC-122, ASC-123).

**Architecture:** A `SessionRunner` (one SDK `query()` per ticket) logs every message as a numbered event and holds pending `canUseTool` asks. On dev it is wrapped in a token-protected HTTP server (`agent-works-runner`, 127.0.0.1:7880) that control reaches through an `-L` forward on the tunnel's SSH connection; in Mac mode the daemon uses it in-process. Both satisfy one `Sessions` interface, which replaces `Tmux` in `Harness`. The harness pumps events with a long poll, maps them onto today's ticket logic (asks, denials, stops, work), and appends them to a per-ticket activity file that `readTimeline` reads.

**Tech Stack:** Node ≥24 + tsx (no build), `node:test`, `@anthropic-ai/claude-agent-sdk` (0.3.x, bundled Claude executable), OpenSSH (`-R` + `-L`), systemd user units, vanilla ES modules on the board.

**Spec:** `docs/superpowers/specs/2026-12-05-cloud-agents-design.md`, sections "The board without the terminal" and "Phase 2 design: structured sessions". Phase 1 plan: `docs/superpowers/plans/2026-12-05-cloud-agents-phase1.md`.

## Global Constraints

- Dev authenticates Claude only with `CLAUDE_CODE_OAUTH_TOKEN` read from `~/.agent-works/claude-oauth-token` by the runner at session start; the runner deletes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from the session env and never sets `apiKeySource`/`apiKeyHelper`. `model` comes from config (`claude.extraArgs` `--model X` → SDK `model: X`).
- Runner listens on `127.0.0.1` only, port `cfg.dev.runnerPort` (default `7880`); every request needs header `authorization: Bearer <token>` matching `~/.agent-works/runner-token` (0600). Wrong or missing token → 401, compared with `crypto.timingSafeEqual`.
- Ship and deploy are never runner operations; the agent port's command list is unchanged.
- "Always allow" is never offered or sent: permission results never carry `updatedPermissions`.
- Session env always has `HARNESS_TICKET`, `HARNESS_PORT=<agentPort>` and `<agentWorks>/bin` first on `PATH`, so the agents' `harness` CLI keeps working.
- Sessions load `settingSources: ["user", "project", "local"]` (CLAUDE.md files) plus the generated `settings.json` (allow rules only, no hooks), `permissionMode` from config, `systemPrompt: { type: "preset", preset: "claude_code", append: <brief.md> }`.
- The carry-on policy (`carryOn`, `CARRY_ON_MAX`), nudge rules, Eva's message format and every board request passing `sameOrigin()` + the web key are unchanged.
- Secrets are piped into 0600 files over SSH; never on a command line, never printed, never committed.
- Run `npm test` and `npm run typecheck` before every commit.

## Review Focus

1. **Control restarts or the tunnel drops while an ask is pending** → after catch-up the ticket still shows the ask and answering it reaches the waiting session. Test in Task 3 (client resumes from cursor, sees `ask` without `ask-resolved`) and Task 5 (`pumpEvents` from cursor 0 twice restores the same ask, no duplicate alerts).
2. **The same event delivered twice** (retry after a timeout) → handled once: the harness ignores `seq <= cursor`. Test in Task 5.
3. **Answering an ask that the session already resolved or that belongs to a dead session** → `CmdResult.ok=false` with "already answered" / "no running session", never a throw out of the web handler. Test in Task 2 (runner rejects unknown requestId) and Task 6.
4. **A message sent while a turn is running** → queued by the SDK and delivered after the turn, not lost; nudges still wait for idle. Test in Task 2 (two `send` calls during a turn both reach the fake query in order).
5. **Runner restarted (dev reboot)** → every live ticket gets `SESSION_DOWN_ALERT` once, Restart resumes with the stored `session_id` (`resume` set, no new kickoff prompt). Test in Task 6.

---

### Task 1: `Sessions` types and the in-process `SessionRunner`

**Files:**
- Create: `src/sessions.ts`
- Modify: `package.json` (add `"@anthropic-ai/claude-agent-sdk": "^0.3.337"`)
- Test: `test/sessions.test.ts`

**Interfaces:**
- Produces (all in `src/sessions.ts`):
  ```ts
  export interface StartOpts {
    id: string;              // ticket identifier, e.g. "ASC-120"
    sessionId: string;       // Claude session UUID (tickets.session_id)
    resume: boolean;         // true → SDK `resume: sessionId`, no prompt sent
    cwd: string; prompt?: string; appendSystemPrompt?: string;
    settingsPath: string; permissionMode: string; model?: string;
    env: Record<string, string>;
  }
  export type SessionEvent = { seq: number; at: number; id: string } & (
    | { kind: "sdk"; msg: any }                                         // an SDKMessage, verbatim
    | { kind: "ask"; requestId: string; tool: string; input: Record<string, unknown> }
    | { kind: "ask-resolved"; requestId: string }
    | { kind: "exited"; error?: string });
  export type SessionStatus = "running" | "idle" | "exited";
  export type PermissionAnswer =
    | { behavior: "allow"; updatedInput?: Record<string, unknown> }
    | { behavior: "deny"; message: string };
  export interface Sessions {
    start(o: StartOpts): Promise<void>;
    send(id: string, text: string): Promise<void>;
    answer(id: string, requestId: string, a: PermissionAnswer): Promise<boolean>; // false = no such pending ask
    interrupt(id: string): Promise<void>;
    stop(id: string): Promise<void>;
    list(): Promise<Record<string, SessionStatus>>;
    events(after: number, waitMs: number): Promise<SessionEvent[]>;
  }
  export class SessionRunner implements Sessions {
    constructor(o: { logFile: string; query?: typeof import("@anthropic-ai/claude-agent-sdk").query; tokenFile?: string });
  }
  ```

- [ ] **Step 1: Write the failing tests** in `test/sessions.test.ts` with a fake `query` (an async generator driven by a test-controlled queue that records its `options` and the user messages it receives, and calls `options.canUseTool` on demand):
  - `start sends the kickoff prompt and logs sdk events with increasing seq` — after the fake yields `{type:"system",subtype:"init"}` and `{type:"result",subtype:"success"}`, `events(0, 0)` returns two `sdk` events with `seq` 1 and 2 and `list()` gives `{ "ASC-1": "idle" }`.
  - `resume passes resume and sends no prompt` — `options.resume === sessionId`, no user message received.
  - `canUseTool becomes an ask; answer resolves it once` — fake calls `canUseTool("Bash", {command:"ls"})`; events show `ask` with a `requestId`; `answer(id, requestId, {behavior:"allow"})` → `true`, the fake receives `{behavior:"allow", updatedInput:{command:"ls"}}`, an `ask-resolved` event follows; a second `answer` → `false`.
  - `messages during a turn queue in order` — two `send` calls while status is `running` reach the fake in order.
  - `the env has the OAuth token and no API key` — with `tokenFile` containing `tok` and `process.env.ANTHROPIC_API_KEY` set, `options.env.CLAUDE_CODE_OAUTH_TOKEN === "tok"` and `options.env.ANTHROPIC_API_KEY === undefined`.
  - `a crashed query logs exited with the error and lists exited`.
  - `events(after, waitMs) waits for the next event` — resolves early when an event arrives, returns `[]` after `waitMs`.
  - `seq continues after a restart` — a new `SessionRunner` on the same `logFile` numbers the next event `lastSeq + 1`, and `events(0,0)` returns the old ones.
- [ ] **Step 2: Run** `node --import tsx --test test/sessions.test.ts` — expected FAIL (module missing).
- [ ] **Step 3: Implement `SessionRunner`.** One SDK `query({ prompt: inputStream, options })` per session where `inputStream` is an async iterable fed by `send` (`{type:"user", message:{role:"user", content:text}, parent_tool_use_id:null, session_id}`); options: `cwd`, `resume` or `sessionId`, `model`, `permissionMode`, `settings: settingsPath`, `settingSources: ["user","project","local"]`, `systemPrompt` preset+append, `env`, `canUseTool`. `canUseTool` creates a `requestId` (`randomUUID()`), logs `ask`, and awaits the answer; an `allow` without `updatedInput` gets the original input; the ask is resolved as deny (`"Session stopped"`) when the session stops. Status: `running` from a send/start until a `result` message, then `idle`; `exited` when the generator ends or throws. Log = append-only JSONL; read back on construction to restore `seq` and serve `events`. Keep the last 5000 events in memory for `events()`; older ones are only on disk.
- [ ] **Step 4: Run** the test file — expected PASS. Then `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `[ASC-122] SessionRunner: Agent SDK sessions with a numbered event log`.

### Task 2: Runner HTTP server, client and `bin/agent-works-runner.mjs`

**Files:**
- Create: `src/runner-http.ts`, `bin/agent-works-runner.mjs`
- Test: `test/runner-http.test.ts`

**Interfaces:**
- Consumes: `Sessions`, `SessionRunner`, `StartOpts`, `PermissionAnswer`, `SessionEvent` (Task 1).
- Produces:
  ```ts
  export function runnerServer(s: Sessions, token: string): import("node:http").Server;
  export function remoteSessions(o: { baseUrl: string; tokenFile: string; fetch?: typeof fetch }): Sessions;
  ```
  Routes (JSON bodies): `POST /sessions/:id/start` (StartOpts), `POST /sessions/:id/send {text}`, `POST /sessions/:id/answer {requestId, answer}` → `{ok:boolean}`, `POST /sessions/:id/interrupt`, `POST /sessions/:id/stop`, `GET /sessions` → `{sessions}`, `GET /events?after=N&wait=MS` (wait capped at 25000) → `{events}`. `:id` must match `^[A-Z][A-Z0-9]*-\d+$`.

- [ ] **Step 1: Write the failing tests** (real server on an ephemeral loopback port, `SessionRunner` with the Task 1 fake query):
  - `every route round-trips through remoteSessions` (start → events show init; send; answer → true/false; list).
  - `wrong or missing token is 401 and the client throws "runner refused the token"`.
  - `a bad ticket id is 400`.
  - `the client throws "runner unreachable" when nothing listens` (so the harness can treat it as host-unreachable).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** server and client; the client reads the token file per call (rotation without restart). `bin/agent-works-runner.mjs` (plain JS launcher like `bin/harness.mjs`) starts `runnerServer(new SessionRunner({ logFile: ~/.agent-works/runner/events.jsonl, tokenFile: ~/.agent-works/claude-oauth-token }), token)` on `127.0.0.1:${AW_RUNNER_PORT ?? 7880}`, refusing to start if `~/.agent-works/runner-token` is missing or not 0600.
- [ ] **Step 4: Run** — PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `[ASC-122] Runner HTTP server and client`.

### Task 3: Config, tunnel forward and setup scripts

**Files:**
- Modify: `src/config.ts` (`dev.runnerPort`, default 7880), `src/tunnel.ts` (add `-L 127.0.0.1:<runnerPort>:127.0.0.1:<runnerPort>`), `deploy/vm/dev-setup.sh` (install `agent-works-runner.service`, a systemd user unit running `bin/agent-works-runner.mjs`, `Restart=always`), `deploy/vm/control-setup.sh` (check `runner-token` exists, 0600), `docs/cloud-runbook.md` (create the token once on control, pipe it to dev; checks: `curl` with and without the token on dev; the `-L` port listening on control)
- Test: `test/config.test.ts`, `test/agentport.test.ts` (tunnel args)

**Interfaces:**
- Produces: `cfg.dev.runnerPort: number`; `superviseTunnel` args include both `-R` agent port and `-L` runner port.

- [ ] **Step 1: Failing tests:** `runnerPort defaults to 7880 and reads dev.runnerPort`; `tunnel args forward the runner port with -L on loopback only` (assert exact `"-L", "127.0.0.1:7880:127.0.0.1:7880"`).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**; the runbook's token step: `openssl rand -hex 32 | (umask 077; cat > ~/.agent-works/runner-token)` on control, then `ssh aw-control.exe.xyz 'cat ~/.agent-works/runner-token' | ssh aw-dev.exe.xyz '(umask 077; cat > ~/.agent-works/runner-token)'`.
- [ ] **Step 4: Run** — PASS; `bash -n deploy/vm/*.sh`; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `[ASC-122] Runner service on dev, reached through the tunnel`.

### Task 4: Harness starts, resumes and checks sessions instead of tmux panes

**Files:**
- Modify: `src/harness.ts` (Deps `tmux` → `sessions: Sessions`; `writeSessionFiles`, `launchWindow` → `launchSession(t, resume)`, `restart`, `tick`, `pane()`/`killAgentPane` → `sessions.stop`, remove `grid`/`ungrid`/`BLOCKING_PROMPTS`/`launch.sh`/`DEV_TOKEN`), `src/daemon.ts` (build `remoteSessions` when `cfg.dev`, else an in-process `SessionRunner` with `logFile` under `HARNESS_HOME/runner`), `src/store.ts` (`kv` table: `getKv(key)`, `setKv(key, value)`; keep the `pane_id` column, unused), `src/view.ts` (`hasPane` → `hasSession: t.state not in done/abandoned/failed`)
- Test: `test/harness.test.ts` (replace `FakeTmux` with `FakeSessions implements Sessions`)

**Interfaces:**
- Consumes: `Sessions`, `StartOpts`, `SessionStatus` (Task 1).
- Produces: `Harness` constructor `Deps.sessions`; `private launchSession(t: Ticket, resume: boolean): Promise<void>`; `settings.json` contains `{ permissions }` only (no `hooks`).

- [ ] **Step 1: Failing tests** (adapt the existing start/restart/tick tests, keeping their names where the behavior is the same):
  - `start launches a session with the brief, kickoff and config` — `FakeSessions.started[0]` has `resume:false`, `prompt` = `kickoffPrompt(id)`, `appendSystemPrompt` = the brief, `model:"opus"` from `extraArgs`, `permissionMode` from config, env `HARNESS_TICKET`/`HARNESS_PORT`, and `settings.json` has no `hooks` key.
  - `restart resumes the same session id without a prompt`.
  - `tick alerts SESSION_DOWN_ALERT once when the runner no longer lists the session` (and after a runner restart: every live ticket, once each).
  - `tick logs host-unreachable once when list() throws and changes no ticket`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** `extraArgs` keeps passing through for the model only: parse `--model X` out of it; other flags are dropped with a one-time `store.log(null, "config", "claude.extraArgs ignored: …")`.
- [ ] **Step 4: Run** — PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `[ASC-122] Harness runs agents as runner sessions`.

### Task 5: Event pump: asks, denials, stops and work from session events

**Files:**
- Modify: `src/harness.ts` (new `pumpEvents()` loop started by the daemon; `onSessionEvent(e)` replaces `onHook`'s cases; `onStop` unchanged in policy), `src/daemon.ts` (start the pump; remove `/hook` handling and spool replay), `src/agentport.ts` (drop `POST /hook` and `replayRemoteSpool`)
- Delete: `bin/harness-hook.mjs`, `src/mirror.ts`, `test/mirror.test.ts`
- Test: `test/harness.test.ts`, `test/agentport.test.ts`

**Interfaces:**
- Consumes: `SessionEvent` (Task 1), `Sessions.events` (Task 1/2).
- Produces: `Harness.pumpEvents(signal: AbortSignal): Promise<void>` (loops `events(cursor, 25000)`; on throw waits 5 s; cursor in kv `runner_cursor`); `Harness.onSessionEvent(e: SessionEvent): Promise<void>`; `Ask` permission variant gains `requestId?: string` (absent for `blocked`); question variant gains `requestId: string`.
  Mapping: `sdk` `system/init` → log `session-start`; `sdk` `assistant` with a `tool_use` or `user` with a `tool_result` → today's PostToolUse (carry-on `worked`, clear alert/ask); `sdk` `system/permission_denied` → `denied`; `sdk` `result` → `onStop`; `ask` with `tool==="AskUserQuestion"` → question ask, else permission ask, `busy:1`; `ask-resolved` matching the stored `requestId` → clear ask; `exited` → `SESSION_DOWN_ALERT`. Every event for a ticket is appended to `sessions/<id>/activity.jsonl` on control (Task 7 reads it) before handling. Events for unknown tickets are skipped.

- [ ] **Step 1: Failing tests:** one per mapping line above, plus `an event at or below the cursor is ignored`, `pumping from 0 twice restores the same ask with no second alert log`, `a denial then result becomes a blocked ask (ASC-104 behavior unchanged)`, `the agent port no longer serves /hook (404)`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `[ASC-122] Session events replace Claude hooks`.

### Task 6: Answers, messages, nudges and Stop go to the session

**Files:**
- Modify: `src/harness.ts` (`answerQuestion`, `answerPermission`, `permissionChoices`, `sendMessage`, `deliverNudges`, new `interrupt(id)`; delete `sendKeys`, `screen`, `permissionOptions`, `ALLOWED_KEYS`), `src/eva.ts` (`AgentControl` interface: drop the pane-alive wording; multi-select questions accepted), `src/web.ts` (`/api/act` gains `interrupt`; remove `keys`)
- Test: `test/harness.test.ts`, `test/eva.test.ts`

**Interfaces:**
- Consumes: `Sessions.answer/send/interrupt`, `Ask.requestId` (Task 5).
- Produces:
  - `answerQuestion(id, answers: { option?: number; options?: number[]; text?: string }[])` → `sessions.answer(id, requestId, { behavior: "allow", updatedInput: { ...input, answers: { [question]: label | labels.join(", ") | text } } })`.
  - `permissionChoices(id)` → always `BLOCKED_CHOICES` (`1 Yes`, `2 No`).
  - `answerPermission(id, 1|2, message?)`: blocked → `send(blockedAnswer(...))` as today; otherwise Yes → `{behavior:"allow"}`, No → `{behavior:"deny", message: message?.trim() || "Michael said no. Tell me what you'll do instead."}`.
  - `sendMessage(id, text)` → `sessions.send`; `deliverNudges` sends when `!busy && !alert` (the tmux quiet-time check is gone).
  - `interrupt(id): Promise<CmdResult>` → `sessions.interrupt`, log `interrupted`.

- [ ] **Step 1: Failing tests:** `a single-choice answer sends the option label`, `a multi-select answer sends labels joined with ", "`, `a typed answer sends the text`, `answering twice says already answered`, `Yes allows with the original input`, `No denies with the message`, `permission choices are Yes and No only`, `answering when the runner says no such ask returns ok:false "already answered"`, `answering with no running session returns ok:false "no running Claude session"`, `nudges wait while busy and go when idle`, `interrupt calls the runner`; in `test/eva.test.ts`: `[[answer]] on a multi-select question answers it` and the existing permission tests updated to two choices.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `[ASC-122] Answers and messages go to the session as structured input`.

### Task 7: Activity view on the board (ASC-123)

**Files:**
- Modify: `src/transcript.ts` (`readTimeline` reads `activity.jsonl` lines: `sdk` messages as today's transcript lines; `ask` → `{kind:"harness", text:"Asked: …"}`; `ask-resolved` → `"Answered"`; `exited` → `"Session ended"`), `src/harness.ts` (`transcriptFile(t)` → `join(this.home, "sessions", id, "activity.jsonl")`; drop `syncTranscript`, `transcript_path` writes), `src/web.ts` (remove `/api/screen`, `xterm.*` assets), `web/app.js` (remove the terminal tab and `term` code; timeline tab renamed "Activity", polls every 2 s while open; multi-select questions get checkboxes; a Stop button posts `interrupt` while `busy`), `web/index.html`, `web/app.css`, `package.json` (drop `@xterm/xterm`)
- Test: `test/transcript.test.ts` (new)

**Interfaces:**
- Consumes: the activity file written in Task 5; `interrupt` act (Task 6).
- Produces: `readTimeline(file: string | null): TimelineEvent[]` unchanged in signature.

- [ ] **Step 1: Failing tests:** `sdk assistant text and tool_use become assistant and tools steps`, `a tool_result marks its step ok or failed`, `ask and ask-resolved become harness steps`, `a missing file is an empty timeline`, `lastAssistantText reads the last assistant text from an activity file`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**, keeping the industrial look (`docs/superpowers/specs/2026-11-29-web-ui-design.md`).
- [ ] **Step 4: Run** — PASS; `npm test && npm run typecheck`; run the board locally (`harness start` with no `dev:`), open a card: Activity fills, no terminal tab, Stop visible while busy.
- [ ] **Step 5: Commit** `[ASC-123] Board activity view replaces the terminal view`.

### Task 8: Remove the Ink dashboard and the tmux layer

**Files:**
- Delete: `src/dashboard.tsx`, `src/tmux.ts`, `bin/harness-alerts.mjs` (if only the tmux status line uses it)
- Modify: `src/cli.ts` (`harness start` runs the daemon in a detached tmux window `daemon` in Mac mode only and prints the board URL; `dashboard`, `grid`, `ungrid`, `focus` commands removed), `src/settings.ts`/`web/settings.js`/`src/web.ts` (`tmuxSession` setting removed), `package.json` (drop `ink`, `react`, `@types/react`), `README.md`, `CLAUDE.md` (sessions are runner sessions; remove the keystroke-verification paragraph and tmux mentions), `docs/cloud-runbook.md` (remove `AW_TRUST_REPOS`/trust checks; add "Restart a session by hand": stop it on the board, then `claude --resume <id>` in the worktree)
- Test: existing suite

- [ ] **Step 1:** `grep -rn "tmux\|dashboard\|ink\|xterm\|pane" src web bin test` lists only intended leftovers (the `pane_id` column, the Mac-mode daemon window).
- [ ] **Step 2: Run** `npm test && npm run typecheck` — PASS.
- [ ] **Step 3: Commit** `[ASC-122] Remove the Ink dashboard and tmux sessions`.

### Task 9: Cutover on the VMs (with Michael)

Not an agent task. No tickets may be active (finish or pause them first).

- [ ] Merge after Michael's approval; on control `bash deploy/vm/control-setup.sh`; create and copy `runner-token` (runbook); on dev, before the runner starts, `tmux kill-server` (the old interactive sessions would otherwise be resumed beside the runner: two writers on one session); then on dev `git pull --ff-only && npm ci && GIT_NAME="Agent Work" GIT_EMAIL=<your email> bash deploy/vm/dev-setup.sh` (the script requires both); `systemctl --user status agent-works-runner` active on dev. Re-running `dev-setup.sh` later restarts the runner and ends every running agent session: do it when the board is quiet, then press Restart on each ticket.
- [ ] Checks, results recorded in the runbook: token refusal (`curl` without the token → 401); control lists sessions through the forward; one real ticket end to end (Activity view live, an ask answered from the board, one from Slack, carry-on, deploy, ship, base redeploy); `ssh exe.dev restart aw-dev` → session-down alert, Restart resumes the conversation; kill the tunnel mid-turn → nothing lost after reconnect.
- [ ] Mark ASC-122 and ASC-123 Done after Michael confirms.

---

## Self-review notes

- Spec coverage: runner + SDK (T1–2), token + loopback + forward (T2–3), event log and cursor (T1, T5), replacements list (T4–6), trust boundary unchanged (no code: Global Constraints), lifetime/resume (T4), activity view and removals (T7–8), setup-token verification (done before planning; re-checked in T9).
- Types: `Sessions`, `SessionEvent`, `PermissionAnswer`, `StartOpts` defined in T1 and used unchanged in T2–7; `Ask.requestId` added in T5, used in T6.
