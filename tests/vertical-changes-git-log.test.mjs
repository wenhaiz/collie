import test from "node:test";
import assert from "node:assert/strict";
import {
  LOG_RECORD_SEP,
  LOG_FIELD_SEP,
  LOG_PAGE_SIZE,
  parseRefNames,
  parseGitLog,
  formatRelativeTime,
  formatCommitTime,
  filterCommits,
  isLikelyCommitHash,
  buildGitLogArgs,
  parseCommitFiles,
} from "../mods/vertical-changes/git-log.js";

test("parseRefNames classifies HEAD, branches, tags, remotes, and skips remote HEAD", () => {
  assert.deepEqual(
    parseRefNames("HEAD -> refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD, tag: refs/tags/v1.2.0, refs/heads/feat/log"),
    [
      { label: "main", kind: "head" },
      { label: "origin/main", kind: "remote" },
      { label: "v1.2.0", kind: "tag" },
      { label: "feat/log", kind: "branch" },
    ],
  );
  assert.deepEqual(parseRefNames("HEAD -> main, origin/main, origin/HEAD, tag: v1.2.0, feat/log"), [
    { label: "main", kind: "head" },
    { label: "origin/main", kind: "remote" },
    { label: "v1.2.0", kind: "tag" },
    { label: "feat/log", kind: "branch" },
  ]);
  assert.deepEqual(parseRefNames("HEAD"), [{ label: "HEAD", kind: "head" }]);
  assert.deepEqual(parseRefNames(""), []);
});

test("parseGitLog parses multi-record output with multiline bodies and refs", () => {
  const rec1 = [
    "a1b2c3d4e5f60708090a0b0c0d0e0f1011121314",
    "a1b2c3d",
    "Alice",
    "1700000000",
    "HEAD -> main, tag: v1.0",
    "Add git log view",
    "Line 1 of body\nLine 2 of body\n",
  ].join(LOG_FIELD_SEP);

  const rec2 = [
    "1111222233334444555566667777888899990000",
    "1111222",
    "Bob",
    "1699990000",
    "",
    "Initial commit",
    "",
  ].join(LOG_FIELD_SEP);

  const commits = parseGitLog(`${rec1}${LOG_RECORD_SEP}\n${rec2}${LOG_RECORD_SEP}\n`);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].shortHash, "a1b2c3d");
  assert.equal(commits[0].author, "Alice");
  assert.equal(commits[0].timestamp, 1700000000);
  assert.equal(commits[0].subject, "Add git log view");
  assert.equal(commits[0].body, "Line 1 of body\nLine 2 of body");
  assert.deepEqual(commits[0].refs, [
    { label: "main", kind: "head" },
    { label: "v1.0", kind: "tag" },
  ]);
  assert.equal(commits[1].body, "");
  assert.deepEqual(commits[1].refs, []);
});

test("formatRelativeTime formats seconds, minutes, hours, days, months, and years", () => {
  const now = 1_700_000_000_000;
  const sec = now / 1000;
  assert.equal(formatRelativeTime(sec - 10, now), "just now");
  assert.equal(formatRelativeTime(sec - 5 * 60, now), "5m ago");
  assert.equal(formatRelativeTime(sec - 3 * 3600, now), "3h ago");
  assert.equal(formatRelativeTime(sec - 4 * 86400, now), "4d ago");
  assert.equal(formatRelativeTime(sec - 75 * 86400, now), "2mo ago");
  assert.equal(formatRelativeTime(sec - 800 * 86400, now), "2y ago");
  assert.equal(formatRelativeTime(0, now), "");
});

test("formatCommitTime formats today, yesterday, same year, and older dates", () => {
  const now = new Date(2026, 11, 22, 15, 30, 0).getTime();
  const today = Math.floor(new Date(2026, 11, 22, 10, 34, 0).getTime() / 1000);
  const yesterday = Math.floor(new Date(2026, 11, 21, 9, 5, 0).getTime() / 1000);
  const earlierThisYear = Math.floor(new Date(2026, 5, 8, 12, 0, 0).getTime() / 1000);
  const lastYear = Math.floor(new Date(2025, 2, 4, 12, 0, 0).getTime() / 1000);

  assert.equal(formatCommitTime(today, now), "Today 10:34");
  assert.equal(formatCommitTime(yesterday, now), "Yesterday");
  assert.equal(formatCommitTime(earlierThisYear, now), "Jun 8");
  assert.equal(formatCommitTime(lastYear, now), "2025-03-04");
  assert.equal(formatCommitTime(0, now), "");
});

test("filterCommits matches subject, hash, author, and ref badges", () => {
  const commits = [
    {
      hash: "abcdef1234567890",
      shortHash: "abcdef1",
      author: "Wenhai",
      subject: "Refactor changes panel",
      refs: [{ label: "main", kind: "head" }],
    },
    {
      hash: "9988776655443322",
      shortHash: "9988776",
      author: "Grace",
      subject: "Fix scrollbar jitter",
      refs: [{ label: "v0.2.0", kind: "tag" }],
    },
  ];

  assert.equal(filterCommits(commits, "").length, 2);
  assert.deepEqual(filterCommits(commits, "scrollbar").map((c) => c.shortHash), ["9988776"]);
  assert.deepEqual(filterCommits(commits, "ABCDEF").map((c) => c.shortHash), ["abcdef1"]);
  assert.deepEqual(filterCommits(commits, "wenhai").map((c) => c.shortHash), ["abcdef1"]);
  assert.deepEqual(filterCommits(commits, "v0.2.0").map((c) => c.shortHash), ["9988776"]);
});

test("isLikelyCommitHash validates 4..40 hex strings", () => {
  assert.equal(isLikelyCommitHash("a1b2"), true);
  assert.equal(isLikelyCommitHash("a1b2c3d4e5f60708090a0b0c0d0e0f1011121314"), true);
  assert.equal(isLikelyCommitHash("abc"), false);
  assert.equal(isLikelyCommitHash("zzzz1234"), false);
  assert.equal(isLikelyCommitHash("fix bug"), false);
});

test("buildGitLogArgs constructs scope, pagination, and grep flags", () => {
  const base = buildGitLogArgs();
  assert.ok(base.includes("-n"));
  assert.ok(base.includes(String(LOG_PAGE_SIZE + 1)));
  assert.ok(!base.includes("--all"));

  const allPaged = buildGitLogArgs({ scope: "all", limit: 20, skip: 40, search: "segment" });
  assert.ok(allPaged.includes("--all"));
  assert.ok(allPaged.includes("21"));
  assert.ok(allPaged.includes("--skip=40"));
  assert.ok(allPaged.includes("-i"));
  assert.ok(allPaged.includes("--fixed-strings"));
  assert.ok(allPaged.includes("--grep=segment"));
});

test("parseCommitFiles merges name-status and numstat outputs including binary files", () => {
  const ns = [
    "M", "mods/vertical-changes/main.js",
    "A", "mods/vertical-changes/git-log.js",
    "D", "old file.png",
    "",
  ].join("\0");
  const num = [
    "42\t10\tmods/vertical-changes/main.js",
    "115\t0\tmods/vertical-changes/git-log.js",
    "-\t-\told file.png",
    "",
  ].join("\0");

  assert.deepEqual(parseCommitFiles(ns, num), [
    { path: "mods/vertical-changes/main.js", status: "M", fresh: false, add: 42, del: 10, binary: false },
    { path: "mods/vertical-changes/git-log.js", status: "A", fresh: false, add: 115, del: 0, binary: false },
    { path: "old file.png", status: "D", fresh: false, add: 0, del: 0, binary: true },
  ]);
});
