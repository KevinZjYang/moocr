---
feature: flow-structure
status: delivered
updated: 2026-12-08
source: https://github.com/KevinZjYang/moocr/pull/2
---

# 流式文档结构保真

## Report

**What was built** — PDF 拆页时同时抽出结构提示（逐行字号与坐标、内嵌图片），导出时把它注入流式文档：字号分档 + 编号推断标题层级（含文档标题下沉、图注与列表保护）、按图注把内嵌图插回、跨页段落与重复表头表格续接、每页一条不可见页锚点；导出菜单新增「保留原分页」，默认不勾 = 跨页续接。结构提示不进识别结果、不进缓存，只在导出请求里随页传递；结果区显示不变。旧行为里"拿文件名当 `## 标题`"退场，改为页锚点注释。

**Verification** — 全部命令在 `.worktrees/flow-structure` 下执行：

| 命令 | 结果 |
|---|---|
| `node packages/postprocess/test/run.ts` | PASS 56 |
| `node packages/core/test/run.ts` | PASS 44 |
| `node packages/layout/test/run.ts` | PASS 79 |
| `node packages/exporters/test/run.ts` | PASS 47 |
| `node scripts/m7-structure-probe.mjs` | PASS 字号 22/15/13/10/9pt 分档；纯图片 PDF 降级为 `hasTextLayer=false`、0 图 |
| `node scripts/m7-export-e2e.mjs` | PASS 27 断言 |
| `node scripts/build-main.mjs` / `build-renderer.mjs` | PASS |
| LibreOffice docx→PDF 数页数 | merge 2 页 / keep 3 页（= 源页数，无空白首页） |
| 真实 Electron + 真模型（CDP，`scripts/m7-ui-check.mjs`） | PASS 9 项：3 页拆页、识别 802/302/341 字、导出菜单有「保留原分页」且可勾 |
| 27 份真实识别结果批量导出 | PASS 27 页锚点、3 张表、docx 合法 |

**已知未覆盖**：导出菜单最后一步会弹系统保存对话框，脚本里没自动化那一下；该 IPC 处理函数的等价路径由 e2e 与载荷观测覆盖。

## [S1] Problem

PDF 识别结果导出成文档后"结构丢了"，用户的原话是"原 PDF 文件的版式会丢失"。落到代码上是四处具体的损失：

1. **标题层级全是平的。** 模型从不输出 `#`（实测 `out/mix-en-zh.md` 的「1. 引言 Introduction」是纯文本、`out/dense-equations.md` 29 行无一个标题、`out/zh-two-col.md` 整页并成一段）。而导出层反过来拿文件名当标题：`packages/exporters/src/index.ts:26` 给每页套 `## {label}`，等于往文档结构里掺进让标题全部同级、混入「x.pdf p3」这种噪声。
2. **图表整个消失。** `document` prompt 只要正文（`packages/core/src/prompts.ts:9`），模型不吐图片、不吐占位，`docs/CAPABILITY.md` §2 D 级也确认它不输出任何坐标。于是导出物里图注文字在、图没了，读者不知道那里原本有张图。
3. **跨页处结构被撕断。** 每页单独识别（`apps/renderer/src/pdf.ts` → `runPage`），上一页末尾的半句和下一页开头的半句各自成段，跨页表格各成一张表。
4. **DOCX 没有分页。** `packages/exporters/src/docx.ts:245` 只插一段灰色页标签，正文从头流到尾。

结论：问题不在导出格式，而在**模型输出里本来就没有结构信息**。要补结构，必须从 PDF 本身取。

## [S2] Design

### [S2.1] 结构提示 PageStructure 的来源与形状

pdfjs 已经是依赖，拆页时已持有 `PDFDocumentProxy`（`apps/renderer/src/pdf.ts:38`）。同一趟里多抽两样东西，落成纯数据 `PageStructure`：

```ts
interface StructureLine { text: string; size: number; x: number; y: number; width: number }
interface StructureImage { index: number; dataUrl: string; width: number; height: number; areaRatio: number }
interface PageStructure {
  hasTextLayer: boolean;   // false = 扫描件/纯图片，无结构提示
  pageWidth: number; pageHeight: number;
  lines: StructureLine[];
  images: StructureImage[];
}
```

