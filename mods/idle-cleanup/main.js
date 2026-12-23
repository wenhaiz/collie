// Automatically closes inactive shell terminals without agents after a
// configurable awake duration (default 6h), excluding sleep/suspend time,
// preserving at least one tab per space, and posting a toast notification.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, terminals, agents, focused, machines, theme, settings, layout, run, notify, openOverlay, closeOverlay, props, checking, shared, setShared, nextCommand, layoutOptions } from "herdr";

const IDLE_KEY = "idle-cleanup.state";
const HISTORY_KEY = "idle-cleanup.history";
const CONFIG_KEY = "idle-cleanup.config";
const DEFAULT_HOURS = 6;
const PRESET_HOURS = [1, 2, 4, 6, 12];
const IDLE_TICK_MS = 5000;
// Any tick gap larger than this means the Mac slept or the app was suspended;
// sleep time is excluded from the inactivity counter.
const IDLE_SLEEP_GAP_MS = 30000;
const IDLE_RESIZE_GRACE_MS = 15000;
const IDLE_PERSIST_MS = 15000;
const IDLE_PRUNE_MS = 7 * 86400000;
const IDLE_CLOSE_COOLDOWN_MS = 30000;
const MAX_HISTORY = 5;
const SHELL_NAME = /^(?:shell|zsh|bash|fish|sh|nu|pwsh)$/;

function findLayoutNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return null;
}

function layoutIdleOption() {
  const value = layoutOptions().idle_cleanup;
  if (typeof value !== "string") return null;
  if (value === "off") return { enabled: false, hours: DEFAULT_HOURS, fromLayout: true };
  const hours = Number(value);
  if (Number.isFinite(hours) && hours > 0) return { enabled: true, hours, fromLayout: true };
  return null;
}

function readConfig() {
  const opt = layoutIdleOption();
  if (opt) return opt;
  const raw = shared(CONFIG_KEY);
  const hours = typeof raw?.hours === "number" && Number.isFinite(raw.hours) && raw.hours > 0
    ? raw.hours
    : DEFAULT_HOURS;
  return { enabled: raw?.enabled !== false, hours, fromLayout: false };
}

function writeConfig(patch) {
  setShared(CONFIG_KEY, { ...readConfig(), ...patch });
}

