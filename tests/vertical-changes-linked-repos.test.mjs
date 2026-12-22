import test from "node:test";
import assert from "node:assert/strict";
import {
  LINKED_REPOS_STORAGE_KEY,
  normalizeRepoPath,
  repoKey,
  repoDisplayName,
  formatRepoLabel,
  sanitizeLinkedReposMap,
  hasDirectedLink,
  getLinkedRepos,
  linkRepo,
  unlinkRepo,
  toggleBidirectional,
  buildSpaceCandidates,
  spaceEffectiveFolder,
  loadLinkedReposMap,
  saveLinkedReposMap,
} from "../mods/vertical-changes/linked-repos.js";

const sorcery = { path: "/Users/wenhai/Code/sorcery", on: null };
const firebolt = { path: "/Users/wenhai/Code/firebolt/", on: null };
const dobby = { path: "/Users/wenhai/Code/dobby", on: "devbox" };

test("path normalization and repoKey strip trailing slashes and preserve root", () => {
  assert.equal(normalizeRepoPath("/Users/wenhai/Code/sorcery///"), "/Users/wenhai/Code/sorcery");
  assert.equal(normalizeRepoPath("/"), "/");
  assert.equal(normalizeRepoPath("   "), "");
  assert.equal(repoKey("/Users/wenhai/Code/sorcery/", null), "local:/Users/wenhai/Code/sorcery");
  assert.equal(repoKey("/Users/wenhai/Code/dobby/", "devbox"), "devbox:/Users/wenhai/Code/dobby");
  assert.equal(repoDisplayName("/Users/wenhai/Code/sorcery/"), "sorcery");
  assert.equal(formatRepoLabel("/Users/wenhai/Code/dobby", "devbox"), "dobby @devbox");
});

test("linkRepo supports bidirectional and one-way links and ignores self-links", () => {
  let map = {};
  map = linkRepo(map, sorcery, sorcery, { bidirectional: true });
  assert.deepEqual(map, {});

  // Bidirectional: sorcery <-> firebolt
  map = linkRepo(map, sorcery, firebolt, { bidirectional: true });
  assert.equal(hasDirectedLink(map, sorcery, firebolt), true);
  assert.equal(hasDirectedLink(map, firebolt, sorcery), true);

  // One-way: sorcery -> dobby
  map = linkRepo(map, sorcery, dobby, { bidirectional: false });
  assert.equal(hasDirectedLink(map, sorcery, dobby), true);
  assert.equal(hasDirectedLink(map, dobby, sorcery), false);

  const sorceryLinks = getLinkedRepos(map, sorcery);
  assert.equal(sorceryLinks.length, 2);
  assert.deepEqual(
    sorceryLinks.map((r) => [r.name, r.bidirectional]),
    [["firebolt", true], ["dobby", false]],
  );

  // firebolt sees sorcery (bidirectional), NOT dobby
  const fireboltLinks = getLinkedRepos(map, firebolt);
  assert.deepEqual(
    fireboltLinks.map((r) => [r.name, r.bidirectional]),
    [["sorcery", true]],
  );

  // dobby sees nothing (one-way from sorcery)
  assert.deepEqual(getLinkedRepos(map, dobby), []);

  // Re-adding duplicate does not duplicate entries
  const before = JSON.stringify(map);
  map = linkRepo(map, sorcery, firebolt, { bidirectional: true });
  assert.equal(JSON.stringify(map), before);
});

test("toggleBidirectional switches between one-way and bidirectional in place", () => {
  let map = linkRepo({}, sorcery, dobby, { bidirectional: false });
  assert.equal(getLinkedRepos(map, sorcery)[0].bidirectional, false);
  assert.equal(getLinkedRepos(map, dobby).length, 0);

  // Promote to bidirectional
  map = toggleBidirectional(map, sorcery, dobby);
  assert.equal(getLinkedRepos(map, sorcery)[0].bidirectional, true);
  assert.equal(getLinkedRepos(map, dobby).length, 1);

  // Demote back to one-way
  map = toggleBidirectional(map, sorcery, dobby);
  assert.equal(getLinkedRepos(map, sorcery)[0].bidirectional, false);
  assert.equal(getLinkedRepos(map, dobby).length, 0);
});

