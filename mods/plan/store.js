import { spaces, panes, terminals, focused, shared, setShared } from "herdr";

const PINNED_KEY = "plan.pinnedBySpace";
const COMMENTS_KEY = "plan.commentsByFile";
const MODE_KEY = "plan.viewModeBySpace";
const SHARED_KEY = "plan.state";

// Keep volatile session state (manual selection and last terminal per space) in memory
// via shared/Symbol so sidebar and dialog overlay stay synchronized without polluting disk.
const SESSION = globalThis[Symbol.for("herdr.plan.session.v1")] ??= {
  manualBySpace: {},
  terminalBySpace: {},
};

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function fileKey(path, on = null) {
  if (!path) return "";
  return `${on ?? "local"}:${path}`;
}

export function getSharedRev() {
  const s = shared(SHARED_KEY);
  return typeof s?.rev === "number" ? s.rev : 0;
}

export function bumpSharedState(patch = {}) {
  const prev = shared(SHARED_KEY);
  const nextRev = (typeof prev?.rev === "number" ? prev.rev : 0) + 1;
  setShared(SHARED_KEY, {
    ...(prev && typeof prev === "object" ? prev : {}),
    ...patch,
    rev: nextRev,
  });
}

export function getPinned(spaceId) {
  if (!spaceId) return null;
  const map = readJson(PINNED_KEY, {});
  const entry = map[spaceId];
  return entry?.path ? { path: entry.path, on: entry.on ?? null } : null;
}

export function setPinned(spaceId, fileRef) {
  if (!spaceId) return;
  const map = readJson(PINNED_KEY, {});
  if (fileRef?.path) {
    map[spaceId] = { path: fileRef.path, on: fileRef.on ?? null };
  } else {
    delete map[spaceId];
  }
  writeJson(PINNED_KEY, map);
  bumpSharedState();
}

export function getManualActive(spaceId) {
  if (!spaceId) return null;
  return SESSION.manualBySpace[spaceId] ?? null;
}

export function setManualActive(spaceId, fileRef) {
  if (!spaceId) return;
  if (fileRef?.path) {
    SESSION.manualBySpace[spaceId] = { path: fileRef.path, on: fileRef.on ?? null };
  } else {
    delete SESSION.manualBySpace[spaceId];
  }
  bumpSharedState();
}

export function getViewMode(spaceId) {
  const key = spaceId || "_default";
  const map = readJson(MODE_KEY, {});
  const mode = map[key];
  return mode === "steps" || mode === "doc" || mode === "raw" ? mode : "steps";
}

export function setViewMode(spaceId, mode) {
  const key = spaceId || "_default";
  const map = readJson(MODE_KEY, {});
  map[key] = mode;
  writeJson(MODE_KEY, map);
  bumpSharedState();
}

export function getComments(key) {
  if (!key) return [];
  const map = readJson(COMMENTS_KEY, {});
  const list = map[key];
  return Array.isArray(list) ? list : [];
}

export function setComments(key, comments) {
  if (!key) return;
  const map = readJson(COMMENTS_KEY, {});
  if (comments && comments.length) {
    map[key] = comments;
  } else {
    delete map[key];
  }
  writeJson(COMMENTS_KEY, map);
  bumpSharedState();
}

/**
 * Remembers the currently focused terminal per space so clicking the Plan panel
 * or dialog does not lose track of where feedback should be pasted.
 */
export function recordFocusedTerminal() {
  const f = focused();
  if (!f?.space || !f?.terminal) return;
  SESSION.terminalBySpace[f.space] = {
    terminal: f.terminal,
    pane: f.pane ?? null,
  };
}

/**
 * Finds the best terminal pane in the given space to receive pasted feedback.
 * @param {string | null} spaceId
 * @returns {{ terminal: string, pane: string | null } | null}
 */
export function resolveTargetTerminal(spaceId) {
  const liveTerms = new Map(terminals().map((t) => [t.address, t]));
  const allPanes = panes();
  const paneById = new Map(allPanes.map((p) => [p.pane, p]));
  const space = spaces().find((s) => (spaceId ? s.id === spaceId : s.active)) ?? spaces().find((s) => s.active);

  if (space) {
    const remembered = SESSION.terminalBySpace[space.id];
    if (remembered?.terminal && liveTerms.has(remembered.terminal)) {
      if (!remembered.pane || paneById.has(remembered.pane)) {
        return remembered;
      }
    }

    const activeTab = space.tabs.find((t) => t.active);
    if (activeTab) {
      const tabPanes = allPanes.filter((p) => p.tab === activeTab.id && p.terminal && liveTerms.has(p.terminal));
      const agentPane = tabPanes.find((p) => p.program?.agent || p.status != null);
      if (agentPane) return { terminal: agentPane.terminal, pane: agentPane.pane };
      if (tabPanes[0]) return { terminal: tabPanes[0].terminal, pane: tabPanes[0].pane };
    }

    const spaceTabIds = new Set(space.tabs.map((t) => t.id));
    const spacePanes = allPanes.filter((p) => spaceTabIds.has(p.tab) && p.terminal && liveTerms.has(p.terminal));
    const anyAgent = spacePanes.find((p) => p.program?.agent || p.status != null);
    if (anyAgent) return { terminal: anyAgent.terminal, pane: anyAgent.pane };
    if (spacePanes[0]) return { terminal: spacePanes[0].terminal, pane: spacePanes[0].pane };
  }

  const f = focused();
  if (f?.terminal && liveTerms.has(f.terminal)) {
    return { terminal: f.terminal, pane: f.pane ?? null };
  }
  return null;
}
