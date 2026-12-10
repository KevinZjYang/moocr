/**
 * layout 纯逻辑回归测试。无框架，`node packages/layout/test/run.ts` 直接跑。
 *
 * 测试数据是 fixtures/synth/layout-3p.pdf 的实测结构（见 scripts/m7-structure-probe.mjs），
 * 加上几份手写的负面样本 —— 结构还原最怕的不是漏，而是把正文错标成标题。
 */
import {
  bodyFontSize,
  inferHeadings,
  normalizeHeading,
  promoteHeadings,
  type HeadingHint,
} from '../src/headings.ts';
import { figureCaptions, placeFigures, CAPTION_LIKE } from '../src/figures.ts';
import { assembleDocument, joinContinuation, mergeTables } from '../src/assemble.ts';
import type { PageStructure, StructureImage, TextLine } from '../src/types.ts';

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`);
    if (detail !== undefined) console.log('       ', JSON.stringify(detail));
  }
}

function eq(name: string, actual: unknown, expected: unknown) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
}

function line(text: string, size: number, width = 200, y = 700): TextLine {
  return { text, size, x: 70, y, width };
}

function page(lines: TextLine[], images: StructureImage[] = []): PageStructure {
  return { hasTextLayer: lines.length > 0, pageWidth: 595, pageHeight: 842, lines, rules: [], images };
}

/** fixtures/synth/layout-3p.pdf 三页的实测结构（只取关键行） */
function layoutFixture(): PageStructure[] {
  return [
    page([
      line('Layout Probe Document', 22, 254),
      line('Author Name, Affiliation', 10, 105),
      line('1 Introduction', 15, 100),
      line('This paragraph exists to measure whether font size', 10, 306),
      line('can be recovered from the text layer reliably enough', 10, 282),
      line('to infer heading levels across a document.', 10, 266),
      line('1.1 Scope of the probe', 13, 139),
      line('Figure 1: embedded table screenshot', 9, 149),
      line('The paragraph below the figure runs on past the page and', 10, 320),
    ]),
    page([
      line('next page and stops here.', 10, 130),
      line('2 Experiments', 15, 102),
      line('We report the accuracy of each variant below; the table', 10, 300),
      line('Model', 10, 27),
      line('Score', 10, 26),
      line('Delta', 10, 23),
    ]),
    page([
      line('Model', 10, 27),
      line('ours', 10, 19),
      line('3 Conclusion', 15, 95),
      line('Structure is recovered from the text layer, not the model.', 10, 300),
      line('References', 15, 78),
    ]),
  ];
}

// ---------------------------------------------------------------- 归一化与正文字号
console.log('\n[headings] normalize');
eq('去标点与空白', normalizeHeading('1. Introduction'), '1introduction');
eq('全角标点同样丢弃', normalizeHeading('1、引言 Introduction'), '1引言introduction');
eq('去 markdown 标记', normalizeHeading('## 2.1 实验'), '21实验');

console.log('\n[headings] bodyFontSize');
eq('fixture 正文字号', bodyFontSize(layoutFixture()), 10);
eq('无文字层返回 0', bodyFontSize([page([])]), 0);

// ---------------------------------------------------------------- 推断
console.log('\n[headings] infer');
const hints = inferHeadings(layoutFixture());
eq('第 1 页候选数', hints[0].length, 3);

const h1 = hints[0];
eq('文档标题 → H1（不编号的最大字号）', h1[0], {
  level: 1,
  text: 'Layout Probe Document',
  source: 'size',
});
eq('1 Introduction → H2（编号 1 级 + 文档标题下沉）', h1[1], {
  level: 2,
  text: '1 Introduction',
  source: 'numbering',
});
eq('1.1 Scope → H3（编号 2 级 + 下沉）', h1[2], {
  level: 3,
  text: '1.1 Scope of the probe',
  source: 'numbering',
});

check('作者行不当标题', !h1.some((h) => h.text.includes('Author')), h1);
check('图注不当标题', !h1.some((h) => h.text.startsWith('Figure')), h1);
check('正文行不当标题', !h1.some((h) => h.text.startsWith('This paragraph')), h1);

const p2 = hints[1];
eq('第 2 页只有一个标题', p2.length, 1);
eq('2 Experiments → H2', p2[0].level, 2);
check('表格单元格不当标题', !p2.some((h) => h.text === 'Model'), p2);

const p3 = hints[2];
eq('第 3 页 3 Conclusion 与 References', p3.map((h) => h.text), ['3 Conclusion', 'References']);
eq('References 按字号档 → H2', p3[1].level, 2);

// 没有文档标题时不整体下沉，编号 1 级就是 H1
const noTitle = inferHeadings([
  page([line('1 Introduction', 15, 100), line('body text here', 10, 200)]),
]);
eq('无文档标题时 1 Introduction 为 H1', noTitle[0][0].level, 1);

// 扫描件没有行信息
const scanned = inferHeadings([page([])]);
eq('扫描件不产出候选', scanned[0].length, 0);

// ---------------------------------------------------------------- 提升
console.log('\n[headings] promote');

const ocrPage1 = [
  'Layout Probe Document',
  '',
  'Author Name, Affiliation',
  '',
  '1 Introduction',
  '',
  'This paragraph exists to measure whether font size can be recovered from the text layer reliably enough to infer heading levels across a document.',
  '',
  '1.1 Scope of the probe',
  '',
  'Figure 1: embedded table screenshot',
].join('\n');

const promoted = promoteHeadings(ocrPage1, hints[0]);
eq('提升 3 个', promoted.promoted, 3);
check('标题变成 #', promoted.markdown.includes('# Layout Probe Document'), promoted.markdown);
check('章节变成 ##', promoted.markdown.includes('## 1 Introduction'), promoted.markdown);
check('小节变成 ###', promoted.markdown.includes('### 1.1 Scope of the probe'), promoted.markdown);
check('正文段保持原样', promoted.markdown.includes('\nThis paragraph exists to measure'), promoted.markdown);
check(
  '作者行保持原样',
  promoted.markdown.includes('Author Name, Affiliation') && !promoted.markdown.includes('# Author'),
  promoted.markdown
);

// 安全阀：模型把标题和正文并成一段时不提升
const mergedHeading = promoteHeadings(
  '1 Introduction This paragraph was merged into the heading paragraph by the model and is far too long to be a heading.',
  hints[0]
);
eq('标题与正文并段时不提升', mergedHeading.promoted, 0);

// 安全阀：只"包含"标题不"以标题开头"时不提升
const contains = promoteHeadings('See section 1 Introduction for details about the method.', hints[0]);
eq('仅包含标题词不提升', contains.promoted, 0);

// 幂等：已经有了标题标记的段落不再叠加
const already = promoteHeadings('## 1 Introduction\n\nbody', hints[0]);
check('不重复加 #', already.markdown.startsWith('## 1 Introduction'), already.markdown);

// ---------------------------------------------------------------- 兜底
console.log('\n[headings] pattern fallback');

const scanMarkdown = [
  '第三章 方法',
  '',
  '这一章介绍方法。',
  '',
  '2.1 实验设置',
  '',
  '参考文献',
  '',
  '1. 打开电源',
  '',
  '2. 等待自检',
].join('\n');

const fallback = promoteHeadings(scanMarkdown, []);
eq('扫描件按编号/常见词提升 3 个', fallback.promoted, 3);
check('「第三章 方法」→ #', fallback.markdown.includes('# 第三章 方法'), fallback.markdown);
check('「2.1 实验设置」→ ##', fallback.markdown.includes('## 2.1 实验设置'), fallback.markdown);
check('「参考文献」→ #', fallback.markdown.includes('# 参考文献'), fallback.markdown);
check(
  '连续编号的有序列表不提升',
  fallback.markdown.includes('\n1. 打开电源') && !fallback.markdown.includes('# 1. 打开电源'),
  fallback.markdown
);

// 关掉兜底就只剩文字层候选
const noPattern = promoteHeadings(scanMarkdown, [], { allowPattern: false });
eq('allowPattern=false 不提升', noPattern.promoted, 0);

// 有候选的页不再按编号兜底：否则「2023 年我们做了三件事」这类正文会被提成标题
const yearFallback = promoteHeadings('2023 年我们做了三件事', []);
eq('年份开头的正文不提升', yearFallback.promoted, 0);

const withHints = promoteHeadings('2. 实验设置\n\n正文。', [
  { level: 1, text: 'Something Else Entirely', source: 'size' },
]);
eq('有候选时不再按编号兜底', withHints.promoted, 0);

// 图注即使字号偏大也不当标题
const captionHint = inferHeadings([
  page([line('Figure 1: results', 12, 120), line('body text one', 10, 300), line('body text two', 10, 300)]),
]);
eq('图注字号偏大也不当标题', captionHint[0].length, 0);

// ---- 真实文档（GB 55001 71 页）踩到的三个误判 ----
// 1) 术语表：条目之间隔着定义段，靠"相邻编号"抓不到，必须整页判断
const glossary = [
  '三、术语',
  '',
  '1 设计工作年限 design working life',
  '',
  '设计规定的结构或结构构件不需进行大修即可按预定目的使用的年限。',
  '',
  '2 设计状况 design situations',
  '',
  '代表一定时段内实际情况的一组设计条件，设计应做到在该组条件下结构不超越有关的极限状态。',
  '',
  '3 持久设计状况 persistent design situation',
  '',
  '在结构使用过程中一定出现，且持续期很长的设计状况。',
].join('\n');
const glossaryOut = promoteHeadings(glossary, []);
check('术语表条目不被提成标题', glossaryOut.promoted === 0, glossaryOut.markdown);

// 2) 目录行：带省略号 + 页码，永远不是标题
const toc = '2.1 基本要求 …… 2\n\n附录 A 符号 …… 27';
const tocOut = promoteHeadings(toc, []);
check('目录行不被提成标题', tocOut.promoted === 0, tocOut.markdown);
const tocHint = inferHeadings([
  page([line('2.1 基本要求 …… 2', 14, 200), line('body text one', 10, 300), line('body two', 10, 300)]),
]);
eq('目录行在字号路径上也不当标题', tocHint[0].length, 0);

// 3) 扫描件兜底：层级太深（条款 2.5.3）或太长的一律不提
const clauseOnly = promoteHeadings('2.5.3 岩土性能指标和地基承载力、桩基承载力等，应通过原位测试确定', []);
eq('深编号条款在兜底里不提升', clauseOnly.promoted, 0);
const chapterOnly = promoteHeadings('2 基本规定\n\n正文内容。\n\n2.1 基本要求\n\n正文内容。', []);
check('兜底仍能认出章与节', chapterOnly.markdown.includes('# 2 基本规定') && chapterOnly.markdown.includes('## 2.1 基本要求'), chapterOnly.markdown);

// 首页那个最大字号的行如果是图注，不能认成文档标题（否则全篇标题跟着下沉）
const bigCaptionTitle = inferHeadings([
  page([
    line('图 1 系统总体架构', 24, 200),
    line('1 引言', 15, 100),
    line('body text one', 10, 300),
    line('body text two', 10, 300),
  ]),
]);
eq('大号图注不当文档标题（标题不下沉）', bigCaptionTitle[0].map((h) => h.level), [1]);

// 公式与表格块不动
const structural = promoteHeadings(
  ['1. 引言', '', '\\[E = mc^2\\]', '', '<table class="otsl-table"><tbody><tr><td>a</td></tr></tbody></table>'].join('\n'),
  [] as HeadingHint[]
);
check('公式块不被加标题', structural.markdown.includes('\\[E = mc^2\\]'), structural.markdown);
check('表格块不被加标题', structural.markdown.includes('<table class="otsl-table">'), structural.markdown);

// ---------------------------------------------------------------- 图片插回
console.log('\n[figures] captions');

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const shot = (index: number): StructureImage => ({
  index,
  dataUrl: `${PNG}#${index}`,
  width: 848,
  height: 358,
  areaRatio: 0.34,
});

