// Spaces and tabs as a vertical tree, with one swipeable page per machine when
// multiple machines exist. The layout that shows this has no horizontal tab
// bar; this tree replaces it. Open spaces and the last viewed machine page are
// remembered per window in localStorage.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, terminals, machines, theme, settings, run, openOverlay, hc, exec, checking, shared, setShared, layoutOptions } from "herdr";

const OPEN = "vertical-tabs.open";
const ACTIVE_MACHINE = "vertical-tabs.machine";
const NAMES = "vertical-tabs.names";
// Matches SpaceInfo.status and agents-fold priority: blocked > done > working > idle.
const STATUS_RANK = { blocked: 3, done: 2, working: 1, idle: 0 };
const STATUS_LABEL = { blocked: "Needs you", working: "Working", done: "Done" };
// oh-my-zsh titles a shell after the command while it runs, then after the
// folder (%~) at the prompt; a folder is not worth a tab's name.
const IDLE_TITLE = /^(?:~|\/|[^\s@]+@[^\s:]+:)/;
// The names Herdr gives tabs itself: "19", "tb19", "t1g", and on a remote machine
// "<machine>/t19" (a shell that set no title keeps that pane id instead).
const AUTO_NAME = /^(?:[^\s/]+\/)?(?:(?:t|tb)[0-9a-z]+|\d+)(?: · .*)?$/;
// Idle shell names this mod assigns; if localStorage missed them (e.g. another
// window), still treat them as auto-names rather than hand-set titles.
const SHELL_NAME = /^(?:shell|zsh|bash|fish|sh|nu|pwsh)$/;
const AGY_LSOF = 'lsof -Fn -a -c agy +d "$HOME/.gemini/antigravity-cli/presence" 2>/dev/null || true';
const AGY_SQLITE = 'sqlite3 -json -cmd ".timeout 1000" "$HOME/.gemini/antigravity-cli/conversation_summaries.db" "$1" 2>/dev/null';
// Below this the sidebar is a rail: icons only, names in tooltips.
const NARROW = 170;
const TAB_ROW_HEIGHT = 28;
const EXPAND_TRANSITION = { duration: 180, easing: "ease-out" };
const FADE_TRANSITION = { duration: 140, easing: "ease-out" };
// Avatar colors shared with the shipped spaces mod, one strong color per hue.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const PALETTE = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];

function normalizeHex(hex) {
  if (typeof hex !== "string") return null;
  if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
    return `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) {
    return hex.slice(0, 7);
  }
  return null;
}

function hexRgb(hex) {
  const full = normalizeHex(hex);
  if (!full) return null;
  return [parseInt(full.slice(1, 3), 16), parseInt(full.slice(3, 5), 16), parseInt(full.slice(5, 7), 16)];
}

function onDark(t) {
  const rgb = hexRgb(t.chrome ?? t.background);
  if (!rgb) return false;
  return (rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000 < 128;
}

function withAlpha(hex, alpha) {
  const full = normalizeHex(hex);
  return full ? `${full}${alpha}` : hex;
}

function shiftHex(hex, factor) {
  const rgb = hexRgb(hex);
  if (!rgb) return hex;
  const toHex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  const mix = (c) => (factor < 1 ? c * factor : c + (255 - c) * (factor - 1));
  return `#${toHex(mix(rgb[0]))}${toHex(mix(rgb[1]))}${toHex(mix(rgb[2]))}`;
}

