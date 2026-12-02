# Agent Works

A TypeScript daemon (Node ≥24, run via tsx, no build step) that turns Linear Todo tickets into interactive `claude` sessions in tmux worktrees and shepherds them through PR → exe.dev deploy → user verification → CI → squash-merge. Design: `docs/superpowers/specs/2026-11-25-local-harness-design.md`.

- Config is YAML at `~/.agent-works/config.yaml` (projects keyed by Linear project name → repo). Deploys are NOT in config: a repo opts in with a `Deploy…` heading in its CLAUDE.md. The ticket's agent follows it when its branch gets the repo's deploy slot and reports with `harness deployed <url>`. After a merge, a headless `claude -p` redeploys the base branch.

- Core logic lives in `src/harness.ts` (`Harness` class). External systems sit behind injectable deps (`LinearApi`, `Tmux`, `gh`, `shell`), so tests use fakes with a real git repo.
- Never merge without user approval. Approval means dashboard `s`, `harness ship`, or the user telling the agent "ship it".
- Only the `bin/harness-hook.mjs` hook stays plain JS, so it starts fast and never blocks Claude.
- The web board ("Agent Works", `web/` + `src/web.ts`) has no build step: vanilla ES modules. Its look is set (industrial theme, Eva-style robots); see `docs/superpowers/specs/2026-11-29-web-ui-design.md`. Every request must pass `sameOrigin()` and the web key, because the board can type into Claude sessions.
- Settings (`src/settings.ts`, `web/settings.js`) edit config.yaml in place with the `yaml` Document API so comments survive; the daemon watches the file and applies changes via `Harness.applyConfig`, which mutates `cfg` in place (the poll loop and Linear client hold references). Port, tmux session and worktree root only change on restart.
- Cards answer Claude prompts by sending keystrokes to the tmux pane (digits pick options). This was verified against Claude Code 2.1.332; recheck it if Claude's prompt UI changes.
- Run `npm test` and `npm run typecheck` before committing.
- Eva talks with the agents over Slack (`src/eva.ts`, `src/slack.ts`; ASC-95): one thread per ticket in #agent-works. Outbound hangs off `Harness.set()`: every ticket change is classified there, so new alerts or states that should reach Eva need a rule in `classify()`. Inbound `EvaInbox` acts only on `[[answer|allow|deny|tell]]` directives from `slack.michael` or `slack.eva`, for the prompt on screen now (askRef), through the same harness calls the board's cards use. Never let Slack ship, pick "always allow", or carry the web key. The message format is a contract with the `eva-agent-works` skill in the eva repo (`hermes/skills/`); change both together. The eva repo is Eva's skill marketplace (ASC-94): Eva skills go there, never in this repo.
