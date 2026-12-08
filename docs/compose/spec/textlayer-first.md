---
feature: textlayer-first
status: delivered
updated: 2026-12-08
source: feat/textlayer-first
---

# PDF 文本层优先

## Report

**What was built** — 新增 `packages/textlayer`（纯函数：文本层抽取、质量门、行/段落/阅读顺序、表格与公式区域检测、正文组装），渲染进程拆页时同趟抽文本层并从同一张 canvas 裁出表格/公式区域；`apps/renderer/src/textlayer-run.ts` 负责编排——正文本地生成、只有裁剪区域送模型；界面加来源提示与每页 `文`/`模` 强制开关。扫描件与文本层乱码页自动回退整页 OCR，行为与以前一致。

**Verification** —
- `node packages/textlayer/test/run.ts` → 73 passed, 0 failed（含假 pdfjs 页面对象的抽取测试、回退路径测试）
- `node packages/postprocess/test/run.ts` → 56 passed；`packages/core` → 44 passed；`packages/exporters` → 33 passed
- `node scripts/m9-textlayer-probe.mjs` → 探针全部通过（fixture p1 框线 24 条、检出 1 个 3×3 表格与 1 个公式区域；纯图片 PDF 三页均 `hasTextLayer=false` 且被质量门拦截）
- `node scripts/m9-textlayer-e2e.mjs` → 2 页文本层路径共 60 ms，模型调用 2 次且全部是局部区域，0 次整页 `document` 调用
- 渲染进程 `vite build` 通过
- 浏览器内端到端（`apps/renderer/e2e/textlayer.html`，桩 API 只在测试入口使用）：打开 fixture PDF → 点「识别」→ p1 结果 282 字、顶部显示「本页正文来自 PDF 文本层；局部 OCR：表格 1、公式 1」，p2（无框线表格页）81 字、0 次模型调用；点行内 `文` 变 `模` 后**立即重跑**，只发一次整页 `document` 调用且不再有来源提示。

## [S1] Problem

PDF 现在一律走「光栅化 → OCR」：`apps/renderer/src/pdf.ts:49-62` 把每页画进 canvas、存成 JPEG，再送 0.8B 模型识别。但**原生 PDF 的文字本来就在文件里**，走这条路等于把精确字符先烧成位图，再让模型猜回来。

代价是可量的（`docs/CAPABILITY.md` + `docs/BAKEOFF.md` 实测）：

- 字符准确率：印刷页 84.4%（整页参考对照）/ 86.9%（真值组），密集公式页 79.1%、手写页 72.9%、生僻字 13.1%
- 速度与资源：整页 5.8 s、占显存、prefill 随像素超线性；一本 200 页的书要 20 分钟
- 结构：模型**不输出坐标**（D 级结论），所以做不了行级对照；标题层级、图片只能事后从别处补

而文本层免费给出：精确文字、行级坐标、字号、字体、矢量框线。代价为零。

目标：**有文本层的页不再调用模型取正文**，只在表格与公式这类文本层表达不了的地方做局部 OCR，然后把结果拼回去。

## [S2] Design

### [S2.1] 抽取：一趟拿齐

`packages/textlayer/src/extract.ts` 从 pdfjs 的一页里抽纯数据（不 import pdfjs，靠形状注入，便于 node 单测）：

```ts
interface TextLine {
  text: string;      // 拼接后的行文本
  size: number;      // pt，取 transform 的纵向缩放
  x: number; y: number; width: number;   // PDF 用户空间坐标，原点左下
  fontKey?: string;  // fontName，用于公式判定
}
interface Rule { x1: number; y1: number; x2: number; y2: number }  // 水平/垂直线段
interface PageText {
  hasTextLayer: boolean;
  pageWidth: number; pageHeight: number;
  lines: TextLine[];
  rules: Rule[];
}
```

- 文本项：`getTextContent()` 的 items，按 `transform` 的 `[a,b,c,d,e,f]` 取出 `size = hypot(c,d)`、`x = e`、`y = f`。
- 框线：`getOperatorList()` 里 `OPS.constructPath` / `OPS.rectangle` / `OPS.stroke` / `OPS.fill` 的参数，只保留轴对齐线段（`|x1−x2| < 0.6` 或 `|y1−y2| < 0.6`），过滤掉长度 < 2pt 的装饰。
- 与 `renderPdf` 同趟执行（canvas 已在手），每页多返回 `textLayer` 与 `crops`，不改现有 `dataUrl/width/height` 三个字段。

