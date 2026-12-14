import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, InputState, Input, EditorState, Editor } from "gpui-base";
import {
  theme,
  settings,
  window,
  layout,
  props,
  checking,
  home,
  appHome,
  run,
  notify,
  readTextFile,
  watchFolder,
  openOverlay,
  closeOverlay,
  pickFiles,
  nextCommand,
} from "herdr";
import {
  parsePlanMarkdown,
  diffPlanStates,
  relocateComments,
  formatCommentsForAgent,
  formatRelativeTime,
} from "./parser.js";
import {
  baseName,
  dirName,
  getLocation,
  discoverProjectPlans,
  discoverGlobalPlans,
  resolveActivePlan,
} from "./discovery.js";
import {
  fileKey,
  getSharedRev,
  getPinned,
  setPinned,
  getManualActive,
  setManualActive,
  getViewMode,
  setViewMode,
  getComments,
  setComments,
  recordFocusedTerminal,
  resolveTargetTerminal,
} from "./store.js";

const POLL_MS = 3000;
const REL_TIME_TICK_MS = 5000;
const WATCH_DEBOUNCE_MS = 120;
const MAX_EDITOR_CHARS = 400000;
const MAX_CACHE_ENTRIES = 24;

function findLayoutNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return null;
}

function isDarkTheme(t) {
  const hex = typeof t?.background === "string" ? t.background.slice(1) : "";
  if (hex.length < 6) return true;
  const n = parseInt(hex.slice(0, 6), 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) < 128;
}

function commentHighlightColors(t) {
  return isDarkTheme(t)
    ? { pending: "#eab30838", sent: "#22c55e2c", pendingBorder: "#eab30880", sentBorder: "#22c55e66" }
    : { pending: "#fde04775", sent: "#86efac66", pendingBorder: "#ca8a0480", sentBorder: "#16a34a66" };
}