- `size` 取 `textContent` item 的 `Math.hypot(transform[2], transform[3])`。实测探针对 22/15/13/10/9 pt 分档干净可辨。
- 不加粗体标记：粗体需要从字体资源名反查，可靠度低，而层级判定只靠字号与编号（见 S2.2）就够了。
- 图片：遍历 `getOperatorList()`，在 `OPS.paintImageXObject` / `paintInlineImageXObject` 处记 `index`，用 `page.objs.get(objId)` 取位图，转 canvas → PNG dataURL。
  - 位图有两种形态：node 侧（无画布）是原始像素（`kind=2/3` + `data`），渲染进程里 pdfjs 走 worker + 离屏画布给的是 `ImageBitmap`。编码器两种都要认。
  - 过滤：`areaRatio < 0.02`（图标、分隔线、页眉 logo）丢弃；同一 `objId` 只取一次；单页最多 20 张。
  - 没有文本层时，铺满整页（`areaRatio > 0.8`）的那张图是这一页的扫描稿本身，不是插图，丢弃。
  - 缩放：最长边压到 1600 px，与拆页光栅化的口径一致，避免导出物被大图撑爆。
- 结构提示**只来自 PDF**。图片文件与扫描件 `hasTextLayer=false`、`images=[]`，走启发式兜底。

### [S2.2] 标题层级推断（纯函数）

`packages/layout/src/headings.ts`，输入多页 `PageStructure`，输出每页一组 `HeadingHint { level: 1|2|3; text: string; source }`。

判定优先级 **编号 > 字号 > 模式**（编号带语义，比字号稳）：

- 正文字号 = 全文档 `lines` 里出现次数最多的 `size`（并列取小）。
- 字号档：`size >= body * 1.12` 且 `width < pageWidth * 0.9` 的行是候选；把候选字号去重降序，第 1 档 → H1，第 2 档 → H2，第 3 档起 → H3（最多 3 级）。
- 编号档：`^(\d+(?:\.\d+)*)[.、\s]` → 层级 = 点段数 + 1（`1` → H1，`1.1` → H2）；`^第[一二三四五六七八九十百]+[章篇]` → H1；`^第[…]+节` → H2。编号档与字号档冲突时取编号档。
- 无文本层兜底：`^(摘要|Abstract|关键词|Keywords|引言|前言|绪论|结论|参考文献|References|附录|致谢)\b` → H1；`编号`（`1`、`1.1`、`第X章`）→ 按层级。四位数以上的编号当成年份/页码，不算章节号。
- 兜底**只在「这一页一条字号候选都没有」时启用**：有文字层的页已经有字号档可依，再跑兜底会把「2023 年我们做了三件事」这类正文误提成标题。
- 文档级修正：若首页存在「不编号的最大字号标题」，它就是文档标题（论文题目/封面标题），其余标题整体下沉一级。否则「Document Title」和「1 Introduction」会都落在 H1，层级被压平。
- 图注不参与推断：`Figure 1: …` / `图 1 …` 这类行常常比正文稍大，靠字号过滤不可靠，直接用图注正则排除。
- 有序列表保护：相邻且编号连续（n、n+1）的短段视为有序列表，不参与兜底提升 —— 只看「下一段」会漏掉列表最后一项。

提升到 markdown：`promoteHeadings(markdown, hints)` 对每条 hint 在段落里做归一化匹配（去空白、去 markdown 前缀、全角转半角、只保留字母数字汉字）。

匹配条件（比"相似度阈值"更严、更可预测）：
- 段落归一化文本必须**以**候选标题开头（仅"包含"不算）；
- 段落长度不超过 max(2 × 标题长度, 60 字) —— 模型常把标题和后面的正文并进一段，这时加 `#` 会把正文也变成标题。

### [S2.3] 图片插回与占位

`packages/layout/src/figures.ts`。图注行 = `lines` 里匹配 `^(图|圖|Figure|Fig\.|Table|表)\s*\d+` 的行，按 `y` 降序排成阅读顺序。

- 图片数与图注数相等 → 按 `index` / 阅读顺序一一配对。
- 不等 → 图片按序追加到该页末尾，标记未匹配图注。
- 插入位置：在 markdown 里找到匹配该图注文本的段落，插在它**之前**；找不到则该图落到页末。
- 落成 markdown 图片语法 `![图注](data:image/png;base64,…)`。三个导出格式共用同一份表示：
  - HTML → `<figure><img><figcaption>`（内嵌 data URI，单文件自包含）
  - DOCX → `ImageRun`（base64 解码成 Buffer，尺寸从 PNG 的 IHDR 读，宽上限 560 px）
  - Markdown → 导出时把图片落到同级 `<名字>.assets/` 目录，正文里用相对路径引用。实测一本 71 页的规范里那张整页扫描图让 md 从 100 KB 涨到 511 KB，内联 data URI 的代价在长文档上不可接受。
