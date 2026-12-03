# Changelog

## [3.2.1] - 2026-12-03

- **A tmux title keeps one state slot per pane.** Panes sharing a window used to overwrite each other's slot, so only the last writer's state survived; every pane now owns its slot, and a pane that does not run pi contributes nothing.
- **Slots follow the panes' positions.** Swapping, rotating or joining panes reorders the slots, and a pane that closes takes its slot with it — the layout is re-read every 1.5s, since tmux has no event for either.
- **No twitching when two panes run at once.** Each busy pane used to repaint the whole title from its neighbours' slots cached a few frames earlier, so two spinners fought over the same characters. The frame now comes from the clock and only the window's first pi pane animates, which keeps two runs in step.
- README: `set -g pane-border-status top` is the one-line tmux recommendation, so each pane's own pi title is visible.

## [3.2.0] - 2026-12-03

A peer is no longer a tmux thing: three platforms, three carriers.

- **Linux, macOS and Windows.** Windows is native — no WSL, no Cygwin. A peer opens in a real console window, and its task goes straight on that window's command line, so a launch Windows cannot carry comes back as that launch's own error rather than being mangled in silence.
- **A console window, a tmux window, or a Herdr tab.** A peer lands in the carrier the spawning pi itself runs in, and a revive lands there too: a dead session keeps no record of where it used to run, so the caller's carrier is the only honest answer.
- **macOS is built for but not widely tested.** If spawn, revive or letters misbehave on a Mac, please [open an issue](https://github.com/spaceater/zpi-peer/issues) with the command you ran and what came back — that is the fastest way to get it fixed.
- **Liveness no longer depends on tmux pane labels**: a session is alive exactly while its process is, in every carrier alike.
- **tmux window titles** carry the session's state after its name — one slot per pane, in the order the panes are laid out, so panes sharing a window no longer erase each other and moving a pane reorders the slots. Herdr shows a pane's agent state by itself and gets nothing injected.
- `peer_list` prints a numeric contact count instead of `none`, and every tool result reports `details.ok`.
