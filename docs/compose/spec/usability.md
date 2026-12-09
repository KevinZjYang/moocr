---
feature: usability
status: delivered
updated: 2026-12-09
source: https://github.com/KevinZjYang/moocr/pull/3
---

# 文件、识别范围与三栏联动

## Report

**What was built** — 左栏从「平铺的页数组」改成**文件组树**（组头：折叠、整组进度、三态勾选、整组识别/移除；页行：勾选、页号、状态、`文`/`模`、`↻`、`×`），模型与判定逻辑抽成纯函数 `apps/renderer/src/session.ts`（含单测）。识别变成**三档范围**（选中 / 本文件 / 全部），busy 时主按钮变**取消**，取消链路从渲染进程 `cancelRef` 一直穿到主进程的 `runBatch(shouldStop)`。中栏与右栏改成**按页连续堆叠**，三栏以「页首对齐」互相跟随（`useScrollSync`），并支持 `↑`/`↓`/`PgUp`/`PgDn`/`Home`/`End` 导航与 `Ctrl+A`/`Esc` 选择。导出支持三档范围、按组页序排列、导出后直达文件夹，每页可单独复制；打开大 PDF 时**逐页入列**，清空列表加二次确认（3 秒自动收起）。

**Verification** —
- `npm test` → postprocess 60 / core 58 / exporters 71 / textlayer 81 / layout 84 / renderer 57（新增 `apps/renderer/test/run.ts`），全部 0 failed。基线取自 rebase 后的 `main@86a3c39`
- `npm run build:renderer` → 通过；`npm run build:main` → 主进程打包通过
- 类型检查（仓库无 typecheck 脚本，手工跑）：新增/重写的 5 个文件只剩既有的 `Cannot find namespace 'JSX'`（App.tsx 原本也是这个写法）；据此修掉了两处跨组件 props 签名错配
- 浏览器端到端（`apps/renderer/e2e/usability.html`，桩 API 在 `usability-stub.tsx`；真实 pdfjs 拆页 + 文本层抽取）：3 个文件 6 页走查——组树与折叠、组头整组识别（3/3）、选中+`识别选中 3`、`Ctrl+A`/`Esc`、行内 `文`→`模` 触发整页 OCR、移除页/整组、重复打开提示、清空确认、导出三档范围与文档顺序（`table-simple.png, p1, p2, p1, p2, p3`）、导出后「打开所在文件夹」
- 滚动联动实测：滚中栏到第 2/3 页，右栏同一页 section 顶部误差 0–1px；反向滚右栏同样对齐；点中栏某页只把右栏对齐过去，不把中栏顶到页首
- 取消实测：6 页全有结果 → 重跑 → 途中取消 → 已完成的页保留新结果、其余**保留原结果**（不是「失败」），导出范围仍是 6 页
- 独立复核（另一个 subagent，只读 + Playwright 复现）：两条 critical 与 8 条建议已修（取消误标失败、移除整组后 activeKey 悬空、CLI 的 `undefined` 槽、导出锚点丢文件名、组头全选口径、busy 静默、防回环记请求值、清空确认不自动消失），其余记入 S3/后续

## [S1] Problem

界面只有三栏（文件列表 / 原图 / 结果），但底下的状态模型是**一条平铺的页数组 + 一次只看一页**。三处用户可见的问题都由此而来。

### [S1.1] 多文件分不清

`apps/renderer/src/App.tsx:208-211` 与 `:242-245` 都是把新文件直接 `[...prev, ...fresh]` 追加到列表末尾；`Item`（`App.tsx:45-69`）没有文件概念，PDF 的每一页就是一个平级行，`key = path#pageNo`，行名写成 `xx.pdf · p3`（`App.tsx:234`）。于是：

- 打开两个 PDF 后，列表是一条页的流水账，**文件边界在视觉上不存在**；
- 每行重复文件名，232px 宽的栏里（`styles.css:418`）被截断成 `dense-equati…`；
- 列表不能折叠、不能按文件统计、不能整组操作。

还有一个潜在正确性问题：`label` 用 `baseName(p) p${n}`（`App.tsx:233`），两个同名 PDF 放在不同目录会产生**相同 label**，而 `identify` 结果是按 `result.file`（= label）回填的（`App.tsx:426-432`），此时结果会串页。

### [S1.2] 识别只能全部做

识别入口只有两个：工具栏「识别 N」（`App.tsx:657`，实际执行 `items.filter(isPending)`）和每行 `↻`（重跑这一页）。缺的东西：