- 图注去重：图片是按图注插入的，紧随其后的段落通常就是那条图注本身。这时 HTML/DOCX 不再输出 figcaption，否则图注会出现两遍。
- 抽不到图（扫描件）但存在图注 → 在图注段落前插一行可见占位：`[图 · p3 原页有图，本页没有可抽取的内嵌图片]`。占位只在「这一页确实来自 PDF」时出现 —— 单张图片输入没有原页，说「原页有图」是错的。
- 整页扫描稿不算插图：没有文本层的页，面积超过 40% 的图就是"这一页本身"，它的文字已经进了正文；没有图注配对且面积过半的图也丢弃。

### [S2.4] 跨页续接与分页开关

`packages/layout/src/assemble.ts`。导出时按页序扫描，规则只有两条，其余一律不动：

- **段落续接**：上页最后一块是段落且末字符不在 `。．.！!？?…；;：:` 与右引号/右括号集合里；下页第一块也是段落（不是标题、列表、表格、图片、图注）→ 拼接成一段。
  - 逗号、顿号**不算**句末：中文段落被页边界切开时上一页常常正断在逗号上（「本文提出了新方法，」/「该方法效果最好。」），把它们当终止等于让续接对中文永远不生效。
  - 列表在两侧都要排除：上一页以列表收尾时，下一页的正文不是这个列表项的延续。
  - 连接符：两侧都是东亚字符（含全角标点）时不加空格，英文补一个空格，连字符断词（`informa-` + `tion`）直接接上。
- **表格续接**：上页最后一块是表格，下页第一块也是表格，列数相同，且下页首行单元格文本与本页首行逐格一致（跨页重复表头）→ 丢掉下页首行，其余行接到本页表格的 `</tbody>` 之前。
- 图注块不参与续接：图注天然没有句末标点，不加这条会把它和下一页正文粘成一句。

开关 `pageMode: 'merge' | 'keep'`，默认 `merge`（用户已确认）：

| | merge（默认） | keep |
|---|---|---|
| 跨页续接 | 执行 | 不执行 |
| Markdown | `<!-- page N: label -->` 注释 | 同左，且注释后加 `---` |
| HTML | 灰色 `.page-label` | 同左，且（除首页外）该标签 `page-break-before: always` |
| DOCX | 灰色小字页标签 | 同左，且（除首页外）该段 `pageBreakBefore: true` |

第一页的页标签不能加分页符，否则打印/打开时前面会多出一张空白页。keep 模式导出的页数因此正好等于源页数（实测 3 页 PDF → 3 页 DOCX）。

页锚点位置：续接发生时页锚点留在原位，也就是落在合并后的段落之后。合并段落的起点归属于前一页，锚点之后的文字才属于后一页 —— 页码依然单调递增，追溯不串页。

### [S2.5] 页锚点与假标题的退场

多页导出不再用 `## {label}` 当分段（`packages/exporters/src/index.ts:26` 的现行行为）。改为 `<!-- page N: label -->` 一行注释承载页码与来源，三种格式各自渲染成灰色小字。单页导出不插锚点。

这样既去掉了"文件名冒充标题"的噪声，又保住了"这段文字来自哪一页"的可追溯性。

导出物标题（题头）仍用文件名派生：HTML 的 `<title>` 与 DOCX 的题头拿它，Markdown 不用 —— Markdown 里的标题现在来自 PDF 自己的文档标题，再套一层文件名会变成两个标题。`toHtml` 对空标题回落到默认值，避免写出 `<title></title>`。

### [S2.6] 数据流与接口

结构提示**不进识别结果、不进缓存**，只在导出时使用（用户已确认）。链路：

```
addPaths(PDF)            renderer    renderPdf() 同时产出 PageStructure
  → Item.structure                   挂在列表项上，生命周期同界面
  → api.export({pages:[{label, markdown, structure}], pageMode})
  → ipcMain 'export'      main        assembleDocument() + 既有导出器
  → toMarkdown / toHtmlDocument / toDocxBuffer
```

