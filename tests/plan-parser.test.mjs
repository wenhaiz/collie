import test from "node:test";
import assert from "node:assert/strict";
import {
  parsePlanMarkdown,
  diffPlanStates,
  relocateComments,
  formatCommentsForAgent,
  formatRelativeTime,
} from "../mods/plan/parser.js";

test("parsePlanMarkdown extracts sections, tasks, offsets, and skips code fences", () => {
  const md = [
    "# 实施计划",
    "",
    "前置说明。",
    "",
    "## 阶段一",
    "",
    "- [x] 完成初始化",
    "  - [ ] 补充边界测试",
    "```markdown",
    "# 代码块里的假标题",
    "- [ ] 代码块里的假任务",
    "```",
    "",
    "## 阶段二",
    "",
    "* [X] 大写 X 也算完成",
    "+ [ ] 加号列表待办",
  ].join("\n");

  const parsed = parsePlanMarkdown(md);
  assert.equal(parsed.title, "实施计划");
  assert.equal(parsed.hasTasks, true);
  assert.equal(parsed.totalTasks, 4);
  assert.equal(parsed.doneTasks, 2);

  assert.equal(parsed.sections.length, 3);
  assert.equal(parsed.sections[0].title, "实施计划");
  assert.equal(parsed.sections[0].level, 1);
  assert.equal(parsed.sections[0].startOffset, 0);
  assert.equal(parsed.sections[0].endOffset, md.length);

  assert.equal(parsed.sections[1].title, "阶段一");
  assert.equal(parsed.sections[1].totalTasks, 2);
  assert.equal(parsed.sections[1].doneTasks, 1);
  const sec1Slice = md.slice(parsed.sections[1].startOffset, parsed.sections[1].endOffset);
  assert.ok(sec1Slice.startsWith("## 阶段一"));
  assert.ok(!sec1Slice.includes("## 阶段二"));

  assert.equal(parsed.sections[2].title, "阶段二");
  assert.equal(parsed.sections[2].totalTasks, 2);
  assert.equal(parsed.sections[2].doneTasks, 1);

  assert.equal(parsed.tasks[1].indent, 2);
  assert.equal(parsed.tasks[1].sectionTitle, "阶段一");
  assert.equal(parsed.tasks[2].done, true);
});

test("parsePlanMarkdown handles docs without strict GFM checkboxes", () => {
  const md = [
    "# 设计文档",
    "",
    "- 普通列表项",
    "- ✅ 非标准表情标记",
    "1. 编号步骤",
  ].join("\n");

  const parsed = parsePlanMarkdown(md);
  assert.equal(parsed.hasTasks, false);
  assert.equal(parsed.totalTasks, 0);
  assert.equal(parsed.doneTasks, 0);
  assert.equal(parsed.sections.length, 1);
});

test("diffPlanStates reports task deltas and body edits", () => {
  const base = "# Plan\n- [ ] A\n- [ ] B\n- [ ] C";
  const moreDone = "# Plan\n- [x] A\n- [x] B\n- [ ] C";
  const moreTodo = "# Plan\n- [ ] A\n- [ ] B\n- [ ] C\n- [ ] D";
  const both = "# Plan\n- [x] A\n- [x] B\n- [ ] C\n- [ ] D";
  const lessDone = "# Plan\n- [ ] A\n- [ ] B\n- [ ] C";
  const textOnly = "# Plan\n补充一行描述\n- [ ] A\n- [ ] B\n- [ ] C";

  const pBase = parsePlanMarkdown(base);
  const pMoreDone = parsePlanMarkdown(moreDone);
  const pMoreTodo = parsePlanMarkdown(moreTodo);
  const pBoth = parsePlanMarkdown(both);
  const pLessDone = parsePlanMarkdown(lessDone);
  const pTextOnly = parsePlanMarkdown(textOnly);

  assert.equal(diffPlanStates(pBase, base, pBase, base), null);
  assert.equal(diffPlanStates(pBase, base, pMoreDone, moreDone), "+2 完成");
  assert.equal(diffPlanStates(pBase, base, pMoreTodo, moreTodo), "+1 待办");
  assert.equal(diffPlanStates(pBase, base, pBoth, both), "+2 完成 · +1 待办");
  assert.equal(diffPlanStates(pMoreDone, moreDone, pLessDone, lessDone), "-2 完成");
  assert.equal(diffPlanStates(pBase, base, pTextOnly, textOnly), "内容已修改");
});

