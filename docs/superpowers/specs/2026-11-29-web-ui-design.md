# Web UI: "Agent Works"

## Why

The tmux dashboard works, but it's hard to see at a glance what every agent is doing, and the only signal that an agent needs you is a one-line alert. The user wants a browser view that's pleasant and fun to watch. It should surface questions and requests as well-formatted cards, and still let them read each agent's full log. tmux stays as the engineering view. The harness will later connect to Eva, so the agents are drawn as Eva-style robots.

## Decisions (made with the user)

- **Answering.** Cards in the browser answer the usual prompts. A live terminal tab is the fallback for anything a card can't handle (option A with B as fallback).
- **Look.** Industrial "Agent Works" factory theme:
  - dark steel panels, hazard stripes, a condensed industrial typeface
  - four numbered stations with conveyor belts: 1 Building, 2 Deploying, 3 Your review, 4 Shipping
- **Robots.** Each ticket is a robot built from Eva's character sheet: dark face screen, mint eyes, antenna, ears and small body.
  - Grey metal body, with a hard hat in the project's colour.
  - The face shows the status:

    | status | face |
    |---|---|
    | building | eyes down, working at a laptop |
    | deploying | carrying a box |
    | queued | asleep |
    | live for review | happy, with a check |
    | shipping | excited |
    | needs you | wide eyes, "?" bubble, flashing orange beacon |
- **Layout.** The page fits the window exactly. The production line is on the left. "Waiting on you" is a scrolling column of cards on the right. Narrow windows stack the two.
- **Mockup.** `.superpowers/brainstorm/*/content/crew-factory-fit2.html` is the visual reference.

## Approaches considered

- **Answering:**
  - **A. Cards only** (fast, but limited to prompts the harness understands)
  - **B. Embedded terminal only** (full fidelity, unformatted)
  - **C. View only**

  The user picked A with B as the fallback.
- **Terminal in the browser:**
  - **node-pty + xterm.js attach:** real PTY, but needs a native module build.
  - **tmux capture-pane polling + send-keys, rendered with xterm.js:** no native dependencies, and reuses the tmux panes the harness already owns. Slight latency, which is fine for answering prompts.

  Chosen: capture-pane polling.
- **Front end:**
  - **React with a bundler:** adds a build step, and the project has none.
  - **Vanilla ES modules served as static files:** chosen. xterm.js is served from node_modules.

## What gets built

### Data from Claude Code

Verified against Claude Code 2.1.332:

- **Question and command details.** Questions (`AskUserQuestion`) and permission prompts fire a `PermissionRequest` hook with `tool_name` and the full `tool_input` (questions with options, or the Bash command and its description). Questions also fire `PreToolUse`.
- **Transcript path.** Every hook payload carries `transcript_path`, the session's JSONL transcript.
- **Answering by keystroke:**
  - Pressing a digit answers a question option or a permission option.
  - A question also offers "Type something" (option n+1): choose it, type the text, press Enter.
  - Permission prompt options vary (3–4), so their labels are scraped from the pane.

### Harness changes

- **New ticket columns:**
  - `transcript_path`: updated from any hook.
  - `ask`: JSON for the pending question or permission request.
- **Hooks:**
  - The hook script forwards `transcript_path`, `tool_name`, `tool_input` and `notification_type`.
  - The generated hook settings add `PermissionRequest`.
  - `ask` is cleared on `PostToolUse`, `UserPromptSubmit` and `Stop`, and when answered from the web.
- **Card kinds:**
  - **question:** the options as buttons, plus free text. multiSelect falls back to the terminal.
  - **permission:** the command or file, with the option buttons scraped from the pane.
  - **review:** the deploy URL, the agent's last message (what to check), feedback, and Ship it.
  - **stopped or plain-text question:** the agent's last message plus a reply box.
  - **trouble:** the trust prompt, session not running, or start failed, with Restart and Open terminal.
- **API:**
  - Routes:
    - `GET /` serves the UI.
    - `GET /api/state` returns the snapshot plus the derived card, stage and robot face for each ticket.
    - `GET /api/timeline/:id` returns the parsed transcript.
    - `GET /api/screen/:id` returns the pane contents with ANSI codes, plus cursor and size.
    - `POST /api/answer`, `POST /api/permission`, `POST /api/send` (paste a message) and `POST /api/keys` (raw terminal keys).
    - `POST /cmd` stays as it is.
  - Security: the browser can drive Claude sessions, so every web or API request needs a random key stored in `~/.local-harness/web-key`. The key is set as a cookie when you open the URL that includes it. The server rejects a `Host` other than localhost or 127.0.0.1, and an `Origin` other than its own. `/hook` stays open to local hook scripts.
- **CLI:** `harness web` opens the browser at the URL with the key, and `harness start` prints that URL.

### Robot detail panel

- **Timeline:** the agent's messages and your messages; `[harness]` messages styled separately; tool calls summarized in plain language and grouped.
- **Terminal:** xterm.js showing the pane. Typing sends keys to tmux.
- **Files changed:** the ticket's touched files.
- **Composer:** pastes a message into the pane.

> **Superseded (ASC-122/123):** sessions now run through the Agent SDK, and the terminal (xterm.js, tmux keys, `/api/keys`, terminal fallbacks above) is gone. The Activity view replaces the Timeline and Terminal tabs; cards answer through the session runner.

### Out of scope for now

- Eva integration.
- Notifications.
- Dragging robots between stations.
- multiSelect questions in cards.

## Left to the builder

- Exact polling intervals: state every 1.5 s, the timeline while the panel is open, and the terminal every 400 ms while its tab is open.
- Project colour palette order.
- Timeline summarisation wording.