### [S2.2] 质量门：什么时候不能用文本层

`packages/textlayer/src/gate.ts`，输入 `PageText`，输出 `{usable: boolean, reasons: string[]}`。任一不满足即不可用 → 该页回退现有 OCR 路径（行为完全不变）：

| 判据 | 阈值 | 为什么 |
|---|---|---|
| 有效字符数 | ≥ 32 | 只有页码/页眉的页不值得走文本层 |
| 替换字符占比 | `U+FFFD` 为 0，且 `(cid:` 之类的裸标记为 0 | 字体缺 ToUnicode 时 pdfjs 直接吐乱码 |
| 行数 | ≥ 3 | 单行页多半是扫描件里的书签或水印 |
| 乱码行占比 | ≤ 20% | 中文 CID 缺失常见表现是整行乱码，与正常行混排 |

阈值写在 `gate.ts` 的 `DEFAULTS` 里，由 fixture 实测标定后回填，不在调用处散落魔数。

### [S2.3] 行 → 段落 → markdown

`lines.ts` + `markdown.ts`：

- **聚行**：同一 baseline 容差 `0.5 × size` 内的文本项合成一行，行内按 `x` 升序。
- **拼接**：两侧都是 CJK 时不加分隔；两侧都是拉丁且原间隙 > `0.25 × size` 时补一个空格；**任何两侧只要原间隙 > `1.2 × size`（明显的两列对齐）就补一个空格**——否则「模型 分数 差值」会被粘成「模型分数差值」，无框线表格的退化文本连对齐都没了；行尾软连字符（`-` 后接小写）接回。
- **切段**：行距 > `1.7 × 行内最大字号`，或首行缩进 ≥ `2 × size`，或该行以句末标点（`。．.！!？?；;：:` 与右引号/右括号）结尾**且该行不是满行宽**，则另起一段。最后那个「且」是必须的：中文正文两端对齐，句子结束点经常正好落在行尾，只看标点会变成「一句话一段」。
- **丢页码**：页面上下 7% 内、长度 ≤ 24 字、且形如 `7` / `- 7 -` / `第 7 页` 的行直接丢掉。只认 1–3 位数字与带装饰的页码：**四位数不当页码**（「2024」多半是年份）。OCR 的 prompt 里写了「忽略页眉页脚」，文本层没有这条提示，得靠这个启发式补齐；页眉书名不丢。
- **输出**：段落之间空一行；不做标题提升（那是 flow-structure 的范围，本分支不含）。

### [S2.4] 阅读顺序

文本项的内容流顺序对单栏是正确的，对双栏常常是「左栏一行、右栏一行」交错。判据与处理：

- 对全部行的 `x` 做直方图，若存在一列宽 > `0.06 × pageWidth` 的空白带，左右两侧行数都 ≥ 3，且**两侧纵向高度接近**（短的一侧 ≥ 长的一侧 40%）并纵向重叠，则判为双栏。「高度接近」这条是防「正文 + 右侧旁注/图注」被当成双栏——那样重排会把旁注整体搬到正文之后。
- 双栏页按「栏内自上而下、栏间自左而右」重排；单栏页保持内容流顺序不动（不引入新风险）。

### [S2.5] 表格区域：从框线来

`regions.ts`。文字层只有字符，没有行列语义，但**有框线**：

- 把 `rules` 里的水平线段按 `y` 聚成行线、垂直线段按 `x` 聚成列线（容差 1.5pt）。
- 相邻行线 + 相邻列线围成的格子记为「有框」；一个区域被判为表格需要：≥ 2 行线 × ≥ 2 列线、格子总数 ≥ 4、有框格子占比 ≥ 0.6。
- 裁剪框 = 区域外接矩形外扩 4pt，并夹在页面内。
- **无框线表格本版不识别**（只靠空白对齐的重建准确率不够，宁可不做），这类页的表格会退化成文本层行——在 §S2.8 的结果里如实标出来。

### [S2.6] 公式区域：行级判定 + 只认像 LaTeX 的返回

