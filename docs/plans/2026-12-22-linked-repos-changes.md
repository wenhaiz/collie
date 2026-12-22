# Vertical Changes 关联多项目（Linked Repos）实施计划

为 `vertical-changes`（Git 面板）增加跨项目关联能力，解决主项目开发联调时需要同时查看多个关联仓库 diff、却不得不反复切换 Space 的痛点。关联关系按项目目录路径持久化（重建 Space 不丢失），支持添加时自选双向/单向，并提供顶部切换条与 `All` 聚合 diff 视图。

## 方案与边界

### 1. 数据模型与持久化（`mods/vertical-changes/linked-repos.js`）
- **标识规则**：主项目与关联目标均以 `repoKey = "${on ?? "local"}:${normalizedRoot}"` 标识（`root` 经 `git rev-parse --show-toplevel` 归一化并去除末尾 `/`），彻底脱钩 `space.id` 生命周期。Space 关闭重建后，只要目录不变，关联关系自动恢复；被关联项目的 Space 关闭后仍可照常查看其 diff。
- **有向邻接表存储**：按主项目 `repoKey` 存数组 `Array<{ path: string, on: string | null }>`，落地到 `localStorage`（`vertical-changes.linkedRepos.v1`）并同步写入 `herdr.shared("space.linkedRepos")`，便于未来其他 mod（如 `plan`）复用同一份关联关系。
- **单向 / 双向语义**：
  - 添加时提供默认勾选的「双向关联」开关：勾选时同时写入 `A → B` 与 `B → A`；取消勾选时仅写入 `A → B`。
  - 展示已关联项时动态判定方向：双方互相包含为双向（`↔`），否则为单向（`→`）。
  - 点击方向图标可随时在双向/单向间切换（补写或删除反向边）；点击移除时，单向仅删当前边，双向同步解除两边。
- **防脏数据**：禁止自环（`A → A`）、按 `repoKey` 去重；添加目标目录前先校验其为有效 git 仓库并归一化为 `toplevel`，非 git 目录给出错误提示而不写入。

### 2. 顶部仓库切换条与视角切换
- **零关联无打扰**：当前项目无关联仓库时，界面保持现有布局不变，仅在 Header 行 `Git` 标题旁（或右侧 Segment 旁）增加一个轻量的「关联项目」按钮。
- **有关联时显示切换条**：在 Header 下方渲染紧凑的一行横向可滚动切换条：
  `[ All (总数) ] [ 主仓 (n) ] [ 关联A (n) ] [ 关联B ] [ + ]`
  - 每个仓库 pill 展示实时未提交文件数角标（0 时置灰隐藏数字）；远端仓库附加短机器名提示。
  - 每个主项目在当前会话内记住上次选中的视角（默认主仓）。
  - 切换到 `Log` tab 时，若当前处于 `All`，自动切回主仓（或最近单仓），Log 与 Commit Detail 保持单仓视角，避免多仓提交历史混排歧义。

### 3. `All` 聚合视图与单仓操作
- **`All` 模式（Changes Tab）**：
  - 在现有自绘虚拟滚动列表基础上引入「仓库分组头」条目（`REPO_HEAD_H`），依次展示主仓与所有关联仓。
  - 分组头展示折叠箭头、仓库名、分支名、变更汇总（`N files +A -D`），右侧提供「单仓查看 / 去提交」快捷按钮。
  - 无改动的仓库默认折叠成一行紧凑 `Clean` 状态；有改动的仓库默认展开分组头，内部文件卡片沿用「默认折叠、点开看 diff、文件头吸顶、划词复制」交互。
  - 顶部 `Filter files` 同时匹配仓库名与文件路径。
  - 底部 Commit / Push 栏在 `All` 模式下禁用并提示「选择上方具体仓库以提交」，避免误提交到错误仓库。
- **单仓模式（主仓或任意关联仓）**：
  - 完全复用现有 Changes、Log、Commit Detail、Commit、Push 逻辑，仅将执行上下文从单一 `this.root / this.on` 切换为当前选中的仓库，无需切换左侧 Space，终端焦点不丢失。

### 4. 关联管理弹层与实时监听
- **管理弹层**：点击 Header 关联按钮或切换条末尾 `+` 在面板顶部展开内联弹层（点击遮罩或按 `Esc` 关闭）：
  1. 顶部提供「新增时双向关联」开关（默认开启）。
  2. 「已关联」列表：展示仓库名、路径摘要、可点击切换的 `↔` / `→` 方向按钮、移除按钮。
  3. 「从已有 Spaces 添加」：基于 `spaces()` 列出其他 Space（排除主仓与已关联项，按路径去重），点击一键关联。
  4. 「选择本地文件夹…」：调用 `herdr.pickFolder({ prompt: "Link Repository" })` 兜底添加未建 Space 的本地仓库。