function formatDuration(ms) {
  const m = Math.floor((ms ?? 0) / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function formatClockTime(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function recordHistory(closed, now, manual) {
  let prev = [];
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
    if (Array.isArray(parsed)) prev = parsed;
  } catch {}
  const added = closed.map((c) => ({
    spaceName: c.spaceName,
    label: c.label,
    at: now,
    manual,
  }));
  localStorage.setItem(HISTORY_KEY, JSON.stringify([...added, ...prev].slice(0, MAX_HISTORY)));
}

function isAgy(pane, term) {
  return term?.foreground?.name === "agy"
    || pane?.program?.key === "antigravity"
    || (pane?.app === "antigravity" && Boolean(pane?.status));
}

function isIdleShell(pane, term) {
  if (!pane?.program?.shell || !term?.foreground) return false;
  if (term.pid != null && term.foreground.pid != null) return term.foreground.pid === term.pid;
  return SHELL_NAME.test(term.foreground.name ?? "");
}

function hasAgent(pane, term, agentAddrs, parentAddrs) {
  return Boolean(pane.program?.agent)
    || pane.status != null
    || agentAddrs.has(pane.terminal)
    || isAgy(pane, term)
    || parentAddrs.has(pane.terminal);
}

function tabLabel(tab, pane) {
  return /^tb\d+$/.test(tab.name) ? pane?.program?.name ?? "Terminal" : tab.name;
}

function terminalSig(pane, term) {
  return [
    term.turn ?? "",
    term.status_ms ?? "",
    term.foreground?.pid ?? "",
    term.foreground?.name ?? "",
    pane.cwd ?? "",
    pane.title ?? "",
  ].join("\u0000");
}

function buildSnapshotContext(allPanes, allTerms) {
  const panesByTab = new Map();
  for (const p of allPanes) {
    if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
    panesByTab.get(p.tab).push(p);
  }
  return {
    ts: new Map(allTerms.map((t) => [t.address, t])),
    agentAddrs: new Set(agents().map((a) => a.address)),
    parentAddrs: new Set(allTerms.filter((t) => t.state === "live" && t.parent).map((t) => t.parent)),
    readyMachines: new Set(machines().filter((m) => m.layout === "ready").map((m) => m.name ?? "")),
    focusedAddr: focused()?.terminal ?? null,
    panesByTab,
  };
}

// Select candidates to close (non-active tabs first, then most idle) while
// preserving at least one live tab/pane per space.
function selectClosable(candidates, liveTabs, livePanesByTab) {
  const ordered = [...candidates].sort(
    (a, b) => Number(a.tab.active) - Number(b.tab.active) || b.idleMs - a.idleMs,
  );
  const selected = [];
  for (const c of ordered) {
    const tabPanes = livePanesByTab.get(c.tab.id);
    if (!tabPanes || !tabPanes.has(c.pane.pane)) continue;
    if (tabPanes.size <= 1 && liveTabs.size <= 1) continue;
    tabPanes.delete(c.pane.pane);
    if (tabPanes.size === 0) liveTabs.delete(c.tab.id);
    selected.push(c);
  }
  return selected;
}

export default class IdleCleanup extends View {
  init(_props, cx) {
    this.isOverlay = Boolean(props()?.overlay);
    this.idleState = JSON.parse(localStorage.getItem(IDLE_KEY) ?? "{}");
    this.lastIdleTick = Date.now();
    this.lastIdlePersist = this.lastIdleTick;
    this.lastResizeAt = 0;
    this.closingAt = new Map();
    if (checking()) return;
    if (this.isOverlay) {
      cx.timer.every(5000, (cx) => cx.notify());
      return;
    }
    cx.timer.every(IDLE_TICK_MS, () => this.sweepIdleTerminals());
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "clean") {
          this.cleanNow();
          cx.notify();
        } else if (cmd === "sweep") {
          this.sweepIdleTerminals();
          cx.notify();
        } else if (cmd === "toggle") {
          const cfg = readConfig();
          if (cfg.fromLayout) run("app.settings", { section: "look" });
          else writeConfig({ enabled: !cfg.enabled });
          cx.notify();
        }
      }
    });
  }

  cleanNow() {
    this.sweepIdleTerminals({ manual: true });
  }

  notifyClosed(closed) {
    if (closed.length === 1) {
      const hours = Math.max(1, Math.round(closed[0].idleMs / 3600000));
      const detail = closed[0].idleMs >= 3600000
        ? `idle ${hours}h`
        : `idle ${formatDuration(closed[0].idleMs)}`;
      notify({
        title: "Closed idle terminal",
        body: `${closed[0].spaceName} › ${closed[0].label} (${detail})`,
        level: "info",
        timeout: 5000,
      });
      return;
    }
    const preview = closed.slice(0, 3).map((c) => `${c.spaceName} › ${c.label}`).join(", ");
    const extra = closed.length > 3 ? `, +${closed.length - 3} more` : "";
    notify({
      title: `Closed ${closed.length} idle terminals`,
      body: `${preview}${extra}`,
      level: "info",
      timeout: 5000,
    });
  }

  sweepIdleTerminals({ manual = false } = {}) {
    const now = Date.now();
    const rawDt = now - this.lastIdleTick;
    this.lastIdleTick = now;
    const slept = rawDt > IDLE_SLEEP_GAP_MS;
    const dt = rawDt > 0 && !slept ? rawDt : 0;

    const cfg = readConfig();
    const limitMs = manual ? 0 : cfg.hours * 3600000;
    const canClose = manual || (cfg.enabled && !slept);
    const effectiveDt = cfg.enabled ? dt : 0;

    const allSpaces = spaces();
    const allTerms = terminals();
    if (!allSpaces.length || !allTerms.length) {
      if (manual) {
        notify({ title: "No idle terminals to clean", body: "Every space keeps at least one tab", level: "info", timeout: 3000 });
      }
      return;
    }

    const allPanes = panes();
    const { ts, agentAddrs, parentAddrs, readyMachines, focusedAddr, panesByTab } = buildSnapshotContext(allPanes, allTerms);

    // Panel toggles and window resizes reflow Ghostty scrollback across tabs;
    // ignore scrollback line-count shifts during the resize grace window.
    for (const p of allPanes) {
      if (!p.terminal) continue;
      const t = ts.get(p.terminal);
      if (!t || t.state !== "live") continue;
      const prev = this.idleState[p.terminal];
      if (!prev) continue;
      const colsChanged = prev.cols != null && t.cols != null && prev.cols !== t.cols;
      const rowsChanged = prev.rows != null && t.rows != null && prev.rows !== t.rows;
      const lenChanged = prev.scrollLen != null && p.scroll?.len != null && prev.scrollLen !== p.scroll.len;
      if (colsChanged || rowsChanged || lenChanged) {
        this.lastResizeAt = now;
        break;
      }
    }
    const recentlyResized = now - this.lastResizeAt < IDLE_RESIZE_GRACE_MS;

    let dirty = false;
    const closed = [];
    const seenLive = new Set();

    for (const space of allSpaces) {
      if (!readyMachines.has(space.machine ?? "")) continue;
      const liveTabs = new Set((space.tabs ?? []).map((t) => t.id));
      const livePanesByTab = new Map();
      const candidates = [];

      for (const tab of space.tabs ?? []) {
        const tabPanes = panesByTab.get(tab.id) ?? [];
        const activeTabPanes = new Set();
        for (const pane of tabPanes) {
          const closing = pane.terminal && now - (this.closingAt.get(pane.terminal) ?? 0) < IDLE_CLOSE_COOLDOWN_MS;
          if (!closing) activeTabPanes.add(pane.pane);
        }
        if (activeTabPanes.size === 0 && tabPanes.length > 0) liveTabs.delete(tab.id);
        livePanesByTab.set(tab.id, activeTabPanes);

        for (const pane of tabPanes) {
          if (!pane.terminal) continue;
          const term = ts.get(pane.terminal);
          if (!term || term.state !== "live") continue;
          seenLive.add(pane.terminal);
          if (now - (this.closingAt.get(pane.terminal) ?? 0) < IDLE_CLOSE_COOLDOWN_MS) continue;

          const sig = terminalSig(pane, term);
          let entry = this.idleState[pane.terminal];
          const isNew = !entry;
          if (!entry) {
            entry = {
              idleMs: 0,
              sig,
              scrollTotal: pane.scroll?.total ?? null,
              cols: term.cols ?? null,
              rows: term.rows ?? null,
              scrollLen: pane.scroll?.len ?? null,
              seenAt: now,
            };
            this.idleState[pane.terminal] = entry;
            dirty = true;
            if (!manual) continue;
          }

          entry.seenAt = now;
          if (term.cols != null) entry.cols = term.cols;
          if (term.rows != null) entry.rows = term.rows;
          if (pane.scroll?.len != null) entry.scrollLen = pane.scroll.len;

          let scrollChanged = false;
          if (pane.scroll?.total != null) {
            if (!isNew && !term.reported && !recentlyResized && entry.scrollTotal != null && pane.scroll.total > entry.scrollTotal) {
              scrollChanged = true;
            }
            entry.scrollTotal = pane.scroll.total;
          }

          const pinned = Boolean(term.labels?.["herdr.pinned"]);
          const isFocused = Boolean(pane.focused) || focusedAddr === pane.terminal;
          const agent = hasAgent(pane, term, agentAddrs, parentAddrs);
          const idleShell = isIdleShell(pane, term);
          const active = agent || !idleShell || pinned || isFocused || entry.sig !== sig || scrollChanged;

          if (active) {
            if (entry.idleMs !== 0 || entry.sig !== sig) dirty = true;
            entry.idleMs = 0;
            entry.sig = sig;
          } else if (!isNew && effectiveDt > 0) {
            entry.idleMs = (entry.idleMs ?? 0) + effectiveDt;
          }

          if (!active && canClose && entry.idleMs >= limitMs) {
            candidates.push({ space, tab, pane, term, idleMs: entry.idleMs });
          }
        }
      }

      const selected = selectClosable(candidates, liveTabs, livePanesByTab);
      const closingByTab = new Map();
      for (const c of selected) {
        if (!closingByTab.has(c.tab.id)) closingByTab.set(c.tab.id, []);
        closingByTab.get(c.tab.id).push(c);
      }

      for (const [tabId, items] of closingByTab) {
        if ((livePanesByTab.get(tabId)?.size ?? 0) === 0) {
          run("tab.close", { id: tabId, confirmed: true });
        } else {
          for (const c of items) run("pane.close", { pane: c.pane.pane });
        }
        for (const c of items) {
          this.closingAt.set(c.pane.terminal, now);
          delete this.idleState[c.pane.terminal];
          dirty = true;
          closed.push({
            spaceName: c.space.name || "space",
            label: tabLabel(c.tab, c.pane),
            idleMs: c.idleMs,
          });
        }
      }
    }

    for (const [addr, entry] of Object.entries(this.idleState)) {
      if (!seenLive.has(addr) && now - (entry?.seenAt ?? 0) > IDLE_PRUNE_MS) {
        delete this.idleState[addr];
        dirty = true;
      }
    }
    for (const [addr, at] of this.closingAt) {
      if (now - at > IDLE_CLOSE_COOLDOWN_MS * 2) this.closingAt.delete(addr);
    }

    if (dirty || now - this.lastIdlePersist >= IDLE_PERSIST_MS) {
      localStorage.setItem(IDLE_KEY, JSON.stringify(this.idleState));
      this.lastIdlePersist = now;
    }

    if (closed.length > 0) {
      recordHistory(closed, now, manual);
      this.notifyClosed(closed);
    } else if (manual) {
      notify({
        title: "No idle terminals to clean",
        body: "Every space keeps at least one tab",
        level: "info",
        timeout: 3000,
      });
    }
  }

  collectIdlePreview() {
    const saved = JSON.parse(localStorage.getItem(IDLE_KEY) ?? "{}");
    const allSpaces = spaces();
    const allTerms = terminals();
    if (!allSpaces.length || !allTerms.length) return [];

    const allPanes = panes();
    const { ts, agentAddrs, parentAddrs, readyMachines, focusedAddr, panesByTab } = buildSnapshotContext(allPanes, allTerms);
    const candidates = [];

    for (const space of allSpaces) {
      if (!readyMachines.has(space.machine ?? "")) continue;
      const liveTabs = new Set((space.tabs ?? []).map((t) => t.id));
      const livePanesByTab = new Map();
      const spaceCandidates = [];

      for (const tab of space.tabs ?? []) {
        const tabPanes = panesByTab.get(tab.id) ?? [];
        livePanesByTab.set(tab.id, new Set(tabPanes.map((p) => p.pane)));
        for (const pane of tabPanes) {
          if (!pane.terminal) continue;
          const term = ts.get(pane.terminal);
          if (!term || term.state !== "live") continue;
          const pinned = Boolean(term.labels?.["herdr.pinned"]);
          const isFocused = Boolean(pane.focused) || focusedAddr === pane.terminal;
          if (pinned || isFocused || hasAgent(pane, term, agentAddrs, parentAddrs) || !isIdleShell(pane, term)) continue;

          const idleMs = saved[pane.terminal]?.idleMs ?? 0;
          spaceCandidates.push({ space, tab, pane, term, idleMs });
        }
      }

      for (const c of selectClosable(spaceCandidates, liveTabs, livePanesByTab)) {
        candidates.push({
          spaceName: c.space.name || "space",
          label: tabLabel(c.tab, c.pane),
          pane: c.pane.pane,
          terminal: c.pane.terminal,
          idleMs: c.idleMs,
        });
      }
    }

    candidates.sort((a, b) => b.idleMs - a.idleMs || a.spaceName.localeCompare(b.spaceName));
    return candidates;
  }

  fitBlock(size) {
    if (checking()) return;
    const zoom = Number(settings()?.zoom) || 1;
    const target = Math.max(40, Math.min(80, Math.ceil(size.width / zoom) + 3));
    const node = findLayoutNode(layout(), "idle-cleanup");
    if (node && Math.abs((node.size?.px ?? 0) - target) >= 1) {
      run("layout.resize", { id: "idle-cleanup", px: target });
    }
  }

  renderBar(t) {
    const cfg = readConfig();
    const tip = cfg.enabled
      ? `Idle cleanup: ${cfg.hours}h (click to configure)`
      : "Idle cleanup: paused (click to configure)";
    return h_flex()
      .size_full()
      .items_center()
      .justify_end()
      .pr(3)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .child(
        h_flex()
          .id("idle-cleanup-btn")
          .h(22)
          .px(7)
          .gap(5)
          .flex_none()
          .items_center()
          .rounded(5)
          .text_size(11.5)
          .bg(t.chrome)
          .text_color(t.dim)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(tip)
          .on_size_change((size) => this.fitBlock(size))
          .on_click(() => openOverlay({ mod: "idle-cleanup", kind: "popup", width: 250, height: 300 }))
          .child(svg("mods/idle-cleanup/broom.svg").size(13).flex_none())
          .child(div().child(cfg.enabled ? `${cfg.hours}h` : "off")),
      );
  }

  renderPopup(t) {
    const cfg = readConfig();
    const limitMs = cfg.hours * 3600000;
    const candidates = this.collectIdlePreview();
    const overlayId = props().overlay;
    let lastClosed = null;
    try {
      const history = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
      if (Array.isArray(history) && history.length > 0) lastClosed = history[0];
    } catch {}

    return v_flex()
      .w_full()
      .p(10)
      .gap(8)
      .bg(t.popover)
      .text_size(12.5)
      .text_color(t.foreground)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .id("idle-title")
              .font_medium()
              .tooltip("Excludes sleep · keeps 1 tab/space · skips agents")
              .child("Idle Cleanup"),
          )
          .when(cfg.fromLayout, (el) =>
            el.child(
              div()
                .id("idle-open-settings")
                .h(22)
                .px(8)
                .flex()
                .items_center()
                .rounded(5)
                .text_size(11.5)
                .bg(t.surface)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click(() => {
                  closeOverlay(overlayId);
                  run("app.settings", { section: "look" });
                })
                .child("Settings"),
            ),
          )
          .when(!cfg.fromLayout, (el) =>
            el.child(
              div()
                .id("idle-toggle")
                .h(22)
                .px(8)
                .flex()
                .items_center()
                .rounded(5)
                .text_size(11.5)
                .bg(cfg.enabled ? t.selected : t.hover)
                .text_color(cfg.enabled ? t.foreground : t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click(() => writeConfig({ enabled: !cfg.enabled }))
                .child(cfg.enabled ? "On" : "Off"),
            ),
          ),
      )
      .when(cfg.fromLayout, (el) =>
        el.child(
          div()
            .text_size(11)
            .text_color(t.dim)
            .child(cfg.enabled ? `Auto-close idle tabs after ${cfg.hours}h` : "Auto-close is off (Settings → Look)"),
        ),
      )
      .when(!cfg.fromLayout, (el) =>
        el.child(
          v_flex()
            .gap(4)
            .child(div().text_size(11).text_color(t.dim).child("Auto-close idle tabs after"))
            .child(
              h_flex()
                .gap(4)
                .items_center()
                .children(
                  PRESET_HOURS.map((h) => {
                    const active = cfg.hours === h;
                    return div()
                      .id(`idle-hours-${h}`)
                      .flex_1()
                      .h(24)
                      .flex()
                      .items_center()
                      .justify_center()
                      .rounded(5)
                      .text_size(11.5)
                      .bg(active ? t.selected : t.surface)
                      .text_color(active ? t.foreground : t.dim)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .on_click(() => {
                        writeConfig({ hours: h, enabled: true });
                        run("idle-cleanup.sweep");
                      })
                      .child(`${h}h`);
                  }),
                ),
            ),
        ),
      )
      .child(div().h(1).flex_none().bg(t.border))
      .child(
        v_flex()
          .id("idle-list")
          .gap(2)
          .when(candidates.length === 0, (el) =>
            el.child(
              h_flex()
                .py(6)
                .justify_center()
                .text_size(11.5)
                .text_color(t.dim)
                .child("No idle tabs"),
            ),
          )
          .when(candidates.length > 0, (el) =>
            el
              .h(Math.min(candidates.length * 28, 168))
              .overflow_y_scrollbar()
              .children(
                candidates.map((item) => {
                  const due = item.idleMs >= limitMs;
                  return h_flex()
                    .id(`idle-row-${item.pane}`)
                    .h(26)
                    .px(6)
                    .gap(6)
                    .flex_none()
                    .items_center()
                    .rounded(5)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click(() => {
                      run("pane.focus", { pane: item.pane });
                      closeOverlay(overlayId);
                    })
                    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`${item.spaceName} › ${item.label}`))
                    .child(
                      div()
                        .flex_none()
                        .text_size(11)
                        .text_color(due ? t.foreground : t.dim)
                        .child(`${formatDuration(item.idleMs)} / ${cfg.hours}h`),
                    );
                }),
              ),
          ),
      )
      .when(Boolean(lastClosed), (el) =>
        el.child(
          div()
            .min_w(0)
            .truncate()
            .text_size(10.5)
            .text_color(t.dim)
            .child(`Last: ${lastClosed.spaceName} › ${lastClosed.label} · ${formatClockTime(lastClosed.at)}`),
        ),
      )
      .when(candidates.length > 0, (el) =>
        el.child(
          h_flex()
            .id("idle-clean-now")
            .h(28)
            .items_center()
            .justify_center()
            .rounded(6)
            .bg(t.solid)
            .text_size(12)
            .font_medium()
            .text_color(t.solid_foreground)
            .cursor_pointer()
            .hover((s) => s.opacity(0.9))
            .on_click(() => {
              run("idle-cleanup.clean");
              closeOverlay(overlayId);
            })
            .child(`Clean ${candidates.length} now`),
        ),
      );
  }

  render() {
    const t = theme();
    return this.isOverlay ? this.renderPopup(t) : this.renderBar(t);
  }
}