- 行级判据：数学符号（`∑∫√≤≥±×÷∞∂∇∈∉⊂⊆→⇒≈≠⟨⟩`）计数 ≥ 2，或 `fontKey` 命中 `/math|stix|cambria|symbol|mtmi|cmex|msam/i`。
- 裁剪范围 = 该行外接矩形外扩 4pt；同一 baseline 的相邻公式行合并成一个区域，避免一条多行公式被切碎。
- 调用 `formula` 任务；**只有**返回同时满足「非空、含 `\`/`^`/`_` 至少一项、花括号配平、长度 2–400、未被退化检测命中」才替换，否则保留文本层原文并在 warnings 里记一条。

### [S2.7] 合并与结果形状

`fill.ts`：按区域在正文里的位置替换。

- 表格区域：删掉该矩形内的所有文本层行，在原位置插入模型返回的 `<table>`。「在框内」按**行宽的重叠比例 ≥ 60%** 判定，不是看中心点——中心点在框内就把整行删掉，会把从正文区一直延伸进表格的长行整行吃掉。
- 公式区域：删掉该矩形内的行，插入 `$$ … $$` 包裹的 LaTeX。
- 替换按 `y` 降序依次进行，未覆盖的行原样保留；区域之间不重叠（检测阶段已按 IOU 去重）。

`PageResult` 增加两个可选字段（不改现有字段语义）：

```ts
source?: 'textlayer' | 'ocr';          // 本页正文来源
patchSummary?: { tables: number; formulas: number; failed: number };
```

### [S2.8] 缓存与回退

- 文本层正文不进 `ResultCache`（那是按位图哈希寻址的，且文本层重算是毫秒级）。
- 局部裁剪图走现有 `identify` 通道 → 自然进入结果缓存，同图同任务第二次是毫秒级。
- 任何异常（`identify` 抛错、模型不可用、质量门不过、组装结果为空）都回退到「整页 OCR」，不产生半成品；回退原因作为该页结果的 `warnings` 一条（「本页回退整页 OCR：…」）显示出来。
- 编排层返回 `{result}` / `{fallback}` 两种结果，调用方只在拿到 `result` 时才当作完成，其余一律进 OCR 批次。

### [S2.9] UI

- 结果区顶部显示来源：「本页来自 PDF 文本层」/「整页 OCR」；有裁剪时追加「局部 OCR：表格 1、公式 2」。没有这个标记用户会以为模型没跑成功。
- 每个 PDF 页的行内操作里增加 `文` / `模` 开关：点一下切换并**立刻按新选择重跑该页**（只切标记不重跑，用户会以为按钮没反应）。

### [S2.10] 与现有链路的关系

- `identify` 的 IPC、`PageResult` 的必填字段、`packages/core` 管线、导出器都不改；文本层页在渲染进程本地组装出 `PageResult` 形状交给同一套界面与导出。
- `packages/cli` 不涉及（只处理图片）。

## [S3] Out of Scope

- **无框线表格重建**：本版只认矢量框线；纯空白对齐的表格退化成文本。
- **行内公式混排**：公式按整行替换，一行里夹着正文的段落不处理。
- **扫描件**：没有文本层的页完全走现有 OCR 路径，行为不变。
- **坐标对照高亮**：本分支不提供行级高亮 UI（数据已经有了，UI 是另一件事）。
- **原页还原 / 版式重建**：导出仍是流式文档。
- **跨页合并、标题层级、图片回填**：那属于 flow-structure（`feat/flow-structure`），本分支不实现、不改 `packages/layout`。

## Tasks

- [x] T1: `packages/textlayer` 的抽取与质量门（`types.ts` / `extract.ts` / `gate.ts` + 单测） — acceptance: 	node 单测用假 pdfjs 页面对象断言行聚合/字号/坐标正确；`qianziwen`-类乱码输入被 gate 判为不可用且给出原因 (covers: S2.1, S2.2)
- [x] T2: 行聚合、段落切分、阅读顺序（`lines.ts` / `markdown.ts` + 单测） — acceptance: 双栏样本被重排成「左栏全部 → 右栏全部」，单栏顺序不变；CJK 拼接不插空格、拉丁单词间插一个空格；软连字符被接回；句末标点处切段 (covers: S2.3, S2.4)
- [x] T3: fixture + node 探针（`scripts/m9-make-textlayer-pdf.py` / `scripts/m9-textlayer-probe.mjs`） — acceptance: 生成的 PDF 含 1 个有框线表格与 1 行公式，探针输出该页 `hasTextLayer=true`、行数、表格区域数 = 1、公式区域数 ≥ 1；对 `fixtures/synth/sample-3p.pdf`（纯图片）输出 `hasTextLayer=false` 且 gate 判不可用 (covers: S2.1)
- [x] T4: 表格与公式区域检测（`regions.ts` + 单测） — acceptance: 有框线表格被检出且行列数正确、裁剪框在页面内；无框线表格不被误判；公式行被检出、相邻公式行合并 (covers: S2.5, S2.6)
- [x] T5: 合并与回退（`fill.ts` + 单测） — acceptance: 表格区域的原始文本行被 HTML 取代且不重复、公式行被 `$$…$$` 取代、模型失败时保留原文并记 warning、区域重叠时按 IOU 去重 (covers: S2.7, S2.8)
- [x] T6: 渲染进程接入（`pdf.ts` 抽取 + 裁剪 + `App.tsx` 分流与来源标记 + 强制 OCR） — acceptance: 打开带文本层的 PDF 点识别，不启动 sidecar 也能出结果且结果区显示「来自 PDF 文本层」；有表格/公式的页显示局部 OCR 数量；点「强制 OCR」后该页改走模型 (covers: S2.1, S2.7, S2.9)
- [x] T7: 端到端脚本与文档（`scripts/m9-textlayer-e2e.mjs` + README 一段） — acceptance: 一条命令对 fixture 产出「文本层 vs OCR」的字数、耗时对照，并断言文本层页没有调用模型 (covers: S2.8, S2.10)

## Journey log

- **复核揪出的五处（都是真问题，已修）**：(1) S2.6 的「像 LaTeX 才替换」根本没实现，模型回一段普通文字也会被包进 `$` 塞进正文——现在有 `looksLikeLatex`（含 `\`/`^`/`_`、花括号配平、长度 2–400）；(2) 切段只看「上一行以句号结尾」，中文两端对齐时等于一句话一段——补了「满行宽不算段落结束」；(3) 双栏判定只看有没有空白带，正文 + 右侧旁注会被重排——补了纵向高度比例；(4) 编排层没兜 `identify` 抛错、外层 catch 又把整批标成失败，等于一次 IPC 异常把已经在本地出完正文的页也一起变成失败——现在编排层返回 `{result}|{fallback}`，外层只给真正没结果的页标错；(5) 文本层结果没走 `normalizeMarkdown`，与 OCR 路径产出不等价——现在补上了。

- **为什么不基于 `feat/flow-structure`**：那条分支已经把文本层抽取（行文本/字号/坐标/内嵌图）落地了，复用它本可以省掉 §S2.1。但用户选了自己再抽一遍，代价是两处重复实现、将来合并要处理 `apps/renderer/src/pdf.ts` 与类型定义的冲突。本分支因此刻意把新逻辑放进独立的 `packages/textlayer`、不碰 `packages/layout`，把冲突面压到 `pdf.ts` 一个文件；两边对行数据的形状（`text/size/x/y/width`）保持一致，将来合并可以直接换实现、保留本分支的区域检测与合并逻辑。
- **pdfjs 的 `constructPath` 参数形状（踩坑，且差点被掩盖）**：第一版把参数当成「一整条扁平坐标数组」来走，结果一条框线都取不到——它对外的形状是 `[ops, 立即参数, 变换后的点]`，最后那个数组才是按指令逐个消耗的点坐标。更糟的是当时把 `getOperatorList()` 与解析逻辑一起包在同一个 `try` 里，解析里的编程错误（`strokedOps` 少写了一层 `opts.ops`）被当成「这页没有框线」静默吞掉，探针只报「框线=0」。教训两条：外部格式的东西必须拿真样本打出来看参数，不能照文档猜；`try/catch` 只该包住真正会失败的那一步，不能把同层的编程错误一起兜掉。
- **填充矩形不是表格边线**：PDF 里单元格底色也是矩形路径。只把**描边过**的路径记成框线（`stroke`/`fillStroke` 之类），纯 `fill` 的丢弃，否则底色会把网格计数翻倍。
- **浏览器里验证界面要用 `window.moocr`**：preload 注入的名字是 `moocr` 不是 `api`，`capabilities()` 返回的 `hasRuntime`/`runtime` 决定首屏是否弹向导、`识别` 按钮是否可用。桩里这两个字段给漏了，表现是「按钮永远灰着」，而代码其实是好的——测试脚手架的错不能记到实现头上，但会把验证时间翻倍。
- **文本层不剔除页眉页脚**：OCR 的 prompt 里写了 ignoring headers and footers，文本层没有这条提示，所以补了「上下边缘 + 短 + 像页码」的启发式（`dropMarginalLines`），只丢纯页码，页眉书名保留——不然用户会发现文本层结果里多出一堆页码，而 OCR 结果没有。
