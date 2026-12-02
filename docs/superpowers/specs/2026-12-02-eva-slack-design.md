# Eva and the agents over Slack (ASC-95)

ASC-92 made Agent Works report to Eva, but only one way: a digest POSTed to hermes' API server, with
no way back. Michael still answered every agent in its tmux pane or on the board. This makes Slack
the one channel in both directions. Agents' news goes to Slack, and Michael's answers (typed by
him, or relayed by Eva from the desk) come back the same way.

## Decisions (Michael, Dec 2)

- **Identity.** Agent Works is its own Slack app, *Agent Works*, separate from hermes' bot, so
  who-said-what is plain and Eva's replies can't be mistaken for Agent Works' own posts.
- **Where.** `#agent-works`, with one thread per ticket. `#eva-direct` stays the desk's channel.
- **Waking Eva.** Agent Works @mentions Eva's bot user in the thread, and hermes' Slack gateway
  picks the mention up. No more POSTs to the API server.
- **Scope.** Answers to questions, allow-once or deny for permission prompts, and free-text
  messages to the agent. No shipping from Slack. Agent-to-agent collaboration is out of scope.

## Shape

```
Agent Works daemon (Mac)                         Slack #agent-works                  hermes (Eva)
  Harness.set() ─ classify() ─ settle ─▶ chat.postMessage ─▶ thread "ASC-95 · …"
                                         "<@Eva> ASC-95 has a question … [[answer N #q1a2b3]]" ─▶ gateway wakes Eva
                                                                                     eva-agent-works skill:
                                                                                     desk ping / Slack ping,
                                                                                     Michael answers
  EvaInbox ◀─ Socket Mode (WebSocket) ◀── "[[answer 2 #q1a2b3]]" (from Eva or Michael) ◀──┘
  answerQuestion() → keys into the pane
  "✓ Answered ASC-95 for Eva: 2. Full" ─▶ thread
```

- **Outbound** (`EvaNotifier`). Unchanged policy from ASC-92: `classify()` turns ticket changes into
  events, they settle `slack.settleSec`, and anything no longer true is dropped. It now posts one
  message per ticket into that ticket's thread, opened on first use (`tickets.slack_ts`). Every
  kind except `merged` mentions Eva.
- **Inbound** (`EvaInbox`). Socket Mode, so the Mac needs no public URL. A message acts only if it
  is (1) in the configured channel, (2) a reply in a known ticket's thread, (3) not an edit or other
  subtype, (4) from `slack.michael` or `slack.eva`, and (5) carries a directive. Everything else is
  conversation. Each directive gets a ✓/✗ reply in the thread; a ✗ on something Eva relayed mentions
  her, so she can tell Michael.
- **Prompt refs.** `askRef()` is a short hash of the pending prompt (`q…` / `p…`). The posted
  message shows it, and the directive quotes it back. A different ref is refused. A directive with
  no ref is accepted only if the prompt on screen is the one last posted (`tickets.slack_ask_ref`).
  So an answer can't land on a prompt nobody in Slack has seen.

## Directives

| Directive | Effect |
|---|---|
| `[[answer N #ref]]` | pick option N; one per question, in order |
| `[[answer #ref: words]]` | answer in words ("Type something.") |
| `[[allow #ref]]` | permission: the "Yes" option that is **not** "always"/"don't ask again"; refused if there is none |
| `[[deny #ref: instead]]` | permission: "No", then the optional text |
| `[[tell: words]]` | pasted into the pane as `[slack · Michael] …` or `[slack · Eva, for Michael] …` |
| `[[ship]]` | always refused |

`tell` text that mentions shipping (`ship`, `harness ship`, `squash-merge`) is refused too, and the
agent brief says `[slack · …]` messages never count as ship approval. Multi-select questions are
refused (as on the board).

## Slack app manifest

Create the app at api.slack.com/apps → *From a manifest*:

```yaml
display_information:
  name: Agent Works
  description: Claude Code agents on Michael's Linear tickets
features:
  bot_user:
    display_name: Agent Works
    always_online: true
oauth_config:
  scopes:
    bot:
      - chat:write
      - channels:history
      - groups:history
      - channels:read      # Settings → Test connection: the channel's name, and whether the bot is in it
      - groups:read
      - users:read         # Settings → Test connection: whose user ids Eva's and yours are
settings:
  event_subscriptions:
    bot_events:
      - message.channels
      - message.groups
  socket_mode_enabled: true
  org_deploy_enabled: false
  token_rotation_enabled: false
```

Then: *Basic Information → App-Level Tokens* → generate one with `connections:write`
(`AGENT_WORKS_SLACK_APP_TOKEN`), install to the workspace (`AGENT_WORKS_SLACK_BOT_TOKEN`), and
`/invite @Agent Works` and Eva to `#agent-works`. Fill in the board's Settings → *Slack and Eva*
(ids in config.yaml, tokens in `.env`) and press *Test connection*: it signs in with both tokens,
checks the bot is in the channel, and names the two user ids. *Send a test message* also posts one.
A new app token restarts the listener at once; no daemon restart is needed.

## What the eva repo needs (follow-up)

The hermes side isn't in this repo (Eva's skills live in the eva repo's marketplace):

1. **hermes' Slack gateway answers the Agent Works bot's mentions** in `#agent-works`. Many
   gateways ignore bot-authored messages to avoid loops; this one must not, for that bot.
2. **`eva-agent-works` skill, rewritten for Slack.** Eva is woken by a thread message in the
   format above, not a digest. She decides desk vs Slack as before. When Michael answers (by voice
   or in Slack), she replies **in that ticket's thread** with exactly one directive, quoting the ref.
   She never picks an option, allows, or denies on her own judgment. If an answer is ambiguous, she
   asks him again. She never relays shipping.
3. **Posting into a thread from another session** (e.g. relaying a spoken answer given at the desk):
   a small script like `eva_slack.py`, fixed to `#agent-works`, with `post --thread TS`, and `read`
   to find a ticket's thread by its `*ASC-…*` parent.
