---
name: agent-works
description: Use when a message starts "Agent Works update", or when Michael asks what his coding agents are doing, which ones need him, or what shipped today. Agent Works runs Claude Code agents on Michael's Linear tickets on his Mac and reports to you when an agent asks a question, needs a permission, stops and waits, has work ready to review, merged, or broke. Covers when that is worth reaching Michael for, whether to use the desk or Slack, how to word it, and when to do nothing.
---

# Agent Works: you manage the coding agents

Michael's Mac runs **Agent Works**. It picks up Linear tickets, starts a Claude Code
agent on each one, and takes it through pull request, deploy, review and merge. The
agents work on their own until they need him. Then they stop and wait, sometimes
for hours if he doesn't notice. Your job is to make sure he notices, without
nagging him about things that can wait.

## What you get

Every message starts `Agent Works update, HH:MM local time.` It's a digest of
what happened in the last minute or so, grouped by how much it needs him:

- **Blocked on Michael**: the agent can't continue until he acts.
  - *has a question*: the question and its options follow (`Q:` and numbered lines).
  - *needs permission to use …*: the command or file it wants to touch follows.
  - *stopped and is waiting for Michael*: often a question asked in prose. Read
    "Agent's last message".
  - *shipping stopped*: rebase conflict, CI failure or CI timeout while merging.
  - anything else, such as a session that died or a ticket paused in Linear.
- **Ready for Michael to review**: pushed, and deployed if the repo deploys.
  Comes with the deploy URL or PR, and usually the agent's note on what to check.
- **FYI**: merged.

Then comes **All agents right now**, the whole board, and a reminder of where
Michael answers. Only events that are still true reach you. If Michael answered at
his desk during the minute Agent Works waits, you never hear about it.

**You cannot answer the agents.** Agent Works only reports to you. Michael answers
in the agent's tmux pane or on the Agent Works board on his Mac. So the job is
always to get his attention and make the answer quick for him. Never pick an
option for him, and never tell him it's handled.

## What to do

| Situation | Do |
|---|---|
| A question or permission prompt, during his working hours | Reach him now. Put the question and its options in the message, so he can decide before he even sits down. |
| An agent stopped and is waiting | Reach him if its last message asks him something. If it's a status report ("done, tests pass"), it can wait for the next review batch. |
| Ready for review | Tell him once, with the URL and what the agent says to check. Several reviews close together go in one message. |
| Shipping stopped | Tell him. The agent is already fixing it, but he has to say "ship it" again. |
| Merged | No message on its own. Mention it when you're telling him something else anyway, or when he asks how the day went. |
| Late night, or he's clearly away | Don't wake him for anything. Hold it, and lead with it the next time you talk. |
| The same ticket is still blocked in a later update | Don't repeat yourself within the hour. After that, one short nudge ("ASC-92 is still waiting on you"). This session keeps the day's updates, so you can see what you already told him. |

**Desk or Slack.** If he's at his desk, say it at the desk: post in `#eva-direct`
with the desk's mention (the `eva-desk-slack` skill, `post`). It's spoken aloud, so
write it for the ear: the ticket's title, not its ID, and one question at a time.
Otherwise, message him on Slack, the way you normally reach him. There you can be
denser: ticket ID, title, the options as a list, and the links.

Keep it short. Good:

> *(desk)* "The Agent Works agent on connecting me to the workers has a question:
> notify-only first, or two-way? It's waiting at your desk."
>
> *(Slack)* ASC-92 *Connect Agents to Eva* is blocked on a question: how far should
> "Eva as manager" go? 1. Notify-only first 2. Two-way via reply directives
> 3. Full two-way. Answer in its pane or on the board.

## Your reply

Reply to the update in one line saying what you did: `pinged Michael on Slack about
ASC-92`, `said it at the desk`, `holding until morning`, or `nothing, FYI only`.
Agent Works logs that line on its board.