// Approximate single-line text width in px, used to give pager buttons an
// explicit width so their width transition can animate natively.
function pagerTextWidth(text, size, bold = false) {
  let width = 0;
  for (const ch of String(text)) {
    if (/[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(ch)) width += size;
    else if (ch === " ") width += size * 0.3;
    else if (/[ilI1.,:;'|!]/.test(ch)) width += size * 0.27;
    else if (/[-–—]/.test(ch)) width += size * 0.45;
    else if (/[fjrt]/.test(ch)) width += size * 0.4;
    else if (/[mwMW]/.test(ch)) width += size * 0.88;
    else if (/[A-Z]/.test(ch)) width += size * 0.66;
    else width += size * 0.55;
  }
  return Math.ceil(width * (bold ? 1.05 : 1));
}

function saveStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

export default class SpaceTree extends View {
  init(_props, cx) {
    this.scroll = ScrollHandle.new();
    this.pageScrolls = new Map(); // machine key -> ScrollHandle
    // ScrollHandle.new() is only legal outside render(); keep a ready pool for machine pages.
    this.scrollPool = Array.from({ length: 16 }, () => ScrollHandle.new());
    this.open = new Set(JSON.parse(localStorage.getItem(OPEN) ?? "[]"));
    this.activeMachine = localStorage.getItem(ACTIVE_MACHINE) ?? "";
    this.width = 0;
    this.selected = null; // the tab the list last scrolled to
    this.selectedScroll = null; // the ScrollHandle that scrolled to this.selected
    this.lastActive = null;
    this.lastActiveTab = null;
    this.lastSpaceTabsMode = null;
    this.hoveredSpace = null;
    this.hoveredTab = null;
    this.swipe = { accX: 0, accY: 0, axis: null, fired: false, dir: 0, at: 0, cooldownUntil: 0 };
    this.machines = []; // hc machine ls: name, state, ...
    this.machinesChecked = false;
    this.machineStates = new Map(); // machine name -> state from hc machine ls
    this.renameAttempts = new Map(); // tab.id -> { name, at, count }
    this.autoNames = JSON.parse(localStorage.getItem(NAMES) ?? "{}");
    this.agyTitles = new Map(); // terminal address -> { title, pid }
    this.agyBusy = false;
    if (!checking()) {
      this.refreshMachines(cx);
      this.refreshAgyTitles(cx);
      cx.timer.every(15000, (cx) => this.refreshMachines(cx));
      cx.timer.every(3000, (cx) => this.refreshAgyTitles(cx));
      cx.timer.every(1000, () => this.followTitles());
    }
  }

  readyMachines() {
    const ready = new Set();
    for (const m of machines()) {
      if (m.layout !== "ready") continue;
      if (m.name != null) {
        if (!this.machinesChecked) continue;
        const state = this.machineStates.get(m.name);
        if (state && state !== "connected") continue;
      }
      ready.add(m.name ?? "");
    }
    return ready;
  }

  isAgy(pane, term) {
    return term?.foreground?.name === "agy"
      || pane?.program?.key === "antigravity"
      || (pane?.app === "antigravity" && Boolean(pane?.status));
  }

  agyPid(term) {
    if (term?.foreground?.name === "agy") return term.foreground.pid ?? null;
    if (!term?.foreground) return term?.pid ?? null;
    return null;
  }

  autoTabNamesEnabled() {
    return layoutOptions().auto_tab_names !== false;
  }

  spaceTabsMode() {
    const mode = layoutOptions().space_tabs;
    return mode === "all" || mode === "active" || mode === "compact" ? mode : "compact";
  }

  isIdleShellTab(tab) {
    const program = this.program(tab);
    if (program?.agent) return false;
    if (tab.status && tab.status !== "idle") return false;
    const tabPanes = panes().filter((p) => p.tab === tab.id);
    if (tabPanes.length > 1) return false;
    const pane = tabPanes[0];
    if (pane?.terminal) {
      const term = terminals().find((t) => t.address === pane.terminal);
      if (this.isAgy(pane, term)) return false;
      if (term?.foreground) {
        const fgIsShell = term.pid != null && term.foreground.pid != null
          ? term.foreground.pid === term.pid
          : SHELL_NAME.test(term.foreground.name ?? "");
        if (!fgIsShell) return false;
      }
    }
    const name = this.tabName(tab);
    return SHELL_NAME.test(name) || AUTO_NAME.test(name) || name === "Terminal";
  }

  isLoneIdleShell(space) {
    const tabs = space.tabs ?? [];
    return tabs.length === 1 && this.isIdleShellTab(tabs[0]);
  }

  isSpaceExpandable(space, mode = this.spaceTabsMode()) {
    const count = space.tabs?.length ?? 0;
    if (count === 0) return false;
    if (mode === "compact" && this.isLoneIdleShell(space)) return false;
    return true;
  }

  isSpaceExpanded(space, mode = this.spaceTabsMode()) {
    return this.isSpaceExpandable(space, mode) && this.open.has(space.id);
  }

  // Antigravity CLI (agy) does not set an OSC terminal title; map each running
  // agy process via its presence lock file to its conversation summary title.
  refreshAgyTitles(cx) {
    if (!this.autoTabNamesEnabled()) return;
    if (this.agyBusy) return;
    const ps = panes();
    const ts = new Map(terminals().map((t) => [t.address, t]));
    const ready = this.readyMachines();
    const activeAddrs = new Set(ps.map((p) => p.terminal).filter(Boolean));
    const agyAddrs = new Set();
    const unreadyAddrs = new Set();
    const byMachine = new Map();
    for (const space of spaces()) {
      const machine = space.machine ?? null;
      const isReady = ready.has(machine ?? "");
      for (const tab of space.tabs ?? []) {
        for (const pane of ps) {
          if (pane.tab !== tab.id || !pane.terminal) continue;
          if (!isReady) {
            unreadyAddrs.add(pane.terminal);
            continue;
          }
          const term = ts.get(pane.terminal);
          if (!this.isAgy(pane, term)) continue;
          agyAddrs.add(pane.terminal);
          const pid = this.agyPid(term);
          if (!pid) continue;
          if (!byMachine.has(machine)) byMachine.set(machine, []);
          byMachine.get(machine).push({ address: pane.terminal, pid });
        }
      }
    }
    const keepAddr = (addr) => activeAddrs.has(addr) && (agyAddrs.has(addr) || unreadyAddrs.has(addr));
    if (!byMachine.size) {
      for (const addr of this.agyTitles.keys()) {
        if (!keepAddr(addr)) this.agyTitles.delete(addr);
      }
      return;
    }
    this.agyBusy = true;
    cx.spawn(async () => {
      try {
        const next = new Map([...this.agyTitles].filter(([addr]) => keepAddr(addr)));
        for (const [machine, entries] of byMachine) {
          try {
            const opts = machine ? { on: machine, timeout: 5000 } : { timeout: 5000 };
            const lsof = await exec("sh", ["-c", AGY_LSOF], opts);
            if (lsof.code !== 0) continue;
            const pidToConv = new Map();
            let curPid = null;
            for (const line of lsof.stdout.split("\n")) {
              if (line.startsWith("p")) {
                curPid = Number(line.slice(1));
              } else if (curPid && line.startsWith("n")) {
                const m = line.match(/\/([0-9a-f-]+)\.lock$/i);
                if (m) pidToConv.set(curPid, m[1]);
              }
            }
            const addrToConv = new Map();
            const convIds = new Set();
            for (const { address, pid } of entries) {
              const cid = pidToConv.get(pid);
              if (cid) {
                addrToConv.set(address, { cid, pid });
                convIds.add(cid);
              } else {
                next.delete(address);
              }
            }
            if (!convIds.size) continue;
            const inList = [...convIds].map((id) => `'${id}'`).join(",");
            const sql = `SELECT conversation_id, title, preview FROM conversation_summaries WHERE conversation_id IN (${inList});`;
            const db = await exec("sh", ["-c", AGY_SQLITE, "_", sql], opts);
            if (db.code !== 0) continue;
            const rows = db.stdout.trim() ? JSON.parse(db.stdout) : [];
            const convToTitle = new Map();
            for (const row of rows) {
              const label = (row.title || row.preview || "").replace(/\s+/g, " ").trim();
              if (label) convToTitle.set(row.conversation_id, label);
            }
            for (const [address, { cid, pid }] of addrToConv) {
              const label = convToTitle.get(cid);
              if (label) next.set(address, { title: label, pid });
              else next.delete(address);
            }
          } catch {}
        }
        this.agyTitles = next;
        this.followTitles();
      } finally {
        this.agyBusy = false;
      }
    });
  }

  // A tab is named after what its terminal is doing: an agent's own title
  // (Claude Code puts its conversation name there, agy is read from its local
  // conversation summary) or the command a shell is running. Names someone set
  // by hand are left alone.
  followTitles() {
    if (!this.autoTabNamesEnabled()) return;
    const ps = panes();
    const ts = new Map(terminals().map((t) => [t.address, t]));
    const ready = this.readyMachines();
    const now = Date.now();
    const liveTabIds = new Set();
    let changed = false;
    for (const space of spaces()) {
      if (!ready.has(space.machine ?? "")) {
        for (const tab of space.tabs ?? []) this.renameAttempts.delete(tab.id);
        continue;
      }
      for (const tab of space.tabs ?? []) {
        liveTabIds.add(tab.id);
        const pane = ps.find((p) => p.tab === tab.id && p.focused)
          ?? ps.find((p) => p.tab === tab.id && p.program?.agent)
          ?? ps.find((p) => p.tab === tab.id);
        if (!pane) continue;
        const term = pane.terminal ? ts.get(pane.terminal) : null;
        if (pane.terminal && (!term || term.state !== "live")) continue;
        const agy = this.isAgy(pane, term);
        const title = pane.title?.trim();
        const prevAttempt = this.renameAttempts.get(tab.id);
        // Follow the default names, idle shell names, and this mod's own; a hand-set name stays.
        const last = this.autoNames[tab.id];
        const follows = !tab.named
          || (last !== undefined && last === tab.name)
          || (prevAttempt !== undefined && prevAttempt.name === tab.name)
          || AUTO_NAME.test(tab.name)
          || SHELL_NAME.test(tab.name);
        let name;
        if (agy) {
          const agyEntry = pane.terminal ? this.agyTitles.get(pane.terminal) : null;
          const agyPid = this.agyPid(term);
          if (agyEntry && agyPid && agyEntry.pid && agyEntry.pid !== agyPid) {
            this.agyTitles.delete(pane.terminal);
          }
          const agyTitle = pane.terminal ? this.agyTitles.get(pane.terminal)?.title : null;
          if (agyTitle) {
            name = agyTitle;
          } else if (follows) {
            name = pane.program?.name || "Antigravity";
          } else {
            continue;
          }
        } else {
          if (pane.terminal) this.agyTitles.delete(pane.terminal);
          if (!title) continue;
          // Codex titles a terminal "conversation | folder | status"; the
          // conversation is the part worth a tab's name.
          const shown = pane.app === "codex" ? title.split(" | ")[0] : title;
          // A pane still titled with its own id is a shell that set no title.
          const idle = !pane.program?.agent && (IDLE_TITLE.test(title) || AUTO_NAME.test(title));
          name = idle ? pane.program?.name ?? "shell" : shown;
        }
        if (tab.name === name) {
          if (prevAttempt && prevAttempt.name === tab.name && this.autoNames[tab.id] !== tab.name) {
            this.autoNames[tab.id] = tab.name;
            changed = true;
          }
          this.renameAttempts.delete(tab.id);
          continue;
        }
        if (!follows) continue;
        if (prevAttempt && prevAttempt.name === tab.name && this.autoNames[tab.id] !== tab.name) {
          this.autoNames[tab.id] = tab.name;
          changed = true;
        }
        if (prevAttempt && prevAttempt.name === name) {
          const cooldown = Math.min(300000, 30000 * (2 ** Math.min(prevAttempt.count - 1, 4)));
          if (now - prevAttempt.at < cooldown) continue;
        }
        this.renameAttempts.set(tab.id, {
          name,
          at: now,
          count: prevAttempt && prevAttempt.name === name ? prevAttempt.count + 1 : 1,
        });
        run("tab.rename", { id: tab.id, name });
      }
    }
    for (const id of this.renameAttempts.keys()) {
      if (!liveTabIds.has(id)) this.renameAttempts.delete(id);
    }
    if (changed) saveStorage(NAMES, JSON.stringify(this.autoNames));
  }

  persist() {
    saveStorage(OPEN, JSON.stringify([...this.open]));
  }

  selectMachine(key, cx) {
    if (this.activeMachine === key) return;
    this.activeMachine = key;
    saveStorage(ACTIVE_MACHINE, key);
    cx.notify();
  }

  scrollFor(key) {
    let handle = this.pageScrolls.get(key);
    if (!handle && this.scrollPool.length) {
      handle = this.scrollPool.pop();
      this.pageScrolls.set(key, handle);
    }
    return handle ?? null;
  }

  machineStatus(mine) {
    let best = null;
    let rank = 0;
    for (const s of mine) {
      const r = STATUS_RANK[s.status] ?? 0;
      if (r > rank) {
        rank = r;
        best = s.status;
      }
    }
    return best;
  }

  // Two-finger horizontal swipe switches between machine pages without
  // fighting vertical scrolling. On the bottom pager bar, vertical wheel
  // also flips pages so mouse users without horizontal scroll can switch.
  handleMachineWheel(e, groups, curIdx, cx, allowVertical = false) {
    if (groups.length <= 1) return;
    const s = this.swipe;
    const now = Date.now();
    if (e.touch_phase === "ended" || e.touch_phase === "cancelled") {
      Object.assign(s, { accX: 0, accY: 0, axis: null, fired: false, at: now });
      return;
    }
    const dx = e.delta_lines ? e.delta_lines.x * 24 : e.delta.x;
    const dy = e.delta_lines ? e.delta_lines.y * 24 : e.delta.y;
    if (!dx && !dy) return;
    if (e.touch_phase === "started" || now - s.at > 180) {
      Object.assign(s, { accX: 0, accY: 0, axis: null, fired: false });
    }
    s.at = now;

    if (allowVertical && Math.abs(dy) >= Math.abs(dx)) {
      if (now < s.cooldownUntil) return;
      s.accY += dy;
      if (Math.abs(s.accY) < 20) return;
      const step = s.accY < 0 ? 1 : -1;
      s.accY = 0;
      s.cooldownUntil = now + 220;
      const next = Math.max(0, Math.min(groups.length - 1, curIdx + step));
      if (next !== curIdx) this.selectMachine(groups[next] ?? "", cx);
      cx.stop_propagation();
      return;
    }

    s.accX += dx;
    s.accY += dy;
    if (!s.axis && Math.abs(s.accX) + Math.abs(s.accY) >= 8) {
      s.axis = Math.abs(s.accX) > Math.abs(s.accY) * 1.35 ? "x" : "y";
    }
    if (s.axis !== "x") return;
    cx.stop_propagation();

    // Allow reversing direction quickly, otherwise swallow momentum tail frames.
    if (s.fired || now < s.cooldownUntil) {
      if (s.dir && dx * s.dir < 0 && now > s.cooldownUntil - 180) {
        Object.assign(s, { accX: dx, accY: 0, fired: false, dir: 0, cooldownUntil: 0 });
      } else {
        return;
      }
    }
    if (Math.abs(s.accX) < 32) return;
    const step = s.accX < 0 ? 1 : -1;
    s.fired = true;
    s.dir = Math.sign(s.accX);
    s.cooldownUntil = now + 320;
    const next = Math.max(0, Math.min(groups.length - 1, curIdx + step));
    if (next !== curIdx) this.selectMachine(groups[next] ?? "", cx);
  }

  // Fold every space of machine `m` (null: this computer) back to its row.
  collapseMachine(m, cx) {
    for (const space of spaces()) {
      if ((space.machine ?? null) === m) this.open.delete(space.id);
    }
    this.persist();
    cx.notify();
  }

  expand(id, open, cx) {
    if (open) this.open.add(id);
    else this.open.delete(id);
    this.persist();
    cx.notify();
  }

  openOnly(id, cx = null) {
    const same = id ? (this.open.size === 1 && this.open.has(id)) : this.open.size === 0;
    if (!same) {
      this.open.clear();
      if (id) this.open.add(id);
      this.persist();
    }
    if (cx) cx.notify();
  }

  refreshMachines(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) {
          const all = JSON.parse(r.stdout).machines ?? [];
          this.machines = all.filter((m) => !m.temporary);
          this.machineStates = new Map(all.map((m) => [m.name, m.state]));
          const known = new Set([
            "",
            ...this.machines.map((m) => m.name).filter(Boolean),
            ...spaces().map((s) => s.machine).filter(Boolean),
          ]);
          let missing = 0;
          for (const key of known) {
            if (!this.pageScrolls.has(key)) missing++;
          }
          while (this.scrollPool.length < missing) {
            this.scrollPool.push(ScrollHandle.new());
          }
        }
      } catch {} finally {
        this.machinesChecked = true;
      }
      cx.notify();
    });
  }

  // The program a tab runs: an agent's own program wins, else its first pane's.
  program(tab) {
    const ps = panes();
    return ps.find((p) => p.tab === tab.id && p.program?.agent)?.program
      ?? ps.find((p) => p.tab === tab.id)?.program;
  }

  tabName(tab) {
    const program = this.program(tab);
    return /^tb\d+$/.test(tab.name) ? program?.name ?? "Terminal" : tab.name;
  }

  spaceMenu(space) {
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 300, props: { tab: "space", target: { id: space.id } } });
  }

  tabMenu(space, tab) {
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "tab", target: { id: tab.id, space: space.id } } });
  }

  // Idle needs no mark: the dot earns its place only while something is
  // working, blocked or done. Callers already skip a null indicator.
  indicator(status, t) {
    if (status === "idle") return null;
    return status === "working"
      ? svg("mods/vertical-tabs/hourglass.svg").size(11).flex_none().text_color(t.working).loop("opacity", { from: 0.35, to: 0.8, period: 1200 })
      : div().size(6).rounded(3).flex_none().bg(t[status]);
  }

  // Soft tinted initial badge (keeps per-space hue without overwhelming status marks).
  avatar(space, t) {
    const color = (shared("space.colors") ?? {})[space.id] ?? "ansi6";
    const fill = (color.startsWith("#") ? color : (MARK[color] ?? t[color])) ?? MARK.ansi6;
    const dark = onDark(t);
    const hasHex = Boolean(normalizeHex(fill));
    const tint = hasHex ? withAlpha(fill, dark ? "2e" : "24") : t.hover;
    const ink = hasHex ? shiftHex(fill, dark ? 1.2 : 0.72) : t.foreground;
    return h_flex().size(18).flex_none().rounded(5).bg(tint).items_center().justify_center()
      .text_size(10.5).font_semibold().text_color(ink)
      .child([...space.name][0]?.toUpperCase() ?? "?");
  }

  programIcon(program, t, dim = false, size = 12) {
    if (!program?.icon) return svg("mods/workspace-chrome/terminal.svg").size(size).flex_none().text_color(t.dim).when(dim, (el) => el.opacity(0.65));
    return program.tint
      ? svg(program.icon).size(size).flex_none().text_color(dim ? t.dim : t.muted)
      : image(program.icon).size(size).flex_none().when(dim, (el) => el.opacity(0.7));
  }

  // A fixed-width cell in the rail, so machine icons, space avatars and tab
  // icons share one column and their status marks share another.
  railSlot(el, width = 18) {
    return div().w(width).flex_none().flex().items_center().justify_center()
      .when(Boolean(el), (d) => d.child(el));
  }

  activePill(t, left = 0) {
    const dark = onDark(t);
    return div().absolute().left(left).right(0).top(1).bottom(1).rounded(6)
      .bg(dark ? t.selected : t.background)
      .when(!dark, (el) => el.border_1().border_color(t.border));
  }

  machineRailRow(m, t) {
    const key = m ?? "";
    const info = this.machines.find((k) => k.name === m);
    const connected = !m || info?.state === "connected";
    const login = m && info?.state === "needs_login" ? `hc machine login ${m}` : null;
    const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(11.5).flex_none();
    const dot = div().size(5).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim);
    return h_flex().id(`machine-${key}`).h(24).flex_none().px(6).gap(3).items_center()
      .hover((s) => s.bg(t.hover))
      .tooltip(login ?? (m ?? "This computer"))
      .child(this.railSlot(icon))
      .child(this.railSlot(dot, 11));
  }

  machineHeader(m, t, groups, curIdx) {
    const key = m ?? "";
    const info = this.machines.find((k) => k.name === m);
    const connected = !m || info?.state === "connected";
    const state = m && info?.state && info.state !== "connected" ? info.state.replace(/_/g, " ") : null;
    const login = m && info?.state === "needs_login" ? `hc machine login ${m}` : null;
    const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(12).flex_none().text_color(t.dim);
    const dot = div().size(5).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim);
    // Collapse-all does something only while one of the machine's spaces shows its tabs.
    const mode = this.spaceTabsMode();
    const anyExpanded = spaces().some((s) => (s.machine ?? null) === m && this.isSpaceExpanded(s, mode));
    return h_flex().id(`machine-header-${key}`)
      .h(28).flex_none().pl(12).pr(11).gap(6).items_center().text_size(12).text_color(t.muted)
      .when(Boolean(login), (el) => el.tooltip(login))
      .on_scroll_wheel((e, cx) => this.handleMachineWheel(e, groups, curIdx, cx))
      .child(icon)
      .child(div().flex_1().min_w(0).truncate().font_semibold().child(m ?? "This computer"))
      .when(Boolean(state), (el) => el.child(div().flex_none().max_w(90).truncate().text_size(11).text_color(t.dim).child(state)))
      .child(div().id(`machine-fold-${key}`).size(20).flex_none().flex().items_center().justify_center().rounded(4)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .when(anyExpanded, (el) => el.text_color(t.dim)
          .cursor_pointer()
          .tooltip("Collapse all spaces")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); this.collapseMachine(m, cx); }))
        .when(!anyExpanded, (el) => el.text_color(t.dim).opacity(0.35).cursor_default())
        .child(svg("mods/vertical-tabs/chevrons-down-up.svg").size(12)))
      .child(div().id(`machine-new-${key}`).size(20).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.dim)
        .cursor_pointer()
        .tooltip(m ? `New space on ${m}` : "New space")
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); })
        .child(svg("mods/workspace-chrome/plus.svg").size(11)))
      .child(div().size(14).flex_none().flex().items_center().justify_center().child(dot));
  }

  pagerBar(groups, curIdx, all, t) {
    const dark = onDark(t);
    const remoteCount = groups.filter(Boolean).length;
    return h_flex().id("machine-pager")
      .w_full().min_w(0).h(30).flex_none().px(10).gap(4).items_center().justify_center()
      .on_scroll_wheel((e, cx) => this.handleMachineWheel(e, groups, curIdx, cx, true))
      .children(groups.map((m, i) => {
        const key = m ?? "";
        const label = m ?? "This computer";
        const active = i === curIdx;
        const mine = all.filter((s) => (s.machine ?? null) === m);
        const status = this.machineStatus(mine);
        const info = this.machines.find((k) => k.name === m);
        const connected = !m || info?.state === "connected";
        const stateText = !connected && info?.state ? info.state.replace(/_/g, " ") : null;
        const tipParts = [label];
        if (mine.length) tipParts.push(`${mine.length} ${mine.length === 1 ? "space" : "spaces"}`);
        if (status && STATUS_LABEL[status]) tipParts.push(STATUS_LABEL[status]);
        if (stateText) tipParts.push(stateText);
        // Surface an inactive machine's most urgent agent status as a corner dot.
        const showStatus = !active && Boolean(status);
        const iconColor = active ? t.foreground : (showStatus ? t.muted : t.dim);
        const initial = m ? (m.match(/[A-Za-z0-9]/)?.[0]?.toUpperCase() ?? [...m][0]?.toUpperCase() ?? "?") : null;
        const icon = (size) => svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(size).flex_none();
        // The selected machine opens into a pill with its full name; the
        // others stay compact icons so the pager fits the sidebar. Explicit
        // widths let native width transitions animate between the two.
        const glyph = active
          ? [icon(12), div().min_w(0).truncate().text_size(12).font_medium().child(label)]
          : (!m || remoteCount <= 1
            ? [icon(13)]
            : [h_flex().gap(2.5).items_center()
              .child(icon(11))
              .child(div().text_size(10).font_semibold().child(initial))]);
        const width = active
          ? Math.min(160, 34 + pagerTextWidth(label, 12))
          : (m && remoteCount > 1 ? Math.max(28, Math.ceil(25.5 + pagerTextWidth(initial, 10, true))) : 28);
        return div().id(`machine-dot-${key}`)
          .relative().flex().items_center().justify_center().cursor_pointer()
          .w(width).h(active ? 24 : 22)
          .transition("width", { duration: 180, easing: "ease-out" })
          .transition("height", { duration: 180, easing: "ease-out" })
          .text_color(iconColor)
          .when(!connected, (el) => el.opacity(0.45))
          .when(active, (el) => el
            .min_w(0).flex_shrink(1).rounded(12).px(8).gap(5)
            .bg(dark ? t.selected : t.background)
            .when(!dark, (b) => b.border_1().border_color(t.border)))
          .when(!active, (el) => el
            .flex_none().rounded(6)
            .hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .tooltip(tipParts.join(" · "))
          .on_click((_e, cx) => this.selectMachine(key, cx))
          .children(glyph)
          .when(showStatus, (el) => el.child(
            div().absolute().top(2.5).right(2.5).size(5).rounded_full().bg(t[status])
              .when(status === "working", (w) => w.loop("opacity", { from: 0.35, to: 1, period: 1200 }))));
      }));
  }

  buildMachineRows(m, mine, t, narrow) {
    const rows = [];
    const gap = (key, height) => ({
      key,
      el: h_flex().id(key).h(height).flex_none().transition("height", EXPAND_TRANSITION),
    });
    if (!mine.length) {
      if (!narrow) {
        const loading = machines().find((k) => k.name === m)?.layout === "loading";
        rows.push({ key: `empty-${m ?? ""}`, el: loading ? this.loadingRow(m, t) : this.emptyRow(m, t) });
      }
      return rows;
    }
    const mode = this.spaceTabsMode();
    for (const [i, space] of mine.entries()) {
      const expanded = this.isSpaceExpanded(space, mode);
      const tabs = space.tabs ?? [];
      rows.push({ key: space.id, el: this.spaceRow(space, t, narrow) });
      rows.push({
        key: `space-tabs-${space.id}`,
        tabIds: expanded ? tabs.map((tab) => tab.id) : [],
        el: v_flex().id(`space-tabs-${space.id}`)
          .w_full().flex_none().overflow_hidden()
          .h(expanded ? tabs.length * TAB_ROW_HEIGHT : 0)
          .opacity(expanded ? 1 : 0)
          .transition("height", EXPAND_TRANSITION)
          .transition("opacity", FADE_TRANSITION)
          .children(tabs.map((tab, j) => this.tabRow(space, tab, t, narrow, j === tabs.length - 1))),
      });
      if (i < mine.length - 1) rows.push(gap(`space-gap-${space.id}`, narrow ? 2 : (expanded ? 6 : 2)));
    }
    return rows;
  }

  spaceRow(space, t, narrow) {
    const mode = this.spaceTabsMode();
    const open = this.open.has(space.id);
    const expandable = this.isSpaceExpandable(space, mode);
    const expanded = expandable && open;
    // An expanded space leaves the working mark to its tab rows; collapsed,
    // it is the only place that can show it. Blocked/done marks always stay.
    const status = space.status && (!expanded || space.status !== "working") ? this.indicator(space.status, t) : null;
    const activeCollapsed = space.active && !expanded;
    const hovered = this.hoveredSpace === space.id;
    const click = (_e, cx) => {
      if (!space.active) {
        run("space.select", { id: space.id });
        if (mode === "all") this.expand(space.id, true, cx);
        else this.openOnly(space.id, cx);
      } else if (expandable) {
        this.expand(space.id, !open, cx);
      }
    };
    if (narrow) {
      return h_flex().id(`space-${space.id}`).h(28).flex_none().px(6).gap(3).rounded(6).items_center()
        .tooltip(`${space.name}${expanded ? " · open" : ""}`)
        .when(activeCollapsed, (el) => el.bg(t.selected))
        .when(!activeCollapsed, (el) => el.hover((s) => s.bg(t.hover)))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.spaceMenu(space); })
        .on_click(click)
        .child(this.railSlot(this.avatar(space, t)))
        .child(this.railSlot(status, 11));
    }
    return h_flex().id(`space-${space.id}`)
      .h(30).flex_none().pl(4).pr(5).gap(6).rounded(6).relative().items_center()
      .when(!activeCollapsed, (el) => el.hover((s) => s.bg(t.hover)))
      .on_hover((isHovered, cx) => {
        if (isHovered && this.hoveredSpace !== space.id) {
          this.hoveredSpace = space.id;
          cx.notify();
        } else if (!isHovered && this.hoveredSpace === space.id) {
          this.hoveredSpace = null;
          cx.notify();
        }
      })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.spaceMenu(space); })
      .on_click(click)
      .when(activeCollapsed, (el) => el.child(this.activePill(t, 0)))
      .child(expandable
        ? div().id(`chevron-${space.id}`).size(14).flex_none().flex().items_center().justify_center().rounded(4)
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.expand(space.id, !open, cx); })
          .child(svg(`mods/workspace-chrome/chevron-${expanded ? "down" : "right"}.svg`).size(10).text_color(t.dim))
        : div().size(14).flex_none())
      .child(this.avatar(space, t))
      .child(div().flex_1().min_w(0).truncate().text_size(14)
        .when(space.active, (el) => el.font_semibold().text_color(t.foreground))
        .when(!space.active, (el) => el.font_medium().text_color(t.muted))
        .child(space.name))
      // Reveal the new-tab button on hover.
      .when(hovered, (el) => el.child(
        div().id(`space-new-tab-${space.id}`).size(18).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("New tab")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.expand(space.id, true, cx);
            run("tab.new", { space: space.id });
          })
          .child(svg("mods/workspace-chrome/plus.svg").size(10.5))))
      .when(Boolean(status), (el) => el.child(
        div().size(18).flex_none().flex().items_center().justify_center().child(status)));
  }

  tabRow(space, tab, t, narrow, last) {
    const program = this.program(tab);
    const name = this.tabName(tab);
    const status = tab.status ? this.indicator(tab.status, t) : null;
    // Only the tab of the space on screen is current: every space keeps its
    // own shown tab, but the other spaces' are just entries in the list.
    const current = space.active && tab.active;
    const idleShell = !current && !program?.agent && (!tab.status || tab.status === "idle") && SHELL_NAME.test(name);
    const focus = () => {
      if (!space.active) run("space.select", { id: space.id });
      run("tab.select", { id: tab.id });
    };
    if (narrow) {
      return h_flex().id(`tab-${tab.id}`).h(28).flex_none().px(6).gap(3).rounded(6).items_center()
        .tooltip(`${space.name} › ${name}`)
        .when(current, (el) => el.bg(t.selected))
        .when(!current, (el) => el.hover((s) => s.bg(t.hover)))
        .when(tab.settled, (el) => el.opacity(0.55))
        .on_mouse_down("left", (e) => { if (e.click_count === 2) run("tab.rename", { id: tab.id }); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.tabMenu(space, tab); })
        .on_click(focus)
        .child(this.railSlot(this.programIcon(program, t, idleShell, 13)))
        .child(this.railSlot(status, 11));
    }
    return h_flex().id(`tab-${tab.id}`)
      .h(28).flex_none().pl(25).pr(5).gap(6).relative().items_center()
      .when(tab.settled, (el) => el.opacity(0.55))
      .on_hover((hovered, cx) => {
        if (hovered && this.hoveredTab !== tab.id) {
          this.hoveredTab = tab.id;
          cx.notify();
        } else if (!hovered && this.hoveredTab === tab.id) {
          this.hoveredTab = null;
          cx.notify();
        }
      })
      .on_mouse_down("left", (e) => { if (e.click_count === 2) run("tab.rename", { id: tab.id }); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.tabMenu(space, tab); })
      .on_click(focus)
      // Subtle tree guide line aligned with the parent space's chevron.
      .child(div().absolute().left(11).top(0).bottom(last ? 4 : 0).w(1).bg(t.border))
      // Hover and selection pills stay to the right of the guide line.
      .when(!current && this.hoveredTab === tab.id, (el) => el.child(
        div().absolute().left(19).right(0).top(1).bottom(1).rounded(6).bg(t.hover)))
      .when(current, (el) => el.child(this.activePill(t, 19)))
      .child(this.programIcon(program, t, idleShell, 11.5))
      .child(div().flex_1().min_w(0).truncate().text_size(12)
        .when(current, (el) => el.font_medium().text_color(t.foreground))
        .when(!current, (el) => el.text_color(idleShell ? t.dim : t.muted))
        .child(tab.zoomed ? `${name} Z` : name))
      .when(Boolean(status), (el) => el.child(
        div().size(18).flex_none().flex().items_center().justify_center().child(status)))
      // The current tab always offers close; any other tab shows it on hover.
      .when(current || this.hoveredTab === tab.id, (el) => el.child(
        div().id(`close-${tab.id}`).size(18).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: tab.id }); })
          .child(svg("mods/pane/close.svg").size(10.5))));
  }

  emptyRow(m, t) {
    return h_flex().id(`machine-empty-${m ?? "local"}`)
      .h(26).flex_none().pl(8).pr(6).gap(7).rounded(6).items_center()
      .text_size(12).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => run("space.new", { machine: m ?? "" }))
      .child(svg("mods/workspace-chrome/plus.svg").size(11).flex_none())
      .child(div().child(m ? "New space there" : "New space"));
  }

  loadingRow(m, t) {
    return h_flex().id(`machine-loading-${m ?? "local"}`).h(26).flex_none().pl(12)
      .items_center().text_size(12).text_color(t.dim).child("Loading…");
  }

  render() {
    const t = theme();
    this.autoTabNamesEnabled();
    const mode = this.spaceTabsMode();
    const modeChanged = this.lastSpaceTabsMode !== mode;
    this.lastSpaceTabsMode = mode;
    const narrow = this.width > 0 && this.width < NARROW;
    const all = spaces();
    const activeSpace = all.find((s) => s.active);

    // Keep every space's avatar color stable and distinct, in the shared map
    // the shipped spaces mod uses so both layouts agree. A transient empty
    // list (the first render) leaves the map alone.
    if (all.length) {
      const ids = new Set(all.map((s) => s.id));
      const stored = shared("space.colors") ?? {};
      const kept = Object.fromEntries(Object.entries(stored).filter(([id]) => ids.has(id)));
      let changed = Object.keys(kept).length !== Object.keys(stored).length;
      for (const space of all) {
        if (kept[space.id] || space.name === "~") continue;
        const uses = (color) => Object.values(kept).filter((v) => v === color).length;
        kept[space.id] = PALETTE.reduce((best, color) => (uses(color) < uses(best) ? color : best));
        changed = true;
      }
      if (changed) setShared("space.colors", kept);
    }

    const activeTab = activeSpace?.tabs.find((tab) => tab.active);

    if (modeChanged && mode !== "all") {
      this.openOnly(activeSpace?.id ?? null);
    }

    // The shown space (and its machine page) opens when the active space or
    // tab changes elsewhere (keys, Agents list, a new space/tab), so the
    // active tab stays reachable. In active/compact modes switching spaces
    // collapses the previous space. On first render we keep the persisted
    // machine page from localStorage.
    if (activeSpace) {
      const spaceChanged = this.lastActive !== activeSpace.id;
      const tabId = activeTab?.id ?? null;
      const tabChanged = tabId !== null && this.lastActiveTab !== tabId;
      const switched = this.lastActive !== null && (spaceChanged || tabChanged);
      if (spaceChanged) {
        this.lastActive = activeSpace.id;
        if (mode === "all") {
          if (!this.open.has(activeSpace.id)) {
            this.open.add(activeSpace.id);
            this.persist();
          }
        } else {
          this.openOnly(activeSpace.id);
        }
      }
      if (tabId !== null) this.lastActiveTab = tabId;
      if (switched) {
        if (!this.open.has(activeSpace.id)) {
          this.open.add(activeSpace.id);
          this.persist();
        }
        const targetMachine = activeSpace.machine ?? "";
        if (this.activeMachine !== targetMachine) {
          this.activeMachine = targetMachine;
          saveStorage(ACTIVE_MACHINE, targetMachine);
        }
      }
    }

    // Spaces of this computer first, then machines by name. Machine paging
    // appears only when there is another machine to tell this one from.
    const remote = [...new Set([
      ...all.map((s) => s.machine).filter(Boolean),
      ...this.machines.map((m) => m.name).filter(Boolean),
    ])].sort();
    const groups = remote.length ? [null, ...remote] : [null];

    const measure = (size, cx) => {
      const zoom = Number(settings()?.zoom) || 1;
      const w = size.width / zoom;
      if (Math.abs(w - this.width) > 0.5) {
        this.width = w;
        cx.notify();
      }
    };

    if (!narrow && groups.length > 1) {
      let curIdx = groups.findIndex((m) => (m ?? "") === this.activeMachine);
      if (curIdx < 0) {
        const fallback = activeSpace?.machine ?? "";
        curIdx = Math.max(0, groups.findIndex((m) => (m ?? "") === fallback));
        this.activeMachine = groups[curIdx] ?? "";
      }
      if (!activeTab) {
        this.selected = null;
        this.selectedScroll = null;
      }

      const renderPage = (m, pageW) => {
        const key = m ?? "";
        const mine = all.filter((s) => (s.machine ?? null) === m);
        const rows = this.buildMachineRows(m, mine, t, false);
        const scroll = this.scrollFor(key);
        if (activeSpace && (activeSpace.machine ?? "") === key) {
          const tabIdx = activeTab ? rows.findIndex((r) => r.tabIds?.includes(activeTab.id)) : -1;
          const focusKey = tabIdx >= 0 ? activeTab.id : activeSpace.id;
          const idx = tabIdx >= 0 ? tabIdx : rows.findIndex((r) => r.key === activeSpace.id);
          if (idx >= 0 && scroll) {
            if (this.selected !== focusKey || this.selectedScroll !== scroll) {
              this.selected = focusKey;
              this.selectedScroll = scroll;
              scroll.scroll_to_item(idx);
            }
          } else {
            this.selected = null;
            this.selectedScroll = null;
          }
        }
        return v_flex().id(`machine-page-${key}`).h_full().min_h(0).flex_none()
          .when(pageW > 0, (el) => el.w(pageW))
          .when(pageW <= 0, (el) => el.w_full())
          .child(this.machineHeader(m, t, groups, curIdx))
          .child(v_flex().id(`machine-list-${key}`).flex_1().min_h(0).px(8).pt(2).pb(8)
            .overflow_y_scrollbar().mode("hover")
            .when(Boolean(scroll), (el) => el.track_scroll(scroll))
            .on_scroll_wheel((e, cx) => this.handleMachineWheel(e, groups, curIdx, cx))
            .children(rows.map((r) => r.el)));
      };

      const pageW = this.width;
      const viewport = div().id("machine-viewport").flex_1().min_h(0).w_full().relative().overflow_hidden()
        .child(pageW > 0
          ? h_flex().id("machine-track").absolute().top(0).bottom(0)
            .left(-curIdx * pageW).w(groups.length * pageW)
            .spring("left", { response: 220, damping: 1 })
            .children(groups.map((m) => renderPage(m, pageW)))
          : renderPage(groups[curIdx], 0));

      return v_flex().id("root").size_full().min_h(0).pt(2).bg(t.chrome).text_size(13)
        .on_size_change(measure)
        .child(viewport)
        .child(this.pagerBar(groups, curIdx, all, t));
    }

    const rows = [];
    const divider = (key) => ({
      key,
      el: h_flex().h(15).flex_none().px(6).items_center()
        .child(div().h(1).flex_1().bg(t.border)),
    });
    for (const m of groups) {
      const key = m ?? "";
      const mine = all.filter((s) => (s.machine ?? null) === m);
      if (remote.length && rows.length) rows.push(divider(`machine-gap-${key}`));
      if (remote.length) rows.push({ key: `machine-${key}`, el: this.machineRailRow(m, t) });
      rows.push(...this.buildMachineRows(m, mine, t, narrow));
    }

    const tabIndex = activeTab ? rows.findIndex((r) => r.tabIds?.includes(activeTab.id)) : -1;
    const focusKey = tabIndex >= 0 ? activeTab.id : activeSpace?.id ?? null;
    const activeIndex = tabIndex >= 0 ? tabIndex : (activeSpace ? rows.findIndex((r) => r.key === activeSpace.id) : -1);
    if (focusKey && activeIndex >= 0) {
      if (this.selected !== focusKey || this.selectedScroll !== this.scroll) {
        this.selected = focusKey;
        this.selectedScroll = this.scroll;
        this.scroll.scroll_to_item(activeIndex);
      }
    } else {
      // Collapsed or gone: reveal it again when it comes back.
      this.selected = null;
      this.selectedScroll = null;
    }

    return v_flex().id("root").size_full().min_h(0).bg(t.chrome).text_size(13)
      .on_size_change(measure)
      .child(v_flex().id("vertical-tabs").flex_1().min_h(0).px(narrow ? 0 : 8).pt(6).pb(10)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .children(rows.length ? rows.map((r) => r.el) : [
          h_flex().id("vertical-tabs-empty").h(30).px(8).items_center().text_size(12).text_color(t.dim).child("No spaces yet"),
        ]));
  }
}
