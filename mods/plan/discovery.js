import { spaces, panes, focused, exec, home } from "herdr";

const MAX_GROUP_ITEMS = 25;
const GLOBAL_CACHE_TTL_MS = 60_000;

let globalCache = {
  fetchedAt: 0,
  groups: [],
  pending: null,
};

export function baseName(filePath) {
  if (!filePath) return "";
  const clean = filePath.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function dirName(filePath) {
  if (!filePath) return "";
  const clean = filePath.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx) : idx === 0 ? "/" : "";
}

/**
 * Returns the active Herdr space, machine target, and working directory.
 * Guards against transient space-switch frames where focused() still points
 * to the previous space.
 */
export function getLocation() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const allPanes = panes();
  const focusMatchesSpace = Boolean(f && (!space || f.space === space.id));

  let cwd = "";
  if (focusMatchesSpace) {
    const pane = f.pane ? allPanes.find((p) => p.pane === f.pane) : null;
    cwd = pane?.cwd || f.cwd || "";
  }
  if (!cwd && space) {
    const activeTab = space.tabs?.find((t) => t.active);
    if (activeTab) {
      const tabPane = allPanes.find((p) => p.tab === activeTab.id && p.cwd)
        ?? allPanes.find((p) => p.tab === activeTab.id);
      cwd = tabPane?.cwd || "";
    }
  }
  if (!cwd) {
    cwd = space?.folder || "";
  }

  const on = focusMatchesSpace && f?.pane === null
    ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null)
    : space?.machine ?? null;

  return {
    cwd,
    on,
    spaceId: space?.id ?? null,
    spaceName: space?.name ?? "",
  };
}

function buildEntries(rawPairs, on, source, rootPrefix = "") {
  const items = [];
  const seen = new Set();
  for (const [mtime, path] of rawPairs) {
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const relPath = rootPrefix && path.startsWith(rootPrefix)
      ? path.slice(rootPrefix.length).replace(/^\/+/, "")
      : path;
    items.push({
      path,
      relPath,
      name: baseName(path),
      mtime: Number(mtime) || 0,
      on,
      source,
    });
  }
  items.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  return items;
}

// Single-invocation project scan: resolves git toplevel, lists watchable plan
// dirs, and stats all candidate Markdown files in one batch call.
const FAST_PROJECT_SCRIPT = `
cwd="$1"
root=$(git -C "$cwd" --no-optional-locks rev-parse --show-toplevel 2>/dev/null)
[ -n "$root" ] || root="$cwd"
printf "ROOT\\t%s\\n" "$root"
set --
for d in docs/plans plans .plans; do
  if [ -d "$root/$d" ]; then
    printf "WATCH\\t%s\\n" "$root/$d"
    for f in "$root/$d"/*.md; do
      [ -f "$f" ] && set -- "$@" "$f"
    done
  fi
done
for f in PLAN.md plan.md docs/PLAN.md docs/plan.md; do
  [ -f "$root/$f" ] && set -- "$@" "$root/$f"
done
[ "$#" -gt 0 ] || exit 0
if stat -f "FILE	%m	%N" "$1" >/dev/null 2>&1; then
  stat -f "FILE	%m	%N" "$@" 2>/dev/null
elif stat -c "FILE	%Y	%n" "$1" >/dev/null 2>&1; then
  stat -c "FILE	%Y	%n" "$@" 2>/dev/null
else
  for f in "$@"; do printf "FILE\\t0\\t%s\\n" "$f"; done
fi
`;

const FAST_GLOBAL_SCRIPT = `
dir="$1"
depth="$2"
pattern="$3"
[ -d "$dir" ] || exit 0
if stat -f "%m" "$dir" >/dev/null 2>&1; then
  find "$dir" -maxdepth "$depth" -type f -iname "$pattern" -exec stat -f "%m	%N" {} + 2>/dev/null
elif stat -c "%Y" "$dir" >/dev/null 2>&1; then
  find "$dir" -maxdepth "$depth" -type f -iname "$pattern" -exec stat -c "%Y	%n" {} + 2>/dev/null
else
  find "$dir" -maxdepth "$depth" -type f -iname "$pattern" 2>/dev/null | while IFS= read -r f; do
    printf "0\\t%s\\n" "$f"
  done
fi
`;

