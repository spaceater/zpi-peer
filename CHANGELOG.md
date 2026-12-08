# Changelog

## [3.3.0] - 2026-12-08

- A letter can now go without a body: omit `message` and the headline is the entire letter. The recipient is told there is nothing to read, and its poll files the letter into `archive/` by itself — a letter with a body still waits for its reader to move it, so the archive keeps meaning "this entered a context".
- The notice for a letter with a body now names the archive directory instead of spelling out the `mv` command.

## [3.2.3] - 2026-12-04

- Render tmux state slots in the window status bar in current pane order. Each slot disappears when its Pi exits, and window names keep their own text.

## [3.2.1] - 2026-12-03

A peer is no longer a tmux thing: three platforms, three carriers.

- **Linux, macOS and Windows.** Windows is native — no WSL, no Cygwin. A peer opens in a real console window, and its task goes straight on that window's command line, so a launch Windows cannot carry comes back as that launch's own error rather than being mangled in silence.
- **A console window, a tmux window, or a Herdr tab.** A peer lands in the carrier the spawning pi itself runs in, and a revive lands there too: a dead session keeps no record of where it used to run, so the caller's carrier is the only honest answer.
- **macOS is built for but not widely tested.** If spawn, revive or letters misbehave on a Mac, please [open an issue](https://github.com/spaceater/zpi-peer/issues) with the command you ran and what came back — that is the fastest way to get it fixed.
- **Liveness no longer depends on tmux pane labels**: a session is alive exactly while its process is, in every carrier alike.
- **tmux window titles** carry the session's state after its name — one slot per pane, in the order the panes are laid out, so panes sharing a window no longer erase each other and moving a pane reorders the slots. Herdr shows a pane's agent state by itself and gets nothing injected.
- `peer_list` prints a numeric contact count instead of `none`, and every tool result reports `details.ok`.
