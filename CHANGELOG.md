# Changelog

## [3.2.0] - 2026-12-03

A peer is no longer a tmux thing: three platforms, three carriers.

- **Linux, macOS and Windows.** Windows is native — no WSL, no Cygwin. A peer opens in a real console window, and its task goes straight on that window's command line, so a launch Windows cannot carry comes back as that launch's own error rather than being mangled in silence.
- **A console window, a tmux window, or a Herdr tab.** A peer lands in the carrier the spawning pi itself runs in, and a revive lands there too: a dead session keeps no record of where it used to run, so the caller's carrier is the only honest answer.
- **macOS is built for but not widely tested.** If spawn, revive or letters misbehave on a Mac, please [open an issue](https://github.com/spaceater/zpi-peer/issues) with the command you ran and what came back — that is the fastest way to get it fixed.
- **Liveness no longer depends on tmux pane labels**: a session is alive exactly while its process is, in every carrier alike.
- **tmux window titles** carry the session's state after its name (idle, working, blocked). Herdr shows a pane's agent state by itself and gets nothing injected.
- `peer_list` prints a numeric contact count instead of `none`, and every tool result reports `details.ok`.

## [3.1.0] - 2026-11-30

- `peer_send_letter` takes several recipients in one call, and one malformed or unknown id rejects the whole call before anything is written — an unreadable letter in a dead mailbox is invisible to both sides.
- Reading a letter moves it into the mailbox's `archive/` instead of deleting it.

## [3.0.3]

- Developed against pi 1.7.0.

## [3.0.2]

- Developed against pi 1.6.1. `PI_PEER_CMD` wins over the auto-detected launcher.

## [3.0.1]

- Developed against pi 1.6.0.

## [3.0.0]

- Task-only peers: no name, model or role parameters and no role prompts. Everything a peer knows arrives in the task, the context and later letters.
- `peer_send_mail`'s summary is now `headline`.
