export const LINKED_REPOS_STORAGE_KEY = "vertical-changes.linkedRepos.v1";
export const LINKED_REPOS_SHARED_KEY = "space.linkedRepos";

export function normalizeMachine(on) {
  if (typeof on !== "string") return null;
  const trimmed = on.trim();
  return trimmed ? trimmed : null;
}

export function normalizeRepoPath(path) {
  if (typeof path !== "string") return "";
  let p = path.trim();
  if (!p) return "";
  while (p.length > 1 && p.endsWith("/")) {
    p = p.slice(0, -1);
  }
  return p;
}

export function repoKey(path, on = null) {
  const normPath = normalizeRepoPath(path);
  if (!normPath) return "";
  const machine = normalizeMachine(on);
  return `${machine ?? "local"}:${normPath}`;
}

export function repoDisplayName(path) {
  const norm = normalizeRepoPath(path);
  if (!norm) return "";
  if (norm === "/") return "/";
  const parts = norm.split("/").filter(Boolean);
  return parts[parts.length - 1] || norm;
}

export function formatRepoLabel(path, on = null) {
  const name = repoDisplayName(path);
  const machine = normalizeMachine(on);
  return machine ? `${name} @${machine}` : name;
}

export function sanitizeRepoRef(ref) {
  if (!ref || typeof ref !== "object") return null;
  const path = normalizeRepoPath(ref.path ?? ref.root);
  if (!path) return null;
  const on = normalizeMachine(ref.on ?? ref.machine);
  return { path, on };
}

export function sanitizeLinkedReposMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, list] of Object.entries(raw)) {
    if (typeof k !== "string" || !k.includes(":") || !Array.isArray(list)) continue;
    const colon = k.indexOf(":");
    const rawMachine = k.slice(0, colon);
    const rawPath = k.slice(colon + 1);
    const normKey = repoKey(rawPath, rawMachine === "local" ? null : rawMachine);
    if (!normKey) continue;
    const existing = out[normKey] ?? [];
    const seen = new Set([normKey, ...existing.map((r) => repoKey(r.path, r.on))]);
    const clean = [...existing];
    for (const item of list) {
      const ref = sanitizeRepoRef(item);
      if (!ref) continue;
      const itemKey = repoKey(ref.path, ref.on);
      if (!itemKey || seen.has(itemKey)) continue;
      seen.add(itemKey);
      clean.push(ref);
    }
    if (clean.length) out[normKey] = clean;
  }
  return out;
}

export function hasDirectedLink(map, fromRef, toRef) {
  const from = sanitizeRepoRef(fromRef);
  const to = sanitizeRepoRef(toRef);
  if (!from || !to) return false;
  const fromKey = repoKey(from.path, from.on);
  const toKey = repoKey(to.path, to.on);
  if (!fromKey || !toKey || fromKey === toKey) return false;
  const list = map?.[fromKey];
  if (!Array.isArray(list)) return false;
  return list.some((item) => {
    const ref = sanitizeRepoRef(item);
    return ref && repoKey(ref.path, ref.on) === toKey;
  });
}

export function getLinkedRepos(map, primaryRef) {
  const primary = sanitizeRepoRef(primaryRef);
  if (!primary) return [];
  const primaryKey = repoKey(primary.path, primary.on);
  const list = map?.[primaryKey];
  if (!Array.isArray(list)) return [];
  const seen = new Set([primaryKey]);
  const result = [];
  for (const item of list) {
    const ref = sanitizeRepoRef(item);
    if (!ref) continue;
    const key = repoKey(ref.path, ref.on);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push({
      path: ref.path,
      on: ref.on,
      key,
      name: repoDisplayName(ref.path),
      label: formatRepoLabel(ref.path, ref.on),
      bidirectional: hasDirectedLink(map, ref, primary),
    });
  }
  return result;
}

function appendDirected(map, fromRef, toRef) {
  const fromKey = repoKey(fromRef.path, fromRef.on);
  const toKey = repoKey(toRef.path, toRef.on);
  if (!fromKey || !toKey || fromKey === toKey) return map;
  const existing = Array.isArray(map[fromKey]) ? map[fromKey] : [];
  if (existing.some((item) => {
    const ref = sanitizeRepoRef(item);
    return ref && repoKey(ref.path, ref.on) === toKey;
  })) {
    return map;
  }
  return {
    ...map,
    [fromKey]: [...existing, { path: toRef.path, on: toRef.on }],
  };
}

