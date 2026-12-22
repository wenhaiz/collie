import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings } from "herdr";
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
const TAB_STORAGE_KEY = "vertical-changes.active-tab";
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;

function loadSavedTab() {
  try {
    return localStorage.getItem(TAB_STORAGE_KEY) === "log" ? "log" : "changes";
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
const HEAD_H = 30, ROW_H = 20, STRIP_H = 16, NOTE_H = 34, CARD_GAP = 10, LIST_PAD = 6;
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

export default class Changes extends View {
  init(_props, cx) {
    this.tab = loadSavedTab();
    this.files = []; this.diffs = new Map(); this.expanded = new Set();
    this.loading = false; this.loadId = 0; this.message = ""; this.handle = cx.focus_handle(); this.diffHandle = cx.focus_handle();
    this.query = "";
    this.scrollY = 0; this.viewH = 0; this.dragging = false; this.dragFrom = 0; this.dragScroll = 0;
    this.pinnedPath = null; this.pinnedTop = 0;
    this.sel = null; this.selecting = false; this.charW = 6.6; this.wideW = 11;
    this.headHash = null;
    this.pushing = false;
    this.ahead = 0;
    this.hasUpstream = false;
    this.canPush = false;
    this.noteOk = false;
    this.noteId = 0;

    // Git Log state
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
    this.logLoadedRoot = null;
    this.logAttemptedRoot = null;
    this.logStale = false;
    this.copiedHash = null;
    this.copiedUntil = 0;

    // Commit detail drill-down state
    this.selectedCommit = null;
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
    this.commitPinnedPath = null;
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

  activeDiffState() {
    if (this.tab === "log" && this.selectedCommit) {
      return {
        kind: "commit",
        files: this.commitFiles,
        diffs: this.commitDiffs,
        expanded: this.commitExpanded,
        getScroll: () => this.commitScrollY,
        setScroll: (v) => { this.commitScrollY = v; },
        getViewH: () => this.commitViewH,
        setViewH: (v) => { this.commitViewH = v; },
        getPinnedPath: () => this.commitPinnedPath,
        setPinnedPath: (v) => { this.commitPinnedPath = v; },
        getPinnedTop: () => this.commitPinnedTop,
        setPinnedTop: (v) => { this.commitPinnedTop = v; },
        idPrefix: `cmt-${this.selectedCommit.shortHash}`,
      };
    }
    return {
      kind: "changes",
      files: this.files,
      diffs: this.diffs,
      expanded: this.expanded,
      getScroll: () => this.scrollY,
      setScroll: (v) => { this.scrollY = v; },
      getViewH: () => this.viewH,
      setViewH: (v) => { this.viewH = v; },
      getPinnedPath: () => this.pinnedPath,
      setPinnedPath: (v) => { this.pinnedPath = v; },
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
    if (tab === "log" && this.root && (this.logAttemptedRoot !== this.root || this.logStale)) {
      this.refreshLog(cx, { reset: true });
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
    this.logLoadedRoot = null;
    this.logAttemptedRoot = null;
    this.logStale = false;
    this.closeCommit();
  }

  closeCommit() {
    this.commitLoadId++;
    this.selectedCommit = null;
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
    this.commitPinnedPath = null;
    this.commitPinnedTop = 0;
    if (this.sel?.kind === "commit") {
      this.sel = null;
      this.selecting = false;
    }
    this.dragging = false;
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          if (this.watched === root) this.refresh(cx);
        }
      } catch { this.watched = null; }
    });
  }

  refresh(cx) {
    if (this.loading || this.busy || this.pushing) return;
    const { cwd, on } = location(), context = key();
    if (context !== this.context) {
      this.context = context; this.root = null; this.files = []; this.diffs = new Map(); this.expanded.clear();
      this.signature = null; this.message = ""; this.input.set_value(""); this.error = null; this.note = null; this.noteOk = false;
      this.watched = null; this.limited = false; this.query = ""; this.search.set_value("");
      this.scrollY = 0; this.dragging = false; this.sel = null; this.selecting = false; this.headHash = null; this.ahead = 0; this.hasUpstream = false; this.canPush = false;
      this.resetLogState();
    }
    if (!cwd) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (key() !== context) return;
        if (top.code !== 0) {
          this.root = null; this.files = []; this.diffs = new Map(); this.error = "Not a git repository";
          this.headHash = null; this.ahead = 0; this.hasUpstream = false; this.canPush = false;
          this.resetLogState();
          return;
        }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const status = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
        if (status.code !== 0) throw new Error(status.stderr);
        const head = await git(["rev-parse", "--verify", "HEAD"]);
        const nextHeadHash = head.code === 0 ? head.stdout.trim() : null;
        const headChanged = this.root !== root || nextHeadHash !== this.headHash;
        let ahead = 0, hasUpstream = false, canPush = false;
        if (head.code === 0) {
          const rev = await git(["rev-list", "--count", "@{u}..HEAD"]);
          if (rev.code === 0) {
            hasUpstream = true;
            ahead = Number(rev.stdout.trim()) || 0;
            canPush = ahead > 0;
          } else {
            const [sym, remotesRes] = await Promise.all([
              git(["symbolic-ref", "--short", "-q", "HEAD"]),
              git(["remote"]),
            ]);
            const onBranch = sym.code === 0 && Boolean(sym.stdout.trim());
            const remotes = remotesRes.code === 0 ? remotesRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
            const hasTargetRemote = remotes.includes("origin") || remotes.length === 1;
            canPush = onBranch && hasTargetRemote;
          }
        }
        const stats = {};
        const results = head.code === 0 ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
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
        if (key() !== context) return;
        this.root = root; this.on = on; this.hasHead = head.code === 0; this.headHash = nextHeadHash; this.ahead = ahead; this.hasUpstream = hasUpstream; this.canPush = canPush;
        this.files = files; this.limited = entries.length > 1000; this.error = null;
        // A commit empties the list; the next change should open at its top.
        if (!files.length) this.scrollY = 0;
        this.watch(root, cx);
        // Reload the diffs only when the file list itself changed; the timer
        // and the folder watch must not re-run git diff for every file.
        const signature = files.map((f) => `${f.path}\0${f.status}\0${f.add}\0${f.del}`).join("\n");
        const reload = signature !== this.signature;
        this.signature = signature;
        if (reload) {
          const generation = ++this.loadId;
          cx.spawn(async (cx) => this.loadDiffs(files, context, generation, cx));
        }
        if (headChanged || (this.logAttemptedRoot !== root && !this.logLoading)) {
          if (this.tab === "log" && !this.logRepoSearch) {
            this.refreshLog(cx, { reset: true });
          } else {
            this.logStale = true;
          }
        }
      } catch (e) { if (key() === context) this.error = String(e); }
      finally { this.loading = false; cx.notify(); }
    });
  }

  refreshLog(cx, { reset = true, clearList = false } = {}) {
    if (!this.root) return;
    if (!reset && (this.logLoading || this.logLoadingMore || !this.logHasMore)) return;
    const root = this.root, on = this.on, context = this.context;
    const skip = reset ? 0 : this.logSkip;
    const scope = this.logScope;
    const search = this.logRepoSearch;
    const generation = ++this.logLoadId;
    this.logAttemptedRoot = root;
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
          // Empty repo with no commits yet
          if (!this.hasHead) {
            this.logCommits = [];
            this.logSkip = 0;
            this.logHasMore = false;
            this.logError = null;
            this.logLoadedRoot = root;
            return;
          }
          throw new Error((r.stderr || r.stdout || "git log failed").trim());
        }
        let parsed = parseGitLog(r.stdout);
        const hasMore = parsed.length > LOG_PAGE_SIZE;
        if (hasMore) parsed = parsed.slice(0, LOG_PAGE_SIZE);
        const pageCount = parsed.length;

        // If repo search looks like a commit hash, also resolve it directly
        // so hash lookups work even when the hash is not in the commit message.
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
        this.logLoadedRoot = root;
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
    if (!this.root) return;
    const root = this.root, on = this.on, context = this.context;
    const generation = ++this.commitLoadId;
    this.selectedCommit = commit;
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
    this.commitPinnedPath = null;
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
    if (!this.selectedCommit || !this.root) return;
    if (this.commitDiffs.has(file.path) || this.commitDiffPending.has(file.path)) return;
    const hash = this.selectedCommit.hash, root = this.root, on = this.on, context = this.context, generation = this.commitLoadId;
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
        this.commitDiffPending.delete(file.path);
        if (this.commitLoadId === generation) cx.notify();
      }
    });
  }

  ensureAllCommitDiffs(cx) {
    if (!this.selectedCommit || !this.root) return;
    const missing = this.commitFiles.filter((f) => !this.commitDiffs.has(f.path) && !this.commitDiffPending.has(f.path));
    if (!missing.length) return;
    const hash = this.selectedCommit.hash, root = this.root, on = this.on, context = this.context, generation = this.commitLoadId;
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
          this.commitDiffPending.delete(file.path);
        }
        cx.notify();
      }
    });
  }

  // Every file's diff is loaded up front, so one scroll shows them all. The
  // rows already on screen stay while the new ones arrive: clearing them would
  // collapse the cards and throw the scroll position away on every file save.
  async loadDiffs(files, context, generation, cx) {
    for (const file of files) {
      if (this.loadId !== generation || key() !== context) return;
      try {
        const rows = diffRows(await this.fetchLines(file));
        if (this.loadId !== generation || key() !== context) return;
        this.diffs.set(file.path, { rows, width: diffWidth(rows) });
      } catch {
        this.diffs.set(file.path, { rows: [], width: 360, error: "Cannot preview this diff (too large or unreadable)" });
      }
      cx.notify();
    }
    const paths = new Set(files.map((file) => file.path));
    for (const path of this.diffs.keys()) {
      if (!paths.has(path)) {
        this.diffs.delete(path);
        if (this.sel?.kind === "changes" && this.sel?.path === path) { this.sel = null; this.selecting = false; }
      }
    }
  }

  async fetchLines(file) {
    const root = this.root, on = this.on;
    let lines;
    if (file.fresh || (!this.hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${file.path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(this.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", file.path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    return lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line);
  }

  commit(cx) {
    if (!this.message.trim() || !this.root || this.busy || this.pushing || this.loading || this.context !== key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    this.busy = true; this.note = null; this.noteOk = false; this.noteId++;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (key() === context) { this.message = ""; this.input.set_value(""); this.logStale = true; }
      } catch (e) { if (key() === context) { this.note = `Commit failed: ${e.message || e}`; this.noteOk = false; } }
      finally { this.busy = false; this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  push(cx) {
    if (!this.root || !this.hasHead || !this.canPush || this.busy || this.pushing || this.loading || this.context !== key()) return;
    const root = this.root, on = this.on, context = this.context;
    this.pushing = true; this.note = null; this.noteOk = false; const noteId = ++this.noteId;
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
        if (key() === context) {
          this.logStale = true;
          this.note = "Pushed to remote";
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
        if (key() === context) {
          this.note = `Push failed: ${e.message || e}`;
          this.noteOk = false;
        }
      } finally {
        this.pushing = false;
        this.refresh(cx);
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

  startSelect(ds, path, rows, top, pinnedBottom, e, cx) {
    if (this.dragging || !e.local_position || !rows.length) return;
    const zoom = settings().zoom ?? 1;
    const lx = e.local_position.x / zoom, ly = e.local_position.y / zoom;
    if (pinnedBottom > 0 && top + HEAD_H + ly < pinnedBottom) return;
    const pos = this.posFromLocal(rows, lx, ly);
    this.diffHandle.focus();
    this.selecting = true;
    if (e.click_count >= 3) {
      this.sel = {
        kind: ds.kind,
        path,
        mode: "line",
        originRow: pos.row,
        anchor: { row: pos.row, col: 0 },
        focus: { row: pos.row, col: rows[pos.row].text.length },
      };
    } else if (e.click_count === 2) {
      const w = wordBounds(rows[pos.row].text, pos.col);
      this.sel = {
        kind: ds.kind,
        path,
        mode: "word",
        origin: { row: pos.row, start: w.start, end: w.end },
        anchor: { row: pos.row, col: w.start },
        focus: { row: pos.row, col: w.end },
      };
    } else if (e.modifiers?.shift && this.sel?.kind === ds.kind && this.sel?.path === path) {
      this.sel = { kind: ds.kind, path, mode: "char", anchor: this.sel.anchor, focus: pos };
    } else {
      this.sel = { kind: ds.kind, path, mode: "char", anchor: pos, focus: pos };
    }
    cx.stop_propagation();
    cx.notify();
  }

  moveSelect(ds, path, rows, top, pinnedBottom, maxScroll, e, cx) {
    if (!this.selecting || this.sel?.kind !== ds.kind || this.sel?.path !== path || !e.local_position || !rows.length) return;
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
    if (this.sel.kind !== ds.kind) return "";
    const state = ds.diffs.get(this.sel.path);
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
    const path = this.sel?.kind === ds.kind ? this.sel.path : null;
    const state = path && ds.expanded.has(path) ? ds.diffs.get(path) : null;
    if (!state || !state.rows.length) return;
    const last = state.rows.length - 1;
    this.sel = {
      kind: ds.kind,
      path,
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

  // The height the card's own layout will take, from the sizes above.
  cardHeight(ds, file) {
    if (!ds.expanded.has(file.path)) return HEAD_H;
    const state = ds.diffs.get(file.path);
    if (!state || state.error || !state.rows.length) return HEAD_H + NOTE_H;
    return HEAD_H + state.rows.length * ROW_H + STRIP_H;
  }

  toggle(ds, path, cx) {
    if (!ds.expanded.has(path)) {
      ds.expanded.add(path);
      if (ds.kind === "commit") {
        const file = this.commitFiles.find((f) => f.path === path);
        if (file) this.ensureCommitFileDiff(file, cx);
      }
      cx.notify();
      return;
    }
    // Fold the card where it is pinned instead of letting its height drop out
    // from under the viewport and throwing the scroll away.
    if (ds.getPinnedPath() === path) ds.setScroll(ds.getPinnedTop());
    if (this.sel?.kind === ds.kind && this.sel?.path === path) { this.sel = null; this.selecting = false; }
    ds.expanded.delete(path);
    cx.notify();
  }

  // A file's header row, drawn both in its card and pinned over the list so a
  // long diff never hides which file it belongs to.
  fileHead(ds, file, t, d, cx, pinned) {
    const open = ds.expanded.has(file.path);
    const [dir, name] = splitPath(file.path);
    return h_flex().id(`${ds.idPrefix}-${pinned ? "pinned-head" : "file-head"}-${file.path}`).h(HEAD_H).flex_none().px(8).gap(6).items_center().bg(t.raised).cursor_pointer()
      // Pinned over the list it is a bar with the card's bottom corners: the
      // outline and top corners belong to the card, not to a floating header.
      .when(pinned, (el) => el.rounded_b(8))
      .when(!pinned, (el) => el.rounded_t(8))
      .when(!pinned && !open, (el) => el.rounded_b(8))
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggle(ds, file.path, cx))
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(div().flex_none().text_size(11).text_color(statusColor(file, t)).child(file.status))
      .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(dir)).child(div().min_w(0).truncate().text_color(t.foreground).child(name)))
      .when(file.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(d.plus).child(`+${file.add}`)))
      .when(file.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(d.minus).child(`−${file.del}`)));
  }

  // One file's card: a header that folds it, then its diff. The card is placed
  // at its edge from the model rather than stacked, so GPUI's per-element pixel
  // rounding cannot drift the headers apart over a long list.
  fileSection(ds, file, t, d, cx, top, height, pinnedBottom, maxScroll) {
    // Named so its identity — and the horizontal scroll inside it — survives
    // the cards above it being culled in and out as the list scrolls.
    return v_flex().id(`${ds.idPrefix}-card-${file.path}`).absolute().left(LIST_PAD).right(12).top(top).h(height).rounded(8).overflow_hidden()
      .child(this.fileHead(ds, file, t, d, cx, false))
      .when(ds.expanded.has(file.path), (el) => el.child(this.fileDiff(ds, file, t, d, top, pinnedBottom, maxScroll)))
      .child(div().absolute().inset_0().rounded(8).border_1().border_color(t.border));
  }

  fileDiff(ds, file, t, d, top, pinnedBottom, maxScroll) {
    const state = ds.diffs.get(file.path);
    // Every piece draws the card's border on its own edges, so the 1px line
    // follows each rounded corner instead of being clipped square.
    const note = (text, color) => div().h(NOTE_H).px(12).flex().items_center().truncate().text_size(11).text_color(color).rounded_b(8).child(text);
    if (!state) return note("Loading diff…", t.dim);
    if (state.error) return note(state.error, t.ansi1);
    if (!state.rows.length) return note("No text diff", t.dim);
    // The card's overflow is clipped square, so the last row's tint is carried
    // into a rounded bottom strip; without it the color shows past the corner.
    const last = state.rows[state.rows.length - 1];
    const tone = last.kind === "+" ? d.add : last.kind === "-" ? d.del : last.kind === "@" ? t.raised : t.background;
    // A long diff draws only the rows the viewport can see; each row is placed
    // at its own offset, so the ones left out cost nothing to skip.
    const viewH = ds.getViewH();
    const rowsH = state.rows.length * ROW_H, first = top + HEAD_H;
    const from = Math.max(0, Math.floor(-first / ROW_H) - 1);
    const to = Math.min(state.rows.length, Math.ceil((viewH - first) / ROW_H) + 1);
    const sel = this.sel?.kind === ds.kind && this.sel?.path === file.path ? normSel(this.sel, state.rows.length) : null;
    const rows = [];
    for (let i = from; i < to; i++) {
      rows.push(div().absolute().left(0).right(0).top(i * ROW_H).child(this.diffRow(state.rows[i], i, sel, t, d)));
    }
    return v_flex().w_full()
      // The scroll offset lives on this element, so it needs a stable name;
      // unnamed it is keyed by tree position and resets when that shifts.
      .child(div().id(`${ds.idPrefix}-diff-x-${file.path}`).relative().w_full().h(rowsH).overflow_x_scrollbar()
        .child(div().id(`${ds.idPrefix}-diff-body-${file.path}`).relative().w_full().min_w(state.width).h(rowsH).font_family(settings().font_family ?? "JetBrains Mono").text_size(11)
          .on_mouse_down("left", (e, cx) => this.startSelect(ds, file.path, state.rows, top, pinnedBottom, e, cx))
          .when(this.selecting && this.sel?.kind === ds.kind && this.sel?.path === file.path, (el) =>
            el.on_window_mouse_move((e, cx) => this.moveSelect(ds, file.path, state.rows, top, pinnedBottom, maxScroll, e, cx)))
          .children(rows)))
      // Tall enough that the 8px bottom radius is not clamped to half the box.
      .child(div().w_full().h(STRIP_H).flex_none().rounded_b(8).bg(tone));
  }

  // Cards sit in one column at computed offsets. Only an open card pins its
  // header at the top edge: a folded one is a single row and scrolls away like
  // any other, while the next card pushes the pinned header off. Clamping the
  // scroll position is part of it: content can shrink under the viewport.
  listLayout(ds, shown) {
    const tops = [], heights = shown.map((file) => this.cardHeight(ds, file));
    let y = LIST_PAD;
    for (const height of heights) { tops.push(y); y += height + CARD_GAP; }
    const contentH = shown.length ? y - CARD_GAP + LIST_PAD : 0;
    const viewH = ds.getViewH();
    const max = Math.max(0, contentH - viewH);
    const scrollY = Math.max(0, Math.min(ds.getScroll(), max));
    ds.setScroll(scrollY);
    let last = -1;
    for (let i = 0; i < shown.length && tops[i] - scrollY < 0; i++) last = i;
    const pinned = last >= 0 && ds.expanded.has(shown[last].path) ? last : -1;
    const push = pinned >= 0 && pinned + 1 < shown.length
      // Start moving up a card gap early, so the pinned bar slides away instead
      // of sitting flush against the next card's header.
      ? Math.min(0, tops[pinned + 1] - scrollY - CARD_GAP - HEAD_H)
      : 0;
    ds.setPinnedPath(pinned >= 0 ? shown[pinned].path : null);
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

  // The scrolling list: the cards at their model edges, the header at the top
  // pinned, and a bar for the scroll position.
  fileList(ds, shown, t, d, cx) {
    const layout = this.listLayout(ds, shown);
    const pinned = layout.pinned >= 0 ? shown[layout.pinned] : null;
    const pinnedBottom = pinned ? Math.max(0, layout.push + HEAD_H) : 0;
    // Off-screen cards are not built: a scroll frame then costs the rows one
    // screen shows, not every diff in the list.
    const cards = shown.map((file, i) => {
      const top = layout.tops[i] - layout.scrollY, height = layout.heights[i];
      if (layout.viewH > 0 && (top >= layout.viewH || top + height <= 0)) return null;
      return this.fileSection(ds, file, t, d, cx, top, height, pinnedBottom, layout.max);
    }).filter(Boolean);
    return div().id(`${ds.idPrefix}-files`).absolute().inset_0().overflow_hidden()
      .track_focus(this.diffHandle)
      .key_context("VerticalChangesDiff")
      .on_action("changes_copy", (_e, cx) => this.copySelection(cx))
      .on_action("changes_select_all", (_e, cx) => this.selectAll(cx))
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.sel) {
          this.sel = null; this.selecting = false;
          cx.stop_propagation(); cx.notify();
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
      // Entering again after the pointer left the window must not resume a
      // drag whose button was released out there.
      .on_hover((_hovered, cx) => { if (this.dragging) { this.dragging = false; cx.notify(); } })
      .on_mouse_up("left", (_e, cx) => { if (this.dragging || this.selecting) { this.dragging = false; this.selecting = false; cx.notify(); } })
      .on_window_mouse_up("left", (_e, cx) => { if (this.dragging || this.selecting) { this.dragging = false; this.selecting = false; cx.notify(); } })
      .on_size_change((size, cx) => {
        const h = size.height / (settings().zoom ?? 1);
        if (Math.abs(h - ds.getViewH()) > 0.5) { ds.setViewH(h); cx.notify(); }
      })
      .child(div().absolute().inset_0().children(cards))
      .when(Boolean(pinned), (inner) => inner.child(this.fileHead(ds, pinned, t, d, cx, true)
        .absolute().left(LIST_PAD).right(12).top(layout.push)))
      // Inside the area it scrolls, so a drag keeps the pointer over it.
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

  renderSummaryCluster(files, expanded, kind, t, d) {
    const add = files.reduce((n, f) => n + f.add, 0);
    const del = files.reduce((n, f) => n + f.del, 0);
    const allOpen = files.length > 0 && files.every((f) => expanded.has(f.path));
    return h_flex().h(26).px(6).rounded(6).gap(6).flex_none().items_center()
      .when(files.length > 0, (el) => el.cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(allOpen ? "Collapse all" : "Expand all")
        .on_click((_e, cx) => {
          if (allOpen) {
            expanded.clear();
            if (this.sel?.kind === kind) { this.sel = null; this.selecting = false; }
          } else {
            for (const f of files) expanded.add(f.path);
            if (kind === "commit") this.ensureAllCommitDiffs(cx);
          }
          cx.notify();
        }))
      .child(div().text_size(11).text_color(t.muted).child(`${files.length} files`))
      .child(div().text_size(11).text_color(d.plus).child(`+${add}`))
      .child(div().text_size(11).text_color(d.minus).child(`−${del}`))
      .when(files.length > 0, (el) => el.child(svg(`mods/vertical-changes/${allOpen ? "collapse" : "expand"}.svg`).size(13).flex_none().text_color(t.dim)));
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
      .child(svg(`mods/vertical-changes/${copied ? "check" : "copy"}.svg`).size(10).flex_none());
  }

  renderLogList(t, dark, font) {
    if (!this.root) {
      return h_flex().size_full().items_center().justify_center().p(16).text_color(t.dim)
        .child(this.error || (this.loading ? "Loading…" : "No folder"));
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
    const shown = query ? this.commitFiles.filter((f) => f.path.toLowerCase().includes(query)) : this.commitFiles;

    return v_flex().size_full().min_h(0)
      .child(v_flex().w_full().flex_none().px(12).py(8).gap(5).border_b(1).border_color(t.border).bg(t.raised)
        .child(h_flex().w_full().gap(6).items_start()
          .child(h_flex().id("commit-back").size(20).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
            .text_color(t.dim)
            .tooltip("Back (Esc)")
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { this.closeCommit(); cx.notify(); })
            .child(svg("mods/vertical-changes/chevron-left.svg").size(14).flex_none()))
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
        .when(shown.length > 0, (el) => el.child(this.fileList(ds, shown, t, d, cx)))
        .when(!shown.length, (el) => el.child(h_flex().absolute().inset_0().items_center().justify_center().p(16).text_color(this.commitError ? t.ansi1 : t.dim).child(
          this.commitFiles.length ? "No matching files" : this.commitError || (this.commitLoading ? "Loading commit…" : "No changed files")))));
  }

  render(cx) {
    if (key() !== this.context) this.refresh(cx);
    const t = theme(), d = diffTone(t), dark = onDark(t);
    const font = settings().font_family ?? "JetBrains Mono";
    const enabled = Boolean(this.message.trim() && this.root && !this.busy && !this.pushing && !this.loading);
    const pushEnabled = Boolean(this.root && this.hasHead && this.canPush && !this.busy && !this.pushing && !this.loading);
    const isChanges = this.tab === "changes";
    const isCommitDetail = this.tab === "log" && Boolean(this.selectedCommit);
    const query = this.query.trim().toLowerCase();
    const shown = query ? this.files.filter((f) => f.path.toLowerCase().includes(query)) : this.files;
    const changesDs = this.activeDiffState();

    return v_flex().id("changes").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.focusedInput) {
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
        .child(div().id("changes-char-probe").flex_none().font_family(font).text_size(11).whitespace_nowrap()
          .on_size_change((size) => {
            const w = size.width / (settings().zoom ?? 1) / 64;
            if (w > 2 && w < 30 && Math.abs(w - this.charW) > 0.01) this.charW = w;
          })
          .child("M".repeat(64)))
        .child(div().id("changes-wide-probe").flex_none().font_family(font).text_size(11).whitespace_nowrap()
          .on_size_change((size) => {
            const w = size.width / (settings().zoom ?? 1) / 32;
            if (w > 4 && w < 40 && Math.abs(w - this.wideW) > 0.01) this.wideW = w;
          })
          .child("汉".repeat(32))))
      // Header Row 1: Title + Segment Control
      .child(h_flex().h(40).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Git"))
        .child(div().flex_1())
        .child(this.renderSegmentControl(t)))
      // Header Row 2: Search + Context Actions
      .child(h_flex().h(36).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .when(isChanges, (row) => row
          .child(div().flex_1().min_w(0).h(24).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
            .child(Input.new(this.search).h_full().text_size(12).text_color(t.foreground)))
          .child(this.renderSummaryCluster(this.files, this.expanded, "changes", t, d)))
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
          .child(this.renderSummaryCluster(this.commitFiles, this.commitExpanded, "commit", t, d))))
      .when(isChanges && this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      // Body
      .child(div().flex_1().min_h(0).relative()
        .when(isChanges && shown.length > 0, (el) => el.child(this.fileList(changesDs, shown, t, d, cx)))
        .when(isChanges && !shown.length, (el) => el.child(h_flex().absolute().inset_0().items_center().justify_center().p(16).text_color(t.dim).child(
          this.files.length ? "No matching files" : this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder"))))
        .when(!isChanges && !isCommitDetail, (el) => el.child(this.renderLogList(t, dark, font)))
        .when(isCommitDetail, (el) => el.child(this.renderCommitDetail(t, d, dark, font, cx))))
      .when(isChanges && Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(this.noteOk ? t.ansi2 : t.ansi1).child(this.note)))
      .when(isChanges, (el) => el.child(h_flex().flex_none().p(10).gap(6).border_t(1).border_color(t.border)
        .child(div().id("commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1().border_color(this.focusedInput === "commit" ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(div().id("commit").flex_none().h(32).px(12).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(this.busy ? "Committing…" : "Commit"))
        .child(div().id("push").flex_none().h(32).px(12).flex().items_center().rounded(8).border_1().border_color(pushEnabled ? t.accent : t.border).bg(t.raised).text_color(pushEnabled ? t.foreground : t.dim).text_size(12)
          .when(pushEnabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
          .tooltip(this.ahead > 0 ? `Push ${this.ahead} unpushed commit${this.ahead > 1 ? "s" : ""}` : !this.hasUpstream && this.canPush ? "Publish branch to remote" : "Nothing to push")
          .on_click((_e, cx) => this.push(cx))
          .child(this.pushing ? "Pushing…" : this.ahead > 0 ? `Push ↑${this.ahead}` : "Push"))));
  }
}