test("relocateComments preserves exact match, re-anchors shifted/duplicate quotes, and marks stale", () => {
  const original = [
    "前言内容",
    "第一处：统一处理错误",
    "中间很多说明文字",
    "第二处：统一处理错误，并记录日志",
    "需要调整的步骤细节",
  ].join("\n");

  const quoteDup = "统一处理错误";
  const secondIdx = original.lastIndexOf(quoteDup);
  const detailIdx = original.indexOf("需要调整的步骤细节");

  const comments = [
    {
      id: "c1",
      quote: "前言内容",
      contextBefore: "",
      contextAfter: original.slice(4, 28),
      range: { start: 0, end: 4 },
      note: "这里不用改",
      status: "pending",
      stale: false,
    },
    {
      id: "c2",
      quote: quoteDup,
      contextBefore: original.slice(secondIdx - 24, secondIdx),
      contextAfter: original.slice(secondIdx + quoteDup.length, secondIdx + quoteDup.length + 24),
      range: { start: secondIdx, end: secondIdx + quoteDup.length },
      note: "只改第二处",
      status: "sent",
      stale: false,
    },
    {
      id: "c3",
      quote: "需要调整的步骤细节",
      contextBefore: original.slice(detailIdx - 24, detailIdx),
      contextAfter: "",
      range: { start: detailIdx, end: detailIdx + "需要调整的步骤细节".length },
      note: "这条会被 Agent 改写",
      status: "sent",
      stale: false,
    },
  ];

  const updated = [
    "前缀新增段落\n",
    "前言内容",
    "第一处：统一处理错误",
    "中间很多说明文字",
    "第二处：统一处理错误，并记录日志",
    "已被 Agent 重写的步骤描述",
  ].join("\n");

  const next = relocateComments(comments, updated);
  assert.equal(next[0].stale, false);
  assert.equal(updated.slice(next[0].range.start, next[0].range.end), "前言内容");

  assert.equal(next[1].stale, false);
  assert.equal(next[1].range.start, updated.lastIndexOf(quoteDup));
  assert.equal(next[1].status, "sent");

  assert.equal(next[2].stale, true);
  assert.equal(next[2].range, null);
  assert.equal(next[2].note, "这条会被 Agent 改写");
});

test("formatCommentsForAgent formats single and multiple comments clearly", () => {
  const text = formatCommentsForAgent({
    filePath: "docs/plans/2026-12-14-plan-mod.md",
    comments: [
      { quote: "使用轮询监听", note: "本地目录优先使用 watchFolder", stale: false },
      { quote: "旧段落内容", note: "这里可以再补充边界说明", stale: true },
    ],
  });
  assert.ok(text.includes("docs/plans/2026-12-14-plan-mod.md"));
  assert.ok(text.includes("1. 引用片段："));
  assert.ok(text.includes("   > 使用轮询监听"));
  assert.ok(text.includes("   意见：本地目录优先使用 watchFolder"));
  assert.ok(text.includes("2. 引用片段（原文已变更）："));
});

test("formatRelativeTime formats relative intervals in Chinese", () => {
  const now = 1_700_000_000_000;
  assert.equal(formatRelativeTime(now - 2000, now), "刚刚");
  assert.equal(formatRelativeTime(now - 18000, now), "18 秒前");
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), "5 分钟前");
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), "3 小时前");
  assert.equal(formatRelativeTime(now - 2 * 86400_000, now), "2 天前");
});