const withFigure = page(
  [
    line('1 Introduction', 15, 100, 677),
    line('Figure 1: embedded table screenshot', 9, 149, 408),
    line('Figure 2: second one', 9, 120, 300),
  ],
  [shot(0)]
);
eq('图注按阅读顺序（自上而下）', figureCaptions(withFigure).map((c) => c.text), [
  'Figure 1: embedded table screenshot',
  'Figure 2: second one',
]);

console.log('\n[figures] place');
const pageWithCaption = [
  'The paragraph below the figure runs on past the page and',
  '',
  'Figure 1: embedded table screenshot',
  '',
  'Body text after the figure.',
].join('\n');

const placed = placeFigures(pageWithCaption, withFigure, { pageNo: 1 });
eq('插入 1 张图', placed.placed, 1);
eq('图注没配到图时留占位', placed.placeholders, 1);
const linesOfPlaced = placed.markdown.split('\n');
const imgAt = linesOfPlaced.findIndex((l) => l.startsWith('![Figure 1:'));
const capAt = linesOfPlaced.findIndex((l) => l.startsWith('Figure 1:'));
check('图片插在图注之前', imgAt >= 0 && imgAt < capAt, { imgAt, capAt });
check(
  '图片 alt 就是图注',
  linesOfPlaced[imgAt]?.startsWith('![Figure 1: embedded table screenshot]'),
  linesOfPlaced[imgAt]
);
check('第二个图注留占位', placed.markdown.includes('[图 · p1 原页有图，本页没有可抽取的内嵌图片]'), placed.markdown);

