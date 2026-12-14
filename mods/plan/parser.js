// Pure Markdown plan parser, diff summary, comment relocation, and agent formatting.
// Zero Herdr runtime dependencies so it can be unit-tested directly with Node.

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_RE = /^ {0,3}(#{1,4})\s+(.+?)\s*#*\s*$/;
const TASK_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/;

/**
 * Splits text into lines while tracking exact UTF-16 start/end offsets.
 * @param {string} text
 * @returns {Array<{ line: number, text: string, start: number, end: number }>}
 */
function splitLinesWithOffsets(text) {
  const out = [];
  let start = 0;
  let line = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n") {
      const rawEnd = i > start && text[i - 1] === "\r" ? i - 1 : i;
      out.push({
        line: line++,
        text: text.slice(start, rawEnd),
        start,
        end: rawEnd,
      });
      start = i + 1;
    }
  }
  return out;
}

/**
 * Parses a Markdown plan into heading sections and strict GFM checkbox tasks.
 * Skips fenced code blocks so `#` comments or `- [ ]` examples inside code are ignored.
 * @param {string} text
 */
export function parsePlanMarkdown(text) {
  const source = typeof text === "string" ? text : "";
  const lines = splitLinesWithOffsets(source);
  const sections = [];
  const tasks = [];
  let fence = null;
  let docTitle = null;
  let currentSection = null;

  for (const row of lines) {
    const fenceMatch = FENCE_RE.exec(row.text);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) {
        fence = { char: marker[0], len: marker.length };
      } else if (marker[0] === fence.char && marker.length >= fence.len && /^\s*$/.test(row.text.slice(fenceMatch[0].length))) {
        fence = null;
      }
      continue;
    }
    if (fence) continue;

    const headingMatch = HEADING_RE.exec(row.text);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      if (level === 1 && docTitle === null) {
        docTitle = title;
      }
      const section = {
        id: `sec-${sections.length}-${row.line}`,
        level,
        title,
        line: row.line,
        startOffset: row.start,
        endOffset: source.length,
        totalTasks: 0,
        doneTasks: 0,
      };
      sections.push(section);
      currentSection = section;
      continue;
    }

    const taskMatch = TASK_RE.exec(row.text);
    if (taskMatch) {
      const indent = taskMatch[1].length;
      const done = taskMatch[2] === "x" || taskMatch[2] === "X";
      const label = taskMatch[3].trim();
      const task = {
        id: `task-${tasks.length}-${row.line}`,
        text: label,
        done,
        indent,
        sectionId: currentSection ? currentSection.id : null,
        sectionTitle: currentSection ? currentSection.title : null,
        line: row.line,
        startOffset: row.start,
        endOffset: row.end,
      };
      tasks.push(task);
      if (currentSection) {
        currentSection.totalTasks += 1;
        if (done) currentSection.doneTasks += 1;
      }
    }
  }

  // Close each section before the next heading of same or higher level.
  for (let i = 0; i < sections.length; i++) {
    for (let j = i + 1; j < sections.length; j++) {
      if (sections[j].level <= sections[i].level) {
        sections[i].endOffset = sections[j].startOffset;
        break;
      }
    }
  }

  const totalTasks = tasks.length;
  const doneTasks = tasks.reduce((n, t) => n + (t.done ? 1 : 0), 0);

  return {
    title: docTitle,
    sections,
    tasks,
    totalTasks,
    doneTasks,
    hasTasks: totalTasks > 0,
  };
}

/**
 * Produces a concise Chinese summary describing what changed between two plan versions.
 * Returns null if the text did not change.
 * @param {ReturnType<typeof parsePlanMarkdown> | null} prevParsed
 * @param {string | null} prevText
 * @param {ReturnType<typeof parsePlanMarkdown>} nextParsed
 * @param {string} nextText
 * @returns {string | null}
 */
export function diffPlanStates(prevParsed, prevText, nextParsed, nextText) {
  if (prevText === null || prevText === undefined || prevText === nextText) return null;
  if (!prevParsed) return "内容已更新";

  const deltaDone = nextParsed.doneTasks - prevParsed.doneTasks;
  const deltaTotal = nextParsed.totalTasks - prevParsed.totalTasks;
  const parts = [];

  if (deltaDone > 0) parts.push(`+${deltaDone} 完成`);
  else if (deltaDone < 0) parts.push(`${deltaDone} 完成`);

  if (deltaTotal > 0) parts.push(`+${deltaTotal} 待办`);
  else if (deltaTotal < 0) parts.push(`${deltaTotal} 待办`);

  return parts.length ? parts.join(" · ") : "内容已修改";
}