function removeDirected(map, fromRef, toRef) {
  const fromKey = repoKey(fromRef.path, fromRef.on);
  const toKey = repoKey(toRef.path, toRef.on);
  if (!fromKey || !toKey) return map;
  const existing = map[fromKey];
  if (!Array.isArray(existing)) return map;
  const filtered = existing.filter((item) => {
    const ref = sanitizeRepoRef(item);
    return ref && repoKey(ref.path, ref.on) !== toKey;
  });
  if (filtered.length === existing.length) return map;
  const next = { ...map };
  if (filtered.length) next[fromKey] = filtered;
  else delete next[fromKey];
  return next;
}

export function linkRepo(map, primaryRef, targetRef, { bidirectional = true } = {}) {
  const primary = sanitizeRepoRef(primaryRef);
  const target = sanitizeRepoRef(targetRef);
  if (!primary || !target) return map;
  if (repoKey(primary.path, primary.on) === repoKey(target.path, target.on)) return map;
  let next = appendDirected(map ?? {}, primary, target);
  if (bidirectional) {
    next = appendDirected(next, target, primary);
  }
  return next;
}

export function unlinkRepo(map, primaryRef, targetRef, { removeReverse = true } = {}) {
  const primary = sanitizeRepoRef(primaryRef);
  const target = sanitizeRepoRef(targetRef);
  if (!primary || !target) return map;
  const wasBidirectional = hasDirectedLink(map, primary, target) && hasDirectedLink(map, target, primary);
  let next = removeDirected(map ?? {}, primary, target);
  if (removeReverse && wasBidirectional) {
    next = removeDirected(next, target, primary);
  }
  return next;
}

export function toggleBidirectional(map, primaryRef, targetRef) {
  const primary = sanitizeRepoRef(primaryRef);
  const target = sanitizeRepoRef(targetRef);
  if (!primary || !target) return map;
  if (!hasDirectedLink(map, primary, target)) return map;
  if (hasDirectedLink(map, target, primary)) {
    return removeDirected(map, target, primary);
  }
  return appendDirected(map, target, primary);
}

export function spaceEffectiveFolder(space, panesList = []) {
  if (!space || typeof space !== "object") return "";
  const tabs = Array.isArray(space.tabs) ? space.tabs : [];
  if (tabs.length && Array.isArray(panesList) && panesList.length) {
    const activeTab = tabs.find((t) => t?.active);
    if (activeTab?.id) {
      const activePane = panesList.find((p) => p?.tab === activeTab.id && typeof p.cwd === "string" && p.cwd.trim());
      if (activePane) return normalizeRepoPath(activePane.cwd);
    }
    const tabIds = new Set(tabs.map((t) => t?.id).filter(Boolean));
    const anyPane = panesList.find((p) => tabIds.has(p?.tab) && typeof p.cwd === "string" && p.cwd.trim());
    if (anyPane) return normalizeRepoPath(anyPane.cwd);
  }
  return normalizeRepoPath(space.folder);
}

export function buildSpaceCandidates(spacesList, primaryRef, linkedList = [], resolvedRoots = null, panesList = []) {
  const primary = sanitizeRepoRef(primaryRef);
  const excluded = new Set();
  if (primary) excluded.add(repoKey(primary.path, primary.on));
  for (const item of linkedList ?? []) {
    const ref = sanitizeRepoRef(item);
    if (ref) excluded.add(repoKey(ref.path, ref.on));
  }
  const out = [];
  for (const s of spacesList ?? []) {
    if (!s || typeof s !== "object") continue;
    const effectiveFolder = spaceEffectiveFolder(s, panesList);
    const rawPath = (resolvedRoots && s.id && resolvedRoots.get?.(s.id)) || effectiveFolder;
    const ref = sanitizeRepoRef({ path: rawPath, on: s.machine ?? null });
    if (!ref) continue;
    const key = repoKey(ref.path, ref.on);
    if (!key || excluded.has(key)) continue;
    excluded.add(key);
    out.push({
      path: ref.path,
      on: ref.on,
      key,
      name: repoDisplayName(ref.path),
      label: formatRepoLabel(ref.path, ref.on),
      spaceName: typeof s.name === "string" && s.name.trim() ? s.name.trim() : repoDisplayName(ref.path),
    });
  }
  return out;
}

export function loadLinkedReposMap(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem?.(LINKED_REPOS_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeLinkedReposMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveLinkedReposMap(map, storage = globalThis.localStorage) {
  const clean = sanitizeLinkedReposMap(map);
  try {
    storage?.setItem?.(LINKED_REPOS_STORAGE_KEY, JSON.stringify(clean));
  } catch {}
  return clean;
}