// 图注数 == 图片数：一一配对，不留占位
const twoImages = page(
  [line('Figure 1: first', 9, 100, 600), line('Figure 2: second', 9, 100, 400)],
  [shot(0), shot(1)]
);
const twoCaps = ['Figure 1: first', '', 'body a', '', 'Figure 2: second', '', 'body b'].join('\n');
const two = placeFigures(twoCaps, twoImages, { pageNo: 2 });
eq('两张图都配上', [two.placed, two.placeholders], [2, 0]);
check(
  '第一张在第一图注前',
  two.markdown.indexOf('![Figure 1: first]') < two.markdown.indexOf('Figure 2: second'),
  two.markdown
);

// 图片多于图注：多出来的追加到页末
const extraImage = page([line('Figure 1: only caption', 9, 100, 600)], [shot(0), shot(1)]);
const extra = placeFigures('Figure 1: only caption\n\nbody', extraImage);
eq('多出的图片追加到页末', extra.placed, 1);
check('追加的图没有 alt 图注', extra.markdown.trimEnd().endsWith(`![图](${PNG}#1)`), extra.markdown);

// 扫描件：没有文字层，图注从识别文本里认，原位留占位
const scan = placeFigures(
  ['第三章 方法', '', '图 1 系统结构', '', '正文继续。'].join('\n'),
  { hasTextLayer: false, pageWidth: 595, pageHeight: 842, lines: [], rules: [], images: [] },
  { pageNo: 7 }
);
eq('扫描件按图注留 1 个占位', [scan.placed, scan.placeholders], [0, 1]);
check('占位带页码', scan.markdown.includes('[图 · p7 '), scan.markdown);
check('占位插在图注之前', scan.markdown.indexOf('[图 · p7') < scan.markdown.indexOf('图 1 系统结构'), scan.markdown);

