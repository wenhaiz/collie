# Herdr — Vertical Tabs

A [Herdr](https://herdr.dev) layout that replaces the horizontal tab bar with a vertical directory tree: machines → spaces → tabs. Click a space and its tabs unfold underneath it.

![Vertical Tabs](preview.png)

## What it changes

- Machines, spaces and tabs form one tree in the left sidebar. Click a space to select it and expand its tabs; click the active space again to collapse it.
- Each tab is named after what its terminal is doing: an agent's own conversation title (Claude Code and Codex write it into the terminal title — Codex's `conversation | folder | status` keeps only the conversation; Antigravity CLI `agy` is read from its local conversation summary), or the command a shell is running. An idle shell shows its program name (like `zsh`), and a name you set with F2 is left alone.
- Idle shell terminals without running agents or foreground commands are automatically closed after 6 hours of awake inactivity (sleep/suspend time is excluded, at least one tab per space is always preserved, and a toast notification summarizes what was closed). Configure the timeout, pause/resume, inspect idle shells, or clean immediately from the bottom-bar `6h` / `off` button or command palette.
- The horizontal tab bar is gone. Only the shown space and its current tab are highlighted.
- Files and Changes toggle from the bottom-right status bar and are remembered per space.
- The Changes panel stacks every changed file as a collapsible diff card; cards start folded, and the summary cluster at the right of the header (file count, totals, expand/collapse-all icon) toggles them all. The filter sits in the header row; the commit bar stays at the bottom. Diff content is selectable (drag, double/triple-click, Shift+click, `Cmd/Ctrl+A`, `Cmd/Ctrl+C` copies code without line numbers or `+/−` marks). A file's header stays pinned at the top of the list while its diff scrolls under it, and the next file's header pushes it off; folded cards just scroll.
- The bottom bar shows the focused terminal's folder and live git branch.
- The pane header shows the current tab's task name as a dim subtitle.
- The sidebar collapses to a 44px icon rail; the Herdr logo stays at the top and unfolds it.
- The Agents section collapses to a 28px summary row (`Working 2`, `Needs you 1`, `Done 2`, …) and gets its height back when expanded.

## Install

Copy the layout and mods into your Herdr home:

```sh
cp layouts/vertical-tabs.json ~/.config/herdr-app/layouts/
cp layouts/vertical-tabs.svg  ~/.config/herdr-app/layouts/
cp -R mods/* ~/.config/herdr-app/mods/
herdr-app do layout.switch --name vertical-tabs
```

The copy is additive: it only adds this layout and its eight mods. Herdr redraws itself live, so no restart is needed.

Requirements: Herdr 0.1.15 or newer. The layout uses our `vertical-changes` (a fork of the shipped `changes`), the shipped `files` and `menu` mods, plus icons from the shipped `mods/workspace-chrome/`.

## Rebuild brief

[`RECIPE.md`](RECIPE.md) is the full brief for an agent building this from scratch: what you see, how it behaves, the layout node tree, each mod and its commands, caveats and acceptance checks.

## License

Apache-2.0. `agents-fold`, `chrome-fold`, `pane-cwdless`, `status-cwd` and `vertical-changes` are derived from Herdr's shipped mods; `vertical-tabs`, `panel-toggles` and `idle-cleanup` are original.