- `packages/layout` 只放纯函数与类型，不 import pdfjs —— 这样能在 node 里直接单测。pdfjs 的对象以「形状」注入（`extract.ts` 的 `PdfPageLike`），node 探针与渲染进程各自传自己的 pdfjs 构建。
- 渲染进程运行时引入 `extract.ts`（提取必须发生在有 pdfjs 的地方），推断/插图/组装仍只在主进程导出时执行。
- `ExportPage` 增加可选 `structure?: PageStructure`；`ExportOptions` 增加 `pageMode?: 'merge' | 'keep'`。
- `packages/postprocess/src/html.ts` 的 `splitBlocks` 新增两种块：`image`（`![alt](src)`）与 `page`（页锚点注释），HTML/DOCX 两个导出器各自实现渲染。
- `identify` 的 IPC 与 `PageResult` 形状不变；`packages/cli` 不涉及（只处理图片、不导出）。

## [S3] Out of Scope

- **不做原页还原**：不生成"原页位图 + 文本层叠合"的可搜索 PDF，也不做绝对定位的版式重建。用户选的是流式增强。
- **不引入版面检测模型**（PP-DocLayout 一类）。扫描件的标题只能靠正则 + 编号，识别不到就保持现状。
- **不做字符级/块级坐标对照高亮**：模型无坐标（`docs/CAPABILITY.md` §2 D 级），此限制不变。
- **结果区不显示富化后内容**：富化只发生在导出，界面仍是模型原文。
- **不合并跨页公式块**：公式块跨页切分罕见，且合并后 LaTeX 可能不合法。
- **不为 Markdown 导出留内联图片**：图片写进同级 `<名字>.assets/` 目录，正文只留相对路径。HTML 与 DOCX 仍内嵌。
- **不做条款号的语义归一**：`2. 4.7` 只归一掉多余空格（变成 `2.4.7`），不纠正模型认错的数字。
- 繁体保留、竖排保真、韩语、跨页表格的**列结构变化**等既有能力限制不变。

## Tasks

- [x] T1: `PageStructure` 抽取（`apps/renderer/src/pdf.ts` + 新 fixture） — acceptance: 探针脚本对 `fixtures/synth/layout-3p.pdf` 输出两页的行数与字号分档（22/15/13/10/9 pt 各归其位），图片 dataURL 非空；对 `fixtures/synth/sample-3p.pdf`（纯图片 PDF）报告 `hasTextLayer=false` 且 `images=[]` (covers: S2.1)
- [x] T2: 标题推断与提升（`packages/layout/src/headings.ts`） — acceptance: `packages/layout/test/run.ts` 断言 22/15/13 pt 三层被推断为 H1/H2/H3、无 `#` 的 markdown 提升后含三行标题、正文段不被提升、`2.1 实验` 按编号判为 H2、`参考文献` 判为 H1、超长混合段落被安全阀跳过 (covers: S2.2)
- [x] T3: 图片插回与三格式渲染（`packages/layout/src/figures.ts` + `splitBlocks` 的 `image` 块 + html/docx 渲染） — acceptance: md 产物含 `![Figure 1:` 且 src 是 data URI；html 产物含 `<figure>`，图注只出现一次（紧随其后的段落是同一条图注时不额外输出 `<figcaption>`）；docx 解压后 `word/media/` 至少 1 个文件；扫描件导出含 `[图 · p` 占位，单张图片输入不含 (covers: S2.3)
- [x] T4: 跨页续接与 `pageMode`（`packages/layout/src/assemble.ts`） — acceptance: 构造跨页断句在 merge 下并成一段且句子只出现一次、keep 下保持两段；**断在中文逗号上也要接**；上页以列表/图注收尾时不接；跨页重复表头在 merge 下合并为一张表且表头只出现一次、行落在 `tbody` 内；keep 模式 docx 的分页符数量恰好等于「页数 − 1」 (covers: S2.4)
- [x] T5: IPC 与 UI 开关（`apps/desktop/src/main.ts` 导出处理 + `App.tsx` 勾选项 + preload 类型） — acceptance: 导出下拉出现「保留原分页」勾选，勾选后导出的 docx 页数等于源页数（转 PDF 数页验证），不勾则页数更少 (covers: S2.6)
- [x] T6: fixture 生成脚本 + 端到端脚本 + 文档（`scripts/m7-make-layout-pdf.py`、`scripts/m7-export-e2e.mjs`、README） — acceptance: 一条命令产出三种格式并对 T3/T4 的关键结构做断言；README 补一段说明与已知限制 (covers: S2.3, S2.4)

