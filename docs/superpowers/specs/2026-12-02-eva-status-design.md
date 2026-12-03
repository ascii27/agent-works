# Eva keeps track of every agent (ASC-98)

ASC-95 posts to Eva only when an agent needs Michael. Eva manages the agents, so she should also
know what each one is doing when nothing is wrong: which tickets started, where each one is, and
how it is going. That way Michael can ask her "how are the agents doing?" at any time. Status
posts are for Eva's awareness only. She interrupts Michael only when an agent needs him.

## What Agent Works posts

All of these go in the ticket's `#agent-works` thread and mention Eva. Each one ends with
`Status only: nothing needed from Michael. Now: <phase>.`. The phase comes from `phase()` in
`src/eva.ts` and starts with one of `started`, `working`, `waiting on Michael`,
`needs attention`, `in review`, `shipping`, `shipped` or `stopped`, for example
`in review — working on feedback`.

| Trigger | First line |
|---|---|
| the session is up (`starting → working`) | `*ASC-98* started working on "title"` |
| `harness note "…"` (also a Linear comment) or `harness progress "…"` (Slack only) | `*ASC-98* progress: …` |
| deploy started (`→ deploying`) | `*ASC-98* deploy started` |
| shipping started (`→ merge_queued`) | `*ASC-98* shipping started: rebase, CI, then squash-merge` |
| the agent is busy and nothing was posted for `slack.progressMin` minutes | `*ASC-98* still working (no update for N min)`, then `Doing: <note>` and `Agent's latest message: "…"` |

The existing posts are unchanged: question, permission, waiting, attention, failed, review and
ship halted wake Eva, and merged is posted without a mention.

When one message has both status events and an event that needs Michael, the event that needs
him comes first. Its first line is what the skill reads, and the message ends with the usual
reply instructions, not the "Status only" line. A milestone the ticket has already moved past
by the time the settle window ends (deploy started, then deployed) is dropped, because the newer
post covers it. Every post records `tickets.slack_posted_at`, and the heartbeat counts from that
time.

### The update interval (open question 1)

- **Updates at milestones.** Start, the agent's own notes, deploy started, review ready,
  shipping started, ship halted and merged. These say something new, so each one goes out,
  batched by the existing `settleSec` window. Progress updates from the agent don't replace
  each other. The last three in a window go out together.
- **Heartbeat after quiet: `slack.progressMin`, default 5 minutes (Michael, Dec 4: most work
  is short, so a 30-minute heartbeat would rarely fire).** A heartbeat is posted only
  while the agent is mid-turn (`busy`), has nothing open for Michael, and is in `working`,
  `verifying` (working on feedback) or `deploying`. Each Agent Works post resets the clock, so an
  agent that posts milestones never sends a heartbeat. An idle agent never sends one either:
  it either waits on Michael, which already posts, or it's done. At most, that's twelve posts an
  hour per long-running agent, and fewer when milestones go out between them. The interval is set under Settings → Slack and Eva → "Update Eva
  after", and 0 turns heartbeats off.
- The agent brief tells agents to run `harness note` at milestones such as "plan settled" or
  "tests passing". It now says that the note reaches Eva as well.

### Eva's status request (open question 2)

Eva (or Michael) replies `[[status]]` in a ticket's thread:

1. **Agent Works answers at once** with a snapshot from its own state:
   `✓ ASC-98 is working (waiting for CI).`, then the PR and deploy links, then
   `Agent's latest message: "…"`. The phase is the same `phase()` phrase as on status posts.
   The answer is a ✓ line, so `agent_works.py reply` prints it as
   the confirmation. Eva gets the answer from that one command.
2. **If the agent is mid-turn** (busy, nothing open for Michael, live pane), Agent Works also
   types `[slack · Eva] Status check from Eva …` into its pane, and the snapshot ends with
   `Asked the agent for a fresh update; it will post here.` The brief tells the agent to answer
   with `harness progress "one or two sentences"` and carry on. That answer arrives as a
   `progress:` post that mentions Eva. Claude Code queues text typed during a turn, so this
   doesn't interrupt the work in progress.
3. **An agent that is idle or showing a prompt is left alone.** Typing into it would start a new
   turn or answer the prompt by accident. The snapshot already says that the agent is waiting on
   Michael or in review.

`[[status]]` takes no arguments. `[[status: …]]` is refused as malformed. To ask the agent
something specific, use `[[tell: …]]`.

## What the eva repo needs (separate ticket)

The `eva-agent-works` skill in the eva repo (`hermes/skills/eva-agent-works/`) has to change in the
same release. **Until it does, `agent_works.py waiting` lists tickets that only posted status as
waiting on Michael.** It treats any post that mentions Eva as needing him, and anything it doesn't
recognize as `attention`.

1. **`agent_works.py`: recognize the new kinds.**
   - `update_kind()`: `started working on` → `started`, `progress:` / `still working` → `progress`,
     `deploy started` → `deploy_started`, `shipping started` → `shipping`.
   - `waiting_on_michael()`: base it on the kind, not on the mention. A post needs Michael when its
     kind is question, permission, waiting, attention, failed, review or ship_halted. A message
     with a `Status only: nothing needed from Michael.` line never needs him.
2. **`agent_works.py status [--hours H]`: a summary of every active ticket.** Print one JSON line
   per thread active in the window: `{"ticket", "title", "phase", "since", "last", "thread"}`.
   Take `phase` from the newest Agent Works message that carries one:

   | newest message | phase |
   |---|---|
   | a status post | its `Now: <phase>.` |
   | a `[[status]]` snapshot (`✓ ASC-NN is <phase> (…).`) | `<phase>` |
   | question, permission, waiting | `waiting on Michael`, if `waiting` still lists it. Otherwise fall back to the post before it |
   | review | `in review — waiting for Michael to verify` |
   | ship_halted | `in review — shipping stopped` (the agent is fixing it, and Michael must say ship again) |
   | merged | `shipped` |
   | attention, failed | `needs attention` |

   `last` is the message's first line without the mention. Skip threads whose newest post is
   `merged` and is older than a day.
3. **`reply`: accept `[[status]]`.** Add `status` to `DIRECTIVE_RE`. The directive takes no
   ref and no words, and it may be the only directive in the reply. The ✓ confirmation is the
   snapshot. Print it whole, because it has several lines. If it ends "Asked the agent for a
   fresh update", the agent's `progress:` post follows in the thread within a few minutes.
   `thread ASC-NN` shows it, and Eva is woken by its mention anyway.
4. **SKILL.md.**
   - Add the new kinds to the "What wakes you" table. Status posts (`Status only: nothing needed
     from Michael.`) are for your awareness. Note them, and don't reach Michael. Your thread
     reply is one line, like `noted`.
   - Add a section on Michael's "how are the agents doing?", "what's in flight?" and "what is the
     agent on X up to?". Run `status` (and `waiting`) and answer in one or two spoken sentences
     at the desk. Lead with anything waiting on him, then count the rest by phase. Name tickets
     by title, not ID.
   - If her picture of a ticket is stale (its latest post is older than about an hour while it's
     working), or Michael wants detail, she runs `agent_works.py reply ASC-NN "[[status]]"` and
     answers from the snapshot. If he wants the agent's own words, she reads the thread a few
     minutes later.
   - Replace the closing "There is no digest of all the agents" paragraph.