// 完全没有图也没有图注：原样返回
const untouched = placeFigures('纯文本，没有图。', page([line('纯文本，没有图。', 10, 100)]));
eq('无图无图注不改动', untouched.markdown, '纯文本，没有图。');

// ---------------------------------------------------------------- G6：按几何配对
console.log('\n[figures] 几何配对');
const shotAt = (index: number, rect: { x: number; y: number; width: number; height: number }): StructureImage => ({
  ...shot(index),
  rect,
});

// 两图一注：注只挨着下面那张，上面的图不该抢走它
const geo = page(
  [
    line('Figure 1: bottom one', 9, 120, 300),
    line('正文一段。', 10, 200, 250),
  ],
  [
    shotAt(0, { x: 70, y: 600, width: 400, height: 120 }),
    shotAt(1, { x: 70, y: 320, width: 400, height: 120 }),
  ]
);
const geoOut = placeFigures('Figure 1: bottom one\n\n正文一段。', geo, { pageNo: 3 });
eq('两图一注只配 1 张', geoOut.placed, 1);
check(
  '配的是离注最近的那张',
  geoOut.markdown.includes(`![Figure 1: bottom one](${PNG}#1)`),
  geoOut.markdown.slice(0, 160)
);
check('配上的图在注之前', geoOut.markdown.indexOf(`#1]`) < geoOut.markdown.indexOf('Figure 1: bottom one'));

// 注在图之上：图要插在图注段落之后，否则阅读顺序变成图—注—图
const above = page([line('图 2 架构', 9, 120, 700)], [shotAt(0, { x: 70, y: 540, width: 400, height: 120 })]);
const aboveOut = placeFigures('图 2 架构\n\n正文。', above, { pageNo: 4 });
const aboveLines = aboveOut.markdown.split('\n');
check(
  '注在图之上时图插在注后面',
  aboveLines.findIndex((l) => l.startsWith('图 2 架构')) < aboveLines.findIndex((l) => l.startsWith('![图 2 架构]')),
  aboveLines.slice(0, 5)
);