- **Watcher 生命周期**：主仓及本地关联仓各自维护 `watchFolder` 句柄，切换主仓或增删关联仓时主动 `cancel()` 失效监听，避免句柄泄漏；远端关联仓沿用定时轮询刷新。

### 5. 非目标（本期不做）
- 不支持多仓库一键联合 Commit / Push（防止跨仓提交信息混淆与部分失败回滚复杂性）。
- 不做多仓库混合时间线 Git Log。
- 不自动扫描 `.gitmodules` 或修改左侧 `vertical-tabs` 结构。

## 实施清单

### 阶段 1：关联关系纯逻辑模块与单元测试
- [x] 新增 `mods/vertical-changes/linked-repos.js`，实现路径归一化、双向/单向图读写、持久化与 Space 候选过滤
- [x] 新增 `tests/vertical-changes-linked-repos.test.mjs`，覆盖单/双向增删、方向切换、去重、防自环与候选过滤用例
- [x] 运行 `node --test` 确认全部单测通过

### 阶段 2：多仓库状态管理与单仓无缝切换
- [x] 在 `mods/vertical-changes/main.js` 中抽象单仓状态容器（files、diffs、branch、ahead/canPush、watcher、loadId），支持主仓与关联仓并行拉取状态与按需加载 diff
- [x] 接入 `linked-repos.js` 与 `shared("space.linkedRepos")`，实现顶部仓库切换条与实时变更数角标
- [x] 支持单仓视角下对任意关联仓执行 Changes 浏览、Log 查看、Commit 与 Push，并正确管理 `watchFolder` 清理

### 阶段 3：`All` 聚合 diff 视图与关联管理弹层
- [x] 扩展虚拟列表布局与吸顶逻辑，支持 `All` 模式下的仓库分组头、分组折叠、空仓 `Clean` 折叠态及跨仓文件过滤
- [x] 为 `All` 模式实现清晰的底部提交引导与分组头一键切单仓入口
- [x] 新增关联管理弹层（双向默认开关、已关联项 `↔`/`→` 切换与移除、已有 Spaces 一键勾选、`pickFolder` 兜底）及所需 SVG 图标

### 阶段 4：验证、独立 Review 与文档同步
- [x] 运行 `node --test` 与 `herdr-app check mods/vertical-changes` 验证语法、类型与单元测试
- [x] 在 Herdr 中实测关联添加（单/双向）、重建 Space 持久化、`All` 聚合滚动/吸顶/复制与关联仓提交推送
- [x] 委派独立只读 Subagent 进行 Code Review 并修复合理 findings
- [x] 同步更新 `README.md` 与 `RECIPE.md`，更新本计划文档勾选状态

## 验证标准
1. `node --test`（含新增 `tests/vertical-changes-linked-repos.test.mjs` 与既有测试）全部通过。
2. `herdr-app check mods/vertical-changes` 退出码为 0。
3. 在项目 A 中以「双向」关联项目 B，切到项目 B 的 Space 能自动看到项目 A；以「单向」关联项目 C，切到项目 C 时不出现项目 A；在弹层点方向图标可即时互转。
4. 关闭项目 A 的 Space 后重新创建同目录 Space，原有项目关联关系完整保留。
5. 切换条角标实时反映各仓库未提交文件数；`All` 模式可流畅滚动、展开 diff、划词复制；切到任意关联仓可正常查看 Log、Commit 与 Push 且不丢失当前终端焦点。

## 风险与注意事项
- **文件 ID 冲突**：`All` 模式下不同仓库可能存在同名路径（如 `README.md`、`package.json`），所有 card / header / diff-x / selection / expanded key 必须以 `${repoKey}::${file.path}` 为唯一键，避免 GPUI 元素 ID 冲突或状态串台。
- **Watch 数量上限**：Herdr 全局 `watchFolder` 上限为 64，切换主项目或移除关联仓时必须立刻调用 `cancel()`，并对关联仓数量做合理防护。
- **并发竞态**：多仓库异步 `git status` / `git diff` 返回顺序不确定，每个仓库状态需独立维护 generation 计数器，防止旧请求覆盖新结果。