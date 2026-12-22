import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  exec,
  readTextFile,
  watchFolder,
  pickFolder,
  shared,
  setShared,
  theme,
  settings,
} from "herdr";
import {
  LOG_FORMAT,
  LOG_PAGE_SIZE,
  parseGitLog,
  formatRelativeTime,
  formatCommitTime,
  filterCommits,
  isLikelyCommitHash,
  buildGitLogArgs,
  parseCommitFiles,
} from "./git-log.js";
import {
  LINKED_REPOS_SHARED_KEY,
  repoKey,
  repoDisplayName,
  formatRepoLabel,
  sanitizeLinkedReposMap,
  getLinkedRepos,
  linkRepo,
  unlinkRepo,
  toggleBidirectional,
  spaceEffectiveFolder,
  buildSpaceCandidates,
  loadLinkedReposMap,
  saveLinkedReposMap,
} from "./linked-repos.js";

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const TAB_STORAGE_KEY = "git-panel.tab";
const LEGACY_TAB_STORAGE_KEY = "vertical-changes.tab";
const MAX_LINKED_REPOS = 12;
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;

function loadSavedTab() {
  try {
    const saved = localStorage.getItem(TAB_STORAGE_KEY) ?? localStorage.getItem(LEGACY_TAB_STORAGE_KEY);
    return saved === "log" ? "log" : "changes";
  } catch {
    return "changes";
  }
}

function saveTab(tab) {
  try {
    localStorage.setItem(TAB_STORAGE_KEY, tab);
  } catch {}
}

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

const isWide = (cp) =>
  (cp >= 0x1100 && cp <= 0x115f) ||
  (cp >= 0x2e80 && cp <= 0x303e) ||
  (cp >= 0x3041 && cp <= 0x33ff) ||
  (cp >= 0x3400 && cp <= 0x4dbf) ||
  (cp >= 0x4e00 && cp <= 0xa4cf) ||
  (cp >= 0xac00 && cp <= 0xd7a3) ||
  (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0xfe10 && cp <= 0xfe6f) ||
  (cp >= 0xff00 && cp <= 0xff60) ||
  (cp >= 0xffe0 && cp <= 0xffe6) ||
  (cp >= 0x1f300 && cp <= 0x1faff) ||
  (cp >= 0x20000 && cp <= 0x3fffd);

function visualCols(text) {
  let cols = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    cols += isWide(cp) ? 2 : 1;
    i += cp > 0xffff ? 2 : 1;
  }
  return cols;
}

const cmpPos = (a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col);

function charClass(cp) {
  if (cp === 0x20 || cp === 0x09) return 0;
  if ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f || cp === 0x24) return 1;
  if (cp >= 0x4e00 && cp <= 0x9fff) return 2;
  if (cp > 0x7f && !isWide(cp)) return 1;
  return 3;
}

function wordBounds(text, col) {
  if (!text.length) return { start: 0, end: 0 };
  const pts = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i), step = cp > 0xffff ? 2 : 1;
    pts.push({ i, end: i + step, cls: charClass(cp) });
    i += step;
  }
  let idx = pts.length - 1;
  for (let k = 0; k < pts.length; k++) {
    if (col < pts[k].end) { idx = k; break; }
  }
  const cls = pts[idx].cls;
  let lo = idx, hi = idx;
  while (lo > 0 && pts[lo - 1].cls === cls) lo--;
  while (hi + 1 < pts.length && pts[hi + 1].cls === cls) hi++;
  return { start: pts[lo].i, end: pts[hi].end };
}

function normSel(sel, rowCount) {
  if (!sel || !rowCount) return null;
  const clamp = (p) => ({ row: Math.max(0, Math.min(rowCount - 1, p.row)), col: Math.max(0, p.col) });
  const a = clamp(sel.anchor), b = clamp(sel.focus);
  const c = cmpPos(a, b);
  if (c === 0) return null;
  return c < 0 ? { start: a, end: b } : { start: b, end: a };
}

function rowSelRange(norm, rowIdx, textLen) {
  if (!norm || rowIdx < norm.start.row || rowIdx > norm.end.row) return null;
  const s0 = rowIdx === norm.start.row ? Math.min(norm.start.col, textLen) : 0;
  const s1 = rowIdx === norm.end.row ? Math.min(norm.end.col, textLen) : textLen;
  return s0 < s1 ? [s0, s1] : null;
}

// Numbers every diff line once, old and new, the way a side-by-side gutter
// shows them: a deletion has only the old number, an addition only the new.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line, raw: line }; }
    const kind = line[0];
    if (kind === "-") { const raw = untab(line.slice(1)); return { kind, oldNumber: old++, text: raw || " ", raw }; }
    if (kind === "+") { const raw = untab(line.slice(1)); return { kind, newNumber: next++, text: raw || " ", raw }; }
    if (kind === " ") { const raw = untab(line.slice(1)); return { kind, oldNumber: old++, newNumber: next++, text: raw || " ", raw }; }
    return { kind: "", text: line, raw: line };
  });
}
// A file's horizontal extent: two number columns, the +/− mark and the code.
const diffWidth = (rows) => Math.max(360, ...rows.map((row) => (visualCols(row.text) + 1) * 7 + 130));

// A change's one-letter mark, colored the way the file list shows it.
const statusColor = (f, t) => f.status === "A" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : t.blocked;
const splitPath = (path) => {
  const parts = path.split("/"), name = parts.pop();
  return [parts.length ? parts.join("/") + "/" : "", name];
};

// Every part of a card sets its own size, so the list can place the cards at
// known offsets instead of leaving the scrolling to a native scroll area —
// which is what lets the header at the top stay pinned while a diff scrolls
// under it.
const HEAD_H = 30, REPO_HEAD_H = 30, ROW_H = 20, STRIP_H = 16, NOTE_H = 34, CARD_GAP = 10, LIST_PAD = 6;
// Code text starts past pl(6) + old(34) + gap(6) + new(34) + gap(6) + mark(8) + gap(6).
const GUTTER_X = 100, HUNK_X = 12;

// Diff tints follow the usual editor palette: saturated blocks on a dark
// theme, the pale counterparts on a light one. The theme's ansi red and green
// are too muted to read as added/removed once composited over the background.
// `herdr.theme()` is a flat color map, so the background's luminance decides.
const onDark = (t) => {
  const n = parseInt(t.background.slice(1, 7), 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) < 128;
};
const diffTone = (t) => onDark(t)
  ? { add: "#173a25", del: "#451b1f", plus: "#7bd88f", minus: "#ff8a8a" }
  : { add: "#e6ffec", del: "#ffebe9", plus: "#1a7f37", minus: "#cf222e" };

function refBadgeColors(kind, t, dark) {
  if (kind === "head") return dark ? { bg: "#173a25", fg: "#7bd88f" } : { bg: "#dafbe1", fg: "#1a7f37" };
  if (kind === "tag") return dark ? { bg: "#3b2f13", fg: "#f2cc60" } : { bg: "#fff8c5", fg: "#9a6700" };
  if (kind === "branch") return dark ? { bg: "#182d4a", fg: "#79c0ff" } : { bg: "#ddf4ff", fg: "#0969da" };
  return { bg: t.raised, fg: t.dim };
}

function createRepoState(root, on) {
  const rKey = repoKey(root, on);
  return {
    key: rKey,
    root,
    on: on ?? null,
    name: repoDisplayName(root),
    label: formatRepoLabel(root, on),
    branch: null,
    files: [],
    diffs: new Map(),
    expanded: new Set(),
    signature: null,
    limited: false,
    loading: false,
    loadedOnce: false,
    busy: false,
    pushing: false,
    pendingRefresh: false,
    loadId: 0,
    refreshGen: 0,
    hasHead: false,
    headHash: null,
    ahead: 0,
    hasUpstream: false,
    canPush: false,
    error: null,
    watcher: null,
    watchedRoot: null,
  };
}

function shortenPath(path) {
  if (!path) return "";
  const parts = path.split("/").filter(Boolean);
  if (parts.length <= 3) return path;
  return `…/${parts.slice(-2).join("/")}`;
}