- 没有多选，没有「只识别这个文件」「只识别选中的这几页」；
- `run()` 开头 `if (busy) return;`（`App.tsx:338`）——批量跑到一半点任何 `↻` 都是**静默无反应**；
- 没有取消/暂停，长文档开始后只能等或杀进程；
- 进度只有一个全局药丸（`App.tsx:830`），不显示第几页/共几页、不分文件。

### [S1.3] 三栏滚动不同步

`styles.css:416-421` 的 `main` 是三列 grid，每列独立 `overflow: auto`（`:423`），彼此零耦合；切换当前页的唯一途径是点击左栏某行。于是长文档只能一张一张点，键盘也不参与（只有列表行的 Enter/Space，`App.tsx:757-763`）。

### [S1.4] 顺带的收尾缺口

- 结果区没有「复制 Markdown」（只有 KIE 的「复制 JSON」，`App.tsx:872`）；
- 导出无条件取 `doneItems` 全部（`App.tsx:523`），不能导当前文件或选中页，多文件混成一个 md；
- `api.reveal` 已实现（`apps/desktop/src/main.ts:565`）但 UI 从未调用，导出后不能一键定位文件；
- 「清空列表」（`App.tsx:510-517`）无二次确认；
- 打开 PDF 要**整本渲染完才入列**（`App.tsx:218-241` → `apps/renderer/src/pdf.ts:164`），期间列表是空的。

## [S2] Design

### [S2.1] 数据模型：文件组 → 页

状态从 `items: Item[]` 换成：

```ts
interface PageItem {
  key: string;        // 全局唯一：`${group.id}#${pageNo ?? 0}`
  label: string;      // 发给主进程的 label，全局唯一（见下）
  name: string;       // 行内显示名：图片 = 文件名，PDF 页 = `p3`
  pageNo?: number;
  dataUrl?: string; structure?: PageStructure; textLayer?: PageText; crops?: PdfCrop[];
  forceOcr?: boolean;
  result?: PageResult; error?: string;
  status: 'idle' | 'running' | 'done' | 'error';
  resultTask?: string; resultPreset?: string;
}