## Journey log

- **为什么不走"原页叠字/版面重建"**：那两条路能让观感更接近原件，但需要每页多次 OCR 或引入版面模型；已测绘数据（`docs/CAPABILITY.md` §1.2）显示 prefill 随像素超线性增长，按块切分会把单页成本推高一个量级。用户明确选了"不要还原原页，但结构别丢"，所以本轮只补结构。
- **为什么结构提示不做缓存**：`ResultCache` 是按图片内容寻址的（`apps/desktop/src/result-cache.ts:40`），结构提示来自 PDF 而非位图，塞进缓存会让带图文档的缓存体积翻几倍。它在打开时重算是毫秒级，不值得为它改缓存键。
- **位图在两种环境里形态不同（踩坑）**：node 里 `page.objs.get()` 给的是原始像素，渲染进程里走 worker + 离屏画布给的是 `ImageBitmap`。只按原始像素写，界面上跑出来就是"标题回来了、图没了"，而且日志里看不出错 —— 叶子节点返回 null 被静默跳过。教训：图片抽取必须在真实渲染进程里验证一次，纯 node 测试会给出假绿灯。
- **图注会被导出两遍（踩坑）**：图片按图注插在段落之前，导出时又给 `<figure>` 配了 figcaption，于是图注出现了两次。改成导出侧判断「紧随其后的段落是不是同一条图注」，是就不出 figcaption。
- **keep 模式多出一张空白页（踩坑）**：第一页的页标签也带了 `pageBreakBefore`，Word/LibreOffice 会在文档开头先断一次页。修好后 3 页 PDF 导出的 DOCX 正好 3 页 —— 这条只有真的把 docx 转成 PDF 数页数才会发现。
- **续接规则被测试样本"骗过"（评审发现）**：我原来把逗号、顿号当成句末标点，而 fixture 的断句恰好断在英文单词中间（"…continues on the"），测试全绿但中文最常见的断页位置（断在逗号上）根本不会续接。教训：断句规则的测试样本必须覆盖中文标点，英文 fixture 会掩盖这类错误。同一个评审还发现「上一页以列表收尾」会把下一页正文吸进列表项 —— 排除条件必须两侧都判。
- **一条公式能把整份导出搞挂（用户实测发现）**：公式里出现裸 `<`（`a < b`）时，temml/mathml2omml 会把 `<` 原样写进 `<m:t>`，docx 交给 xmldom 解析报 `Invalid XML: attribute of <b<> without a value`，整个导出失败。修法是两层：`<m:t>` 内的文本先转义，`ImportedXmlComponent.fromXmlString` 外面再兜一层 try/catch（转不出来退回纯文本）。教训：`latexToOmml` 自己 try/catch 了，但**调用方随后还有一次 XML 解析**，那一步没兜住，等于前面的防护白做。
- **一本 71 页的真规范把"兜底"打穿了（用户实测发现）**：GB 55001 导出后 54 个 H1 里 43 个是术语表条目，另有目录行、正文条款被提成标题。根因是我把兜底条件写成「本页没有字号候选」——而这套 PDF 有文字层，只是术语表页、目录页、条款页上所有字同号，于是整页没候选 → 兜底开火。正确条件是「本页根本没有文字层」，另外加了三道闸：目录行（省略号+页码）永不当标题、整页 ≥3 个递增编号按清单处理、扫描件兜底只认层级 ≤2 且 ≤20 字的行。教训：**"没有信号"和"信号说没有"是两回事**，前者只该保守处理。
- **模型把条款号写成 `2. 4.7`**：`2. ` 被当成有序列表序号，正文变列表项并重新编号成 1、2、3，条款号直接错乱（一本规范里 50 行）。在 `normalizeMarkdown` 里归一成 `2.4.7`，且只认「点分三段以上」，所以 `1. 5 人以上` 这种真列表项不会被误改。
- **版权页整页扫描图被当插图**：该页没有文本层，图是"这一页本身"，插进正文等于把 OCR 过的内容再贴一遍，还让 md 里 65% 的体积是 base64。没有文本层的页，面积 >40% 的图直接判为扫描稿丢弃。