export default class GitPanel extends View {
  init(_props, cx) {
    this.tab = loadSavedTab();
    this.context = null;
    this.primaryGen = 0;
    this.primaryLoading = false;
    this.primaryRoot = null;
    this.primaryOn = null;
    this.primaryKey = null;
    this.primaryError = null;

    // Multi-repo state
    const existingShared = shared(LINKED_REPOS_SHARED_KEY);
    if (existingShared && typeof existingShared === "object") {
      this.linkedMap = sanitizeLinkedReposMap(existingShared);
    } else {
      this.linkedMap = loadLinkedReposMap();
      setShared(LINKED_REPOS_SHARED_KEY, this.linkedMap);
    }
    this.lastSharedJson = JSON.stringify(this.linkedMap);
    this.repoStates = new Map(); // repoKey -> RepoState
    this.selectedScopeByPrimary = new Map(); // primaryKey -> "all" | repoKey
    this.lastSingleRepoByPrimary = new Map(); // primaryKey -> repoKey
    this.allCollapsedRepos = new Set(); // repoKey collapsed in All mode (for dirty repos)
    this.allExpandedCleanRepos = new Set(); // repoKey manually expanded in All mode (for clean repos)

    // Link manager popover state
    this.linkPopoverOpen = false;
    this.linkBidirectional = true;
    this.linkBusy = false;
    this.linkOpId = 0;
    this.linkError = null;
    this.spaceRoots = new Map(); // space.id -> { folder, on, root }
    this.spaceRootsPending = new Set();

    // Shared UI / interaction state
    this.message = "";
    this.note = null;
    this.noteOk = false;
    this.noteId = 0;
    this.handle = cx.focus_handle();
    this.diffHandle = cx.focus_handle();
    this.query = "";
    this.scrollY = 0;
    this.viewH = 0;
    this.dragging = false;
    this.dragFrom = 0;
    this.dragScroll = 0;
    this.pinnedKey = null;
    this.pinnedTop = 0;
    this.sel = null;
    this.selecting = false;
    this.charW = 6.6;
    this.wideW = 11;

    // Git Log state (always scoped to a single repo)
    this.logScope = "current";
    this.logCommits = [];
    this.logSkip = 0;
    this.logHasMore = false;
    this.logLoading = false;
    this.logLoadingMore = false;
    this.logError = null;
    this.logQuery = "";
    this.logRepoSearch = "";
    this.logLoadId = 0;
    this.logLoadedRepoKey = null;
    this.logAttemptedRepoKey = null;
    this.logStale = false;
    this.copiedHash = null;
    this.copiedUntil = 0;

    // Commit detail drill-down state
    this.selectedCommit = null;
    this.commitRepoKey = null;
    this.commitFiles = [];
    this.commitDiffs = new Map();
    this.commitDiffPending = new Set();
    this.commitExpanded = new Set();
    this.commitLimited = false;
    this.commitLoading = false;
    this.commitError = null;
    this.commitLoadId = 0;
    this.commitQuery = "";
    this.commitScrollY = 0;
    this.commitViewH = 0;
    this.commitPinnedKey = null;
    this.commitPinnedTop = 0;

    try {
      cx.bind_keys([
        { keystroke: "cmd-c", action: "changes_copy", context: "VerticalChangesDiff" },
        { keystroke: "ctrl-c", action: "changes_copy", context: "VerticalChangesDiff" },
        { keystroke: "cmd-a", action: "changes_select_all", context: "VerticalChangesDiff" },
        { keystroke: "ctrl-a", action: "changes_select_all", context: "VerticalChangesDiff" },
      ]);
    } catch {}

    this.search = InputState.new({ placeholder: "Filter files" });
    this.search.on("change", (_e, cx) => {
      this.query = this.search.value();
      this.scrollY = 0;
      cx.notify();
    });
    this.search.on("focus", (_e, cx) => { this.focusedInput = "search"; cx.notify(); });
    this.search.on("blur", (_e, cx) => { if (this.focusedInput === "search") this.focusedInput = null; cx.notify(); });

    this.logSearch = InputState.new({ placeholder: "Filter commits (Enter: repo)" });
    this.logSearch.on("change", (_e, cx) => {
      this.logQuery = this.logSearch.value();
      if (!this.logQuery.trim() && this.logRepoSearch) {
        this.logRepoSearch = "";
        this.refreshLog(cx, { reset: true });
      }
      cx.notify();
    });
    this.logSearch.on("submit", (_e, cx) => this.runRepoLogSearch(cx));
    this.logSearch.on("focus", (_e, cx) => { this.focusedInput = "logSearch"; cx.notify(); });
    this.logSearch.on("blur", (_e, cx) => { if (this.focusedInput === "logSearch") this.focusedInput = null; cx.notify(); });

    this.commitSearch = InputState.new({ placeholder: "Filter commit files" });
    this.commitSearch.on("change", (_e, cx) => {
      this.commitQuery = this.commitSearch.value();
      this.commitScrollY = 0;
      cx.notify();
    });
    this.commitSearch.on("focus", (_e, cx) => { this.focusedInput = "commitSearch"; cx.notify(); });
    this.commitSearch.on("blur", (_e, cx) => { if (this.focusedInput === "commitSearch") this.focusedInput = null; cx.notify(); });

    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.focusedInput = "commit"; cx.notify(); });
    this.input.on("blur", (_e, cx) => { if (this.focusedInput === "commit") this.focusedInput = null; cx.notify(); });

    this.refresh(cx);
    cx.timer.every(10000, (cx) => this.refresh(cx));
  }

  close() {
    for (const state of this.repoStates.values()) {
      this.stopWatch(state);
    }
    this.repoStates.clear();
  }

  stopWatch(state) {
    if (!state) return;
    state.watchedRoot = null;
    if (state.watcher) {
      try { state.watcher.cancel(); } catch {}
      state.watcher = null;
    }
  }

  syncSharedLinkedMap() {
    const cur = shared(LINKED_REPOS_SHARED_KEY);
    if (!cur || typeof cur !== "object") return false;
    const clean = sanitizeLinkedReposMap(cur);
    const json = JSON.stringify(clean);
    if (json !== this.lastSharedJson) {
      this.lastSharedJson = json;
      this.linkedMap = clean;
      return true;
    }
    return false;
  }

  persistLinkedMap(nextMap) {
    const clean = saveLinkedReposMap(nextMap);
    this.linkedMap = clean;
    this.lastSharedJson = JSON.stringify(clean);
    setShared(LINKED_REPOS_SHARED_KEY, clean);
  }

  primaryRef() {
    if (!this.primaryRoot) return null;
    return { path: this.primaryRoot, on: this.primaryOn };
  }

  linkedRepos() {
    const primary = this.primaryRef();
    if (!primary) return [];
    return getLinkedRepos(this.linkedMap, primary);
  }

  allRepoRefs() {
    const primary = this.primaryRef();
    if (!primary || !this.primaryKey) return [];
    const primaryEntry = {
      path: primary.path,
      on: primary.on,
      key: this.primaryKey,
      name: repoDisplayName(primary.path),
      label: formatRepoLabel(primary.path, primary.on),
      isPrimary: true,
    };
    const linked = this.linkedRepos().map((r) => ({ ...r, isPrimary: false }));
    return [primaryEntry, ...linked];
  }

  activeScope() {
    if (!this.primaryKey) return null;
    const refs = this.allRepoRefs();
    if (refs.length <= 1) return this.primaryKey;
    const saved = this.selectedScopeByPrimary.get(this.primaryKey);
    if (saved === "all") return "all";
    if (saved && refs.some((r) => r.key === saved)) return saved;
    return this.primaryKey;
  }

  isAllMode() {
    return this.tab === "changes" && this.activeScope() === "all" && this.allRepoRefs().length > 1;
  }

  activeSingleRepo() {
    if (!this.primaryKey) return null;
    const refs = this.allRepoRefs();
    if (!refs.length) return null;
    const scope = this.activeScope();
    let targetKey = scope && scope !== "all" ? scope : this.lastSingleRepoByPrimary.get(this.primaryKey);
    if (!targetKey || !refs.some((r) => r.key === targetKey)) {
      targetKey = this.primaryKey;
    }
    return this.repoStates.get(targetKey) ?? null;
  }

  setRepoScope(scope, cx, { switchToChanges = false } = {}) {
    if (!this.primaryKey) return;
    const prevScope = this.activeScope();
    const prevSingleKey = this.activeSingleRepo()?.key ?? null;
    this.selectedScopeByPrimary.set(this.primaryKey, scope);
    if (scope !== "all") {
      this.lastSingleRepoByPrimary.set(this.primaryKey, scope);
    }
    if ((scope === "all" || switchToChanges) && this.tab !== "changes") {
      this.tab = "changes";
      saveTab("changes");
    }
    if (scope !== prevScope) {
      this.sel = null;
      this.selecting = false;
      this.dragging = false;
      this.scrollY = 0;
      this.note = null;
      this.noteOk = false;
    }
    const nextSingle = this.activeSingleRepo();
    if (nextSingle && nextSingle.key !== prevSingleKey) {
      this.resetLogState();
      if (this.tab === "log") {
        this.refreshLog(cx, { reset: true, clearList: true });
      }
    }
    cx.notify();
  }

  // Syncs repoStates map with currently active repos (primary + linked) and cancels stale watchers.
  syncRepoStates(cx, { refreshAll = true } = {}) {
    const refs = this.allRepoRefs();
    const keep = new Set(refs.map((r) => r.key));
    for (const [k, state] of this.repoStates.entries()) {
      if (!keep.has(k)) {
        this.stopWatch(state);
        this.repoStates.delete(k);
      }
    }
    for (const ref of refs) {
      let state = this.repoStates.get(ref.key);
      if (!state) {
        state = createRepoState(ref.path, ref.on);
        this.repoStates.set(ref.key, state);
      }
      if (refreshAll) {
        this.refreshRepo(state, cx);
      }
    }
  }

  watchRepo(state, cx) {
    if (state.on || state.watchedRoot === state.root) return;
    this.stopWatch(state);
    state.watchedRoot = state.root;
    const repoStateKey = state.key;
    const root = state.root;
    cx.spawn(async (cx) => {
      try {
        while (this.repoStates.get(repoStateKey) === state && state.watchedRoot === root) {
          const handle = watchFolder(root);
          state.watcher = handle;
          const batch = await handle;
          if (state.watcher === handle) state.watcher = null;
          if (this.repoStates.get(repoStateKey) !== state || state.watchedRoot !== root) break;
          if (Array.isArray(batch) && batch.length === 0) break;
          this.refreshRepo(state, cx);
        }
      } catch {
        // Handled in finally
      } finally {
        if (state.watchedRoot === root) {
          state.watchedRoot = null;
          state.watcher = null;
        }
      }
    });
  }

  refresh(cx, { fromRender = false } = {}) {
    const { cwd, on } = location(), context = key();
    const sharedChanged = this.syncSharedLinkedMap();
    if (context !== this.context) {
      this.context = context;
      this.primaryGen++;
      this.primaryRoot = null;
      this.primaryOn = null;
      this.primaryKey = null;
      this.primaryError = null;
      this.primaryLoading = false;
      this.linkPopoverOpen = false;
      this.linkBusy = false;
      this.linkOpId++;
      this.linkError = null;
      this.message = "";
      this.input.set_value("");
      this.note = null;
      this.noteOk = false;
      this.query = "";
      this.search.set_value("");
      this.scrollY = 0;
      this.dragging = false;
      this.sel = null;
      this.selecting = false;
      this.resetLogState();
      for (const state of this.repoStates.values()) this.stopWatch(state);
      this.repoStates.clear();
    }
    if (!cwd) {
      this.primaryError = null;
      return;
    }
    if (!this.primaryRoot && !this.primaryLoading) {
      const gen = ++this.primaryGen;
      this.primaryLoading = true;
      cx.spawn(async (cx) => {
        try {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
          if (this.primaryGen !== gen || key() !== context) return;
          if (top.code !== 0) {
            this.primaryRoot = null;
            this.primaryOn = null;
            this.primaryKey = null;
            this.primaryError = "Not a git repository";
            this.resetLogState();
            return;
          }
          const root = top.stdout.trim();
          this.primaryRoot = root;
          this.primaryOn = on ?? null;
          this.primaryKey = repoKey(root, on ?? null);
          this.primaryError = null;
          this.syncRepoStates(cx, { refreshAll: true });
        } catch (e) {
          if (this.primaryGen === gen && key() === context) {
            this.primaryError = String(e);
          }
        } finally {
          if (this.primaryGen === gen) {
            this.primaryLoading = false;
            cx.notify();
          }
        }
      });
      return;
    }
    if (this.primaryRoot) {
      this.syncRepoStates(cx, { refreshAll: true });
      if (!fromRender && sharedChanged) cx.notify();
    }
  }

  refreshRepo(state, cx) {
    if (!state) return;
    if (state.loading) {
      state.pendingRefresh = true;
      return;
    }
    if (state.busy || state.pushing) return;
    const repoStateKey = state.key;
    const root = state.root;
    const on = state.on;
    const gen = ++state.refreshGen;
    state.loading = true;
    cx.spawn(async (cx) => {
      try {
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const status = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
        if (this.repoStates.get(repoStateKey) !== state || state.refreshGen !== gen) return;
        if (status.code !== 0) throw new Error((status.stderr || status.stdout || "git status failed").trim());
        const [head, sym] = await Promise.all([
          git(["rev-parse", "--verify", "HEAD"]),
          git(["symbolic-ref", "--short", "-q", "HEAD"]),
        ]);
        if (this.repoStates.get(repoStateKey) !== state || state.refreshGen !== gen) return;
        const nextHeadHash = head.code === 0 ? head.stdout.trim() : null;
        const headChanged = !state.loadedOnce || nextHeadHash !== state.headHash;
        const branch = sym.code === 0 && sym.stdout.trim()
          ? sym.stdout.trim()
          : nextHeadHash ? nextHeadHash.slice(0, 7) : null;
        let ahead = 0, hasUpstream = false, canPush = false;
        if (head.code === 0) {
          const rev = await git(["rev-list", "--count", "@{u}..HEAD"]);
          if (rev.code === 0) {
            hasUpstream = true;
            ahead = Number(rev.stdout.trim()) || 0;
            canPush = ahead > 0;
          } else {
            const remotesRes = await git(["remote"]);
            const onBranch = sym.code === 0 && Boolean(sym.stdout.trim());
            const remotes = remotesRes.code === 0 ? remotesRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
            const hasTargetRemote = remotes.includes("origin") || remotes.length === 1;
            canPush = onBranch && hasTargetRemote;
          }
        }
        const stats = {};
        const results = head.code === 0
          ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])]
          : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        if (this.repoStates.get(repoStateKey) !== state || state.refreshGen !== gen) return;
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        const entries = status.stdout.split("\0").filter(Boolean);
        for (const entry of entries.slice(0, 1000)) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, ...stat });
        }
        if (this.repoStates.get(repoStateKey) !== state || state.refreshGen !== gen) return;
        state.branch = branch;
        state.hasHead = head.code === 0;
        state.headHash = nextHeadHash;
        state.ahead = ahead;
        state.hasUpstream = hasUpstream;
        state.canPush = canPush;
        state.files = files;
        state.limited = entries.length > 1000;
        state.error = null;
        state.loadedOnce = true;
        if (!files.length && !this.isAllMode() && this.activeSingleRepo() === state) {
          this.scrollY = 0;
        }
        this.watchRepo(state, cx);
        const signature = files.map((f) => `${f.path}\0${f.status}\0${f.add}\0${f.del}`).join("\n");
        const reload = signature !== state.signature;
        state.signature = signature;
        if (reload) {
          const generation = ++state.loadId;
          cx.spawn(async (cx) => this.loadRepoDiffs(state, files, generation, cx));
        }
        const activeSingle = this.activeSingleRepo();
        if (activeSingle === state && (headChanged || (this.logAttemptedRepoKey !== state.key && !this.logLoading))) {
          if (this.tab === "log" && !this.logRepoSearch) {
            this.refreshLog(cx, { reset: true });
          } else {
            this.logStale = true;
          }
        }
      } catch (e) {
        if (this.repoStates.get(repoStateKey) === state && state.refreshGen === gen) {
          state.error = String(e.message || e);
          state.loadedOnce = true;
        }
      } finally {
        if (this.repoStates.get(repoStateKey) === state && state.refreshGen === gen) {
          state.loading = false;
          const retry = state.pendingRefresh;
          state.pendingRefresh = false;
          cx.notify();
          if (retry) this.refreshRepo(state, cx);
        }
      }
    });
  }

  async loadRepoDiffs(state, files, generation, cx) {
    const repoStateKey = state.key;
    for (const file of files) {
      if (this.repoStates.get(repoStateKey) !== state || state.loadId !== generation) return;
      try {
        const rows = diffRows(await this.fetchLines(state, file));
        if (this.repoStates.get(repoStateKey) !== state || state.loadId !== generation) return;
        state.diffs.set(file.path, { rows, width: diffWidth(rows) });
      } catch {
        state.diffs.set(file.path, { rows: [], width: 360, error: "Cannot preview this diff (too large or unreadable)" });
      }
      cx.notify();
    }
    const paths = new Set(files.map((file) => file.path));
    for (const path of state.diffs.keys()) {
      if (!paths.has(path)) {
        state.diffs.delete(path);
        if (this.sel?.kind === "changes" && this.sel?.repoKey === state.key && this.sel?.filePath === path) {
          this.sel = null;
          this.selecting = false;
        }
      }
    }
  }

  async fetchLines(state, file) {
    const root = state.root, on = state.on;
    let lines;
    if (file.fresh || (!state.hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${file.path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(state.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", file.path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    return lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line);
  }

  // Link management actions
  openLinkPopover(cx) {
    this.linkPopoverOpen = true;
    this.linkError = null;
    this.handle.focus();
    this.resolveSpaceCandidates(cx);
    cx.notify();
  }

  closeLinkPopover(cx) {
    this.linkPopoverOpen = false;
    this.linkError = null;
    cx.notify();
  }

  resolveSpaceCandidates(cx) {
    const list = spaces();
    const allPanes = panes();
    const tasks = [];
    for (const s of list) {
      if (!s?.id) continue;
      const folder = spaceEffectiveFolder(s, allPanes);
      if (!folder) continue;
      const on = s.machine ?? null;
      const cached = this.spaceRoots.get(s.id);
      if (cached && cached.folder === folder && cached.on === on) continue;
      if (this.spaceRootsPending.has(s.id)) continue;
      const spaceId = s.id;
      this.spaceRootsPending.add(spaceId);
      tasks.push({ spaceId, folder, on });
    }
    if (!tasks.length) return;
    cx.spawn(async (cx) => {
      await Promise.all(tasks.map(async ({ spaceId, folder, on }) => {
        try {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
          const root = top.code === 0 && top.stdout.trim() ? top.stdout.trim() : null;
          this.spaceRoots.set(spaceId, { folder, on, root });
        } catch {
          this.spaceRoots.set(spaceId, { folder, on, root: null });
        } finally {
          this.spaceRootsPending.delete(spaceId);
        }
      }));
      if (this.linkPopoverOpen) cx.notify();
    });
  }

  addLinkedFolder(rawPath, on, cx) {
    const primary = this.primaryRef();
    if (!primary || !rawPath || this.linkBusy) return;
    this.syncSharedLinkedMap();
    if (getLinkedRepos(this.linkedMap, primary).length >= MAX_LINKED_REPOS) {
      this.linkError = `Up to ${MAX_LINKED_REPOS} linked repositories supported`;
      cx.notify();
      return;
    }
    const startGen = this.primaryGen;
    const startContext = this.context;
    const startPrimaryKey = this.primaryKey;
    const bidirectional = this.linkBidirectional;
    const opId = ++this.linkOpId;
    this.linkBusy = true;
    this.linkError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: rawPath, on: on ?? null });
        if (this.primaryGen !== startGen || key() !== startContext || this.linkOpId !== opId) return;
        if (top.code !== 0 || !top.stdout.trim()) {
          this.linkError = `${repoDisplayName(rawPath)} is not a git repository`;
          return;
        }
        const targetRoot = top.stdout.trim();
        const targetRef = { path: targetRoot, on: on ?? null };
        if (repoKey(targetRef.path, targetRef.on) === startPrimaryKey) {
          this.linkError = "Cannot link the current repository to itself";
          return;
        }
        this.syncSharedLinkedMap();
        if (getLinkedRepos(this.linkedMap, primary).length >= MAX_LINKED_REPOS) {
          this.linkError = `Up to ${MAX_LINKED_REPOS} linked repositories supported`;
          return;
        }
        const next = linkRepo(this.linkedMap, primary, targetRef, { bidirectional });
        this.persistLinkedMap(next);
        this.syncRepoStates(cx, { refreshAll: true });
      } catch (e) {
        if (this.primaryGen === startGen && key() === startContext && this.linkOpId === opId) {
          this.linkError = `Failed to link: ${e.message || e}`;
        }
      } finally {
        if (this.linkOpId === opId) {
          this.linkBusy = false;
          cx.notify();
        }
      }
    });
  }

  pickAndLinkFolder(cx) {
    if (!this.primaryRoot || this.linkBusy) return;
    const startGen = this.primaryGen;
    const startContext = this.context;
    cx.spawn(async (cx) => {
      try {
        const chosen = await pickFolder({ prompt: "Link Repository" });
        if (!chosen || this.primaryGen !== startGen || key() !== startContext) return;
        this.addLinkedFolder(chosen, null, cx);
      } catch (e) {
        if (this.primaryGen === startGen && key() === startContext) {
          this.linkError = `Folder picker failed: ${e.message || e}`;
          cx.notify();
        }
      }
    });
  }

  toggleLinkedDirection(target, cx) {
    const primary = this.primaryRef();
    if (!primary) return;
    this.syncSharedLinkedMap();
    const next = toggleBidirectional(this.linkedMap, primary, target);
    this.persistLinkedMap(next);
    this.linkError = null;
    cx.notify();
  }

  removeLinkedRepo(target, cx) {
    const primary = this.primaryRef();
    if (!primary) return;
    this.syncSharedLinkedMap();
    const removedKey = repoKey(target.path, target.on);
    const prevScope = this.activeScope();
    const prevSingleKey = this.activeSingleRepo()?.key ?? null;
    const next = unlinkRepo(this.linkedMap, primary, target, { removeReverse: true });
    this.persistLinkedMap(next);
    this.linkError = null;
    this.allCollapsedRepos.delete(removedKey);
    this.allExpandedCleanRepos.delete(removedKey);
    if (this.sel?.kind === "changes" && this.sel?.repoKey === removedKey) {
      this.sel = null;
      this.selecting = false;
    }
    if (this.selectedScopeByPrimary.get(this.primaryKey) === removedKey) {
      this.selectedScopeByPrimary.set(this.primaryKey, this.primaryKey);
    }
    if (this.lastSingleRepoByPrimary.get(this.primaryKey) === removedKey) {
      this.lastSingleRepoByPrimary.set(this.primaryKey, this.primaryKey);
    }
    const viewingRemoved = prevScope === removedKey || prevSingleKey === removedKey;
    this.syncRepoStates(cx, { refreshAll: false });
    if (viewingRemoved) {
      this.selectedScopeByPrimary.set(this.primaryKey, this.primaryKey);
      this.lastSingleRepoByPrimary.set(this.primaryKey, this.primaryKey);
      this.sel = null;
      this.selecting = false;
      this.dragging = false;
      this.scrollY = 0;
      this.note = null;
      this.noteOk = false;
      this.resetLogState();
      if (this.tab === "log") {
        this.refreshLog(cx, { reset: true, clearList: true });
      }
    }
    cx.notify();
  }

  activeDiffState() {
    if (this.tab === "log" && this.selectedCommit) {
      return {
        kind: "commit",
        isExpanded: (entry) => this.commitExpanded.has(entry.file.path),
        setExpanded: (entry, open) => {
          if (open) this.commitExpanded.add(entry.file.path);
          else this.commitExpanded.delete(entry.file.path);
        },
        getDiff: (entry) => this.commitDiffs.get(entry.file.path),
        getDiffBySel: (sel) => (sel?.filePath ? this.commitDiffs.get(sel.filePath) ?? null : null),
        isExpandedBySel: (sel) => Boolean(sel?.filePath && this.commitExpanded.has(sel.filePath)),
        getScroll: () => this.commitScrollY,
        setScroll: (v) => { this.commitScrollY = v; },
        getViewH: () => this.commitViewH,
        setViewH: (v) => { this.commitViewH = v; },
        getPinnedKey: () => this.commitPinnedKey,
        setPinnedKey: (v) => { this.commitPinnedKey = v; },
        getPinnedTop: () => this.commitPinnedTop,
        setPinnedTop: (v) => { this.commitPinnedTop = v; },
        idPrefix: `cmt-${this.selectedCommit.shortHash}`,
      };
    }
    return {
      kind: "changes",
      isExpanded: (entry) => entry.repo.expanded.has(entry.file.path),
      setExpanded: (entry, open) => {
        if (open) entry.repo.expanded.add(entry.file.path);
        else entry.repo.expanded.delete(entry.file.path);
      },
      getDiff: (entry) => entry.repo.diffs.get(entry.file.path),
      getDiffBySel: (sel) => {
        if (!sel?.repoKey || !sel?.filePath) return null;
        return this.repoStates.get(sel.repoKey)?.diffs.get(sel.filePath) ?? null;
      },
      isExpandedBySel: (sel) => {
        if (!sel?.repoKey || !sel?.filePath) return false;
        if (this.isAllMode() && this.allCollapsedRepos.has(sel.repoKey)) return false;
        return this.repoStates.get(sel.repoKey)?.expanded.has(sel.filePath) ?? false;
      },
      getScroll: () => this.scrollY,
      setScroll: (v) => { this.scrollY = v; },
      getViewH: () => this.viewH,
      setViewH: (v) => { this.viewH = v; },
      getPinnedKey: () => this.pinnedKey,
      setPinnedKey: (v) => { this.pinnedKey = v; },
      getPinnedTop: () => this.pinnedTop,
      setPinnedTop: (v) => { this.pinnedTop = v; },
      idPrefix: "chg",
    };
  }

  setTab(tab, cx) {
    if (this.tab === tab) return;
    this.tab = tab;
    saveTab(tab);
    this.sel = null;
    this.selecting = false;
    this.dragging = false;
    if (tab === "log") {
      const repo = this.activeSingleRepo();
      if (repo && (this.logAttemptedRepoKey !== repo.key || this.logStale)) {
        this.refreshLog(cx, { reset: true });
      }
    }
    cx.notify();
  }

  resetLogState() {
    this.logLoadId++;
    this.logCommits = [];
    this.logSkip = 0;
    this.logHasMore = false;
    this.logLoading = false;
    this.logLoadingMore = false;
    this.logError = null;
    this.logQuery = "";
    this.logRepoSearch = "";
    this.logSearch.set_value("");
    this.logLoadedRepoKey = null;
    this.logAttemptedRepoKey = null;
    this.logStale = false;
    this.closeCommit();
  }

  closeCommit() {
    this.commitLoadId++;
    this.selectedCommit = null;
    this.commitRepoKey = null;
    this.commitFiles = [];
    this.commitDiffs = new Map();
    this.commitDiffPending.clear();
    this.commitExpanded.clear();
    this.commitLimited = false;
    this.commitLoading = false;
    this.commitError = null;
    this.commitQuery = "";
    this.commitSearch.set_value("");
    this.commitScrollY = 0;
    this.commitPinnedKey = null;
    this.commitPinnedTop = 0;
    if (this.sel?.kind === "commit") {
      this.sel = null;
      this.selecting = false;
    }
    this.dragging = false;
  }

  refreshLog(cx, { reset = true, clearList = false } = {}) {
    const repo = this.activeSingleRepo();
    if (!repo) return;
    if (!reset && (this.logLoading || this.logLoadingMore || !this.logHasMore)) return;
    const root = repo.root, on = repo.on, targetKey = repo.key, context = this.context;
    const skip = reset ? 0 : this.logSkip;
    const scope = this.logScope;
    const search = this.logRepoSearch;
    const generation = ++this.logLoadId;
    this.logAttemptedRepoKey = targetKey;
    if (reset) {
      if (clearList) {
        this.logCommits = [];
        this.logSkip = 0;
        this.logHasMore = false;
      }
      this.logLoading = true;
      this.logLoadingMore = false;
      this.logError = null;
    } else {
      this.logLoadingMore = true;
      this.logError = null;
    }
    this.logStale = false;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const args = buildGitLogArgs({ scope, limit: LOG_PAGE_SIZE, skip, search });
        const r = await git(args);
        if (this.logLoadId !== generation || key() !== context) return;
        if (r.code !== 0) {
          if (!repo.hasHead) {
            this.logCommits = [];
            this.logSkip = 0;
            this.logHasMore = false;
            this.logError = null;
            this.logLoadedRepoKey = targetKey;
            return;
          }
          throw new Error((r.stderr || r.stdout || "git log failed").trim());
        }
        let parsed = parseGitLog(r.stdout);
        const hasMore = parsed.length > LOG_PAGE_SIZE;
        if (hasMore) parsed = parsed.slice(0, LOG_PAGE_SIZE);
        const pageCount = parsed.length;

        if (reset && search && isLikelyCommitHash(search)) {
          const exact = await git(["log", "-1", "--decorate=full", `--format=${LOG_FORMAT}`, `${search}^{commit}`, "--"]);
          if (this.logLoadId !== generation || key() !== context) return;
          if (exact.code === 0) {
            const direct = parseGitLog(exact.stdout);
            if (direct.length && !parsed.some((c) => c.hash === direct[0].hash)) {
              parsed = [direct[0], ...parsed];
            }
          }
        }

        if (reset) {
          this.logCommits = parsed;
          this.logSkip = pageCount;
        } else {
          const seen = new Set(this.logCommits.map((c) => c.hash));
          this.logCommits = [...this.logCommits, ...parsed.filter((c) => !seen.has(c.hash))];
          this.logSkip += pageCount;
        }
        this.logHasMore = hasMore;
        this.logError = null;
        this.logLoadedRepoKey = targetKey;
      } catch (e) {
        if (this.logLoadId === generation && key() === context) {
          this.logError = String(e);
        }
      } finally {
        if (this.logLoadId === generation) {
          this.logLoading = false;
          this.logLoadingMore = false;
          cx.notify();
        }
      }
    });
  }

  runRepoLogSearch(cx) {
    const q = this.logQuery.trim();
    this.logRepoSearch = q;
    this.refreshLog(cx, { reset: true, clearList: true });
  }

  toggleLogScope(cx) {
    this.logScope = this.logScope === "current" ? "all" : "current";
    this.refreshLog(cx, { reset: true, clearList: true });
  }

  copyCommitHash(hash, cx) {
    cx.write_to_clipboard(hash);
    this.copiedHash = hash;
    this.copiedUntil = Date.now() + 1500;
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(1550);
      if (this.copiedHash === hash && Date.now() >= this.copiedUntil) {
        this.copiedHash = null;
        cx.notify();
      }
    });
  }

  openCommit(commit, cx) {
    const repo = this.activeSingleRepo();
    if (!repo) return;
    const root = repo.root, on = repo.on, context = this.context;
    const generation = ++this.commitLoadId;
    this.selectedCommit = commit;
    this.commitRepoKey = repo.key;
    this.commitFiles = [];
    this.commitDiffs = new Map();
    this.commitDiffPending.clear();
    this.commitExpanded.clear();
    this.commitLimited = false;
    this.commitLoading = true;
    this.commitError = null;
    this.commitQuery = "";
    this.commitSearch.set_value("");
    this.commitScrollY = 0;
    this.commitPinnedKey = null;
    this.commitPinnedTop = 0;
    this.sel = null;
    this.selecting = false;
    this.dragging = false;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const [nsRes, numRes] = await Promise.all([
          git(["show", "-m", "--first-parent", "--format=", "--name-status", "-z", "--no-renames", commit.hash]),
          git(["show", "-m", "--first-parent", "--format=", "--numstat", "-z", "--no-renames", commit.hash]),
        ]);
        if (this.commitLoadId !== generation || key() !== context) return;
        if (nsRes.code !== 0) throw new Error((nsRes.stderr || "Failed to load commit files").trim());
        const allFiles = parseCommitFiles(nsRes.stdout, numRes.code === 0 ? numRes.stdout : "");
        this.commitLimited = allFiles.length > 1000;
        this.commitFiles = allFiles.slice(0, 1000);
        this.commitLoading = false;
        cx.notify();
      } catch (e) {
        if (this.commitLoadId === generation && key() === context) {
          this.commitError = String(e);
          this.commitLoading = false;
          cx.notify();
        }
      }
    });
  }

  ensureCommitFileDiff(file, cx) {
    const repo = this.commitRepoKey ? this.repoStates.get(this.commitRepoKey) : null;
    if (!this.selectedCommit || !repo) return;
    if (this.commitDiffs.has(file.path) || this.commitDiffPending.has(file.path)) return;
    const hash = this.selectedCommit.hash, root = repo.root, on = repo.on, context = this.context, generation = this.commitLoadId;
    this.commitDiffPending.add(file.path);
    cx.spawn(async (cx) => {
      try {
        const r = await exec(
          "git",
          [...READ, "show", "-m", "--first-parent", "--format=", "--no-ext-diff", "--no-textconv", "--no-color", hash, "--", file.path],
          { cwd: root, on },
        );
        if (this.commitLoadId !== generation || key() !== context) return;
        if (r.code !== 0) throw new Error(r.stderr);
        const all = r.stdout.replace(/\n$/, "").split("\n");
        const first = all.findIndex((l) => l.startsWith("@@"));
        const rawLines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
        const trimmed = rawLines.slice(0, 1500).map((line) => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line);
        const rows = diffRows(trimmed);
        this.commitDiffs.set(file.path, { rows, width: diffWidth(rows) });
      } catch {
        if (this.commitLoadId === generation && key() === context) {
          this.commitDiffs.set(file.path, { rows: [], width: 360, error: "Cannot preview this diff (too large or unreadable)" });
        }
      } finally {
        if (this.commitLoadId === generation) {
          this.commitDiffPending.delete(file.path);
          cx.notify();
        }
      }
    });
  }

  ensureAllCommitDiffs(cx) {
    const repo = this.commitRepoKey ? this.repoStates.get(this.commitRepoKey) : null;
    if (!this.selectedCommit || !repo) return;
    const missing = this.commitFiles.filter((f) => !this.commitDiffs.has(f.path) && !this.commitDiffPending.has(f.path));
    if (!missing.length) return;
    const hash = this.selectedCommit.hash, root = repo.root, on = repo.on, context = this.context, generation = this.commitLoadId;
    for (const f of missing) this.commitDiffPending.add(f.path);
    cx.spawn(async (cx) => {
      for (const file of missing) {
        if (this.commitLoadId !== generation || key() !== context) return;
        try {
          const r = await exec(
            "git",
            [...READ, "show", "-m", "--first-parent", "--format=", "--no-ext-diff", "--no-textconv", "--no-color", hash, "--", file.path],
            { cwd: root, on },
          );
          if (this.commitLoadId !== generation || key() !== context) return;
          if (r.code !== 0) throw new Error(r.stderr);
          const all = r.stdout.replace(/\n$/, "").split("\n");
          const first = all.findIndex((l) => l.startsWith("@@"));
          const rawLines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
          const trimmed = rawLines.slice(0, 1500).map((line) => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line);
          const rows = diffRows(trimmed);
          this.commitDiffs.set(file.path, { rows, width: diffWidth(rows) });
        } catch {
          if (this.commitLoadId === generation && key() === context) {
            this.commitDiffs.set(file.path, { rows: [], width: 360, error: "Cannot preview this diff (too large or unreadable)" });
          }
        } finally {
          if (this.commitLoadId === generation) {
            this.commitDiffPending.delete(file.path);
          }
        }
        cx.notify();
      }
    });
  }

  commit(cx) {
    if (this.isAllMode()) return;
    const repo = this.activeSingleRepo();
    if (!this.message.trim() || !repo || repo.busy || repo.pushing || repo.loading || this.context !== key()) return;
    const root = repo.root, on = repo.on, repoStateKey = repo.key, context = this.context, message = this.message.trim();
    repo.busy = true; this.note = null; this.noteOk = false; this.noteId++;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (key() === context && this.activeSingleRepo()?.key === repoStateKey) {
          this.message = "";
          this.input.set_value("");
          this.logStale = true;
        }
      } catch (e) {
        if (key() === context && this.activeSingleRepo()?.key === repoStateKey) {
          this.note = `Commit failed: ${e.message || e}`;
          this.noteOk = false;
        }
      } finally {
        repo.busy = false;
        if (this.repoStates.get(repoStateKey) === repo) this.refreshRepo(repo, cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  push(cx) {
    if (this.isAllMode()) return;
    const repo = this.activeSingleRepo();
    if (!repo || !repo.hasHead || !repo.canPush || repo.busy || repo.pushing || repo.loading || this.context !== key()) return;
    const root = repo.root, on = repo.on, repoStateKey = repo.key, context = this.context;
    repo.pushing = true; this.note = null; this.noteOk = false; const noteId = ++this.noteId;
    cx.spawn(async (cx) => {
      try {
        const up = await exec("git", [...READ, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { cwd: root, on });
        let args = ["push"];
        if (up.code !== 0) {
          const remotesRes = await exec("git", [...READ, "remote"], { cwd: root, on });
          const remotes = remotesRes.code === 0 ? remotesRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
          const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : null;
          if (remote) args = ["push", "-u", remote, "HEAD"];
        }
        const r = await exec("git", args, { cwd: root, on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "git push failed").trim());
        if (key() === context && this.activeSingleRepo()?.key === repoStateKey) {
          this.logStale = true;
          this.note = `Pushed ${repo.name} to remote`;
          this.noteOk = true;
          cx.spawn(async (cx) => {
            await cx.sleep(2500);
            if (this.noteId === noteId && this.noteOk) {
              this.note = null;
              this.noteOk = false;
              cx.notify();
            }
          });
        }
      } catch (e) {
        if (key() === context && this.activeSingleRepo()?.key === repoStateKey) {
          this.note = `Push failed: ${e.message || e}`;
          this.noteOk = false;
        }
      } finally {
        repo.pushing = false;
        if (this.repoStates.get(repoStateKey) === repo) this.refreshRepo(repo, cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  colFromX(text, relX) {
    if (relX <= 0) return 0;
    let acc = 0;
    for (let i = 0; i < text.length; ) {
      const cp = text.codePointAt(i), step = cp > 0xffff ? 2 : 1;
      const w = isWide(cp) ? this.wideW : this.charW;
      if (relX < acc + w * 0.5) return i;
      acc += w;
      i += step;
    }
    return text.length;
  }

  posFromLocal(rows, lx, ly) {
    const row = Math.max(0, Math.min(rows.length - 1, Math.floor(ly / ROW_H)));
    const item = rows[row];
    const textX = item.kind === "@" ? HUNK_X : GUTTER_X;
    return { row, col: this.colFromX(item.text, lx - textX) };
  }

  startSelect(ds, entry, rows, top, pinnedBottom, e, cx) {
    if (this.dragging || !e.local_position || !rows.length) return;
    const itemKey = entry.itemKey;
    const repoKeyVal = entry.repo?.key ?? null;
    const filePath = entry.file.path;
    const zoom = settings().zoom ?? 1;
    const lx = e.local_position.x / zoom, ly = e.local_position.y / zoom;
    if (pinnedBottom > 0 && top + HEAD_H + ly < pinnedBottom) return;
    const pos = this.posFromLocal(rows, lx, ly);
    this.diffHandle.focus();
    this.selecting = true;
    if (e.click_count >= 3) {
      this.sel = {
        kind: ds.kind,
        itemKey,
        repoKey: repoKeyVal,
        filePath,
        mode: "line",
        originRow: pos.row,
        anchor: { row: pos.row, col: 0 },
        focus: { row: pos.row, col: rows[pos.row].text.length },
      };
    } else if (e.click_count === 2) {
      const w = wordBounds(rows[pos.row].text, pos.col);
      this.sel = {
        kind: ds.kind,
        itemKey,
        repoKey: repoKeyVal,
        filePath,
        mode: "word",
        origin: { row: pos.row, start: w.start, end: w.end },
        anchor: { row: pos.row, col: w.start },
        focus: { row: pos.row, col: w.end },
      };
    } else if (e.modifiers?.shift && this.sel?.kind === ds.kind && this.sel?.itemKey === itemKey) {
      this.sel = { kind: ds.kind, itemKey, repoKey: repoKeyVal, filePath, mode: "char", anchor: this.sel.anchor, focus: pos };
    } else {
      this.sel = { kind: ds.kind, itemKey, repoKey: repoKeyVal, filePath, mode: "char", anchor: pos, focus: pos };
    }
    cx.stop_propagation();
    cx.notify();
  }

  moveSelect(ds, itemKey, rows, top, pinnedBottom, maxScroll, e, cx) {
    if (!this.selecting || this.sel?.kind !== ds.kind || this.sel?.itemKey !== itemKey || !e.local_position || !rows.length) return;
    if (e.pressed_button !== "left") { this.selecting = false; cx.notify(); return; }
    const zoom = settings().zoom ?? 1;
    const lx = e.local_position.x / zoom, ly = e.local_position.y / zoom;
    const listY = top + HEAD_H + ly;
    const viewH = ds.getViewH();
    const curScroll = ds.getScroll();
    let scrolled = false;
    if (viewH > 0) {
      if (listY < pinnedBottom && curScroll > 0) {
        const next = Math.max(0, curScroll - Math.min(24, (pinnedBottom - listY) * 0.35 + 4));
        if (next !== curScroll) { ds.setScroll(next); scrolled = true; }
      } else if (listY > viewH && curScroll < maxScroll) {
        const next = Math.min(maxScroll, curScroll + Math.min(24, (listY - viewH) * 0.35 + 4));
        if (next !== curScroll) { ds.setScroll(next); scrolled = true; }
      }
    }
    const pos = this.posFromLocal(rows, lx, ly);
    const prev = this.sel;
    let anchor = prev.anchor, focus = pos;
    if (prev.mode === "word" && prev.origin) {
      const w = wordBounds(rows[pos.row].text, pos.col);
      if (cmpPos(pos, { row: prev.origin.row, col: prev.origin.start }) < 0) {
        anchor = { row: prev.origin.row, col: prev.origin.end };
        focus = { row: pos.row, col: w.start };
      } else {
        anchor = { row: prev.origin.row, col: prev.origin.start };
        focus = { row: pos.row, col: w.end };
      }
    } else if (prev.mode === "line" && prev.originRow !== undefined) {
      if (pos.row < prev.originRow) {
        anchor = { row: prev.originRow, col: rows[prev.originRow].text.length };
        focus = { row: pos.row, col: 0 };
      } else {
        anchor = { row: prev.originRow, col: 0 };
        focus = { row: pos.row, col: rows[pos.row].text.length };
      }
    }
    if (scrolled || anchor.row !== prev.anchor.row || anchor.col !== prev.anchor.col || focus.row !== prev.focus.row || focus.col !== prev.focus.col) {
      this.sel = { ...prev, anchor, focus };
      cx.notify();
    }
  }

  selectedText() {
    if (!this.sel) return "";
    const ds = this.activeDiffState();
    if (this.sel.kind !== ds.kind || !ds.isExpandedBySel(this.sel)) return "";
    const state = ds.getDiffBySel(this.sel);
    if (!state || !state.rows.length) return "";
    const norm = normSel(this.sel, state.rows.length);
    if (!norm) return "";
    const { start, end } = norm;
    if (start.row === end.row) return state.rows[start.row].raw.slice(start.col, end.col);
    const out = [];
    for (let i = start.row; i <= end.row; i++) {
      const raw = state.rows[i].raw;
      if (i === start.row) out.push(raw.slice(start.col));
      else if (i === end.row) out.push(raw.slice(0, end.col));
      else out.push(raw);
    }
    return out.join("\n");
  }

  copySelection(cx) {
    const text = this.selectedText();
    if (!text) return;
    cx.write_to_clipboard(text);
    cx.stop_propagation();
  }

  selectAll(cx) {
    const ds = this.activeDiffState();
    const curSel = this.sel?.kind === ds.kind ? this.sel : null;
    const state = curSel && ds.isExpandedBySel(curSel) ? ds.getDiffBySel(curSel) : null;
    if (!state || !state.rows.length) return;
    const last = state.rows.length - 1;
    this.sel = {
      kind: ds.kind,
      itemKey: curSel.itemKey,
      repoKey: curSel.repoKey,
      filePath: curSel.filePath,
      mode: "char",
      anchor: { row: 0, col: 0 },
      focus: { row: last, col: state.rows[last].text.length },
    };
    cx.stop_propagation();
    cx.notify();
  }

  codeText(text, range, selBg) {
    if (!range) return h_flex().flex_1().min_w(0).h_full().overflow_hidden().whitespace_nowrap().cursor_text().child(text);
    const [s0, s1] = range;
    return h_flex().flex_1().min_w(0).h_full().overflow_hidden().whitespace_nowrap().cursor_text()
      .when(s0 > 0, (e) => e.child(h_flex().flex_none().h_full().whitespace_nowrap().child(text.slice(0, s0))))
      .child(h_flex().flex_none().h_full().whitespace_nowrap().bg(selBg).child(text.slice(s0, s1)))
      .when(s1 < text.length, (e) => e.child(h_flex().flex_none().h_full().whitespace_nowrap().child(text.slice(s1))));
  }

  diffRow({ kind, oldNumber, newNumber, text }, rowIdx, sel, t, d) {
    const range = sel ? rowSelRange(sel, rowIdx, text.length) : null;
    const selBg = t.selection ?? (t.accent + "44");
    if (kind === "@") {
      return h_flex().w_full().px(HUNK_X).h(ROW_H).flex_none().overflow_hidden().bg(t.raised).text_color(t.dim)
        .child(this.codeText(text, range, selBg));
    }
    const tone = kind === "+" ? d.plus : kind === "-" ? d.minus : t.dim;
    return h_flex().w_full().h(ROW_H).flex_none().pl(6).gap(6).when(kind === "+", (e) => e.bg(d.add)).when(kind === "-", (e) => e.bg(d.del))
      .child(div().w(34).flex_none().text_right().text_color(kind === "+" ? t.dim : tone).child(oldNumber === undefined ? "" : String(oldNumber)))
      .child(div().w(34).flex_none().text_right().text_color(kind === "-" ? t.dim : tone).child(newNumber === undefined ? "" : String(newNumber)))
      .child(div().w(8).flex_none().text_color(tone).child(kind === "+" ? "+" : kind === "-" ? "-" : ""))
      .child(this.codeText(text, range, selBg));
  }

  entryHeight(ds, entry) {
    if (entry.kind === "repo-header") return REPO_HEAD_H;
    if (entry.kind === "repo-note") return NOTE_H;
    if (!ds.isExpanded(entry)) return HEAD_H;
    const state = ds.getDiff(entry);
    if (!state || state.error || !state.rows.length) return HEAD_H + NOTE_H;
    return HEAD_H + state.rows.length * ROW_H + STRIP_H;
  }

  toggleFile(ds, entry, cx) {
    if (!ds.isExpanded(entry)) {
      ds.setExpanded(entry, true);
      if (ds.kind === "commit") {
        this.ensureCommitFileDiff(entry.file, cx);
      }
      cx.notify();
      return;
    }
    if (ds.getPinnedKey() === entry.itemKey) ds.setScroll(ds.getPinnedTop());
    if (this.sel?.kind === ds.kind && this.sel?.itemKey === entry.itemKey) { this.sel = null; this.selecting = false; }
    ds.setExpanded(entry, false);
    cx.notify();
  }

  isRepoExpandedInAll(repo, matchedCount) {
    if (matchedCount > 0) return !this.allCollapsedRepos.has(repo.key);
    return this.allExpandedCleanRepos.has(repo.key);
  }

  toggleRepoInAll(repo, matchedCount, cx) {
    if (matchedCount > 0) {
      if (this.allCollapsedRepos.has(repo.key)) {
        this.allCollapsedRepos.delete(repo.key);
      } else {
        this.allCollapsedRepos.add(repo.key);
        if (this.sel?.kind === "changes" && this.sel?.repoKey === repo.key) {
          this.sel = null;
          this.selecting = false;
        }
      }
    } else {
      if (this.allExpandedCleanRepos.has(repo.key)) this.allExpandedCleanRepos.delete(repo.key);
      else this.allExpandedCleanRepos.add(repo.key);
    }
    cx.notify();
  }

  repoGroupHeader(entry, t, d, top) {
    const { repo, matchedCount, open, add, del, isPrimary } = entry;
    const hasChanges = repo.files.length > 0;
    return h_flex()
      .id(`all-repo-head-${repo.key}`)
      .absolute().left(LIST_PAD).right(12).top(top).h(REPO_HEAD_H)
      .px(8).gap(6).items_center().rounded(7).bg(t.chrome ?? t.raised).border_1().border_color(t.border)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggleRepoInAll(repo, matchedCount, cx))
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(div().font_semibold().text_size(12).text_color(hasChanges ? t.foreground : t.dim).truncate().child(repo.label))
      .when(isPrimary, (el) => el.child(div().flex_none().px(4).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child("Primary")))
      .when(Boolean(repo.branch), (el) => el.child(div().flex_none().max_w(100).truncate().text_size(10.5).text_color(t.dim).child(repo.branch)))
      .child(div().flex_1())
      .when(Boolean(repo.error), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.ansi1).child("Error")))
      .when(!repo.error && !hasChanges, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(repo.loading && !repo.loadedOnce ? "Loading…" : "Clean")))
      .when(!repo.error && hasChanges, (el) => el
        .child(div().flex_none().text_size(11).text_color(t.muted).child(`${matchedCount} files`))
        .when(add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(d.plus).child(`+${add}`)))
        .when(del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(d.minus).child(`−${del}`))))
      .child(div().id(`all-repo-open-${repo.key}`).flex_none().px(6).py(2).rounded(5).bg(t.raised).border_1().border_color(t.border)
        .text_size(10.5).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.selected).text_color(t.foreground))
        .tooltip(`Focus ${repo.name} to view Log, Commit & Push`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.setRepoScope(repo.key, cx, { switchToChanges: true });
        })
        .child("Open"));
  }

  repoGroupNote(entry, t, top) {
    return h_flex()
      .id(`all-repo-note-${entry.repo.key}`)
      .absolute().left(LIST_PAD + 10).right(12).top(top).h(NOTE_H)
      .px(10).items_center().rounded(6).bg(t.raised).text_size(11)
      .text_color(entry.isError ? t.ansi1 : t.dim)
      .child(entry.text);
  }

  fileHead(ds, entry, t, d, cx, pinned) {
    const file = entry.file;
    const open = ds.isExpanded(entry);
    const [dir, name] = splitPath(file.path);
    return h_flex().id(`${ds.idPrefix}-${pinned ? "pinned-head" : "file-head"}-${entry.itemKey}`).h(HEAD_H).flex_none().px(8).gap(6).items_center().bg(t.raised).cursor_pointer()
      .when(pinned, (el) => el.rounded_b(8))
      .when(!pinned, (el) => el.rounded_t(8))
      .when(!pinned && !open, (el) => el.rounded_b(8))
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggleFile(ds, entry, cx))
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(div().flex_none().text_size(11).text_color(statusColor(file, t)).child(file.status))
      .when(pinned && entry.repoLabel, (el) => el.child(div().flex_none().px(4).py(1).rounded(4).bg(t.background).text_size(10).text_color(t.dim).child(entry.repoLabel)))
      .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(dir)).child(div().min_w(0).truncate().text_color(t.foreground).child(name)))
      .when(file.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(d.plus).child(`+${file.add}`)))
      .when(file.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(d.minus).child(`−${file.del}`)));
  }

  fileSection(ds, entry, t, d, cx, top, height, pinnedBottom, maxScroll) {
    const leftPad = entry.indented ? LIST_PAD + 8 : LIST_PAD;
    return v_flex().id(`${ds.idPrefix}-card-${entry.itemKey}`).absolute().left(leftPad).right(12).top(top).h(height).rounded(8).overflow_hidden()
      .child(this.fileHead(ds, entry, t, d, cx, false))
      .when(ds.isExpanded(entry), (el) => el.child(this.fileDiff(ds, entry, t, d, top, pinnedBottom, maxScroll)))
      .child(div().absolute().inset_0().rounded(8).border_1().border_color(t.border));
  }

  fileDiff(ds, entry, t, d, top, pinnedBottom, maxScroll) {
    const state = ds.getDiff(entry);
    const note = (text, color) => div().h(NOTE_H).px(12).flex().items_center().truncate().text_size(11).text_color(color).rounded_b(8).child(text);
    if (!state) return note("Loading diff…", t.dim);
    if (state.error) return note(state.error, t.ansi1);
    if (!state.rows.length) return note("No text diff", t.dim);
    const last = state.rows[state.rows.length - 1];
    const tone = last.kind === "+" ? d.add : last.kind === "-" ? d.del : last.kind === "@" ? t.raised : t.background;
    const viewH = ds.getViewH();
    const rowsH = state.rows.length * ROW_H, first = top + HEAD_H;
    const from = Math.max(0, Math.floor(-first / ROW_H) - 1);
    const to = Math.min(state.rows.length, Math.ceil((viewH - first) / ROW_H) + 1);
    const sel = this.sel?.kind === ds.kind && this.sel?.itemKey === entry.itemKey ? normSel(this.sel, state.rows.length) : null;
    const rows = [];
    for (let i = from; i < to; i++) {
      rows.push(div().absolute().left(0).right(0).top(i * ROW_H).child(this.diffRow(state.rows[i], i, sel, t, d)));
    }
    return v_flex().w_full()
      .child(div().id(`${ds.idPrefix}-diff-x-${entry.itemKey}`).relative().w_full().h(rowsH).overflow_x_scrollbar()
        .child(div().id(`${ds.idPrefix}-diff-body-${entry.itemKey}`).relative().w_full().min_w(state.width).h(rowsH).font_family(settings().font_family ?? "JetBrains Mono").text_size(11)
          .on_mouse_down("left", (e, cx) => this.startSelect(ds, entry, state.rows, top, pinnedBottom, e, cx))
          .when(this.selecting && this.sel?.kind === ds.kind && this.sel?.itemKey === entry.itemKey, (el) =>
            el.on_window_mouse_move((e, cx) => this.moveSelect(ds, entry.itemKey, state.rows, top, pinnedBottom, maxScroll, e, cx)))
          .children(rows)))
      .child(div().w_full().h(STRIP_H).flex_none().rounded_b(8).bg(tone));
  }

  listLayout(ds, entries) {
    const tops = [], heights = entries.map((entry) => this.entryHeight(ds, entry));
    let y = LIST_PAD;
    for (const height of heights) { tops.push(y); y += height + CARD_GAP; }
    const contentH = entries.length ? y - CARD_GAP + LIST_PAD : 0;
    const viewH = ds.getViewH();
    const max = Math.max(0, contentH - viewH);
    const scrollY = Math.max(0, Math.min(ds.getScroll(), max));
    ds.setScroll(scrollY);
    let last = -1;
    for (let i = 0; i < entries.length && tops[i] - scrollY < 0; i++) last = i;
    const pinned = last >= 0 && entries[last].kind === "file" && ds.isExpanded(entries[last]) ? last : -1;
    const push = pinned >= 0 && pinned + 1 < entries.length
      ? Math.min(0, tops[pinned + 1] - scrollY - CARD_GAP - HEAD_H)
      : 0;
    ds.setPinnedKey(pinned >= 0 ? entries[pinned].itemKey : null);
    ds.setPinnedTop(pinned >= 0 ? tops[pinned] : 0);
    return { tops, heights, max, contentH, pinned, push, scrollY, viewH };
  }

  thumbMetrics(layout) {
    const track = Math.max(1, layout.viewH - 2 * LIST_PAD);
    const height = Math.max(24, track * (layout.contentH ? layout.viewH / layout.contentH : 0));
    return { height, travel: Math.max(0, track - height) };
  }

  scrollThumb(ds, t, layout) {
    const { height, travel } = this.thumbMetrics(layout);
    return div().id(`${ds.idPrefix}-thumb`).absolute().right(2).top(LIST_PAD + (layout.scrollY / layout.max) * travel).w(8).h(height).rounded(4).bg(t.dim + "66").cursor_grab()
      .when(this.dragging, (el) => el.cursor_grabbing())
      .hover((s) => s.bg(t.dim + "aa"))
      .on_mouse_down("left", (e, cx) => {
        this.dragging = true; this.dragFrom = e.position.y; this.dragScroll = ds.getScroll();
        cx.stop_propagation();
        cx.notify();
      });
  }

  dragScroll(ds, e, layout, cx) {
    const { travel } = this.thumbMetrics(layout);
    if (!this.dragging || travel <= 0) return;
    const dy = (e.position.y - this.dragFrom) / (settings().zoom ?? 1);
    ds.setScroll(Math.max(0, Math.min(this.dragScroll + dy * (layout.max / travel), layout.max)));
    cx.notify();
  }

  entryList(ds, entries, t, d, cx) {
    const layout = this.listLayout(ds, entries);
    const pinned = layout.pinned >= 0 ? entries[layout.pinned] : null;
    const pinnedBottom = pinned ? Math.max(0, layout.push + HEAD_H) : 0;
    const cards = entries.map((entry, i) => {
      const top = layout.tops[i] - layout.scrollY, height = layout.heights[i];
      if (layout.viewH > 0 && (top >= layout.viewH || top + height <= 0)) return null;
      if (entry.kind === "repo-header") return this.repoGroupHeader(entry, t, d, top);
      if (entry.kind === "repo-note") return this.repoGroupNote(entry, t, top);
      return this.fileSection(ds, entry, t, d, cx, top, height, pinnedBottom, layout.max);
    }).filter(Boolean);
    const pinnedLeft = pinned?.indented ? LIST_PAD + 8 : LIST_PAD;
    return div().id(`${ds.idPrefix}-files`).absolute().inset_0().overflow_hidden()
      .track_focus(this.diffHandle)
      .key_context("VerticalChangesDiff")
      .on_action("changes_copy", (_e, cx) => this.copySelection(cx))
      .on_action("changes_select_all", (_e, cx) => this.selectAll(cx))
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.linkPopoverOpen) {
            this.closeLinkPopover(cx);
            cx.stop_propagation();
          } else if (this.sel) {
            this.sel = null; this.selecting = false;
            cx.stop_propagation(); cx.notify();
          }
        } else if (e.keystroke === "cmd-c" || e.keystroke === "ctrl-c") {
          this.copySelection(cx);
        } else if (e.keystroke === "cmd-a" || e.keystroke === "ctrl-a") {
          this.selectAll(cx);
        }
      })
      .on_scroll_wheel((e, cx) => {
        const next = Math.max(0, Math.min(ds.getScroll() - e.delta.y, layout.max));
        if (next !== ds.getScroll()) { ds.setScroll(next); cx.notify(); }
      })
      .on_mouse_down("left", (_e, cx) => {
        if (this.sel) { this.sel = null; this.selecting = false; cx.notify(); }
      })
      .on_mouse_move((e, cx) => this.dragScroll(ds, e, layout, cx))
      .on_hover((_hovered, cx) => { if (this.dragging) { this.dragging = false; cx.notify(); } })
      .on_mouse_up("left", (_e, cx) => { if (this.dragging || this.selecting) { this.dragging = false; this.selecting = false; cx.notify(); } })
      .on_window_mouse_up("left", (_e, cx) => { if (this.dragging || this.selecting) { this.dragging = false; this.selecting = false; cx.notify(); } })
      .on_size_change((size, cx) => {
        const h = size.height / (settings().zoom ?? 1);
        if (Math.abs(h - ds.getViewH()) > 0.5) { ds.setViewH(h); cx.notify(); }
      })
      .child(div().absolute().inset_0().children(cards))
      .when(Boolean(pinned), (inner) => inner.child(this.fileHead(ds, pinned, t, d, cx, true)
        .absolute().left(pinnedLeft).right(12).top(layout.push)))
      .when(layout.max > 0 && layout.viewH > 0, (inner) => inner.child(this.scrollThumb(ds, t, layout)));
  }

  renderSegmentControl(t) {
    const seg = (id, label) => {
      const active = this.tab === id;
      return h_flex().id(`git-seg-${id}`).h(22).px(10).items_center().justify_center().rounded(5).text_size(11.5).cursor_pointer()
        .bg(active ? t.selected : t.raised)
        .text_color(active ? t.foreground : t.dim)
        .when(active, (el) => el.font_medium())
        .hover((s) => active ? s : s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.setTab(id, cx))
        .child(label);
    };
    return h_flex().p(2).gap(2).rounded(7).bg(t.raised).border_1().border_color(t.border)
      .child(seg("changes", "Changes"))
      .child(seg("log", "Log"));
  }

  renderRepoSwitcher(t) {
    const refs = this.allRepoRefs();
    if (refs.length <= 1) return null;
    const scope = this.activeScope();
    const isLog = this.tab === "log";
    const activeSingleKey = this.activeSingleRepo()?.key ?? this.primaryKey;
    const totalCount = refs.reduce((n, r) => n + (this.repoStates.get(r.key)?.files.length ?? 0), 0);

    const tab = (id, label, count, active, muted, tooltip, onClick) => h_flex()
      .id(id).relative().h(30).px(8).gap(5).flex_none().items_center().cursor_pointer().text_size(12)
      .text_color(active ? t.foreground : muted ? t.dim : t.muted)
      .when(active, (el) => el.font_medium())
      .hover((s) => active ? s : s.text_color(t.foreground))
      .tooltip(tooltip)
      .on_click(onClick)
      .child(div().whitespace_nowrap().child(label))
      .when(count > 0, (el) => el.child(
        h_flex().h(15).px(4).items_center().justify_center().rounded(4)
          .when(active, (b) => b.bg(t.raised).text_color(t.foreground))
          .when(!active, (b) => b.text_color(t.dim))
          .text_size(10.5)
          .child(String(count)),
      ))
      .when(active, (el) => el.child(div().absolute().left(6).right(6).bottom(0).h(2).rounded(1).bg(t.accent)));

    const tabs = [
      tab(
        "repo-pill-all",
        "All",
        totalCount,
        !isLog && scope === "all",
        totalCount === 0,
        "View uncommitted changes across all linked repositories",
        (_e, cx) => this.setRepoScope("all", cx, { switchToChanges: true }),
      ),
      ...refs.map((ref) => {
        const st = this.repoStates.get(ref.key);
        const count = st?.files.length ?? 0;
        const active = isLog ? activeSingleKey === ref.key : scope === ref.key;
        const tip = `${ref.label}${ref.isPrimary ? " (Primary)" : ""}\n${ref.path}`;
        return tab(
          `repo-pill-${ref.key}`,
          ref.name,
          count,
          active,
          count === 0 && !ref.isPrimary,
          tip,
          (_e, cx) => this.setRepoScope(ref.key, cx),
        );
      }),
    ];

    return h_flex().w_full().h(30).flex_none().px(6).items_center().border_b(1).border_color(t.border)
      .child(div().id("repo-pills-scroll").flex_1().min_w(0).h(30).overflow_x_scrollbar()
        .child(h_flex().h(30).gap(2).items_center().children(tabs)));
  }

  renderLinkPopover(t) {
    if (!this.linkPopoverOpen || !this.primaryRoot) return null;
    const primary = this.primaryRef();
    const linked = this.linkedRepos();
    const allSpaces = spaces();
    const allPanes = panes();
    const resolvedMap = new Map();
    for (const s of allSpaces) {
      const folder = spaceEffectiveFolder(s, allPanes);
      const cached = this.spaceRoots.get(s.id);
      if (cached && cached.folder === folder && cached.on === (s.machine ?? null) && cached.root) {
        resolvedMap.set(s.id, cached.root);
      }
    }
    const candidates = buildSpaceCandidates(allSpaces, primary, linked, resolvedMap, allPanes);

    return div().id("link-popover-backdrop").absolute().inset_0().bg("#00000044")
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.closeLinkPopover(cx))
      .child(v_flex().absolute().top(44).bottom(12).left(12).right(12)
        .child(v_flex().id("link-popover-card").w_full().max_h(420).min_h(0)
          .rounded(10).bg(t.popover ?? t.background).border_1().border_color(t.border).overflow_hidden()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => cx.stop_propagation())
          // Popover header
          .child(h_flex().h(36).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
            .child(svg("mods/git-panel/link.svg").size(13).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(`Link to ${repoDisplayName(this.primaryRoot)}`))
            .child(h_flex().id("link-popover-close").size(22).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
              .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.closeLinkPopover(cx))
              .child(svg("mods/git-panel/x.svg").size(13).flex_none())))
          // Bidirectional toggle row
          .child(h_flex().id("link-bidir-toggle").flex_none().px(12).py(8).gap(8).items_center().border_b(1).border_color(t.border).cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              this.linkBidirectional = !this.linkBidirectional;
              cx.notify();
            })
            .child(h_flex().size(15).flex_none().items_center().justify_center().rounded(4).border_1()
              .border_color(this.linkBidirectional ? t.accent : t.border)
              .bg(this.linkBidirectional ? t.accent : t.background)
              .when(this.linkBidirectional, (el) => el.child(svg("mods/git-panel/check.svg").size(11).text_color(t.accent_foreground ?? t.solid_foreground))))
            .child(v_flex().flex_1().min_w(0).gap(1)
              .child(div().text_size(11.5).text_color(t.foreground).child("Bidirectional by default (↔)"))
              .child(div().text_size(10.5).text_color(t.dim).child("Also show this repo when viewing the linked target"))))
          // Error banner
          .when(Boolean(this.linkError), (el) => el.child(
            div().flex_none().px(12).py(6).bg(t.raised).border_b(1).border_color(t.border).text_size(11).text_color(t.ansi1).child(this.linkError),
          ))
          // Scrollable body
          .child(div().id("link-popover-body").flex_1().min_h(0).overflow_y_scrollbar()
            .child(v_flex().w_full().p(10).gap(8)
              // Linked section
              .when(linked.length > 0, (el) => el.child(
                v_flex().w_full().gap(5)
                  .child(h_flex().px(4).gap(6).items_center()
                    .child(div().size(6).rounded_full().bg(t.ansi2))
                    .child(div().text_size(10.5).font_semibold().text_color(t.muted).child("LINKED"))
                    .child(div().px(5).py(1).rounded(4).bg(t.ansi2 + "22").text_size(10).font_semibold().text_color(t.ansi2).child(String(linked.length))))
                  .children(linked.map((item) => h_flex().id(`linked-row-${item.key}`).w_full().min_w(0).px(8).py(7).gap(8).items_center().rounded(7)
                    .bg(t.selected).border_1().border_color(t.ansi2 + "55")
                    .child(h_flex().size(18).flex_none().items_center().justify_center().rounded(5).bg(t.ansi2 + "22")
                      .child(svg("mods/git-panel/check.svg").size(11).text_color(t.ansi2)))
                    .child(v_flex().flex_1().min_w(0).gap(1)
                      .child(div().text_size(12).font_semibold().text_color(t.foreground).truncate().child(item.label))
                      .child(div().text_size(10.5).text_color(t.muted).truncate().child(shortenPath(item.path))))
                    .child(h_flex().id(`linked-dir-${item.key}`).h(22).px(6).flex_none().items_center().rounded(5).border_1().border_color(t.border).bg(t.background)
                      .text_size(11).text_color(item.bidirectional ? t.accent : t.muted).cursor_pointer()
                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .tooltip(item.bidirectional ? "Bidirectional (click to switch to one-way)" : "One-way (click to switch to bidirectional)")
                      .on_click((_e, cx) => this.toggleLinkedDirection(item, cx))
                      .child(item.bidirectional ? "↔" : "→"))
                    .child(h_flex().id(`linked-rm-${item.key}`).size(22).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
                      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.ansi1))
                      .tooltip(item.bidirectional ? "Unlink both sides" : "Unlink")
                      .on_click((_e, cx) => this.removeLinkedRepo(item, cx))
                      .child(svg("mods/git-panel/x.svg").size(12).flex_none())))),
              ))
              // Spaces candidates section
              .child(v_flex().w_full().gap(4)
                .when(linked.length > 0, (el) => el.pt(8).border_t(1).border_color(t.border))
                .child(div().px(4).text_size(10.5).font_semibold().text_color(t.dim).child("ADD FROM SPACES"))
                .when(candidates.length === 0, (el) => el.child(
                  div().px(6).py(6).text_size(11).text_color(t.dim).child("No other spaces available to link"),
                ))
                .children(candidates.map((cand) => h_flex().id(`cand-space-${cand.key}`).w_full().min_w(0).px(8).py(6).gap(8).items_center().rounded(6)
                  .text_color(t.muted)
                  .when(!this.linkBusy, (r) => r.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.addLinkedFolder(cand.path, cand.on, cx)))
                  .child(svg("mods/git-panel/folder.svg").size(13).flex_none().text_color(t.dim))
                  .child(v_flex().flex_1().min_w(0).gap(1)
                    .child(h_flex().w_full().min_w(0).gap(6).items_center()
                      .child(div().text_size(12).truncate().child(cand.name))
                      .when(cand.spaceName && cand.spaceName !== cand.name, (el) => el.child(div().flex_none().max_w(120).truncate().text_size(10.5).text_color(t.dim).child(`(${cand.spaceName})`))))
                    .child(div().text_size(10.5).text_color(t.dim).truncate().child(cand.on ? `@${cand.on} · ${shortenPath(cand.path)}` : shortenPath(cand.path))))
                  .child(h_flex().size(22).flex_none().items_center().justify_center().rounded(5).border_1().border_color(t.border).bg(t.raised)
                    .child(svg("mods/git-panel/plus.svg").size(11).flex_none().text_color(t.muted))))))))
          // Footer: pick folder
          .child(h_flex().flex_none().p(8).border_t(1).border_color(t.border)
            .child(h_flex().id("link-pick-folder").w_full().h(28).px(10).gap(6).items_center().justify_center().rounded(6)
              .border_1().border_color(t.border).bg(t.raised).text_size(11.5).text_color(this.linkBusy ? t.dim : t.foreground)
              .when(!this.linkBusy, (b) => b.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pickAndLinkFolder(cx)))
              .child(svg("mods/git-panel/folder.svg").size(13).flex_none().text_color(t.muted))
              .child(this.linkBusy ? "Resolving repository…" : "Choose local folder…")))));
  }

  renderSummaryCluster(fileEntries, ds, kind, t, d, { allRepos = null } = {}) {
    const add = fileEntries.reduce((n, e) => n + e.file.add, 0);
    const del = fileEntries.reduce((n, e) => n + e.file.del, 0);
    const allOpen = fileEntries.length > 0 && fileEntries.every((e) =>
      (!allRepos || !this.allCollapsedRepos.has(e.repo.key)) && ds.isExpanded(e),
    );
    return h_flex().h(26).px(6).rounded(6).gap(6).flex_none().items_center()
      .when(fileEntries.length > 0, (el) => el.cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(allOpen ? "Collapse all" : "Expand all")
        .on_click((_e, cx) => {
          if (allOpen) {
            for (const e of fileEntries) ds.setExpanded(e, false);
            if (this.sel?.kind === kind) { this.sel = null; this.selecting = false; }
          } else {
            if (allRepos) {
              for (const e of fileEntries) this.allCollapsedRepos.delete(e.repo.key);
            }
            for (const e of fileEntries) ds.setExpanded(e, true);
            if (kind === "commit") this.ensureAllCommitDiffs(cx);
          }
          cx.notify();
        }))
      .child(div().text_size(11).text_color(t.muted).child(`${fileEntries.length} files`))
      .child(div().text_size(11).text_color(d.plus).child(`+${add}`))
      .child(div().text_size(11).text_color(d.minus).child(`−${del}`))
      .when(fileEntries.length > 0, (el) => el.child(svg(`mods/git-panel/${allOpen ? "collapse" : "expand"}.svg`).size(13).flex_none().text_color(t.dim)));
  }

  renderRefBadges(refs, t, dark, maxCount = 3) {
    if (!refs?.length) return [];
    return refs.slice(0, maxCount).map((r) => {
      const c = refBadgeColors(r.kind, t, dark);
      const label = r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label;
      return h_flex().flex_none().h(18).px(5).items_center().rounded(4).bg(c.bg).text_color(c.fg).text_size(10.5).whitespace_nowrap().child(label);
    });
  }

  renderHashCopyButton(commit, t, font, idPrefix) {
    const copied = this.copiedHash === commit.hash;
    return h_flex().id(`${idPrefix}-${commit.hash}`).flex_none().h(18).px(5).gap(4).items_center().rounded(4).bg(t.raised).cursor_pointer()
      .text_color(copied ? t.ansi2 : t.dim)
      .hover((s) => s.bg(t.hover).text_color(copied ? t.ansi2 : t.foreground))
      .tooltip(copied ? "Copied full hash" : `Copy ${commit.hash}`)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.copyCommitHash(commit.hash, cx);
      })
      .child(div().font_family(font).text_size(10.5).child(commit.shortHash))
      .child(svg(`mods/git-panel/${copied ? "check" : "copy"}.svg`).size(10).flex_none());
  }

  renderLogList(t, dark, font) {
    const repo = this.activeSingleRepo();
    if (!repo) {
      return h_flex().size_full().items_center().justify_center().p(16).text_color(t.dim)
        .child(this.primaryError || (this.primaryLoading ? "Loading…" : "No folder"));
    }
    if (this.logLoading && !this.logCommits.length) {
      return h_flex().size_full().items_center().justify_center().p(16).text_color(t.dim).child("Loading commits…");
    }
    if (this.logError && !this.logCommits.length) {
      return h_flex().size_full().items_center().justify_center().p(16).text_color(t.ansi1).child(this.logError);
    }
    const query = this.logQuery.trim();
    const shown = query && query !== this.logRepoSearch
      ? filterCommits(this.logCommits, query)
      : this.logCommits;

    if (!shown.length) {
      return v_flex().size_full().items_center().justify_center().p(16).gap(8).text_color(t.dim)
        .child(query ? "No matching commits" : "No commits yet")
        .when(Boolean(query && query !== this.logRepoSearch), (el) => el.child(
          div().id("log-search-repo-cta").px(10).py(4).rounded(6).border_1().border_color(t.border).bg(t.raised).text_size(11.5).text_color(t.foreground).cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.runRepoLogSearch(cx))
            .child(`Search repo for "${query}"`),
        ));
    }

    return div().id("git-log-list").size_full().overflow_y_scrollbar()
      .child(v_flex().w_full().min_w(0).p(4).gap(1)
        .when(Boolean(this.logError), (el) => el.child(
          div().w_full().px(8).py(5).mb(4).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.ansi1).child(this.logError),
        ))
        .when(Boolean(this.logRepoSearch), (el) => el.child(
          h_flex().w_full().px(8).py(5).mb(4).rounded(6).bg(t.raised).border_1().border_color(t.border).items_center().gap(6).text_size(11).text_color(t.muted)
            .child(div().flex_1().min_w(0).truncate().child(`Repo search: "${this.logRepoSearch}"`))
            .child(div().id("log-clear-repo-search").flex_none().px(6).py(1).rounded(4).text_color(t.foreground).cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                this.logRepoSearch = "";
                this.logQuery = "";
                this.logSearch.set_value("");
                this.refreshLog(cx, { reset: true });
              })
              .child("Clear")),
        ))
        .children(shown.map((commit) => h_flex().id(`log-row-${commit.hash}`).w_full().min_w(0).h(28).px(10).gap(8).items_center().rounded(5).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .tooltip(`${commit.shortHash}${commit.refs?.length ? ` (${commit.refs.map((r) => r.label).join(", ")})` : ""} · ${commit.subject || "(no message)"}`)
          .on_click((_e, cx) => this.openCommit(commit, cx))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(commit.subject || "(no message)"))
          .when(Boolean(commit.refs?.length), (el) => el.child(
            h_flex().flex_none().gap(4).items_center().children(this.renderRefBadges(commit.refs, t, dark, 2)),
          ))
          .child(div().flex_none().max_w(84).truncate().text_size(11.5).font_semibold().text_color(t.muted).child(commit.author || "Unknown"))
          .child(div().flex_none().text_size(11.5).text_color(t.dim).whitespace_nowrap().child(formatCommitTime(commit.timestamp)))))
        .when(this.logHasMore, (el) => el.child(
          h_flex().id("log-load-more").w_full().h(30).mt(4).items_center().justify_center().rounded(7)
            .border_1().border_color(t.border).bg(t.raised).text_size(11.5).text_color(this.logLoadingMore ? t.dim : t.foreground)
            .when(!this.logLoadingMore, (b) => b.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.refreshLog(cx, { reset: false })))
            .child(this.logLoadingMore ? "Loading…" : "Load more"),
        )));
  }

  renderCommitDetail(t, d, dark, font, cx) {
    const commit = this.selectedCommit;
    const ds = this.activeDiffState();
    const query = this.commitQuery.trim().toLowerCase();
    const shown = (query ? this.commitFiles.filter((f) => f.path.toLowerCase().includes(query)) : this.commitFiles)
      .map((file) => ({ kind: "file", itemKey: `cmt::${file.path}`, file }));

    return v_flex().size_full().min_h(0)
      .child(v_flex().w_full().flex_none().px(12).py(8).gap(5).border_b(1).border_color(t.border).bg(t.raised)
        .child(h_flex().w_full().gap(6).items_start()
          .child(h_flex().id("commit-back").size(20).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
            .text_color(t.dim)
            .tooltip("Back (Esc)")
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { this.closeCommit(); cx.notify(); })
            .child(svg("mods/git-panel/chevron-left.svg").size(14).flex_none()))
          .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().text_color(t.foreground).child(commit.subject || "(no message)"))
          .when(Boolean(commit.refs?.length), (el) => el.child(
            h_flex().flex_none().gap(4).items_center().children(this.renderRefBadges(commit.refs, t, dark, 2)),
          )))
        .when(Boolean(commit.body), (el) => el.child(
          div().id(`commit-body-${commit.hash}`).w_full().max_h(88).overflow_y_scrollbar().text_size(11.5).text_color(t.muted).child(commit.body),
        ))
        .child(h_flex().w_full().gap(6).items_center()
          .child(this.renderHashCopyButton(commit, t, font, "detail-copy"))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(commit.author || "Unknown"))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(formatRelativeTime(commit.timestamp)))))
      .when(this.commitLimited, (el) => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .child(div().flex_1().min_h(0).relative()
        .when(shown.length > 0, (el) => el.child(this.entryList(ds, shown, t, d, cx)))
        .when(!shown.length, (el) => el.child(h_flex().absolute().inset_0().items_center().justify_center().p(16).text_color(this.commitError ? t.ansi1 : t.dim).child(
          this.commitFiles.length ? "No matching files" : this.commitError || (this.commitLoading ? "Loading commit…" : "No changed files")))));
  }

  buildChangesEntries(query) {
    const q = query.trim().toLowerCase();
    if (this.isAllMode()) {
      const refs = this.allRepoRefs();
      const entries = [];
      const allFileEntries = [];
      const repos = [];
      let anyLimited = false;
      for (const ref of refs) {
        const repo = this.repoStates.get(ref.key);
        if (!repo) continue;
        repos.push(repo);
        if (repo.limited) anyLimited = true;
        const repoNameMatch = q && repo.label.toLowerCase().includes(q);
        const matched = q
          ? (repoNameMatch ? repo.files : repo.files.filter((f) => f.path.toLowerCase().includes(q)))
          : repo.files;
        if (q && !repoNameMatch && matched.length === 0) continue;
        const open = this.isRepoExpandedInAll(repo, matched.length);
        const add = matched.reduce((n, f) => n + f.add, 0);
        const del = matched.reduce((n, f) => n + f.del, 0);
        entries.push({
          kind: "repo-header",
          itemKey: `repo::${repo.key}`,
          repo,
          isPrimary: ref.isPrimary,
          matchedCount: matched.length,
          open,
          add,
          del,
        });
        for (const file of matched) {
          allFileEntries.push({
            kind: "file",
            itemKey: `${repo.key}::${file.path}`,
            repo,
            file,
            repoLabel: repo.name,
            indented: true,
          });
        }
        if (open) {
          if (repo.error) {
            entries.push({ kind: "repo-note", itemKey: `note::${repo.key}`, repo, text: repo.error, isError: true });
          } else if (matched.length === 0) {
            entries.push({ kind: "repo-note", itemKey: `note::${repo.key}`, repo, text: "No uncommitted changes", isError: false });
          } else {
            for (const file of matched) {
              entries.push({
                kind: "file",
                itemKey: `${repo.key}::${file.path}`,
                repo,
                file,
                repoLabel: repo.name,
                indented: true,
              });
            }
          }
        }
      }
      return { entries, summaryFileEntries: allFileEntries, allRepos: repos, limited: anyLimited, totalUnfiltered: repos.reduce((n, r) => n + r.files.length, 0) };
    }

    const repo = this.activeSingleRepo();
    if (!repo) return { entries: [], summaryFileEntries: [], allRepos: null, limited: false, totalUnfiltered: 0 };
    const matched = q ? repo.files.filter((f) => f.path.toLowerCase().includes(q)) : repo.files;
    const fileEntries = matched.map((file) => ({
      kind: "file",
      itemKey: `${repo.key}::${file.path}`,
      repo,
      file,
      repoLabel: null,
      indented: false,
    }));
    return { entries: fileEntries, summaryFileEntries: fileEntries, allRepos: null, limited: repo.limited, totalUnfiltered: repo.files.length };
  }

  render(cx) {
    if (key() !== this.context || this.syncSharedLinkedMap()) this.refresh(cx, { fromRender: true });
    const t = theme(), d = diffTone(t), dark = onDark(t);
    const font = settings().font_family ?? "JetBrains Mono";
    const isChanges = this.tab === "changes";
    const isCommitDetail = this.tab === "log" && Boolean(this.selectedCommit);
    const allMode = this.isAllMode();
    const activeRepo = this.activeSingleRepo();
    const linkedCount = this.linkedRepos().length;
    const enabled = Boolean(!allMode && this.message.trim() && activeRepo && !activeRepo.busy && !activeRepo.pushing && !activeRepo.loading);
    const pushEnabled = Boolean(!allMode && activeRepo && activeRepo.hasHead && activeRepo.canPush && !activeRepo.busy && !activeRepo.pushing && !activeRepo.loading);
    const changesDs = this.activeDiffState();
    const { entries, summaryFileEntries, allRepos, limited, totalUnfiltered } = isChanges
      ? this.buildChangesEntries(this.query)
      : { entries: [], summaryFileEntries: [], allRepos: null, limited: false, totalUnfiltered: 0 };
    const commitSummaryEntries = isCommitDetail
      ? this.commitFiles.map((file) => ({ kind: "file", itemKey: `cmt::${file.path}`, file }))
      : [];
    const repoSwitcher = this.renderRepoSwitcher(t);

    return v_flex().id("git-panel").relative().size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.linkPopoverOpen) {
            this.linkPopoverOpen = false;
            this.linkError = null;
            cx.stop_propagation();
            cx.notify();
          } else if (this.focusedInput) {
            this.focusedInput = null;
            this.handle.focus();
            cx.stop_propagation();
            cx.notify();
          } else if (this.tab === "log" && this.selectedCommit && !this.sel) {
            this.closeCommit();
            cx.stop_propagation();
            cx.notify();
          }
        }
      })
      // Measure narrow and CJK glyph widths in the active mono font so mouse
      // hit-testing matches where GPUI actually paints each character.
      .child(h_flex().absolute().top(-100).left(0).opacity(0)
        .child(div().id("git-panel-char-probe").flex_none().font_family(font).text_size(11).whitespace_nowrap()
          .on_size_change((size) => {
            const w = size.width / (settings().zoom ?? 1) / 64;
            if (w > 2 && w < 30 && Math.abs(w - this.charW) > 0.01) this.charW = w;
          })
          .child("M".repeat(64)))
        .child(div().id("git-panel-wide-probe").flex_none().font_family(font).text_size(11).whitespace_nowrap()
          .on_size_change((size) => {
            const w = size.width / (settings().zoom ?? 1) / 32;
            if (w > 4 && w < 40 && Math.abs(w - this.wideW) > 0.01) this.wideW = w;
          })
          .child("汉".repeat(32))))
      // Header Row 1: Title + Link button + Segment Control
      .child(h_flex().h(40).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Git"))
        .when(Boolean(this.primaryRoot), (el) => el.child(
          h_flex().id("git-link-repos-btn").h(22).px(5).gap(4).flex_none().items_center().rounded(5).cursor_pointer()
            .when(this.linkPopoverOpen, (b) => b.bg(t.selected))
            .text_color(this.linkPopoverOpen ? t.foreground : linkedCount > 0 ? t.muted : t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(linkedCount > 0 ? `${linkedCount} linked repo${linkedCount > 1 ? "s" : ""} (click to manage)` : "Link related repositories")
            .on_click((_e, cx) => {
              if (this.linkPopoverOpen) this.closeLinkPopover(cx);
              else this.openLinkPopover(cx);
            })
            .child(svg("mods/git-panel/link.svg").size(13).flex_none())
            .when(linkedCount > 0, (b) => b.child(div().text_size(11).child(String(linkedCount)))),
        ))
        .child(div().flex_1())
        .child(this.renderSegmentControl(t)))
      // Optional Repo Switcher Row (shown only when linked repos exist)
      .when(Boolean(repoSwitcher), (el) => el.child(repoSwitcher))
      // Header Row 2: Search + Context Actions
      .child(h_flex().h(36).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .when(isChanges, (row) => row
          .child(div().flex_1().min_w(0).h(24).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
            .child(Input.new(this.search).h_full().text_size(12).text_color(t.foreground)))
          .child(this.renderSummaryCluster(summaryFileEntries, changesDs, "changes", t, d, { allRepos })))
        .when(!isChanges && !isCommitDetail, (row) => row
          .child(div().flex_1().min_w(0).h(24).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
            .child(Input.new(this.logSearch).h_full().text_size(12).text_color(t.foreground)))
          .child(h_flex().id("log-scope-toggle").h(24).px(8).flex_none().items_center().rounded(6).border_1().border_color(t.border).cursor_pointer().text_size(11)
            .bg(this.logScope === "all" ? t.selected : t.raised)
            .text_color(this.logScope === "all" ? t.foreground : t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(this.logScope === "all" ? "Showing all branches (click for current branch)" : "Showing current branch (click for all branches)")
            .on_click((_e, cx) => this.toggleLogScope(cx))
            .child(this.logScope === "all" ? "All" : "Current")))
        .when(isCommitDetail, (row) => row
          .child(div().flex_1().min_w(0).h(24).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
            .child(Input.new(this.commitSearch).h_full().text_size(12).text_color(t.foreground)))
          .child(this.renderSummaryCluster(commitSummaryEntries, changesDs, "commit", t, d))))
      .when(isChanges && limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      // Body
      .child(div().flex_1().min_h(0).relative()
        .when(isChanges && entries.length > 0, (el) => el.child(this.entryList(changesDs, entries, t, d, cx)))
        .when(isChanges && !entries.length, (el) => el.child(h_flex().absolute().inset_0().items_center().justify_center().p(16).text_color(t.dim).child(
          totalUnfiltered > 0
            ? "No matching files"
            : this.primaryError || activeRepo?.error || (this.primaryLoading || activeRepo?.loading ? "Loading changes…" : this.primaryRoot ? "No uncommitted changes" : "No folder"))))
        .when(!isChanges && !isCommitDetail, (el) => el.child(this.renderLogList(t, dark, font)))
        .when(isCommitDetail, (el) => el.child(this.renderCommitDetail(t, d, dark, font, cx))))
      .when(isChanges && !allMode && Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(this.noteOk ? t.ansi2 : t.ansi1).child(this.note)))
      // Footer: All mode hint vs Single-repo Commit & Push bar
      .when(isChanges && allMode, (el) => el.child(
        h_flex().flex_none().h(42).px(12).gap(8).items_center().border_t(1).border_color(t.border).bg(t.raised)
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child("Select a single repository above to commit or push")),
      ))
      .when(isChanges && !allMode, (el) => el.child(h_flex().flex_none().p(10).gap(6).border_t(1).border_color(t.border)
        .child(div().id("commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1().border_color(this.focusedInput === "commit" ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(div().id("commit").flex_none().h(32).px(12).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(activeRepo?.busy ? "Committing…" : "Commit"))
        .child(div().id("push").flex_none().h(32).px(12).flex().items_center().rounded(8).border_1().border_color(pushEnabled ? t.accent : t.border).bg(t.raised).text_color(pushEnabled ? t.foreground : t.dim).text_size(12)
          .when(pushEnabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
          .tooltip(activeRepo && activeRepo.ahead > 0 ? `Push ${activeRepo.ahead} unpushed commit${activeRepo.ahead > 1 ? "s" : ""}` : activeRepo && !activeRepo.hasUpstream && activeRepo.canPush ? "Publish branch to remote" : "Nothing to push")
          .on_click((_e, cx) => this.push(cx))
          .child(activeRepo?.pushing ? "Pushing…" : activeRepo && activeRepo.ahead > 0 ? `Push ↑${activeRepo.ahead}` : "Push"))))
      // Link management popover overlay
      .when(this.linkPopoverOpen && Boolean(this.primaryRoot), (el) => el.child(this.renderLinkPopover(t)));
  }
}