interface FileGroup {
  id: string;         // 文件绝对路径，唯一
  path: string;
  name: string;       // 文件名
  kind: 'image' | 'pdf';
  collapsed: boolean;
  /** PDF 渲染中；图片恒为 null */
  loading: { done: number; total: number | null } | null;
  error?: string;
  pages: PageItem[];
}
```

- **label 全局唯一**：图片 `label = path`；PDF 页 `label = `${path} · p${pageNo}``。改这一处即修掉 S1.1 的串页问题，`result.file` 仍只用于回填，不在界面显示。
- `name` 只放页内区分信息（`p3`），文件名由组头承担——这是 S1.1「每行重复文件名」的正解。
- 图片也是组（`pages.length === 1`），列表因此只有一种形态，无需两套渲染分支。

纯逻辑抽到 `apps/renderer/src/session.ts`（不 import React），单测在 `apps/renderer/test/run.ts`：

| 函数 | 契约 |
|---|---|
| `flattenVisible(groups)` | 跳过 `collapsed` 组的页，返回可见页的平铺顺序（键盘导航与 Shift 范围选中的唯一顺序来源） |
| `groupStats(group, task, preset)` | `{ total, done, pending, failed, running, stale }`，供组头显示 |
| `toggleSelection(sel, key)` / `selectRange(sel, list, from, to)` / `selectGroup(sel, group, on)` | 返回新 Set；范围选中按 `flattenVisible` 的下标闭区间 |
| `resolveTargets(groups, sel, scope, task, preset)` | scope = `'all' \| 'group' \| 'selection'`；每档再分 `pending`（idle/error/stale）与 `force`（全部页）两组，供按钮文案与执行分支使用 |
| `neighborKey(list, key, delta)` | 供 ↑/↓/PgUp/PgDn/Home/End 取下一页 |
| `exportPages(groups, scope, sel)` | 返回有序 `{ label, markdown, pageNo, structure }[]`：按组顺序 + 页序，只取 `status === 'done'` |

### [S2.2] 左栏：文件组树

- **组头**：折叠箭头、首页缩略图、文件名、`3/12 页` 与状态摘要（`完成` / `待识别 5` / `失败 1` / `渲染中 3/12`）、组级 checkbox（三态）、组级动作（`识`/`↻` 两个字形按钮，`title` 写「识别此文件 N」/「重跑此文件 N」，另加 `×` 移除整组）。栏宽只有 272px，组头放不下「识别此文件」这五个字，所以用字形 + tooltip。
- **页行**（缩进一级）：checkbox、页号、缩略图、状态（`待识别` / `识别中` / `失败` / `N 字` / `需重跑 · N 字`）、行内动作（`文`/`模`、`↻`、`×`，沿用现有语义与样式）。
- **选中**：点 checkbox 切换；`Shift+点` = 上次点击锚点到当前的区间（顺序取 `flattenVisible`）；组头 checkbox 整组全选/清空；`Ctrl+A` 选中所有可见页；`Esc` 清空。
- **折叠**：折叠不影响选中集合，只影响可见顺序与两栏渲染。
- **新打开的文件**：追加到 `groups` 末尾、默认展开、`activeKey` 置为其首页，并 `scrollIntoView` 到该组组头（补上 S1.1「不知道加在哪」）。重复打开同一路径时静默忽略（保持现有去重语义），但 notice 明确写出「已在列表中」。
- **删除**：移除整组或单页后，`activeKey` 顺延到相邻可见页（沿用 `App.tsx:495-508` 的挪位规则，改成按 key 而非下标）。

### [S2.3] 识别范围

三档范围共用一套执行路径（现有 `run(only?: PageItem[])` 签名不变，参数由 `resolveTargets` 产出）：

| 入口 | 范围 | 语义 |
|---|---|---|
| 工具栏主按钮 | 有选中 → 选中页；无选中 → 全部页 | 有 pending 时文案 `识别 N`（只跑待识别），pending 为 0 时文案 `重跑 M`（强制全部重跑）。与现有「已是最新」态一致 |
| 组头 `识别此文件 / 重跑此文件` | 该组页 | 同上，按组内 pending 数切换文案 |
| 行 `↻` | 单页 | 强制重跑这一页 |

- **busy 时**：所有识别入口**不置灰**，点了会弹出「正在识别中，先点主按钮「取消」」的提示——`title` 挂在 disabled 元素上浏览器多半不显示，静默失效正是原来最招人烦的一点。主按钮在 busy 期间变成 `取消`（见 S2.4），行级 `文`/`模` 也走同一条提示。
- 识别结果回填仍按 label → key 映射，`label` 唯一化后不会再串页。

### [S2.4] 取消

主进程：

- `runBatch`（`packages/core/src/pipeline.ts:244`）增加可选第 5 参 `shouldStop?: () => boolean`，worker 在**取下一个任务前**检查，返回 true 就退出；已开工的页照常跑完并回传。默认 `undefined`，现有两处调用零改动。
- `main.ts` 的 `identify` 处理器维护 `let batchCanceled = false`，入口置 false，调用 `runBatch` 时传 `() => batchCanceled`；新增 `ipcMain.handle('identify-cancel', ...)` 置 true。返回值里带 `canceled: true`，渲染进程据此区分「全部失败」与「用户取消」。
- `identify` 末尾判空：若被取消且一张都没完成，返回 `{ ok: false, canceled: true }` 而不是「全部失败」。

渲染进程：

- `preload.ts` 增加 `identifyCancel()`。
- `run()` 捕获取消后：已完成页保留结果，未跑到的页回 `idle`（原本有旧结果的保持原状），notice 写「已取消，剩余 N 页未识别」。
- 文本层页是串行 `await` 循环（`App.tsx:376-389`），循环里检查同一取消标志，取消后剩余页走 OCR 分支时自然被 `runBatch` 的 `shouldStop` 拦住。

### [S2.5] 三栏连续视图与滚动联动

**结构**：左栏树不变；中栏与右栏都变成**按页堆叠的长文档**，每页一个 section：

```html
<section class="page-block" data-key="…">
  <header class="page-head">… 文件名 · p3 · [状态徽标] · [复制]</header>
  <img loading="lazy" />            <!-- 中栏 -->
  <MarkdownView />                  <!-- 右栏 -->