// 表注也参与配对（原来只认图，表注完全不认）
const tableCap = page([line('表 3-2 参数表', 9, 120, 300)], [shotAt(0, { x: 70, y: 320, width: 400, height: 120 })]);
const tableOut = placeFigures('表 3-2 参数表\n\n正文。', tableCap, { pageNo: 5 });
eq('表注配上图', tableOut.placed, 1);
check('表注不占位', tableOut.placeholders === 0);
check('图注正则认多种编号', ['图 1', '图1-1', '图A.1', '附图 1', '表 3-2', 'Table 4', 'Figure 1:'].every((t) => CAPTION_LIKE.test(t)), 'CAPTION_LIKE');
check('没有编号的「图所示」不算图注', !CAPTION_LIKE.test('图所示的情况很少'));

// ---------------------------------------------------------------- 组装 / 跨页续接
console.log('\n[assemble] 续接');

const tableHead = '<table class="otsl-table"><tbody>';
const rowsP2 = `${tableHead}<tr><td>Model</td><td>Score</td><td>Delta</td></tr><tr><td>baseline</td><td>92.6</td><td>0.0</td></tr></tbody></table>`;
const rowsP3 = `${tableHead}<tr><td>Model</td><td>Score</td><td>Delta</td></tr><tr><td>ours</td><td>96.8</td><td>+4.2</td></tr><tr><td>ours+cr</td><td>97.1</td><td>+4.5</td></tr></tbody></table>`;

const p1md = [
  'Layout Probe Document',
  '',
  '1 Introduction',
  '',
  'This paragraph exists to measure whether font size can be recovered from the text layer.',
  '',
  'Figure 1: embedded table screenshot',
  '',
  'The paragraph below the figure runs on past the page and',
  'is deliberately left without a closing punctuation mark on',
  'this page, and the paragraph continues on the',
].join('\n');

const p2md = ['next page and stops here.', '', '2 Experiments', '', 'We report the accuracy below.', '', rowsP2].join('\n');
const p3md = [rowsP3, '', '3 Conclusion', '', 'Structure is recovered from the text layer.'].join('\n');

const srcPages = [
  { label: 'layout-3p.pdf p1', pageNo: 1, markdown: p1md, structure: layoutFixture()[0] },
  { label: 'layout-3p.pdf p2', pageNo: 2, markdown: p2md, structure: layoutFixture()[1] },
  { label: 'layout-3p.pdf p3', pageNo: 3, markdown: p3md, structure: layoutFixture()[2] },
];

const assembled = assembleDocument(srcPages);
check('跨页断句被拼回一句', assembled.includes('continues on the next page and stops here.'), assembled.slice(0, 600));
check('没有把两页拼成重复文本', (assembled.match(/next page and stops here/g) ?? []).length === 1, assembled);
check(
  '页锚点整齐单调',
  ['<!-- page 1: ', '<!-- page 2: ', '<!-- page 3: '].every((a) => assembled.includes(a)),
  assembled
);
check(
  '标题层级来自文字层',
  assembled.includes('## 1 Introduction') && assembled.includes('## 2 Experiments'),
  assembled
);

eq('跨页重复表头的两张表合成一张', (assembled.match(/<table/g) ?? []).length, 1);
eq('合并后的表头只出现一次', (assembled.match(/>Model</g) ?? []).length, 1);
const mergedTableHtml = assembled.match(/<table[\s\S]*?<\/table>/)?.[0] ?? '';
check(
  '合并后的行插在 tbody 内',
  (mergedTableHtml.match(/<\/tbody>/g) ?? []).length === 1 && /<\/tr><\/tbody><\/table>$/.test(mergedTableHtml),
  mergedTableHtml
);
check(
  '合并后保留全部数据行',
  ['baseline', 'ours', 'ours+cr'].every((r) => assembled.includes(`<td>${r}</td>`)),
  assembled
);

const keptDoc = assembleDocument(srcPages, { pageMode: 'keep' });
check('keep 模式不续接', !keptDoc.includes('continues on the next page and stops here.'), keptDoc.slice(0, 400));
check('keep 模式保留两段原文', keptDoc.includes('this page, and the paragraph continues on the'), keptDoc);
eq('keep 模式不合并表格', (keptDoc.match(/<table/g) ?? []).length, 2);

