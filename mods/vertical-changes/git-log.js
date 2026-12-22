export const LOG_RECORD_SEP = "\x1e";
export const LOG_FIELD_SEP = "\x1f";
export const LOG_FORMAT = "%H%x1f%h%x1f%an%x1f%at%x1f%D%x1f%s%x1f%b%x1e";
export const LOG_PAGE_SIZE = 50;

export function parseRefNames(raw) {
  if (!raw || !raw.trim()) return [];
  const out = [];
  for (const part of raw.split(",")) {
    const item = part.trim();
    if (!item) continue;
    if (item.startsWith("HEAD -> ")) {
      const target = item.slice("HEAD -> ".length).trim();
      const branch = target.startsWith("refs/heads/") ? target.slice("refs/heads/".length) : target;
      if (branch) out.push({ label: branch, kind: "head" });
      continue;
    }
    if (item === "HEAD") {
      out.push({ label: "HEAD", kind: "head" });
      continue;
    }
    if (item.startsWith("tag: ")) {
      const target = item.slice("tag: ".length).trim();
      const tag = target.startsWith("refs/tags/") ? target.slice("refs/tags/".length) : target;
      if (tag) out.push({ label: tag, kind: "tag" });
      continue;
    }
    if (item.startsWith("refs/remotes/")) {
      const remote = item.slice("refs/remotes/".length);
      if (!remote || remote.endsWith("/HEAD")) continue;
      out.push({ label: remote, kind: "remote" });
      continue;
    }
    if (item.startsWith("refs/heads/")) {
      const branch = item.slice("refs/heads/".length);
      if (branch) out.push({ label: branch, kind: "branch" });
      continue;
    }
    if (item.startsWith("refs/tags/")) {
      const tag = item.slice("refs/tags/".length);
      if (tag) out.push({ label: tag, kind: "tag" });
      continue;
    }
    if (item.endsWith("/HEAD")) continue;
    const isRemote = /^(origin|upstream)\//.test(item);
    out.push({ label: item, kind: isRemote ? "remote" : "branch" });
  }
  return out;
}

export function parseGitLog(stdout) {
  if (!stdout) return [];
  const commits = [];
  for (const rawRecord of stdout.split(LOG_RECORD_SEP)) {
    const record = rawRecord.replace(/^\n+/, "");
    if (!record.trim()) continue;
    const parts = record.split(LOG_FIELD_SEP);
    if (parts.length < 6) continue;
    const [hash, shortHash, author, tsRaw, refsRaw, subject, ...bodyParts] = parts;
    if (!hash) continue;
    const timestamp = Number(tsRaw) || 0;
    const body = bodyParts.join(LOG_FIELD_SEP).trim();
    commits.push({
      hash: hash.trim(),
      shortHash: (shortHash || hash.slice(0, 7)).trim(),
      author: (author || "").trim(),
      timestamp,
      refs: parseRefNames(refsRaw),
      subject: (subject || "").trim(),
      body,
    });
  }
  return commits;
}

export function formatRelativeTime(timestampSec, nowMs = Date.now()) {
  if (!Number.isFinite(timestampSec) || timestampSec <= 0) return "";
  const diffSec = Math.max(0, Math.floor(nowMs / 1000 - timestampSec));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n) => String(n).padStart(2, "0");

export function formatCommitTime(timestampSec, nowMs = Date.now()) {
  if (!Number.isFinite(timestampSec) || timestampSec <= 0) return "";
  const d = new Date(timestampSec * 1000);
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfDay) / 86400000);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (dayDiff === 0) return `Today ${hm}`;
  if (dayDiff === 1) return "Yesterday";
  if (d.getFullYear() === now.getFullYear()) return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function filterCommits(commits, query) {
  const q = (query || "").trim().toLowerCase();
  if (!q) return commits;
  return commits.filter((c) => {
    if (c.subject.toLowerCase().includes(q)) return true;
    if (c.shortHash.toLowerCase().includes(q) || c.hash.toLowerCase().includes(q)) return true;
    if (c.author.toLowerCase().includes(q)) return true;
    if (c.refs?.some((r) => r.label.toLowerCase().includes(q))) return true;
    return false;
  });
}

export function isLikelyCommitHash(query) {
  const q = (query || "").trim();
  return /^[0-9a-f]{4,40}$/i.test(q);
}

export function buildGitLogArgs({ scope = "current", limit = LOG_PAGE_SIZE, skip = 0, search = "" } = {}) {
  const args = ["log", "--decorate=full", `--format=${LOG_FORMAT}`, "-n", String(limit + 1)];
  if (skip > 0) args.push(`--skip=${skip}`);
  if (scope === "all") args.push("--all");
  const q = (search || "").trim();
  if (q) {
    args.push("-i", "--fixed-strings", `--grep=${q}`);
  }
  return args;
}

export function parseCommitFiles(nameStatusStdout, numstatStdout) {
  const stats = Object.create(null);
  if (numstatStdout) {
    for (const entry of numstatStdout.split("\0")) {
      if (!entry) continue;
      const [a, d, ...parts] = entry.split("\t");
      if (!parts.length) continue;
      const path = parts.join("\t");
      const old = stats[path] ?? { add: 0, del: 0, binary: false };
      stats[path] = {
        add: old.add + (Number(a) || 0),
        del: old.del + (Number(d) || 0),
        binary: old.binary || a === "-",
      };
    }
  }

  const files = [];
  if (nameStatusStdout) {
    const tokens = nameStatusStdout.split("\0");
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const rawStatus = tokens[i].trim();
      const path = tokens[i + 1];
      if (!rawStatus || !path) continue;
      const code = rawStatus[0];
      const status = code === "A" || code === "D" || code === "M" ? code : code === "T" ? "M" : code;
      const stat = stats[path] ?? { add: 0, del: 0, binary: false };
      files.push({ path, status, fresh: false, ...stat });
    }
  }
  return files;
}