function truncateText(text, max = 96) {
  const oneLine = String(text ?? "").replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max).trimEnd()}…`;
}

function makeSyntax(t) {
  return {
    keyword: t.ansi5,
    string: t.ansi2,
    comment: t.dim,
    function: t.ansi4,
    type: t.ansi3,
    number: t.ansi1,
    constant: t.ansi6,
  };
}

function iconBtn(id, iconPath, tooltipText, t, onClick, opts = {}) {
  const active = Boolean(opts.active);
  const size = opts.size ?? 24;
  return h_flex()
    .id(id)
    .size(size)
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(6)
    .cursor_pointer()
    .when(active, (el) => el.bg(t.selected))
    .text_color(active ? t.foreground : opts.color ?? t.dim)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .when(Boolean(tooltipText), (el) => el.tooltip(tooltipText))
    .on_click(onClick)
    .child(svg(iconPath).size(opts.iconSize ?? 13.5));
}

export default class PlanView extends View {
  init(_initProps, cx) {
    const initProps = props();
    this.isOverlay = Boolean(initProps?.overlay);
    this.overlayId = initProps?.overlay ?? null;
    this.overlaySeed = initProps?.filePath
      ? { path: initProps.filePath, on: initProps.on ?? null }
      : null;
    this.overlaySpaceId = initProps?.spaceId ?? null;
    this.handle = cx.focus_handle();

    this.loc = { cwd: "", on: null, spaceId: null, spaceName: "" };
    this.locKey = "";
    this.root = "";
    this.projectFiles = [];
    this.globalGroups = [];
    this.globalLoading = false;
    this.watchDirs = [];
    this.activeFile = null;
    this.spaceCache = new Map();

    this.rawText = "";
    this.parsed = parsePlanMarkdown("");
    this.lastUpdatedAt = null;
    this.lastChangeSummary = null;
    this.loadError = null;
    this.loading = false;
    this.discovering = false;

    this.pickerOpen = false;
    this.openGlobalGroups = new Set();
    this.closedGlobalGroups = new Set();
    this.collapsedSections = new Set();
    this.commentsOpen = false;
    this.outlineCollapsed = false;
    this.reviewCollapsed = false;
    this.selectedSectionId = null;

    this.pendingSel = null;
    this.draftText = "";
    this.statusToast = null;
    this.toastToken = 0;
    this.copiedNotice = false;
    this.copiedToken = 0;
    this.relTimeLabel = "";

    this.comments = [];
    this.lastSharedRev = getSharedRev();
    this.watches = new Map();
    this.watchKey = "";
    this.scanSeq = 0;
    this.readSeq = 0;
    this.lastPollAt = 0;
    this.dirtyDebounce = false;
    this.windowActive = true;
    this.wasPanelActive = false;

    this.commentInput = InputState.new({ placeholder: "输入对选中内容的修改意见…" });
    this.commentInput.on("change", (_e, cx) => {
      this.draftText = this.commentInput.value();
      cx.notify();
    });
    this.commentInput.on("submit", (_e, cx) => {
      if (this.draftText.trim() && this.pendingSel) {
        this.addPendingComment(cx);
      }
    });

    const t = theme();
    this.editorDark = isDarkTheme(t);
    this.editorState = null;
    this.editorFileKey = "";
    this.editorText = "";
    this.editorSyncPending = false;
    this.closed = false;

    if (checking()) return;

    if (this.isOverlay && this.overlaySeed) {
      this.seedOverlayFile(this.overlaySeed);
    }

    this.wasPanelActive = this.isOverlay || this.isPanelActive();
    this.loc = getLocation();
    this.locKey = `${this.loc.spaceId ?? ""}|${this.loc.on ?? ""}|${this.loc.cwd}`;
    if (this.wasPanelActive) {
      this.discoverAndLoad(cx, { silent: false });
    }

    cx.timer.every(POLL_MS, (cx) => this.onPollTick(cx));
    cx.timer.every(REL_TIME_TICK_MS, (cx) => this.onRelTimeTick(cx));

    if (!this.isOverlay) {
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "toggle") {
            if (this.isPanelActive()) {
              run("layout.hide", { id: "panel" });
            } else {
              run("layout.select", { stack: "panel-body", child: "plan" });
              run("layout.show", { id: "panel" });
              this.discoverAndLoad(cx, { silent: false });
            }
          } else if (cmd === "focus") {
            this.handle.focus();
          }
          cx.notify();
        }
      });
    }
  }

  close() {
    this.closed = true;
    this.cancelWatches();
    this.commentInput?.release();
    this.commentInput = null;
    this.releaseEditorState();
  }

  isPanelActive() {
    if (this.isOverlay) return true;
    const root = layout();
    const panel = findLayoutNode(root, "panel");
    const body = findLayoutNode(root, "panel-body");
    return Boolean(panel && !panel.hidden && body?.active === "plan");
  }

  seedOverlayFile(seed) {
    this.activeFile = {
      path: seed.path,
      relPath: seed.path,
      name: baseName(seed.path),
      mtime: 0,
      on: seed.on ?? null,
      source: "overlay",
    };
    this.comments = getComments(fileKey(seed.path, seed.on));
  }

  currentSpaceId() {
    return this.loc.spaceId || this.overlaySpaceId || null;
  }

  effectiveViewMode() {
    const mode = getViewMode(this.currentSpaceId());
    if (mode === "steps" && !this.parsed.hasTasks) return "doc";
    return mode;
  }

  isRawMode() {
    if (this.isOverlay) {
      return getViewMode(this.currentSpaceId()) === "raw";
    }
    return this.effectiveViewMode() === "raw";
  }

  setMode(mode, cx) {
    setViewMode(this.currentSpaceId(), mode);
    this.safeSyncEditorValue();
    cx.notify();
  }

  cancelWatches() {
    for (const handle of this.watches.values()) {
      try { handle.cancel(); } catch {}
    }
    this.watches.clear();
    this.watchKey = "";
  }

  syncWatches(cx) {
    if (!this.isOverlay && !this.isPanelActive()) {
      if (this.watches.size > 0) this.cancelWatches();
      return;
    }
    const userHome = home();
    const dirs = new Set();
    if (!this.loc.on) {
      for (const d of this.watchDirs) dirs.add(d);
    }
    if (this.activeFile && !this.activeFile.on) {
      const parent = dirName(this.activeFile.path);
      // Do not watch repository root or $HOME recursively; rely on active polling there.
      if (parent && parent !== "/" && parent !== userHome && parent !== this.root) {
        dirs.add(parent);
      }
    }
    const nextList = [...dirs].sort();
    const nextKey = nextList.join("\0");
    if (nextKey === this.watchKey) return;

    this.cancelWatches();
    this.watchKey = nextKey;
    for (const dir of nextList) {
      cx.spawn(async (cx) => {
        try {
          while (this.watchKey === nextKey) {
            const handle = watchFolder(dir);
            this.watches.set(dir, handle);
            const changed = await handle;
            if (!changed?.length || this.watchKey !== nextKey) break;
            this.scheduleRefresh(cx);
          }
        } catch {}
      });
    }
  }

  scheduleRefresh(cx) {
    if (this.dirtyDebounce) return;
    this.dirtyDebounce = true;
    cx.spawn(async (cx) => {
      await cx.sleep(WATCH_DEBOUNCE_MS);
      this.dirtyDebounce = false;
      await this.discoverAndLoad(cx, { silent: true });
    });
  }

  onPollTick(cx) {
    const panelActive = this.isOverlay || this.isPanelActive();
    if (!panelActive) {
      this.wasPanelActive = false;
      if (this.watches.size > 0) this.cancelWatches();
      return;
    }
    const panelReopened = !this.wasPanelActive;
    this.wasPanelActive = true;

    const w = window();
    const visible = w?.visible !== false && w?.active !== false;
    const refocused = visible && !this.windowActive;
    this.windowActive = visible;
    if (!visible) return;
    if (panelReopened || refocused || Date.now() - this.lastPollAt >= POLL_MS) {
      this.discoverAndLoad(cx, { silent: !panelReopened });
    }
  }

  onRelTimeTick(cx) {
    if (!this.isOverlay && !this.isPanelActive()) return;
    const next = formatRelativeTime(this.lastUpdatedAt);
    if (next !== this.relTimeLabel) {
      this.relTimeLabel = next;
      cx.notify();
    }
  }

  resolveForSpace(projectFiles, globalGroups) {
    const spaceId = this.currentSpaceId();
    const pinned = getPinned(spaceId);
    const manual = getManualActive(spaceId);
    if (this.isOverlay && this.overlaySeed && !pinned && !manual) {
      return resolveActivePlan({
        pinned: null,
        manual: this.overlaySeed,
        projectFiles,
        globalGroups,
      });
    }
    return resolveActivePlan({ pinned, manual, projectFiles, globalGroups });
  }

  writeCache(key, snapshot) {
    if (!key) return;
    if (this.spaceCache.has(key)) {
      this.spaceCache.delete(key);
    }
    this.spaceCache.set(key, snapshot);
    while (this.spaceCache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.spaceCache.keys().next().value;
      this.spaceCache.delete(oldest);
    }
  }

  restoreFromCache(key) {
    const cached = this.spaceCache.get(key);
    if (!cached) {
      this.root = "";
      this.projectFiles = [];
      this.watchDirs = [];
      this.activeFile = null;
      this.rawText = "";
      this.parsed = parsePlanMarkdown("");
      this.comments = [];
      this.lastUpdatedAt = null;
      this.lastChangeSummary = null;
      this.relTimeLabel = "";
      this.loadError = null;
      this.discovering = true;
      this.loading = false;
      this.selectedSectionId = null;
      this.pendingSel = null;
      this.draftText = "";
      return false;
    }

    this.spaceCache.delete(key);
    this.spaceCache.set(key, cached);

    this.root = cached.root;
    this.projectFiles = cached.projectFiles;
    this.watchDirs = cached.watchDirs;
    this.activeFile = cached.activeFile;
    this.rawText = cached.rawText;
    this.parsed = cached.parsed;
    this.lastUpdatedAt = cached.lastUpdatedAt;
    this.lastChangeSummary = cached.lastChangeSummary;
    this.relTimeLabel = formatRelativeTime(cached.lastUpdatedAt);
    this.loadError = cached.loadError;
    this.discovering = false;
    this.loading = false;
    this.selectedSectionId = null;
    this.pendingSel = null;
    this.draftText = "";
    this.comments = cached.activeFile
      ? getComments(fileKey(cached.activeFile.path, cached.activeFile.on))
      : [];
    return true;
  }

  loadGlobalGroups(cx, force = false) {
    if (this.globalLoading) return;
    this.globalLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.globalGroups = await discoverGlobalPlans({ force });
      } finally {
        this.globalLoading = false;
        cx.notify();
      }
    });
  }

  async discoverAndLoad(cx, { silent, fromRender = false }) {
    const seq = ++this.scanSeq;
    const loc = getLocation();
    const expectedKey = `${loc.spaceId ?? ""}|${loc.on ?? ""}|${loc.cwd}`;
    this.loc = loc;
    this.locKey = expectedKey;
    this.lastPollAt = Date.now();
    if (!silent && !fromRender) {
      this.discovering = true;
      cx.notify();
    }

    const spaceId = loc.spaceId || this.overlaySpaceId || null;
    const pinned = getPinned(spaceId);
    const manual = getManualActive(spaceId);
    const prefetchRef = pinned ?? manual ?? (this.isOverlay ? this.overlaySeed : null);
    const preReadPromise = prefetchRef?.path
      ? readTextFile(prefetchRef.path, { on: prefetchRef.on ?? null }).catch(() => undefined)
      : null;

    try {
      const res = await discoverProjectPlans({ cwd: loc.cwd, on: loc.on });
      if (seq !== this.scanSeq || expectedKey !== this.locKey) return;

      this.root = res.root;
      this.projectFiles = res.projectFiles;
      this.watchDirs = res.watchDirs;

      const resolved = this.resolveForSpace(res.projectFiles, this.globalGroups);
      const prevKey = this.activeFile ? fileKey(this.activeFile.path, this.activeFile.on) : "";
      const nextKey = resolved ? fileKey(resolved.path, resolved.on) : "";
      const fileChanged = prevKey !== nextKey;

      this.activeFile = resolved;
      this.syncWatches(cx);

      if (resolved) {
        let prefetchedText;
        if (
          preReadPromise
          && prefetchRef
          && resolved.path === prefetchRef.path
          && (resolved.on ?? null) === (prefetchRef.on ?? null)
        ) {
          prefetchedText = await preReadPromise;
          if (seq !== this.scanSeq || expectedKey !== this.locKey) return;
        }
        await this.loadFileContent(resolved, cx, { resetMeta: fileChanged, silent, prefetchedText });
      } else {
        this.rawText = "";
        this.parsed = parsePlanMarkdown("");
        this.comments = [];
        this.lastUpdatedAt = null;
        this.lastChangeSummary = null;
        this.relTimeLabel = "";
        this.loadError = null;
        this.clearDraftState();
        this.safeSyncEditorValue();
      }

      if (seq === this.scanSeq && expectedKey === this.locKey) {
        this.writeCache(expectedKey, {
          root: this.root,
          projectFiles: this.projectFiles,
          watchDirs: this.watchDirs,
          activeFile: this.activeFile,
          rawText: this.rawText,
          parsed: this.parsed,
          lastUpdatedAt: this.lastUpdatedAt,
          lastChangeSummary: this.lastChangeSummary,
          loadError: this.loadError,
        });
      }
    } finally {
      if (seq === this.scanSeq) {
        this.discovering = false;
        cx.notify();
      }
    }
  }

  async loadFileContent(file, cx, { resetMeta, silent, prefetchedText }) {
    const seq = ++this.readSeq;
    const key = fileKey(file.path, file.on);
    if (!silent && resetMeta && prefetchedText === undefined) {
      this.loading = true;
      this.loadError = null;
      cx.notify();
    }

    try {
      const text = prefetchedText !== undefined
        ? prefetchedText
        : await readTextFile(file.path, { on: file.on ?? null });
      if (seq !== this.readSeq) return;
      if (text === null) {
        this.loadError = `文件不存在或无权读取：${file.path}`;
        if (resetMeta) {
          this.rawText = "";
          this.parsed = parsePlanMarkdown("");
          this.safeSyncEditorValue();
        }
        return;
      }
      if (text.includes("\0")) {
        this.loadError = "当前文件包含二进制内容，无法作为 Markdown 预览";
        return;
      }

      this.loadError = null;
      const prevText = resetMeta ? null : this.rawText;
      const prevParsed = resetMeta ? null : this.parsed;
      const nextParsed = parsePlanMarkdown(text);

      if (resetMeta) {
        this.rawText = text;
        this.parsed = nextParsed;
        this.selectedSectionId = null;
        this.clearDraftState();
        const mtimeMs = file.mtime ? file.mtime * 1000 : Date.now();
        this.lastUpdatedAt = mtimeMs;
        this.lastChangeSummary = null;
        this.relTimeLabel = formatRelativeTime(this.lastUpdatedAt);
        const stored = getComments(key);
        const relocated = relocateComments(stored, text);
        this.comments = relocated;
        if (JSON.stringify(stored) !== JSON.stringify(relocated)) {
          setComments(key, relocated);
        }
      } else if (text !== prevText) {
        this.rawText = text;
        this.parsed = nextParsed;
        this.lastUpdatedAt = Date.now();
        this.lastChangeSummary = diffPlanStates(prevParsed, prevText, nextParsed, text);
        this.relTimeLabel = formatRelativeTime(this.lastUpdatedAt);
        const stored = getComments(key);
        const relocated = relocateComments(stored, text);
        this.comments = relocated;
        if (JSON.stringify(stored) !== JSON.stringify(relocated)) {
          setComments(key, relocated);
        }
        if (this.pendingSel) {
          const [relocatedPending] = relocateComments([this.pendingSel], text);
          if (!relocatedPending.stale) {
            this.pendingSel = relocatedPending;
          } else if (!this.draftText.trim()) {
            this.pendingSel = null;
          } else {
            this.pendingSel = relocatedPending;
          }
        }
      }
    } catch (err) {
      if (seq === this.readSeq) {
        this.loadError = `读取失败：${String(err)}`;
      }
    } finally {
      if (seq === this.readSeq) {
        if (!this.loadError) {
          this.safeSyncEditorValue();
        }
        this.loading = false;
        const activeKey = this.activeFile ? fileKey(this.activeFile.path, this.activeFile.on) : "";
        if (activeKey === key && this.locKey) {
          this.writeCache(this.locKey, {
            root: this.root,
            projectFiles: this.projectFiles,
            watchDirs: this.watchDirs,
            activeFile: this.activeFile,
            rawText: this.rawText,
            parsed: this.parsed,
            lastUpdatedAt: this.lastUpdatedAt,
            lastChangeSummary: this.lastChangeSummary,
            loadError: this.loadError,
          });
        }
        cx.notify();
      }
    }
  }

  releaseEditorState() {
    const prev = this.editorState;
    this.editorState = null;
    this.editorFileKey = "";
    this.editorText = "";
    try {
      prev?.release();
    } catch {}
  }

  createEditorState(t, text) {
    return EditorState.new({
      language: "markdown",
      readonly: true,
      soft_wrap: true,
      value: text,
      syntax: makeSyntax(t),
    });
  }

  syncEditorValue() {
    if (this.closed) return;
    if (!this.isRawMode()) {
      if (this.editorState) {
        this.releaseEditorState();
      }
      return;
    }

    const t = theme();
    const dark = isDarkTheme(t);
    const key = this.activeFile ? fileKey(this.activeFile.path, this.activeFile.on) : "";
    const text = this.rawText.length > MAX_EDITOR_CHARS
      ? `${this.rawText.slice(0, MAX_EDITOR_CHARS)}\n… (已截断)`
      : this.rawText;

    if (!this.editorState || dark !== this.editorDark) {
      this.releaseEditorState();
      const next = this.createEditorState(t, text);
      this.editorState = next;
      this.editorDark = dark;
      this.editorFileKey = key;
      this.editorText = text;
      return;
    }

    if (this.editorFileKey !== key || this.editorText !== text) {
      try {
        this.editorState.set_value(text);
      } catch {
        this.releaseEditorState();
        const next = this.createEditorState(t, text);
        this.editorState = next;
        this.editorDark = dark;
      }
      this.editorFileKey = key;
      this.editorText = text;
    }
  }

  safeSyncEditorValue() {
    try {
      this.syncEditorValue();
    } catch (err) {
      console.log(`plan: syncEditorValue failed: ${String(err)}`);
    }
  }

  clearDraftState() {
    this.pendingSel = null;
    this.draftText = "";
    this.commentInput?.set_value("");
  }

  applySharedChanges(cx) {
    const resolved = this.resolveForSpace(this.projectFiles, this.globalGroups);
    const prevKey = this.activeFile ? fileKey(this.activeFile.path, this.activeFile.on) : "";
    const nextKey = resolved ? fileKey(resolved.path, resolved.on) : "";

    if (prevKey !== nextKey) {
      this.activeFile = resolved;
      this.syncWatches(cx);
      if (resolved) {
        this.loadFileContent(resolved, cx, { resetMeta: true, silent: true });
      } else {
        this.rawText = "";
        this.parsed = parsePlanMarkdown("");
        this.comments = [];
        this.lastUpdatedAt = null;
        this.lastChangeSummary = null;
        this.relTimeLabel = "";
        this.loadError = null;
        this.clearDraftState();
        this.safeSyncEditorValue();
        cx.notify();
      }
    } else if (this.activeFile) {
      this.comments = getComments(nextKey);
      this.safeSyncEditorValue();
      cx.notify();
    }
  }

  showToast(message, cx) {
    this.statusToast = message;
    const token = ++this.toastToken;
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(3600);
      if (this.toastToken === token) {
        this.statusToast = null;
        cx.notify();
      }
    });
  }

  selectFile(entry, cx) {
    const spaceId = this.currentSpaceId();
    const pinned = getPinned(spaceId);
    if (pinned && (pinned.path !== entry.path || (pinned.on ?? null) !== (entry.on ?? null))) {
      setPinned(spaceId, null);
    }
    setManualActive(spaceId, { path: entry.path, on: entry.on ?? null });
    this.pickerOpen = false;
    this.activeFile = entry;
    this.syncWatches(cx);
    cx.spawn(async (cx) => {
      await this.loadFileContent(entry, cx, { resetMeta: true, silent: false });
    });
  }

  pickLocalFile(cx) {
    cx.spawn(async (cx) => {
      try {
        const picked = await pickFiles({ prompt: "选择 Plan Markdown", multiple: false });
        const filePath = picked?.[0];
        if (!filePath) return;
        const entry = {
          path: filePath,
          relPath: filePath,
          name: baseName(filePath),
          mtime: 0,
          on: null,
          source: "custom",
        };
        this.selectFile(entry, cx);
      } catch (err) {
        this.showToast(`选择文件失败：${String(err)}`, cx);
      }
    });
  }

  togglePin(cx) {
    if (!this.activeFile) return;
    const spaceId = this.currentSpaceId();
    const pinned = getPinned(spaceId);
    const isPinned = Boolean(
      pinned
      && pinned.path === this.activeFile.path
      && (pinned.on ?? null) === (this.activeFile.on ?? null),
    );
    if (isPinned) {
      setPinned(spaceId, null);
      this.showToast("已取消固定", cx);
    } else {
      setPinned(spaceId, { path: this.activeFile.path, on: this.activeFile.on ?? null });
      this.showToast("已固定到当前 Space", cx);
    }
  }

  copyPlanTemplate(cx) {
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(`${appHome()}/mods/plan/TEMPLATE.md`, { on: null });
        if (!text) {
          this.showToast("未找到模板文件 TEMPLATE.md", cx);
          return;
        }
        cx.write_to_clipboard(text);
        this.pickerOpen = false;
        if (this.isOverlay) {
          notify({ title: "Plan 模板", body: "已复制标准 Plan 模板到剪贴板", level: "info" });
        } else {
          this.showToast("已复制标准 Plan 模板", cx);
        }
      } catch (err) {
        this.showToast(`复制模板失败：${String(err)}`, cx);
      }
    });
  }

  copyFilePath(cx) {
    if (!this.activeFile) return;
    cx.write_to_clipboard(this.activeFile.path);
    this.copiedNotice = true;
    const token = ++this.copiedToken;
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(1600);
      if (this.copiedToken === token) {
        this.copiedNotice = false;
        cx.notify();
      }
    });
  }

  handleSelectionChange(sel, baseOffset, sliceText, cx) {
    if (!sel || !sel.text || !sel.text.trim()) return;
    const quote = sel.text;
    let range = null;
    if (sel.range && typeof sel.range.start === "number" && typeof sel.range.end === "number") {
      const start = baseOffset + sel.range.start;
      const end = baseOffset + sel.range.end;
      if (start >= 0 && end > start && end <= this.rawText.length) {
        range = { start, end };
      }
    }
    if (!range) {
      const localIdx = sliceText.indexOf(quote);
      if (localIdx !== -1) {
        const start = baseOffset + localIdx;
        range = { start, end: start + quote.length };
      }
    }
    const startIdx = range?.start ?? 0;
    const endIdx = range?.end ?? 0;
    this.pendingSel = {
      quote: range ? this.rawText.slice(startIdx, endIdx) : quote,
      range,
      contextBefore: range ? this.rawText.slice(Math.max(0, startIdx - 24), startIdx) : "",
      contextAfter: range ? this.rawText.slice(endIdx, endIdx + 24) : "",
    };
    cx.notify();
  }

  createCommentRecord(noteText) {
    const sel = this.pendingSel;
    if (!sel) return null;
    return {
      id: `cmt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      quote: sel.quote,
      contextBefore: sel.contextBefore,
      contextAfter: sel.contextAfter,
      range: sel.range,
      note: noteText.trim(),
      status: "pending",
      stale: false,
      createdAt: Date.now(),
      sentAt: null,
    };
  }

  clearDraft(cx) {
    this.clearDraftState();
    cx.notify();
  }

  addPendingComment(cx) {
    const note = this.draftText.trim();
    if (!note || !this.pendingSel || !this.activeFile) return;
    const record = this.createCommentRecord(note);
    if (!record) return;
    const key = fileKey(this.activeFile.path, this.activeFile.on);
    const next = [...this.comments, record];
    this.comments = next;
    setComments(key, next);
    this.clearDraftState();
    this.commentsOpen = true;
    cx.notify();
  }

  sendDraftImmediately(cx) {
    const note = this.draftText.trim();
    if (!note || !this.pendingSel || !this.activeFile) return;
    const record = this.createCommentRecord(note);
    if (!record) return;
    const key = fileKey(this.activeFile.path, this.activeFile.on);
    const next = [...this.comments, record];
    this.comments = next;
    setComments(key, next);
    this.clearDraftState();
    this.pasteCommentsToTerminal([record], cx);
  }

  deleteComment(id, cx) {
    if (!this.activeFile) return;
    const key = fileKey(this.activeFile.path, this.activeFile.on);
    const next = this.comments.filter((c) => c.id !== id);
    this.comments = next;
    setComments(key, next);
    cx.notify();
  }

  clearSentComments(cx) {
    if (!this.activeFile) return;
    const key = fileKey(this.activeFile.path, this.activeFile.on);
    const next = this.comments.filter((c) => c.status !== "sent");
    this.comments = next;
    setComments(key, next);
    cx.notify();
  }

  pasteCommentsToTerminal(targetList, cx) {
    if (!this.activeFile || !targetList.length) return;
    const displayPath = this.activeFile.relPath || this.activeFile.path;
    const payload = formatCommentsForAgent({
      filePath: displayPath,
      comments: targetList,
    });
    if (!payload) return;

    const sentIds = new Set(targetList.map((c) => c.id));
    const now = Date.now();
    const key = fileKey(this.activeFile.path, this.activeFile.on);
    const updated = this.comments.map((c) => (
      sentIds.has(c.id) ? { ...c, status: "sent", sentAt: now } : c
    ));
    this.comments = updated;
    setComments(key, updated);

    cx.write_to_clipboard(payload);
    const target = resolveTargetTerminal(this.currentSpaceId());
    if (!target) {
      if (this.isOverlay) {
        notify({ title: "Plan 批注", body: "未找到可用终端，批注已复制到剪贴板", level: "info" });
      } else {
        this.showToast("未找到可用终端，批注已复制到剪贴板", cx);
      }
      return;
    }

    const closingOverlay = this.isOverlay && Boolean(this.overlayId);
    if (closingOverlay) {
      closeOverlay(this.overlayId);
    }
    run("pane.focus", target.pane ? { pane: target.pane } : { terminal: target.terminal });
    cx.spawn(async (cx) => {
      await cx.sleep(80);
      run("terminal.paste");
    }, { owner: null });

    if (closingOverlay) {
      notify({ title: "Plan 批注", body: "已粘贴到终端输入框（未自动发送）", level: "info" });
    } else {
      this.showToast("已粘贴到终端输入框（未自动发送）", cx);
    }
  }

  openReaderDialog() {
    openOverlay({
      mod: "plan",
      kind: "dialog",
      width: 0.82,
      height: 0.85,
      props: {
        filePath: this.activeFile?.path ?? null,
        on: this.activeFile?.on ?? null,
        spaceId: this.currentSpaceId(),
      },
    });
  }

  shownMarkdownSlice() {
    if (this.isOverlay && this.selectedSectionId) {
      const sec = this.parsed.sections.find((s) => s.id === this.selectedSectionId);
      if (sec) {
        return {
          markdown: this.rawText.slice(sec.startOffset, sec.endOffset),
          baseOffset: sec.startOffset,
          sectionId: sec.id,
        };
      }
    }
    return {
      markdown: this.rawText,
      baseOffset: 0,
      sectionId: "all",
    };
  }

  renderMarkdownBody(t) {
    const { markdown, baseOffset, sectionId } = this.shownMarkdownSlice();
    const key = this.activeFile ? fileKey(this.activeFile.path, this.activeFile.on) : "empty";
    const viewId = `plan-md-${this.isOverlay ? "dlg" : "side"}-${key}-${sectionId}`;
    const scrollId = `plan-md-scroll-${this.isOverlay ? "dlg" : "side"}-${sectionId}`;
    const colors = commentHighlightColors(t);
    const hasContent = Boolean(markdown.trim());

    let tv = TextView.markdown(viewId, hasContent ? markdown : "*（空文档）*")
      .selectable(hasContent)
      .raw_html(false)
      .when(hasContent, (el) =>
        el.on_selection_change((sel, cx) => this.handleSelectionChange(sel, baseOffset, markdown, cx)),
      );

    if (hasContent) {
      for (const c of this.comments) {
        if (c.stale || !c.range) continue;
        const start = c.range.start - baseOffset;
        const end = c.range.end - baseOffset;
        if (start >= 0 && end > start && end <= markdown.length) {
          tv = tv.highlight_range(start, end, c.status === "sent" ? colors.sent : colors.pending);
        }
      }
    }

    return v_flex()
      .id(scrollId)
      .flex_1()
      .min_w(0)
      .min_h(0)
      .h_full()
      .overflow_y_scrollbar()
      .px(this.isOverlay ? 28 : 14)
      .py(this.isOverlay ? 18 : 10)
      .child(
        div()
          .w_full()
          .min_w(0)
          .text_size(this.isOverlay ? 14 : 13)
          .text_color(t.foreground)
          .child(tv),
      );
  }

  renderRawBody() {
    if (!this.editorState) {
      return div().flex_1().min_h(0).p(14).child("加载中…");
    }
    const font = settings();
    return Editor.new(this.editorState)
      .font_family(font.font_family)
      .text_size(font.font_size)
      .flex_1()
      .min_h(0);
  }

  renderStepsBody(t) {
    const groups = [];
    const bySec = new Map();
    for (const task of this.parsed.tasks) {
      const gid = task.sectionId ?? "_root";
      if (!bySec.has(gid)) {
        const sec = task.sectionId ? this.parsed.sections.find((s) => s.id === task.sectionId) : null;
        const g = {
          id: gid,
          title: sec ? sec.title : "任务清单",
          level: sec ? sec.level : 2,
          tasks: [],
          done: 0,
        };
        bySec.set(gid, g);
        groups.push(g);
      }
      const group = bySec.get(gid);
      group.tasks.push(task);
      if (task.done) group.done += 1;
    }

    return v_flex()
      .id("plan-steps-scroll")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .p(10)
      .gap(8)
      .children(
        groups.map((group) => {
          const collapsed = this.collapsedSections.has(group.id);
          const allDone = group.done === group.tasks.length;
          return v_flex()
            .id(`plan-sec-${group.id}`)
            .flex_none()
            .rounded(8)
            .border_1()
            .border_color(t.border)
            .bg(t.surface)
            .overflow_hidden()
            .child(
              h_flex()
                .id(`plan-sec-head-${group.id}`)
                .min_h(32)
                .px(10)
                .py(6)
                .gap(6)
                .items_center()
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  if (collapsed) this.collapsedSections.delete(group.id);
                  else this.collapsedSections.add(group.id);
                  cx.notify();
                })
                .child(svg(`mods/plan/chevron-${collapsed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
                .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(group.title))
                .child(
                  div()
                    .px(6)
                    .py(1)
                    .rounded(4)
                    .text_size(11)
                    .bg(allDone ? `${t.done}22` : t.raised)
                    .text_color(allDone ? t.done : t.muted)
                    .child(`${group.done}/${group.tasks.length}`),
                )
                .when(group.id !== "_root", (el) =>
                  el.child(
                    iconBtn(`plan-jump-${group.id}`, "mods/plan/file-text.svg", "在文档视图中查看", t, (_e, cx) => {
                      cx.stop_propagation();
                      this.selectedSectionId = group.id;
                      this.setMode("doc", cx);
                    }, { size: 20, iconSize: 11.5 }),
                  ),
                ),
            )
            .when(!collapsed, (el) =>
              el.child(
                v_flex()
                  .px(10)
                  .pb(8)
                  .pt(2)
                  .gap(5)
                  .border_t(1)
                  .border_color(t.border)
                  .children(
                    group.tasks.map((task) => {
                      const padLeft = Math.min(24, Math.floor(task.indent / 2) * 12);
                      return h_flex()
                        .id(task.id)
                        .pl(padLeft)
                        .gap(7)
                        .items_start()
                        .py(2)
                        .child(
                          h_flex()
                            .mt(2)
                            .size(14)
                            .flex_none()
                            .items_center()
                            .justify_center()
                            .rounded(4)
                            .border_1()
                            .border_color(task.done ? t.done : t.border)
                            .when(task.done, (box) =>
                              box.bg(`${t.done}26`).child(svg("mods/plan/check.svg").size(10).text_color(t.done)),
                            ),
                        )
                        .child(
                          div()
                            .flex_1()
                            .min_w(0)
                            .text_size(12.5)
                            .text_color(task.done ? t.dim : t.foreground)
                            .when(task.done, (txt) => txt.line_through())
                            .child(task.text),
                        );
                    }),
                  ),
              ),
            );
        }),
      );
  }

  renderCommentComposer(t) {
    if (!this.pendingSel) return null;
    const hasDraft = Boolean(this.draftText.trim());
    return v_flex()
      .flex_none()
      .mx(this.isOverlay ? 24 : 10)
      .mb(8)
      .p(8)
      .gap(6)
      .rounded(8)
      .border_1()
      .border_color(t.accent)
      .bg(t.surface)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().w(2).h(14).rounded(1).bg(t.accent).flex_none())
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(truncateText(this.pendingSel.quote, 80)))
          .child(iconBtn("plan-draft-close", "mods/plan/close.svg", "取消划词批注", t, (_e, cx) => this.clearDraft(cx), { size: 20, iconSize: 11 })),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(
            div()
              .flex_1()
              .min_w(0)
              .h(28)
              .px(8)
              .flex()
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.background)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Input.new(this.commentInput).h_full().text_size(12).text_color(t.foreground)),
          )
          .child(
            h_flex()
              .id("plan-add-comment")
              .h(28)
              .px(10)
              .flex_none()
              .items_center()
              .rounded(6)
              .bg(hasDraft ? t.selected : t.raised)
              .text_size(11.5)
              .text_color(hasDraft ? t.foreground : t.dim)
              .when(hasDraft, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
              .on_click((_e, cx) => hasDraft && this.addPendingComment(cx))
              .child("加入批注"),
          )
          .child(
            h_flex()
              .id("plan-send-now")
              .h(28)
              .px(10)
              .gap(4)
              .flex_none()
              .items_center()
              .rounded(6)
              .bg(hasDraft ? t.solid : t.raised)
              .text_size(11.5)
              .text_color(hasDraft ? t.solid_foreground : t.dim)
              .when(hasDraft, (el) => el.cursor_pointer().hover((s) => s.opacity(0.9)))
              .on_click((_e, cx) => hasDraft && this.sendDraftImmediately(cx))
              .child(svg("mods/plan/send.svg").size(11))
              .child("立即粘贴"),
          ),
      );
  }

  renderCommentCards(comments, t) {
    const colors = commentHighlightColors(t);
    return comments.map((c) => {
      const isSent = c.status === "sent";
      return v_flex()
        .id(c.id)
        .flex_none()
        .p(8)
        .gap(5)
        .rounded(7)
        .border_1()
        .border_color(isSent ? colors.sentBorder : colors.pendingBorder)
        .bg(t.surface)
        .child(
          h_flex()
            .gap(6)
            .items_center()
            .child(
              div()
                .px(5)
                .py(1)
                .rounded(4)
                .text_size(10.5)
                .bg(isSent ? colors.sent : colors.pending)
                .text_color(t.foreground)
                .child(isSent ? "已发送" : "待发送"),
            )
            .when(Boolean(c.stale), (el) =>
              el.child(
                div()
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .text_size(10.5)
                  .bg(`${t.blocked}26`)
                  .text_color(t.blocked)
                  .child("原文已变更"),
              ),
            )
            .child(div().flex_1())
            .child(
              iconBtn(`${c.id}-paste`, "mods/plan/send.svg", "粘贴这条到终端", t, (_e, cx) => this.pasteCommentsToTerminal([c], cx), {
                size: 20,
                iconSize: 11.5,
              }),
            )
            .child(
              iconBtn(`${c.id}-del`, "mods/plan/trash.svg", "删除批注", t, (_e, cx) => this.deleteComment(c.id, cx), {
                size: 20,
                iconSize: 11.5,
              }),
            ),
        )
        .child(
          div()
            .pl(7)
            .border_l(2)
            .border_color(t.border)
            .text_size(11.5)
            .text_color(t.dim)
            .child(truncateText(c.quote, 140)),
        )
        .child(
          div()
            .text_size(12)
            .text_color(t.foreground)
            .child(c.note),
        );
    });
  }

  renderFilePickerDrawer(t) {
    const spaceId = this.currentSpaceId();
    const pinned = getPinned(spaceId);
    const activeKey = this.activeFile ? fileKey(this.activeFile.path, this.activeFile.on) : "";

    const renderRow = (item, subtitle, prefix) => {
      const itemKey = fileKey(item.path, item.on);
      const selected = itemKey === activeKey;
      const isItemPinned = Boolean(
        pinned && pinned.path === item.path && (pinned.on ?? null) === (item.on ?? null),
      );
      return h_flex()
        .id(`plan-pick-${prefix}-${itemKey}`)
        .min_h(30)
        .px(8)
        .py(4)
        .gap(6)
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .when(selected, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.selectFile(item, cx))
        .child(svg("mods/plan/file-text.svg").size(13).flex_none().text_color(selected ? t.foreground : t.dim))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(div().truncate().text_size(12).text_color(t.foreground).child(item.name))
            .when(Boolean(subtitle), (el) =>
              el.child(div().truncate().text_size(10.5).text_color(t.dim).child(subtitle)),
            ),
        )
        .when(isItemPinned, (el) => el.child(svg("mods/plan/pin.svg").size(11).flex_none().text_color(t.accent)));
    };

    const pinnedItem = pinned
      ? {
          path: pinned.path,
          relPath: pinned.path,
          name: baseName(pinned.path),
          mtime: 0,
          on: pinned.on ?? null,
          source: "pinned",
        }
      : null;

    return v_flex()
      .id("plan-picker-drawer")
      .flex_none()
      .max_h(320)
      .overflow_y_scrollbar()
      .p(8)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      .bg(t.surface)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(
            h_flex()
              .id("plan-pick-local")
              .flex_1()
              .min_w(0)
              .h(28)
              .px(8)
              .gap(6)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.background)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.pickLocalFile(cx))
              .child(svg("mods/plan/folder.svg").size(13).flex_none().text_color(t.muted))
              .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child("选择本地 .md…")),
          )
          .child(
            h_flex()
              .id("plan-pick-copy-tpl")
              .flex_none()
              .h(28)
              .px(8)
              .gap(5)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.background)
              .cursor_pointer()
              .tooltip("复制标准 Plan 模板")
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.copyPlanTemplate(cx))
              .child(svg("mods/plan/copy.svg").size(12.5).flex_none().text_color(t.muted))
              .child(div().text_size(11.5).text_color(t.foreground).child("复制模板")),
          ),
      )
      .when(Boolean(pinnedItem), (el) =>
        el.child(
          v_flex()
            .gap(2)
            .child(div().px(4).pt(2).text_size(10.5).font_medium().text_color(t.dim).child("已固定到当前 Space"))
            .child(renderRow(pinnedItem, pinnedItem.path, "pinned")),
        ),
      )
      .child(
        v_flex()
          .gap(2)
          .child(div().px(4).pt(2).text_size(10.5).font_medium().text_color(t.dim).child("当前项目"))
          .when(this.projectFiles.length === 0, (el) =>
            el.child(div().px(8).py(4).text_size(11.5).text_color(t.dim).child("未发现项目内 Plan 文档")),
          )
          .children(this.projectFiles.map((f) => renderRow(f, f.relPath !== f.name ? f.relPath : "", "proj"))),
      )
      .when(this.globalLoading || this.globalGroups.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(2)
            .child(div().px(4).pt(4).text_size(10.5).font_medium().text_color(t.dim).child("Agent 全局目录"))
            .when(this.globalLoading && this.globalGroups.length === 0, (row) =>
              row.child(div().px(8).py(4).text_size(11.5).text_color(t.dim).child("正在扫描…")),
            )
            .children(
              this.globalGroups.map((g) => {
                const hasActive = Boolean(this.activeFile && g.files.some((f) => f.path === this.activeFile.path));
                const open = this.openGlobalGroups.has(g.id) || (hasActive && !this.closedGlobalGroups.has(g.id));
                return v_flex()
                  .gap(2)
                  .child(
                    h_flex()
                      .id(`plan-grp-${g.id}`)
                      .h(26)
                      .px(6)
                      .gap(5)
                      .items_center()
                      .rounded(5)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => {
                        if (open) {
                          this.openGlobalGroups.delete(g.id);
                          this.closedGlobalGroups.add(g.id);
                        } else {
                          this.openGlobalGroups.add(g.id);
                          this.closedGlobalGroups.delete(g.id);
                        }
                        cx.notify();
                      })
                      .child(svg(`mods/plan/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.dim))
                      .child(div().flex_1().text_size(12).text_color(t.muted).child(g.label))
                      .child(div().text_size(11).text_color(t.dim).child(`${g.files.length}`)),
                  )
                  .when(open, (grp) =>
                    grp.child(
                      v_flex().pl(10).gap(2).children(g.files.map((f) => renderRow(f, f.relPath !== f.name ? f.relPath : "", g.id))),
                    ),
                  );
              }),
            ),
        ),
      );
  }

  renderEmptyState(t) {
    const msg = this.loadError
      || (this.discovering || this.loading ? "正在加载 Plan 文档…" : "当前目录未找到 Plan Markdown 文档");
    return v_flex()
      .flex_1()
      .min_h(0)
      .items_center()
      .justify_center()
      .p(20)
      .gap(10)
      .child(svg("mods/plan/plan.svg").size(24).text_color(t.dim))
      .child(div().text_size(12.5).text_color(t.dim).text_center().child(msg))
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            h_flex()
              .id("plan-empty-pick")
              .h(28)
              .px(12)
              .gap(6)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.pickLocalFile(cx))
              .child(svg("mods/plan/folder.svg").size(13).text_color(t.muted))
              .child(div().text_size(12).text_color(t.foreground).child("手动选择 .md 文件")),
          )
          .child(
            h_flex()
              .id("plan-empty-copy-tpl")
              .h(28)
              .px(12)
              .gap(6)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.copyPlanTemplate(cx))
              .child(svg("mods/plan/copy.svg").size(12.5).text_color(t.muted))
              .child(div().text_size(12).text_color(t.foreground).child("复制 Plan 模板")),
          ),
      );
  }

  renderSidebarFooter(t) {
    const pending = this.comments.filter((c) => c.status !== "sent");
    const sent = this.comments.filter((c) => c.status === "sent");
    const total = this.comments.length;

    return v_flex()
      .flex_none()
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome)
      .when(Boolean(this.statusToast), (el) =>
        el.child(
          div()
            .px(10)
            .py(5)
            .border_b(1)
            .border_color(t.border)
            .text_size(11.5)
            .text_color(t.accent)
            .child(this.statusToast),
        ),
      )
      .when(total > 0 && this.commentsOpen, (el) =>
        el.child(
          v_flex()
            .id("plan-comments-drawer")
            .max_h(220)
            .overflow_y_scrollbar()
            .p(8)
            .gap(6)
            .border_b(1)
            .border_color(t.border)
            .bg(t.background)
            .children(this.renderCommentCards(this.comments, t)),
        ),
      )
      .when(total > 0, (el) =>
        el.child(
          h_flex()
            .h(38)
            .px(10)
            .gap(6)
            .items_center()
            .child(
              h_flex()
                .id("plan-toggle-comments")
                .flex_1()
                .min_w(0)
                .h(26)
                .px(6)
                .gap(5)
                .items_center()
                .rounded(6)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.commentsOpen = !this.commentsOpen;
                  cx.notify();
                })
                .child(svg(`mods/plan/chevron-${this.commentsOpen ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(`批注 ${pending.length} 待发 / ${sent.length} 已发`)),
            )
            .when(sent.length > 0, (row) =>
              row.child(
                h_flex()
                  .id("plan-clear-sent")
                  .flex_none()
                  .h(26)
                  .px(7)
                  .items_center()
                  .rounded(6)
                  .cursor_pointer()
                  .text_size(11.5)
                  .text_color(t.dim)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.clearSentComments(cx))
                  .child("清空已发"),
              ),
            )
            .when(pending.length > 0, (row) =>
              row.child(
                h_flex()
                  .id("plan-paste-all")
                  .flex_none()
                  .h(26)
                  .px(9)
                  .gap(4)
                  .items_center()
                  .rounded(6)
                  .bg(t.solid)
                  .text_size(11.5)
                  .font_medium()
                  .text_color(t.solid_foreground)
                  .cursor_pointer()
                  .hover((s) => s.opacity(0.9))
                  .on_click((_e, cx) => this.pasteCommentsToTerminal(pending, cx))
                  .child(svg("mods/plan/send.svg").size(11))
                  .child(`粘贴 (${pending.length})`),
              ),
            ),
        ),
      );
  }

  renderSubToolbar(t) {
    const mode = this.effectiveViewMode();
    const hasTasks = this.parsed.hasTasks;
    const pct = hasTasks ? Math.round((this.parsed.doneTasks / this.parsed.totalTasks) * 100) : 0;
    const rel = this.relTimeLabel || formatRelativeTime(this.lastUpdatedAt);
    const metaText = [rel, this.lastChangeSummary].filter(Boolean).join(" · ");

    const pill = (id, label, targetMode, disabledTip = "") => {
      const selected = mode === targetMode;
      const disabled = Boolean(disabledTip);
      return h_flex()
        .id(id)
        .h(22)
        .px(8)
        .flex_none()
        .items_center()
        .rounded(5)
        .text_size(11.5)
        .when(selected, (el) => el.bg(t.selected))
        .text_color(selected ? t.foreground : disabled ? t.dim : t.muted)
        .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .when(Boolean(disabledTip), (el) => el.tooltip(disabledTip))
        .on_click((_e, cx) => !disabled && this.setMode(targetMode, cx))
        .child(label);
    };

    return v_flex()
      .flex_none()
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .h(34)
          .px(10)
          .gap(4)
          .items_center()
          .child(pill("plan-mode-steps", "步骤", "steps", hasTasks ? "" : "当前文档暂无标准 - [ ] 复选框"))
          .child(pill("plan-mode-doc", "文档", "doc"))
          .child(pill("plan-mode-raw", "原文", "raw"))
          .when(Boolean(this.activeFile), (el) =>
            el.child(
              iconBtn(
                "plan-copy-path",
                this.copiedNotice ? "mods/plan/check.svg" : "mods/plan/copy.svg",
                this.copiedNotice ? "已复制路径" : "复制文件路径",
                t,
                (_e, cx) => this.copyFilePath(cx),
                { size: 22, iconSize: 12, color: this.copiedNotice ? t.done : t.dim },
              ),
            ),
          )
          .child(div().flex_1())
          .when(hasTasks, (el) =>
            el.child(
              div()
                .flex_none()
                .px(6)
                .py(1)
                .rounded(4)
                .bg(t.raised)
                .text_size(11)
                .text_color(this.parsed.doneTasks === this.parsed.totalTasks ? t.done : t.muted)
                .child(`${this.parsed.doneTasks}/${this.parsed.totalTasks}`),
            ),
          )
          .when(Boolean(metaText), (el) =>
            el.child(
              div()
                .min_w(0)
                .max_w(130)
                .truncate()
                .text_size(11)
                .text_color(this.lastChangeSummary ? t.accent : t.dim)
                .tooltip(metaText)
                .child(metaText),
            ),
          ),
      )
      .when(hasTasks, (el) =>
        el.child(
          div()
            .h(2)
            .w_full()
            .bg(t.raised)
            .child(div().h_full().w(`${pct}%`).bg(pct === 100 ? t.done : t.accent)),
        ),
      );
  }

  renderSidebar(t) {
    const spaceId = this.currentSpaceId();
    const pinned = getPinned(spaceId);
    const isPinned = Boolean(
      this.activeFile
      && pinned
      && pinned.path === this.activeFile.path
      && (pinned.on ?? null) === (this.activeFile.on ?? null),
    );
    const mode = this.effectiveViewMode();

    return v_flex()
      .id("plan")
      .size_full()
      .min_h(0)
      .rounded(10)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      .child(
        h_flex()
          .h(42)
          .flex_none()
          .px(12)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().font_semibold().flex_none().child("Plan"))
          .child(
            h_flex()
              .id("plan-file-btn")
              .flex_1()
              .min_w(0)
              .h(26)
              .px(8)
              .gap(5)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(this.pickerOpen ? t.accent : t.border)
              .bg(t.surface)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                this.pickerOpen = !this.pickerOpen;
                if (this.pickerOpen) {
                  this.loadGlobalGroups(cx);
                }
                cx.notify();
              })
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12)
                  .text_color(this.activeFile ? t.foreground : t.dim)
                  .child(this.activeFile ? this.activeFile.name : "选择 Plan…"),
              )
              .child(svg(`mods/plan/chevron-${this.pickerOpen ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim)),
          )
          .when(Boolean(this.activeFile), (el) =>
            el
              .child(
                iconBtn(
                  "plan-pin-btn",
                  isPinned ? "mods/plan/pin-off.svg" : "mods/plan/pin.svg",
                  isPinned ? "取消固定" : "固定到当前 Space",
                  t,
                  (_e, cx) => this.togglePin(cx),
                  { active: isPinned },
                ),
              )
              .child(
                iconBtn("plan-expand-btn", "mods/plan/expand.svg", "大窗口精读", t, () => this.openReaderDialog()),
              ),
          ),
      )
      .when(this.pickerOpen, (el) => el.child(this.renderFilePickerDrawer(t)))
      .when(Boolean(this.activeFile) && !this.loadError, (el) => el.child(this.renderSubToolbar(t)))
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .when(!this.activeFile || Boolean(this.loadError), (el) => el.child(this.renderEmptyState(t)))
          .when(Boolean(this.activeFile) && !this.loadError, (el) =>
            el.child(
              mode === "steps"
                ? this.renderStepsBody(t)
                : mode === "raw"
                  ? this.renderRawBody()
                  : this.renderMarkdownBody(t),
            ),
          ),
      )
      .when(Boolean(this.pendingSel) && mode === "doc", (el) => el.child(this.renderCommentComposer(t)))
      .child(this.renderSidebarFooter(t));
  }

  renderDialog(t) {
    const mode = getViewMode(this.currentSpaceId()) === "raw" ? "raw" : "doc";
    const pending = this.comments.filter((c) => c.status !== "sent");
    const sent = this.comments.filter((c) => c.status === "sent");
    const rel = this.relTimeLabel || formatRelativeTime(this.lastUpdatedAt);
    const metaText = [rel, this.lastChangeSummary].filter(Boolean).join(" · ");

    return v_flex()
      .id("plan-dialog")
      .size_full()
      .min_h(0)
      .rounded(10)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.pendingSel) {
          this.clearDraft(cx);
          this.handle.focus();
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .h(46)
          .flex_none()
          .px(14)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .bg(t.chrome)
          .child(svg("mods/plan/plan.svg").size(15).text_color(t.accent))
          .child(div().font_semibold().truncate().max_w(240).child(this.activeFile?.name ?? "Plan 精读"))
          .when(Boolean(this.activeFile), (el) =>
            el
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(this.activeFile.relPath || this.activeFile.path))
              .child(
                iconBtn(
                  "plan-dlg-copy",
                  this.copiedNotice ? "mods/plan/check.svg" : "mods/plan/copy.svg",
                  this.copiedNotice ? "已复制路径" : "复制路径",
                  t,
                  (_e, cx) => this.copyFilePath(cx),
                  { color: this.copiedNotice ? t.done : t.dim },
                ),
              ),
          )
          .when(!this.activeFile, (el) => el.child(div().flex_1()))
          .when(this.parsed.hasTasks, (el) =>
            el.child(
              div()
                .px(7)
                .py(2)
                .rounded(5)
                .bg(t.raised)
                .text_size(11.5)
                .text_color(this.parsed.doneTasks === this.parsed.totalTasks ? t.done : t.muted)
                .child(`${this.parsed.doneTasks}/${this.parsed.totalTasks}`),
            ),
          )
          .when(Boolean(metaText), (el) =>
            el.child(div().text_size(11.5).text_color(this.lastChangeSummary ? t.accent : t.dim).child(metaText)),
          )
          .child(
            h_flex()
              .id("plan-dlg-mode-doc")
              .h(24)
              .px(8)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .when(mode === "doc", (el) => el.bg(t.selected))
              .text_size(11.5)
              .text_color(mode === "doc" ? t.foreground : t.muted)
              .on_click((_e, cx) => this.setMode("doc", cx))
              .child("文档"),
          )
          .child(
            h_flex()
              .id("plan-dlg-mode-raw")
              .h(24)
              .px(8)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .when(mode === "raw", (el) => el.bg(t.selected))
              .text_size(11.5)
              .text_color(mode === "raw" ? t.foreground : t.muted)
              .on_click((_e, cx) => this.setMode("raw", cx))
              .child("原文"),
          )
          .child(
            iconBtn("plan-dlg-outline", "mods/plan/file-text.svg", "显示/隐藏目录大纲", t, (_e, cx) => {
              this.outlineCollapsed = !this.outlineCollapsed;
              cx.notify();
            }, { active: !this.outlineCollapsed }),
          )
          .child(
            iconBtn("plan-dlg-review", "mods/plan/send.svg", "显示/隐藏批注栏", t, (_e, cx) => {
              this.reviewCollapsed = !this.reviewCollapsed;
              cx.notify();
            }, { active: !this.reviewCollapsed }),
          )
          .child(
            iconBtn("plan-dlg-close", "mods/plan/close.svg", "关闭 (Esc)", t, () => {
              if (this.overlayId) closeOverlay(this.overlayId);
            }),
          ),
      )
      .when(Boolean(this.statusToast), (el) =>
        el.child(
          div()
            .px(14)
            .py(6)
            .border_b(1)
            .border_color(t.border)
            .bg(t.surface)
            .text_size(12)
            .text_color(t.accent)
            .child(this.statusToast),
        ),
      )
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .when(!this.outlineCollapsed, (el) =>
            el.child(
              v_flex()
                .id("plan-dlg-toc")
                .w(216)
                .flex_none()
                .h_full()
                .overflow_y_scrollbar()
                .border_r(1)
                .border_color(t.border)
                .bg(t.chrome)
                .p(8)
                .gap(3)
                .child(
                  h_flex()
                    .id("plan-toc-all")
                    .h(28)
                    .px(8)
                    .items_center()
                    .rounded(6)
                    .cursor_pointer()
                    .when(!this.selectedSectionId, (el) => el.bg(t.selected))
                    .text_size(12)
                    .font_medium()
                    .text_color(!this.selectedSectionId ? t.foreground : t.muted)
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      this.selectedSectionId = null;
                      cx.notify();
                    })
                    .child("全部章节"),
                )
                .children(
                  this.parsed.sections.map((sec) => {
                    const active = this.selectedSectionId === sec.id;
                    const indent = Math.max(0, sec.level - 1) * 10;
                    return h_flex()
                      .id(`plan-toc-${sec.id}`)
                      .min_h(26)
                      .pl(8 + indent)
                      .pr(6)
                      .py(3)
                      .gap(4)
                      .items_center()
                      .rounded(6)
                      .cursor_pointer()
                      .when(active, (el) => el.bg(t.selected))
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => {
                        this.selectedSectionId = sec.id;
                        if (mode !== "doc") this.setMode("doc", cx);
                        else cx.notify();
                      })
                      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(active ? t.foreground : t.muted).child(sec.title))
                      .when(sec.totalTasks > 0, (row) =>
                        row.child(div().text_size(10.5).text_color(sec.doneTasks === sec.totalTasks ? t.done : t.dim).child(`${sec.doneTasks}/${sec.totalTasks}`)),
                      );
                  }),
                ),
            ),
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .min_h(0)
              .h_full()
              .when(!this.activeFile || Boolean(this.loadError), (el) => el.child(this.renderEmptyState(t)))
              .when(Boolean(this.activeFile) && !this.loadError, (el) =>
                el
                  .child(mode === "raw" ? this.renderRawBody() : this.renderMarkdownBody(t))
                  .when(Boolean(this.pendingSel) && mode === "doc", (inner) => inner.child(this.renderCommentComposer(t))),
              ),
          )
          .when(!this.reviewCollapsed, (el) =>
            el.child(
              v_flex()
                .w(292)
                .flex_none()
                .h_full()
                .border_l(1)
                .border_color(t.border)
                .bg(t.chrome)
                .child(
                  h_flex()
                    .h(38)
                    .px(12)
                    .items_center()
                    .border_b(1)
                    .border_color(t.border)
                    .child(div().font_semibold().text_size(12.5).child(`批注 (${this.comments.length})`))
                    .child(div().flex_1())
                    .when(sent.length > 0, (row) =>
                      row.child(
                        h_flex()
                          .id("plan-dlg-clear-sent")
                          .h(24)
                          .px(8)
                          .items_center()
                          .rounded(5)
                          .cursor_pointer()
                          .text_size(11.5)
                          .text_color(t.dim)
                          .hover((s) => s.bg(t.hover).text_color(t.foreground))
                          .on_click((_e, cx) => this.clearSentComments(cx))
                          .child("清空已发"),
                      ),
                    ),
                )
                .child(
                  v_flex()
                    .id("plan-dlg-comments")
                    .flex_1()
                    .min_h(0)
                    .overflow_y_scrollbar()
                    .p(10)
                    .gap(8)
                    .when(this.comments.length === 0, (empty) =>
                      empty.child(
                        div()
                          .p(12)
                          .text_size(12)
                          .text_color(t.dim)
                          .child("在中间文档视图划选文本即可添加批注，支持攒多条后统一粘贴给终端里的 Agent。"),
                      ),
                    )
                    .children(this.renderCommentCards(pending, t))
                    .children(this.renderCommentCards(sent, t)),
                )
                .when(pending.length > 0, (el) =>
                  el.child(
                    div()
                      .p(10)
                      .border_t(1)
                      .border_color(t.border)
                      .child(
                        h_flex()
                          .id("plan-dlg-paste-all")
                          .h(32)
                          .gap(6)
                          .items_center()
                          .justify_center()
                          .rounded(7)
                          .bg(t.solid)
                          .text_size(12)
                          .font_medium()
                          .text_color(t.solid_foreground)
                          .cursor_pointer()
                          .hover((s) => s.opacity(0.9))
                          .on_click((_e, cx) => this.pasteCommentsToTerminal(pending, cx))
                          .child(svg("mods/plan/send.svg").size(13))
                          .child(`粘贴全部待发到终端 (${pending.length})`),
                      ),
                  ),
                ),
            ),
          ),
      );
  }

  render(cx) {
    const t = theme();
    if (!checking()) {
      recordFocusedTerminal();
      const loc = getLocation();
      const key = `${loc.spaceId ?? ""}|${loc.on ?? ""}|${loc.cwd}`;
      const rev = getSharedRev();
      const panelActive = this.isOverlay || this.isPanelActive();
      const darkChanged = isDarkTheme(t) !== this.editorDark;

      if (key !== this.locKey || (panelActive && !this.wasPanelActive)) {
        const keyChanged = key !== this.locKey;
        this.loc = loc;
        this.locKey = key;
        this.wasPanelActive = panelActive;
        let cacheHit = false;
        if (keyChanged) {
          cacheHit = this.restoreFromCache(key);
        }
        if (panelActive) {
          cx.spawn(async (cx) => {
            await cx.sleep(0);
            if (this.closed || this.locKey !== key) return;
            if (keyChanged && !this.draftText) {
              this.commentInput?.set_value("");
            }
            if (cacheHit) {
              this.safeSyncEditorValue();
              cx.notify();
            }
            await this.discoverAndLoad(cx, { silent: cacheHit, fromRender: true });
          });
        }
      } else {
        this.wasPanelActive = panelActive;
        if (rev !== this.lastSharedRev) {
          this.lastSharedRev = rev;
          cx.spawn(async (cx) => {
            await cx.sleep(0);
            if (this.closed) return;
            this.applySharedChanges(cx);
          });
        } else if (panelActive && this.isRawMode() && (!this.editorState || darkChanged) && !this.editorSyncPending) {
          this.editorSyncPending = true;
          cx.spawn(async (cx) => {
            try {
              await cx.sleep(0);
              if (this.closed) return;
              this.safeSyncEditorValue();
              cx.notify();
            } finally {
              this.editorSyncPending = false;
            }
          });
        } else if (!this.isRawMode() && this.editorState && !this.editorSyncPending) {
          this.editorSyncPending = true;
          cx.spawn(async (cx) => {
            try {
              await cx.sleep(0);
              if (this.closed) return;
              this.safeSyncEditorValue();
            } finally {
              this.editorSyncPending = false;
            }
          });
        }
      }
    }
    return this.isOverlay ? this.renderDialog(t) : this.renderSidebar(t);
  }
}
