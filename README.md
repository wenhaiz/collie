# Collie

A companion layout and mod suite for [Herdr](https://herdr.dev) that keeps your spaces, tabs, and agents in order — replaces the horizontal tab bar with a multi-machine vertical directory tree (machines → spaces → tabs), pairs it with Plan and Git panels, auto-names tabs after agent conversations, forwards macOS notifications, and cleans up idle shells.

![Collie](preview.png)

## What it changes

- Spaces and tabs form a clean vertical tree in the left sidebar with soft-tinted space badges and vertical tree guide lines. Click a space to select it and expand its tabs; click the active space again to collapse it. When multiple machines are configured (at normal sidebar width), each machine gets its own horizontally swipeable page with a fixed machine header and a bottom icon pager (inactive machine icons surface a corner status dot when their agents are blocked, done, or working).
- Each tab is named after what its terminal is doing: an agent's own conversation title (Claude Code and Codex write it into the terminal title — Codex's `conversation | folder | status` keeps only the conversation; Antigravity CLI `agy` is read from its local conversation summary), or the command a shell is running. An idle shell shows its program name (like `zsh`), and a name you set with F2 is left alone.
- Idle shell terminals without running agents or foreground commands are automatically closed after 6 hours of awake inactivity (sleep/suspend time is excluded, at least one tab per space is preserved, and a toast notification summarizes what was closed). Click the bottom-bar broom button (`6h` / `off`) or use the command palette to pause/resume, pick a timeout (`1h`, `2h`, `4h`, `6h`, `12h`), inspect idle shells, or clean immediately.
- The horizontal tab bar is gone. Only the shown space and its current tab (or collapsed active space) are highlighted.
- Files, Git and Plan toggle from the bottom-right status bar and are remembered per space.
- The Plan panel discovers project plans (`docs/plans/*.md`, `plans/*.md`, `.plans/*.md`, `PLAN.md`), lets you pick local `.md` files or browse global agent plan folders (`~/.claude/plans`, `~/.codex/plans`, Antigravity brain), pins a plan per space, copies a standard plan template (`mods/plan/TEMPLATE.md`), and switches between a read-only Steps checklist view (`- [ ]` / `- [x]`), a rich Markdown document view (with inline selection review comments that highlight ranges and paste into the active terminal without auto-submitting), and raw source, plus an expanded three-pane reading dialog. It watches plan folders live and shows when the document changed (`+2 完成`, etc.).
- The Git panel (`git-panel`) stacks every changed file as a collapsible diff card; cards start folded, and the summary cluster at the right of the header (file count, totals, expand/collapse-all icon) toggles them all. The filter sits in the header row; the commit and push bar stays at the bottom, and a segmented control switches between working-tree Changes and Git Log (with commit drill-down diffs). Diff content is selectable (drag, double/triple-click, Shift+click, `Cmd/Ctrl+A`, `Cmd/Ctrl+C` copies code without line numbers or `+/−` marks). A file's header stays pinned at the top of the list while its diff scrolls under it, and the next file's header pushes it off; folded cards just scroll. You can also link related repositories per git root (persisted across Space recreation, with configurable bidirectional `↔` or one-way `→` links, added from existing Spaces or a local folder picker) to get a compact repo switcher bar (`All`, primary, and linked repos with live file counts), an `All` grouped diff view, and single-repo Log/Commit/Push without switching Spaces.
- The bottom bar shows the focused terminal's folder and live git branch.
- The pane header highlights the current tab's task name first, with the agent or program name as a dim subtitle.
- When an agent finishes or needs you while Herdr is not the active app, a macOS notification is posted as well as the in-app toast; clicking it brings Herdr forward on that agent. Needs `brew install terminal-notifier` and notifications allowed for terminal-notifier in System Settings; only notifications with an `agent.focus` action are forwarded, and other in-app notifications stay in-app only.
- The sidebar collapses to a 44px icon rail by default (configurable in **Settings → Look** to `44px rail`, `76px rail`, or `Hide`, with a bottom-bar reveal button when hidden); in rail mode the Herdr logo stays at the top and unfolds it.
- The Agents section collapses to a 28px summary row (`Working 2`, `Needs you 1`, `Done 2`, …) and gets its height back when expanded.
- **Settings → Look** exposes Collie's layout options: **Pane gaps** (`Off` / `4` / `8` / `12`), **Sidebar button** (`44px rail` / `76px rail` / `Hide`), **Space tabs** (`All` / `Active only` / `Compact`), **Idle cleanup** (`Off` / `1h` / `2h` / `4h` / `6h` / `12h`), **System notifications**, **Auto-name tabs**, and **Helpers** (`Show` / `Folded`).

## Install

Copy the layout and mods into your Herdr home:

```sh
cp layouts/collie.json ~/.config/herdr-app/layouts/
cp layouts/collie.svg  ~/.config/herdr-app/layouts/
cp -R mods/* ~/.config/herdr-app/mods/
herdr-app do layout.switch --name collie
```

The copy is additive: it only adds this layout and its ten mods. Herdr redraws itself live, so no restart is needed.

Requirements: Herdr 0.1.16 or newer. The layout uses our `git-panel` (a fork of the shipped `changes`), `sys-toast` (wrapping a copy of the shipped `toast` from 0.1.21), the shipped `files` and `menu` mods, plus icons from the shipped `mods/workspace-chrome/`.

## Standalone mod: `idle-cleanup`

[`mods/idle-cleanup`](mods/idle-cleanup) is self-contained and can also be dropped into any other Herdr layout:

```sh
cp -R mods/idle-cleanup ~/.config/herdr-app/mods/
```

Mount it as a visible block (for example in a bottom bar) so its background sweeper starts with the window:

```json
{
  "id": "idle-cleanup",
  "type": "block",
  "content": { "mod": "idle-cleanup" },
  "size": { "px": 56 }
}
```

- **Safeguards:** excludes Mac sleep/suspend time (tick gaps > 30s), preserves at least one tab per space (and closes only the idle pane when sibling split panes exist), freezes offline/loading remote machines, and never closes terminals that are focused, pinned, running a foreground command, or hosting an agent or live sub-agent.
- **Command palette:** adds `Idle Cleanup settings`, `Clean idle terminals now` (`idle-cleanup.clean`), and `Toggle idle terminal cleanup` (`idle-cleanup.toggle`).

## Rebuild brief

[`RECIPE.md`](RECIPE.md) is the full brief for an agent building this from scratch: what you see, how it behaves, the layout node tree, each mod and its commands, caveats and acceptance checks.

## License

Apache-2.0. `agents-fold`, `chrome-fold`, `pane-cwdless`, `status-cwd` and `git-panel` are derived from Herdr's shipped mods; `sys-toast` wraps a copy of the shipped `toast`; `vertical-tabs`, `panel-toggles`, `idle-cleanup` and `plan` are original.