test("unlinkRepo removes both sides for bidirectional and only current side for one-way", () => {
  let map = linkRepo({}, sorcery, firebolt, { bidirectional: true });
  map = linkRepo(map, sorcery, dobby, { bidirectional: false });

  // Removing bidirectional removes both A->B and B->A
  map = unlinkRepo(map, sorcery, firebolt);
  assert.equal(hasDirectedLink(map, sorcery, firebolt), false);
  assert.equal(hasDirectedLink(map, firebolt, sorcery), false);
  assert.equal(Object.keys(map).includes(repoKey(firebolt.path, firebolt.on)), false);

  // Removing one-way removes only A->C
  map = unlinkRepo(map, sorcery, dobby);
  assert.deepEqual(map, {});
});

test("sanitizeLinkedReposMap strips invalid keys, self-links, duplicates, and merges normalized keys", () => {
  const dirty = {
    "local:/repo/a/": [
      { path: "/repo/a", on: null },
      { path: "/repo/b/", on: null },
      { path: "/repo/b", on: "" },
      { path: "", on: null },
      null,
    ],
    "local:/repo/a": [
      { path: "/repo/b", on: null },
      { path: "/repo/c/", on: null },
    ],
    "invalid-key": [{ path: "/repo/c", on: null }],
  };
  assert.deepEqual(sanitizeLinkedReposMap(dirty), {
    "local:/repo/a": [
      { path: "/repo/b", on: null },
      { path: "/repo/c", on: null },
    ],
  });
});

test("buildSpaceCandidates excludes primary, linked repos, deduplicates by repoKey, and respects resolvedRoots", () => {
  const spacesList = [
    { id: "s1", name: "sorcery", folder: "/Users/wenhai/Code/sorcery", machine: null },
    { id: "s1-sub", name: "sorcery-web", folder: "/Users/wenhai/Code/sorcery/packages/web", machine: null },
    { id: "s2", name: "firebolt", folder: "/Users/wenhai/Code/firebolt", machine: null },
    { id: "s2-sub", name: "firebolt-api", folder: "/Users/wenhai/Code/firebolt/api", machine: null },
    { id: "s3", name: "dobby", folder: "/Users/wenhai/Code/dobby", machine: "devbox" },
    { id: "s4", name: "dobby-dup", folder: "/Users/wenhai/Code/dobby/sub", machine: "devbox" },
    { id: "s5", name: "empty", folder: "", machine: null },
  ];
  const linked = [{ path: "/Users/wenhai/Code/firebolt", on: null }];
  const resolvedRoots = new Map([
    ["s1-sub", "/Users/wenhai/Code/sorcery"],
    ["s2-sub", "/Users/wenhai/Code/firebolt"],
    ["s4", "/Users/wenhai/Code/dobby"],
  ]);
  const candidates = buildSpaceCandidates(spacesList, sorcery, linked, resolvedRoots);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].name, "dobby");
  assert.equal(candidates[0].on, "devbox");
});

test("spaceEffectiveFolder prefers active tab pane cwd over stale space.folder", () => {
  const space = {
    id: "s-moved",
    name: "firebolt",
    folder: "/Users/wenhai/Code/old-project",
    machine: null,
    tabs: [
      { id: "t1", active: false },
      { id: "t2", active: true },
    ],
  };
  const panesList = [
    { tab: "t1", cwd: "/Users/wenhai/Code/other" },
    { tab: "t2", cwd: "/Users/wenhai/Code/firebolt/" },
  ];
  assert.equal(spaceEffectiveFolder(space, panesList), "/Users/wenhai/Code/firebolt");
  const candidates = buildSpaceCandidates([space], sorcery, [], null, panesList);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].path, "/Users/wenhai/Code/firebolt");
  assert.equal(candidates[0].name, "firebolt");
});

test("loadLinkedReposMap and saveLinkedReposMap roundtrip through storage", () => {
  const store = new Map();
  const fakeStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  const map = linkRepo({}, sorcery, firebolt, { bidirectional: true });
  saveLinkedReposMap(map, fakeStorage);
  assert.ok(store.has(LINKED_REPOS_STORAGE_KEY));
  const loaded = loadLinkedReposMap(fakeStorage);
  assert.deepEqual(loaded, map);
});