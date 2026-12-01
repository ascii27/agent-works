# Agent Works

A TypeScript daemon (Node ≥24, run via tsx, no build step) that turns Linear Todo tickets into interactive `claude` sessions in tmux worktrees and shepherds them through PR → exe.dev deploy → user verification → CI → squash-merge. Design: `docs/superpowers/specs/2026-11-25-local-harness-design.md`.

- Config is YAML at `~/.agent-works/config.yaml` (projects keyed by Linear project name → repo). Deploys are NOT in config: a repo opts in by committing an executable `.harness/deploy`.

- Core logic lives in `src/harness.ts` (`Harness` class). External systems sit behind injectable deps (`LinearApi`, `Tmux`, `gh`, `shell`), so tests use fakes with a real git repo.
- Never merge without user approval. Approval means dashboard `s`, `harness ship`, or the user telling the agent "ship it".
- Only the `bin/harness-hook.mjs` hook stays plain JS, so it starts fast and never blocks Claude.
- The web board ("Agent Works", `web/` + `src/web.ts`) has no build step: vanilla ES modules. Its look is set (industrial theme, Eva-style robots); see `docs/superpowers/specs/2026-11-29-web-ui-design.md`. Every request must pass `sameOrigin()` and the web key, because the board can type into Claude sessions.
- Settings (`src/settings.ts`, `web/settings.js`) edit config.yaml in place with the `yaml` Document API so comments survive; the daemon watches the file and applies changes via `Harness.applyConfig`, which mutates `cfg` in place (the poll loop and Linear client hold references). Port, tmux session and worktree root only change on restart.
- Cards answer Claude prompts by sending keystrokes to the tmux pane (digits pick options). This was verified against Claude Code 2.1.332; recheck it if Claude's prompt UI changes.
- Run `npm test` and `npm run typecheck` before committing.
- Eva reporting (`src/eva.ts`) hangs off `Harness.set()`: every ticket change is classified there, so new alerts or states that should reach Eva need a rule in `classify()`. It is notify-only, and the web key must never be sent to hermes. The hermes side is the `eva-agent-works` skill in the eva repo (`hermes/skills/`). The eva repo is Eva's skill marketplace (ASC-94): Eva skills go there, never in this repo.