function findAllOccurrences(haystack, needle) {
  const hits = [];
  if (!needle) return hits;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    hits.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return hits;
}

function contextScore(text, index, quoteLen, before, after) {
  let score = 0;
  if (before) {
    const actualBefore = text.slice(Math.max(0, index - before.length), index);
    for (let i = 1; i <= Math.min(before.length, actualBefore.length); i++) {
      if (before[before.length - i] === actualBefore[actualBefore.length - i]) score += 2;
      else break;
    }
  }
  if (after) {
    const end = index + quoteLen;
    const actualAfter = text.slice(end, end + after.length);
    for (let i = 0; i < Math.min(after.length, actualAfter.length); i++) {
      if (after[i] === actualAfter[i]) score += 2;
      else break;
    }
  }
  return score;
}

/**
 * Re-anchors existing review comments against updated Markdown text.
 * Keeps comments whose quote moved; marks unmatchable comments as stale instead of dropping them.
 * @param {Array<any>} comments
 * @param {string} nextText
 */
export function relocateComments(comments, nextText) {
  const source = typeof nextText === "string" ? nextText : "";
  return (comments ?? []).map((c) => {
    if (!c || !c.quote) {
      return { ...c, range: null, stale: true };
    }
    const prevStart = c.range?.start;
    const prevEnd = c.range?.end;
    if (
      typeof prevStart === "number"
      && typeof prevEnd === "number"
      && prevStart >= 0
      && prevEnd <= source.length
      && source.slice(prevStart, prevEnd) === c.quote
    ) {
      return { ...c, stale: false };
    }

    const hits = findAllOccurrences(source, c.quote);
    if (hits.length === 0) {
      return { ...c, range: null, stale: true };
    }

    let bestIdx = hits[0];
    if (hits.length > 1) {
      let bestScore = -Infinity;
      const anchor = typeof prevStart === "number" ? prevStart : 0;
      for (const hit of hits) {
        const ctx = contextScore(source, hit, c.quote.length, c.contextBefore ?? "", c.contextAfter ?? "");
        const distPenalty = Math.abs(hit - anchor) / Math.max(1, source.length);
        const total = ctx - distPenalty;
        if (total > bestScore) {
          bestScore = total;
          bestIdx = hit;
        }
      }
    }

    return {
      ...c,
      range: { start: bestIdx, end: bestIdx + c.quote.length },
      contextBefore: source.slice(Math.max(0, bestIdx - 24), bestIdx),
      contextAfter: source.slice(bestIdx + c.quote.length, bestIdx + c.quote.length + 24),
      stale: false,
    };
  });
}

function truncateQuote(quote, maxLen = 280) {
  const clean = String(quote ?? "").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen).trimEnd()}…`;
}

/**
 * Formats one or more review comments into a structured prompt ready to paste into an agent terminal.
 * @param {{ filePath: string, comments: Array<{ quote: string, note: string, stale?: boolean }> }} params
 * @returns {string}
 */
export function formatCommentsForAgent({ filePath, comments }) {
  const list = (comments ?? []).filter((c) => c && (c.note?.trim() || c.quote?.trim()));
  if (!list.length) return "";
  const lines = [`请参考以下对 Plan 文档的修改意见（${filePath}）：`];
  list.forEach((item, index) => {
    const num = index + 1;
    const quoteLines = truncateQuote(item.quote).split(/\r?\n/).map((l) => `   > ${l}`);
    const tag = item.stale ? "（原文已变更）" : "";
    lines.push("", `${num}. 引用片段${tag}：`);
    lines.push(...quoteLines);
    lines.push(`   意见：${String(item.note ?? "").trim()}`);
  });
  return lines.join("\n");
}

/**
 * Formats an epoch timestamp into a concise Chinese relative label.
 * @param {number | null | undefined} updatedAt
 * @param {number} [now]
 * @returns {string}
 */
export function formatRelativeTime(updatedAt, now = Date.now()) {
  if (!updatedAt || !Number.isFinite(updatedAt)) return "";
  const diffSec = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (diffSec < 5) return "刚刚";
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}