</section>
```

右栏对没有结果的页渲染占位块（`待识别` / `识别中` / `失败：…`），**保证两栏页数、顺序、锚点一一对应**——这是联动成立的前提。

**联动规则（页首对齐）**：

1. 三栏各自监听 `scroll`（rAF 合并）。若该栏正处于程序化滚动锁中，忽略本次事件。
2. 否则取参考线 = 容器可视区顶部 + 8px，找出「最后一个 `top <= 参考线` 的 section」对应的 key，作为 `activeKey`。左栏用同一套规则，锚点是页行。
3. `activeKey` 变化后，把另外两栏滚到该页 section 顶部（`offsetTop` 对齐容器顶部）；左栏只在当前行不可见时 `scrollIntoView({ block: 'nearest' })`，避免列表自己抖。
4. 程序化滚动前把该栏写入 `programmaticRef`，下一次 rAF 后清除，避免 A 栏驱动 B 栏、B 栏的 scroll 事件反过来驱动 A 栏。
5. 点击行、键盘导航走同一入口 `focus(key)`，把三栏都对齐到该页。列表顺序恒定，联动只改高亮与滚动位置，不重排。
6. 在**中栏或右栏内部**点某一页时，用 `focus(key, except: 本栏)` —— 只把另一栏对齐过去，不把被点的那一栏顶到页首（用户点的是页中间某句时尤其明显）。

**两栏高度天然不同**：中栏是整页位图，右栏是长短不一的 Markdown，因此右栏滚不到最后几页的页首，联动看起来会「卡住」。解决办法是给两个滚动容器尾部垫一屏空白（`.stack-scroll::after { height: 100vh }`），任何一页都能被对齐到顶部；代价是主动滚到底时会看到一块空白。实测（`apps/renderer/e2e/usability.html`）：滚中栏到第 2 页，右栏同一页 section 的 `top` 精确到 0–1px；反向滚右栏同样对齐。

**键盘**（焦点在 `input / textarea / select` 时不接管）：

| 键 | 作用 |
|---|---|
| `↑` / `k` | 上一页 |
| `↓` / `j` | 下一页 |
| `PgUp` / `PgDn` | 上一页 / 下一页（连续视图下与 ↑↓ 等价，保留是为了肌肉记忆） |
| `Home` / `End` | 首页 / 末页 |
| `Ctrl+A` / `Esc` | 全选可见页 / 清空选中 |

**大文档成本**：section 加 `content-visibility: auto` + `contain-intrinsic-size: auto 800px`，图片 `loading="lazy" decoding="async"`。内存模型不变（每页 dataURL 仍常驻），只压 DOM 与排版开销。

### [S2.6] 分文件进度

- 现有 `onProgress` 事件（`main.ts:427`、`:453`）按页回传，`label` → `key` 映射后累计进本批的完成集合，组头随即显示 `识别中 3/12`。
- 工具栏在 busy 时显示 `识别中 5/12 · 剩 7`，主按钮同时变成 `取消`。
- 正在识别的页，页头挂一条**不确定进度条**（CSS 动画的渐变滑块）：一页之内没有可用的细分数，给一个「在动」的信号就够，不编造百分比。

### [S2.7] 导出、复制与清空

- **导出菜单**（`App.tsx:682-697`）每项拆成三档范围，禁用无内容的档：`全部结果 (N)` / `当前文件 (M)` / `选中 (K)`；`保留原分页` 保留。
- 导出内容由 `exportPages` 产出：**按组顺序 + 页序**，不再用 `doneItems` 的插入顺序，跨页续接因此稳定。
- 每页的导出 label 仍是 `<文件名> p<页号>`（`exportLabel`）：它会写进页锚点 `<!-- page 3: spec.pdf p3 -->`，只留 `p3` 就分不清是哪份文件了。
- 默认文件名：只涉及一个文件时，PDF 用 `<文件名>-<页数>页`、图片用 `<文件名>`；跨文件用 `moocr-<页数>pages`。
- 导出成功后的 notice 追加「打开所在文件夹」，调 `api.reveal`。
- 结果栏每页页头加 `复制`（复制该页 markdown 原文，不是渲染结果）。
- **清空列表**改为内联二次确认：notice 条里出现「确认清空 N 项？」+ 确认/取消，**3 秒无操作自动消失**。不用 `window.confirm`（阻塞、样式脱节）。

### [S2.8] PDF 渐进入列

`renderPdf`（`pdf.ts:143`）增加 `onRenderedPage?: (page: PdfPageImage) => void`，在 `out.push(...)` 处回调。`addPaths` 预先插入组头（`loading: { done: 0, total: null }`），每渲完一页就追加到该组，`onPage` 更新 `total`，全部完成清 `loading`。失败时组上留 `error`，已渲染的页保留。

**不改变内存模型**：所有页的位图与 dataURL 仍一次性生成并驻留，只是**逐页可见**而不是等整本。真正的惰渲染/释放超出本轮（见 S3）。

## [S3] Out of Scope

- **会话恢复**：关掉应用列表清空，从上次文件与结果继续（缓存已在，缺的是列表持久化）。
- **位图惰渲染与释放**：现在每页 `dataURL` + crops 全量驻留内存，200 页文档吃几十 MB；本轮只做渐进入列，不做按需渲染/回收。
- **结果可编辑**：改两个字再导出。
- **单页 / 连续视图开关**：连续视图即唯一视图。
- 列宽拖拽、列表拖拽重排、搜索过滤、按页单独覆盖任务与预设。
- 字符级坐标对照（模型不输出 bbox，属模型级限制，见 README「已知限制」）。

## Tasks

- [x] T1: 抽出 `session.ts` 纯逻辑（分组/可见顺序/选中/范围解析/导航/导出范围）+ `apps/renderer/test/run.ts` 单测，接入 `npm test` — acceptance: `node apps/renderer/test/run.ts` 全绿，且覆盖同名 PDF 的 label 唯一性与 collapsed 组不参与可见顺序 (covers: S2.1)
- [x] T2: `runBatch` 加 `shouldStop` + 主进程 `identify-cancel` + preload `identifyCancel`，取消时返回 `canceled: true` — acceptance: 现有一页/批量调用行为不变（`packages/core` 测试全绿），批量中途取消后再发一次请求能正常执行 (covers: S2.4)
- [x] T3: `renderPdf` 增加 `onRenderedPage` 回调 — acceptance: `apps/renderer/e2e` 里打开 PDF 时组头先出现、页逐页追加（浏览器走查可见） (covers: S2.8)
- [x] T4: 左栏改为文件组树：组头（折叠/统计/三态勾选/整组动作）、页行（checkbox/页号/状态/行内动作）、Shift 范围选中、新文件自动定位、移除与清空的挪位规则 — acceptance: 两个 PDF 打开后列表呈两组，组头显示各自完成数；勾选与 Shift 选中行为符合 S2.2 (covers: S2.1, S2.2)
- [x] T5: 三栏连续视图 + 页首对齐滚动联动 + 键盘导航 + 大文档 CSS — acceptance: 中栏滚到第 5 页，右栏与左栏高亮都对齐到第 5 页；↑/↓/Home/End 与点击行为一致；无结果的页在右栏有占位且锚点仍对齐 (covers: S2.5)
- [x] T6: 识别范围三档入口（工具栏随选中切换语义、组头本文件、行内单页）+ busy 期提示与取消按钮 + 分文件进度 — acceptance: 选中 3 页点主按钮只发出这 3 页的请求；组头只跑该组；busy 时点 ↻ 有可见提示；取消后未跑到的页回到原状态 (covers: S2.3, S2.4, S2.6)
- [x] T7: 导出三档范围 + 按组页序 + 默认名 + 「打开所在文件夹」+ 每页「复制」+ 清空二次确认 — acceptance: 导出选中页得到的 md 只含这些页且顺序为文档顺序；多文件导出不再交错 (covers: S2.7)
- [x] T8: 浏览器端到端入口 `apps/renderer/e2e/usability.html` + 桩 API（两个 PDF + 一张图片、识别可延迟以测取消），走查上述交互并留证据 — acceptance: 走查清单全部通过并记录在 Report (depends: T4, T5, T6, T7)
- [x] T9: 全量验证（`npm test`、`npm run build:renderer`、端到端）+ 独立复核 + 定稿本文档 (depends: T8)

## Journey log

- **不能只按「渲染后才更新的 ref」做去重**：`addPaths` 原来用 `groupsRef`（effect 里才同步）判断文件是否已在列表，连续两次打开同一文件会重复入列，React 直接报 key 重复。改成在 `addPaths` 里**同步**维护的 `knownIds` 集合。
- **react 状态 updater 里读 ref 会拿到延迟值**：Shift 连选原来在 `setSelected(prev => selectRange(prev, order, anchor.current, key))` 里读 `anchor.current`，而下一行就把 anchor 改成当前页；updater 被推迟执行时范围退化成「只选一张」。锚点必须在 updater 外面先取出来。
- **`disabled` 与「取消」互斥**：主按钮在 busy 时变成「取消」，但 `primaryDisabled` 里也写了 `busy`，于是取消按钮是灰的、点了没反应，识别一旦开始只能等它跑完。功能走查（而不是类型检查）才暴露出来。
- **两端同高的假设不成立**：三栏联动原计划「页首对齐」，实测右栏内容比左栏短，滚不到最后几页的页首，联动会卡住；加一屏末尾空白才对得上。
- **`opacity: 0` 的 hover 按钮仍然可点**，但 `inline span` 上的宽高无效：组头缩略图一开始没有 `display: grid`，图片按原始尺寸铺开，把整个列表撑成 1181px 宽。