async function scanGlobalDir(label, dir, depth, pattern) {
  try {
    const r = await exec("sh", ["-c", FAST_GLOBAL_SCRIPT, "plan-global", dir, String(depth), pattern], { on: null });
    if (r.code !== 0 || !r.stdout) return null;
    const pairs = [];
    for (const line of r.stdout.split("\n")) {
      if (!line) continue;
      const tab = line.indexOf("\t");
      if (tab < 0) continue;
      pairs.push([line.slice(0, tab), line.slice(tab + 1)]);
    }
    const files = buildEntries(pairs, null, label).slice(0, MAX_GROUP_ITEMS);
    if (!files.length) return null;
    return { id: label.toLowerCase(), label, dir, files };
  } catch {
    return null;
  }
}

/**
 * Discovers project plan files on the active machine using a single shell batch call.
 * @param {{ cwd: string, on: string | null }} location
 */
export async function discoverProjectPlans({ cwd, on }) {
  if (!cwd) {
    return { root: "", projectFiles: [], watchDirs: [] };
  }

  let root = cwd;
  let projectFiles = [];
  const watchDirs = [];

  try {
    const r = await exec("sh", ["-c", FAST_PROJECT_SCRIPT, "plan-fast", cwd], { on });
    if (r.code === 0 && r.stdout) {
      const pairs = [];
      for (const line of r.stdout.split("\n")) {
        if (!line) continue;
        const firstTab = line.indexOf("\t");
        if (firstTab < 0) continue;
        const kind = line.slice(0, firstTab);
        const rest = line.slice(firstTab + 1);
        if (kind === "ROOT" && rest) {
          root = rest;
        } else if (kind === "WATCH" && rest) {
          watchDirs.push(rest);
        } else if (kind === "FILE") {
          const secondTab = rest.indexOf("\t");
          if (secondTab >= 0) {
            pairs.push([rest.slice(0, secondTab), rest.slice(secondTab + 1)]);
          }
        }
      }
      const prefix = root.endsWith("/") ? root : `${root}/`;
      projectFiles = buildEntries(pairs, on, "project", prefix);
    }
  } catch {}

  return { root, projectFiles, watchDirs };
}

/**
 * Lazily scans local agent global plan directories with a 60s in-memory TTL cache.
 */
export async function discoverGlobalPlans({ force = false } = {}) {
  const now = Date.now();
  if (!force && globalCache.fetchedAt > 0 && now - globalCache.fetchedAt < GLOBAL_CACHE_TTL_MS) {
    return globalCache.groups;
  }
  if (globalCache.pending) {
    return globalCache.pending;
  }

  const userHome = home();
  if (!userHome) return [];

  const groupConfigs = [
    ["Claude", `${userHome}/.claude/plans`, 2, "*.md"],
    ["Codex", `${userHome}/.codex/plans`, 4, "*.md"],
    ["Antigravity", `${userHome}/.gemini/antigravity-cli/brain`, 2, "*plan*.md"],
  ];

  globalCache.pending = Promise.all(
    groupConfigs.map(([label, dir, depth, pattern]) => scanGlobalDir(label, dir, depth, pattern)),
  )
    .then((groups) => {
      const filtered = groups.filter(Boolean);
      globalCache = { fetchedAt: Date.now(), groups: filtered, pending: null };
      return filtered;
    })
    .catch(() => {
      globalCache.pending = null;
      return globalCache.groups;
    });

  return globalCache.pending;
}

export async function discoverPlans({ cwd, on }) {
  const [proj, globalGroups] = await Promise.all([
    discoverProjectPlans({ cwd, on }),
    discoverGlobalPlans(),
  ]);
  return { ...proj, globalGroups };
}

function findEntryByRef(ref, projectFiles, globalGroups) {
  if (!ref?.path) return null;
  const targetOn = ref.on ?? null;
  const inProject = projectFiles.find((f) => f.path === ref.path && (f.on ?? null) === targetOn);
  if (inProject) return inProject;
  for (const g of globalGroups) {
    const found = g.files.find((f) => f.path === ref.path && (f.on ?? null) === targetOn);
    if (found) return found;
  }
  return {
    path: ref.path,
    relPath: ref.path,
    name: baseName(ref.path),
    mtime: 0,
    on: targetOn,
    source: "custom",
  };
}

/**
 * Resolves the active plan according to priority:
 * 1) Space-pinned file > 2) Manual selection in current space > 3) Latest project file > 4) null.
 */
export function resolveActivePlan({ pinned, manual, projectFiles, globalGroups }) {
  if (pinned?.path) {
    return findEntryByRef(pinned, projectFiles, globalGroups);
  }
  if (manual?.path) {
    const found = findEntryByRef(manual, projectFiles, globalGroups);
    if (found) return found;
  }
  return projectFiles[0] ?? null;
}