console.log('\n[assemble] 不该续接的情况');

// 上页以句末标点结尾：不续接
const endsClean = assembleDocument([
  { label: 'a', markdown: '这句话讲完了。', structure: page([]) },
  { label: 'b', markdown: '下一页开头。', structure: page([]) },
]);
const paragraphsOfClean = endsClean.split('\n\n').filter((s) => s && !s.startsWith('<!--'));
eq('句末标点结尾时不续接', paragraphsOfClean.length, 2);

// 下页以标题开头：不续接
const nextIsHeading = assembleDocument([
  { label: 'a', markdown: '上一页断在半句上，', structure: page([]) },
  { label: 'b', markdown: '# 第三章 方法\n\n正文。', structure: page([]) },
]);
check('下页开头是标题时不续接', !nextIsHeading.includes('半句上，#'), nextIsHeading);

// 上页结尾是图注：不续接（图注天然没有句末标点）
const endsWithCaption = assembleDocument([
  { label: 'a', markdown: 'Figure 1: embedded table screenshot', structure: page([]) },
  { label: 'b', markdown: 'next page body text.', structure: page([]) },
]);
check('图注结尾不续接', endsWithCaption.includes('\n\nnext page body text.'), endsWithCaption);

// 下页开头是有序列表：不续接
const nextIsList = assembleDocument([
  { label: 'a', markdown: '上一页断在半句上，', structure: page([]) },
  { label: 'b', markdown: '1. 第一步', structure: page([]) },
]);
check('下页开头是列表时不续接', !nextIsList.includes('半句上，1.'), nextIsList);

// 上页以列表收尾：不续接（下一页的正文不是这个列表项的延续）
const prevIsList = assembleDocument([
  { label: 'a', markdown: '- 列表项一\n- 列表项二', structure: page([]) },
  { label: 'b', markdown: '继续的正文段落。', structure: page([]) },
]);
check('上页以列表收尾时不续接', !prevIsList.includes('- 列表项二继续的正文段落。'), prevIsList);

// 上页以逗号结尾：这是中文最常见的断页位置，必须续接
const endsWithComma = assembleDocument([
  { label: 'a', markdown: '本文提出了一个新方法，', structure: page([]) },
  { label: 'b', markdown: '该方法在三个数据集上都更好。', structure: page([]) },
]);
check(
  '逗号结尾仍然续接',
  endsWithComma.includes('本文提出了一个新方法，该方法在三个数据集上都更好。'),
  endsWithComma
);

// 破折号结尾同样不加空格
eq('破折号结尾不加空格', joinContinuation('下面要说的是——', '真正的结论。'), '下面要说的是——真正的结论。');

// 下页开头是图注/占位块：不续接（逗号结尾让这条路径变得可达）
const nextIsCaption = assembleDocument([
  { label: 'a', markdown: '本节报告总体情况，', structure: page([]) },
  { label: 'b', markdown: '图 2 总体架构', structure: page([]) },
]);
check('下页开头是图注时不续接', !nextIsCaption.includes('总体情况，图 2'), nextIsCaption);

console.log('\n[assemble] 拼接细节');

eq('连字符断词直接接上', joinContinuation('informa-', 'tion continues'), 'information continues');
eq('中文之间不加空格', joinContinuation('这一页写到一半', '下一页接着写'), '这一页写到一半下一页接着写');
eq('英文之间补空格', joinContinuation('continues on the', 'next page'), 'continues on the next page');

// 表头不一致不合并
const diffHead = mergeTables(
  '<table><tbody><tr><td>a</td><td>b</td></tr></tbody></table>',
  '<table><tbody><tr><td>c</td><td>d</td></tr><tr><td>e</td><td>f</td></tr></tbody></table>'
);
eq('表头不同不合并', diffHead, null);

// 单页不插页锚点
const single = assembleDocument([{ label: 'only', markdown: '# T\n\nbody', structure: page([]) }]);
check('单页不插页锚点', !single.includes('<!-- page'), single);

// 单张图片输入没有原页：不能冒出「原页有图」的占位
const imageInput = assembleDocument([{ label: 'shot.png', markdown: '图 1 Quick settings panel\n\n正文。' }]);
check('单张图片不出现原页占位', !imageInput.includes('[图 ·'), imageInput);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
