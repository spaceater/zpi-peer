---
name: peer-orchestrator
description: Policy for creating and steering equal pi peers. Load when considering peer_spawn, peer_list, peer_send_mail, or peer_name — deciding to run directions in parallel, choosing a peer's starting context, writing its first task, or reading/changing a session's name.
---

# Peer Orchestrator

Peers are equal instances, not subordinates: you have no control over them, only a launch and a messaging channel. Each peer has its own context, its own model, its own token budget, its own mistakes.
Work directly by default; spawn a peer only when the user asked for parallel/independent work, or a task clearly warrants a separate context.

# The four tools

## `peer_spawn(task, context?)`
Creates a peer in its own tmux pane, blocks until it is verifiably up (up to ~20s), and returns its sessionId. The peer is unnamed — only it can name itself — and it receives `task` as its first message, so it starts working as soon as it boots. Use `peer_send_mail` for everything after that.

### `task`
The task is the peer's entire brief, everything the peer knows about the mission get included here (plus whatever `context` puts ahead of it), so anything you leave unsaid is a decision you handed to the peer.
State: the goal; the boundaries (what not to touch, what is already settled); the deliverable and its shape; the evidence standard — what counts as proof and what you expect quoted (path:line, command output, URL); what "done" means; where to reply (your own sessionId); and what to do when blocked (ask exactly one precise question by letter, or stop and report the blocker).

The three briefs below are examples of what you can put into the task content to tell the peer what it should do. Take one as it stands if it fits, or borrow from it and adapt it into your own content that fits the task better:

- verify: `"<artifact or claim>. Do not take it on trust: re-run <command>, reproduce <behavior>, re-derive <number>. A finding needs its evidence (file:line, output); say what you could not reproduce and what you did not check. Report verdict (agree / agree-with-changes / object), then numbered findings by severity, each with evidence and a concrete fix. Reply to <sid> with peer_send_mail."`
- investigate: `"<question>. Codebase and web both allowed. Every claim carries a source you actually opened; mark where verified ends and inference begins; say what you did not look at. Depth: <a map of where things are | a sourced brief with an answer>. Reply to <sid>."`
- decide: `"<problem, or alternatives to weigh>. Give a decision, not a menu: real options with what each buys, costs and forecloses; name the axis you are balancing; commit to one recommendation definite enough to be wrong, and state the fact that would flip it; ground it in <the system's real paths and constraints>. Reply to <sid>."`

### `context`
- omit — empty context; cheapest; the default for a self-contained task.
- `fork:<sessionId>` — inherit that session's full history, and nothing else comes along with it; only when the peer truly needs everything you know (expensive).
- `handoff:<text>` — you write exactly what the peer needs; best token/value ratio for a large context. To pass on your own context, write the handoff yourself — do NOT reuse your /compact summary: it is a self-continuation artifact and is stale by everything that happened after it.

## `peer_send_mail(to, headline, message)`
Delivers a letter to any session's mailbox as a .md file with a frontmatter header (from + headline). The recipient's poll injects only the headline plus the file path; the recipient reads the full letter itself and deletes the file afterwards.
The headline is all the recipient sees before opening the letter — it is injected as-is, the body is not. Write it as the line that lets the recipient triage the letter: who you are (name/sessionId), what it is about, and whether a reply is wanted. The body carries everything else, so it can be long; it must be self-contained: state whether a reply is needed and where to send it. Batch related matters into one letter.
Notices reach a running session within seconds and pending notices merge into one message. A dead recipient is revived automatically — the call may block up to ~25s and tells you whether the revive succeeded; on failure the letter stays queued and is read whenever that session next runs.

## `peer_list(contact?, page?)`
Lists sessions with their contact count, cwd, and sessionId — newest first, 15 per page; the first line summarises the total count and the current page (pass `page` for older ones).
Use `contact: "self"` to see the sessions you have spawned or exchanged letters with (either direction counts); pass any other sessionId to inspect who that session has communicated with.
Run this tool before spawning: reusing or forking an existing peer beats recreating one — a session's whole history is on disk whether it is running or not, so mail it instead of spawning a duplicate.

## `peer_name(name?)`
Reads or sets THIS session's name. Omit `name` to read: the value returned is the name as it exists on disk; a session with no name entry reads as unnamed. Pass `name` to set: effective immediately.
Name is shown in `peer_list` as the first field and is the only thing a reader sees before deciding to mail, so the name should declare and stay consistent with exact function, responsibility, and state.
Your name is your own responsibility. A spawned peer starts with no name at all, so on your first round of the task you were spawned with, name yourself from that task before doing anything else. Whenever your state changes — retirement, a new direction, a changed task — update your name with `peer_name` in the same run, keep the name truthful so that other peers are not misled.

A name must announce your important information — behaviors, responsibility, current state — but the format is not fixed. Below are some format examples.
- separate responsibility and state by `|` — e.g. `global-macro-and-central-bank-tracking | owns the macro section of the economy daily report | active, daily routine`, `nvidia-share-price-trend-analysis | delivered a one-off price-direction report | retired 2026-10-1`
- function, responsibility in parentheses — e.g. `auth-latency-probe-a (the logs and the failing traces) — active`
- a path, then middot-separated - e.g. `auth/latency/probe-b · owns the config-diff probe · active`
- responsibility in the open, state bracketed - e.g. `economy-daily-macro — responsible for the macro section [active, daily]`. When several peers work one mission, tag the sibling inside the function so the set reads as a set: `auth-latency-probe-a`, `auth-latency-probe-b`.

# Conventions
- One direction per peer; a peer with two missions does neither well.
- Tell the peer where to reply (your sessionId) in the task itself.
- Waiting for a peer's report does not require you to stay active: an incoming letter is injected into your context and starts a new conversation turn by itself, even after your output has ended. Finish your reply and stop; holding the turn open (timed pauses, re-checks, sleep) only burns time and tokens.
- A peer that goes quiet is not stuck — letters merge while it is busy; wait for its report before nudging, and nudge with new information, not with "status?".
