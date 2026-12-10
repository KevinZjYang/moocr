/**
 * textlayer 单测：不联网、不碰真实 pdfjs，全部用纯数据与假页面对象。
 *   node packages/textlayer/test/run.ts
 */
import { groupLines, orderLines, dropMarginalLines, isMarginalLine, stripMarginal, segmentParagraphs, type RawTextItem } from '../src/lines.ts';
import { checkTextLayer, isBadLine } from '../src/gate.ts';
import {
  detectTables,
  detectRulerTables,
  detectFormulas,
  detectRegions,
  looksLikeFormula,
  linesInRect,
  dedupeRegions,
} from '../src/regions.ts';
import { assemblePage, paragraphText } from '../src/fill.ts';
import { extractPageText } from '../src/extract.ts';
import { looksLikeLatex, runTextLayerPage } from '../../../apps/renderer/src/textlayer-run.ts';
import type { PageResult } from '../../../packages/core/src/pipeline.ts';
import type { PageText, Region, Rule, TextLine } from '../src/types.ts';

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : detail);
  }
}

function eq<T>(name: string, actual: T, expected: T): void {
  check(name, Object.is(actual, expected), `实际 ${String(actual)} 期望 ${String(expected)}`);
}

function item(text: string, x: number, y: number, size = 10, width = text.length * size * 0.5, fontKey?: string): RawTextItem {
  const it: RawTextItem = { text, x, y, size, width };
  if (fontKey) it.fontKey = fontKey;
  return it;
}

function line(text: string, x: number, y: number, size = 10, width = text.length * size * 0.5): TextLine {
  return { text, x, y, size, width };
}

const pageOf = (lines: TextLine[], rules: Rule[] = [], w = 595, h = 842): PageText => ({
  hasTextLayer: lines.length > 0,
  pageWidth: w,
  pageHeight: h,
  lines,
  rules,
});

// ---------------------------------------------------------------- 行聚合
{
  const lines = groupLines([
    item('线性注意力', 100, 700, 10, 50),
    item('机制', 152, 700, 10, 20),
    item('decoupled', 100, 685),
    item('gating', 172, 685),
  ]);
  eq('聚成两行', lines.length, 2);
  eq('CJK 之间不插空格', lines[0].text, '线性注意力机制');
  eq('拉丁词之间补空格', lines[1].text, 'decoupled gating');
  eq('行字号取行内最大', lines[0].size, 10);
}

{
  const lines = groupLines([item('inter-', 100, 700, 10, 30), item('national', 130, 700, 10, 45)]);
  eq('行内软连字符接回', lines[0].text, 'international');
}

{
  // 用空白对齐的“表格”：间隙明显，必须把空格留着，否则对齐信息全丢
  const lines = groupLines([item('模型', 100, 700, 10, 20), item('分数', 200, 700, 10, 20), item('差值', 300, 700, 10, 20)]);
  check('CJK 之间有明显间隙时保留空格', lines[0].text.split(' ').length === 3, lines[0].text);
}

// ---------------------------------------------------------------- 阅读顺序
{
  const single = [line('正文一', 100, 700), line('正文二', 100, 685), line('正文三', 100, 670)];
  check('单栏顺序不变', orderLines(single, 595)[2].text === '正文三');

  const twoCol = [
    line('左一', 80, 700, 10, 200),
    line('右一', 330, 700, 10, 200),
    line('左二', 80, 680, 10, 200),
    line('右二', 330, 680, 10, 200),
    line('左三', 80, 660, 10, 200),
    line('右三', 330, 660, 10, 200),
  ];
  const ordered = orderLines(twoCol, 595);
  eq('双栏重排：先左栏自上而下', ordered.slice(0, 3).map((l) => l.text).join(','), '左一,左二,左三');
  eq('双栏重排：再右栏', ordered.slice(3).map((l) => l.text).join(','), '右一,右二,右三');

  // 正文 + 右侧旁注（纵向只在上面重叠）：不是双栏，不能重排
  const withNotes = [
    line('正文一', 80, 700, 10, 200),
    line('图一', 330, 700, 10, 50),
    line('正文二', 80, 680, 10, 200),
    line('图二', 330, 680, 10, 50),
    line('正文三', 80, 660, 10, 200),
    line('正文四', 80, 640, 10, 200),
    line('图三', 330, 640, 10, 50),
    line('正文五', 80, 620, 10, 200),
  ];
  const same = orderLines(withNotes, 595);
  eq('正文 + 旁注不重排', same.map((l) => l.text).join(','), withNotes.map((l) => l.text).join(','));
}

{
  // 结尾页常见：左栏排满、右栏只剩几行。两栏的行都填满各自栏宽，应当重排
  const shortTail = [
    line('左一', 80, 700, 10, 200),
    line('右一', 330, 700, 10, 200),
    line('左二', 80, 680, 10, 200),
    line('左三', 80, 660, 10, 200),
    line('右二', 330, 680, 10, 200),
    line('左四', 80, 640, 10, 200),
    line('左五', 80, 620, 10, 200),
  ];
  const ordered = orderLines(shortTail, 595);
  eq('短尾双栏仍然重排：左栏先行', ordered.slice(0, 5).map((l) => l.text).join(','), '左一,左二,左三,左四,左五');
  eq('短尾双栏：右栏跟在后面', ordered.slice(5).map((l) => l.text).join(','), '右一,右二');
}

// ---------------------------------------------------------------- 页眉页脚
{
  const lines = [
    line('7', 300, 20, 9, 5),
    line('- 7 -', 300, 15, 9, 20),
    line('2024', 100, 820, 9, 20),
    line('正文', 100, 400, 10, 40),
    line('页眉书名', 100, 820, 9, 80),
  ];
  const kept = dropMarginalLines(lines, 842).map((l) => l.text);
  check('页码被丢掉', !kept.includes('7'));
  check('带装饰的页码被丢掉', !kept.includes('- 7 -'));
  check('四位数年份保留（不是页码）', kept.includes('2024'), kept);
  check('页眉书名保留', kept.includes('页眉书名'));
}

{
  // G4：原来漏掉的页脚形态
  const footers = ['7 / 10', 'Page 7', 'Page 7 of 10', '第 7 页 共 10 页', '- vii -', 'VII', 'Copyright © 2024 某某出版社 版权所有'];
  for (const f of footers) check(`页脚「${f}」被丢掉`, isMarginalLine(f));
  const keep = ['2024', '页眉书名', '第七章　总则', 'civil'];
  for (const k of keep) check(`「${k}」不当作页脚`, !isMarginalLine(k));

  const page = pageOf([
    line('7 / 10', 300, 20, 9, 30),
    line('正文第一行', 100, 400, 10, 60),
    line('正文第二行', 100, 386, 10, 60),
  ]);
  const stripped = stripMarginal(page);
  check('stripMarginal 去掉页脚', !stripped.lines.some((l) => l.text === '7 / 10'), stripped.lines.map((l) => l.text));
  eq('stripMarginal 保留正文行数', stripped.lines.length, 2);
  eq('stripMarginal 不改页面尺寸', stripped.pageHeight, page.pageHeight);
  const noLayer = { hasTextLayer: false, pageWidth: 0, pageHeight: 0, lines: [], rules: [] };
  check('无文本层页不被改写成新对象', stripMarginal(noLayer) === noLayer);
}

// ---------------------------------------------------------------- 切段
{
  const lines = [
    line('第一行写满整行所以它以句号结尾。', 100, 700, 10, 200),
    line('第二行也是满行宽，段落还没结束。', 100, 686, 10, 200),
    line('第三行只有半行。', 100, 672, 10, 100),
    line('第四行另起一段，行距更大。', 100, 640, 10, 200),
  ];
  const blocks = segmentParagraphs(lines);
  eq('满行宽以句号结尾不切段', blocks[0].lines.join(','), '0,1,2');
  eq('行距变大处切段', blocks[1].lines.join(','), '3');
  eq('总共两段', blocks.length, 2);
}

{
  const lines = [line('短行以句号结尾。', 100, 700, 10, 80), line('第二段正文从这里开始', 100, 686, 10, 200)];
  eq('短行以句号结尾则切段', segmentParagraphs(lines).length, 2);
}

{
  const lines = [line('第一行正文', 100, 700, 10, 200), line('缩进的新段落', 140, 686, 10, 160)];
  eq('首行缩进切段', segmentParagraphs(lines).length, 2);
}

{
  // 页面上有一条通栏标题（比正文行宽得多）：不能因此把正文每一行都当成段落结束
  const withBanner = [
    line('这是一个跨栏的大标题', 60, 760, 20, 480),
    line('正文第一行写满整行所以以句号结尾。', 100, 700, 10, 200),
    line('正文第二行同样是满行宽，段落没结束。', 100, 686, 10, 200),
    line('正文第三行也满行宽，继续说下去。', 100, 672, 10, 200),
    line('正文第四行只有半行。', 100, 658, 10, 100),
    line('另起一段的正文从这里开始。', 100, 630, 10, 200),
  ];
  const blocks = segmentParagraphs(withBanner);
  eq('跨栏标题自成一段（行距大）', blocks[0].lines.join(','), '0');
  eq('跨栏标题不影响正文切段：满行宽的正文行都留在同一段', blocks[1].lines.join(','), '1,2,3,4');
  eq('半行收尾算段落结束，下一行另起一段', blocks[2].lines.join(','), '5');
}

// ---------------------------------------------------------------- 质量门
{
  check('替换字符判为乱码行', isBadLine('���文'));
  check('裸 CID 标记判为乱码行', isBadLine('(cid:123) (cid:456)'));
  check('纯符号判为乱码行', isBadLine('——·——'));

  const good = pageOf([
    line('这是一段正常的中文正文，用来检查质量门是否放行。', 100, 700, 10, 300),
    line('第二行也要有足够多的字，否则字符数不够下限。', 100, 685, 10, 300),
    line('第三行同样补足字数，让整页超过阈值。', 100, 670, 10, 300),
  ]);
  eq('正常页可用', checkTextLayer(good).usable, true);

  const garbage = pageOf([line('\ufffd\ufffd\ufffd', 100, 700), line('(cid:1)', 100, 685), line('(cid:2)', 100, 670)]);
  const g = checkTextLayer(garbage);
  eq('乱码页不可用', g.usable, false);
  check('给出原因', g.reasons.length > 0, g.reasons);

  // 一页 5 行只坏 1 行：占比 20% 不该放行，替换字符是硬证据
  const oneBad = pageOf([
    line('\ufffd您好', 100, 700, 10, 300),
    line('第二行正文内容够长，用来越过字符数下限。', 100, 685, 10, 300),
    line('第三行正文内容也够长，继续补足字数。', 100, 670, 10, 300),
    line('第四行正文。', 100, 655, 10, 300),
    line('第五行正文。', 100, 640, 10, 300),
  ]);
  eq('单行替换字符即判不可用', checkTextLayer(oneBad).usable, false);

  eq('无文本层不可用', checkTextLayer(pageOf([])).usable, false);
}

// ---------------------------------------------------------------- 表格区域
{
  const xs = [100, 200, 300, 400];
  const ys = [700, 680, 660];
  const rules: Rule[] = [];
  for (const y of ys) rules.push({ x1: 100, y1: y, x2: 400, y2: y });
  for (const x of xs) rules.push({ x1: x, y1: 660, x2: x, y2: 700 });

  const tables = detectTables(pageOf([line('表', 110, 690)], rules));
  eq('检出 1 个表格', tables.length, 1);
  eq('列数 3', tables[0].cols, 3);
  eq('行数 2', tables[0].rows, 2);
  eq('闭合率 1', tables[0].closure, 1);

  const frame: Rule[] = [
    { x1: 50, y1: 50, x2: 545, y2: 50 },
    { x1: 50, y1: 800, x2: 545, y2: 800 },
    { x1: 50, y1: 50, x2: 50, y2: 800 },
    { x1: 545, y1: 50, x2: 545, y2: 800 },
  ];
  eq('页面外框不判为表格', detectTables(pageOf([line('正文', 100, 400)], frame)).length, 0);

  const textOnly = pageOf([line('项目 数量 单价', 100, 700, 10, 200), line('硬件 2 3', 100, 685, 10, 120)]);
  eq('无框线不误判', detectTables(textOnly).length, 0);
}

// ---------------------------------------------------------------- 三线表（仅横线，G5）
{
  // 4 行 3 列三线表：只有 4 条横线、没有任何竖线
  const rules: Rule[] = [740, 712, 690, 660].map((y) => ({ x1: 90, y1: y, x2: 480, y2: y }));
  const lines = [
    line('项目', 100, 722, 10, 40),
    line('数量', 250, 722, 10, 40),
    line('单价', 380, 722, 10, 40),
    line('硬件', 100, 700, 10, 40),
    line('2', 250, 700, 10, 10),
    line('3000', 380, 700, 10, 40),
    line('软件', 100, 678, 10, 40),
    line('5', 250, 678, 10, 10),
    line('800', 380, 678, 10, 30),
    line('合计', 100, 666, 10, 40),
    line('3000', 380, 666, 10, 40),
  ];
  const page = pageOf(lines, rules);
  const ruler = detectRulerTables(page);
  eq('三线表被检出', ruler.length, 1);
  check('三线表的框覆盖 4 条横线', ruler[0] && Math.round(ruler[0].rect.height) === 80, ruler[0]?.rect);
  eq('三线表列数 3', ruler[0]?.cols, 3);
  const regions = detectRegions(page);
  eq('三线表产出 1 个表格区域', regions.filter((r) => r.kind === 'table').length, 1);
  check('区域覆盖表内所有行', (regions[0]?.lineIndexes.length ?? 0) === lines.length, regions[0]?.lineIndexes.length);

  // 只有两条线夹一行字：标题下划线，不是表
  const underline = pageOf([line('2.1 基本要求', 100, 700, 12, 120)], [
    { x1: 90, y1: 714, x2: 480, y2: 714 },
    { x1: 90, y1: 694, x2: 480, y2: 694 },
  ]);
  eq('标题上下横线不判为表', detectRulerTables(underline).length, 0);

  // 页面上下边框（通栏、间距接近页高）不判为表
  const frame = pageOf([line('正文', 100, 400, 10, 40)], [
    { x1: 50, y1: 810, x2: 545, y2: 810 },
    { x1: 50, y1: 40, x2: 545, y2: 40 },
  ]);
  eq('页面上下边框不判为表', detectRulerTables(frame).length, 0);

  // 已有完整框线的表不该被两条路径各出一份
  const framed: Rule[] = [];
  for (const y of [700, 680, 660]) framed.push({ x1: 100, y1: y, x2: 400, y2: y });
  for (const x of [100, 200, 300, 400]) framed.push({ x1: x, y1: 660, x2: x, y2: 700 });
  const framedPage = pageOf([line('表头', 110, 690, 10, 30), line('数据', 110, 670, 10, 30)], framed);
  eq('框线表不重复计入三线表路径', detectRulerTables(framedPage).length, 0);
  eq('框线表仍只产出 1 个区域', detectRegions(framedPage).length, 1);

  // 同页既有框线表、又有三线表：整页否决会让三线表彻底消失（旧行为），
  // 现在改成逐块比对 IoU，两条路径各管各的。
  const twoPathRules: Rule[] = [
    { x1: 100, y1: 740, x2: 400, y2: 740 },
    { x1: 100, y1: 720, x2: 400, y2: 720 },
    { x1: 100, y1: 700, x2: 400, y2: 700 },
    { x1: 100, y1: 700, x2: 100, y2: 740 },
    { x1: 200, y1: 700, x2: 200, y2: 740 },
    { x1: 300, y1: 700, x2: 300, y2: 740 },
    { x1: 400, y1: 700, x2: 400, y2: 740 },
    { x1: 100, y1: 500, x2: 400, y2: 500 },
    { x1: 100, y1: 470, x2: 400, y2: 470 },
    { x1: 100, y1: 440, x2: 400, y2: 440 },
  ];
  const twoPathPage = pageOf(
    [
      line('表头', 110, 732, 10, 30),
      line('数据', 110, 712, 10, 30),
      line('甲', 110, 480, 10, 20),
      line('乙', 110, 460, 10, 20),
    ],
    twoPathRules
  );
  eq('同页有框线表时三线表仍检出', detectRulerTables(twoPathPage).length, 1);
  eq('同页两条路径各出一个区域', detectRegions(twoPathPage).length, 2);

  // 上下相邻、左右对齐的两张两线表：横线间距分不开它们（旧行为会把两张
  // 并成一块、矩形跨过中间的正文，正文随后被当表格裁走），靠文字行间距切开。
  const adjacentRules: Rule[] = [740, 700, 640, 600].map((y) => ({ x1: 100, y1: y, x2: 400, y2: y }));
  const adjacentPage = pageOf(
    [
      line('甲', 110, 722, 10, 20),
      line('乙', 110, 706, 10, 20),
      line('丙', 110, 622, 10, 20),
      line('丁', 110, 606, 10, 20),
    ],
    adjacentRules
  );
  const adjacent = detectRulerTables(adjacentPage);
  eq('上下相邻的两张三线表各出一块', adjacent.length, 2);
  check(
    '两块不重叠且各自只含 2 行',
    adjacent.length === 2 &&
      adjacent.every((t) => t.rows === 2) &&
      Math.min(...adjacent.map((t) => t.rect.y + t.rect.height)) <= Math.max(...adjacent.map((t) => t.rect.y)),
    adjacent.map((t) => `${t.rows}行@${Math.round(t.rect.y)}`)
  );
}

// ---------------------------------------------------------------- 公式区域
{
  check('数学字体判为公式', looksLikeFormula({ ...line('E = mc', 100, 700, 10, 60), fontKey: 'ABCDEF+CambriaMath' }));
  check('多符号判为公式', looksLikeFormula(line('∑ ∫ x dx', 100, 700)));
  check('普通正文不是公式', !looksLikeFormula(line('这是一段普通的中文正文内容。', 100, 700, 10, 200)));
  check('带汉字的短行不是公式', !looksLikeFormula(line('价格 ≥ 5 元', 100, 700, 10, 60)));
  // G1：符号再多，只要这行是正文，就不能整行当公式
  check('带不等式的正文句不是公式', !looksLikeFormula(line('当 x ≤ 5 且 y ≥ 3 时取大值', 100, 700, 10, 200)));
  check('数学字体也挡不住正文（汉字优先）', !looksLikeFormula({ ...line('当 x ≤ 5 时取大值', 100, 700, 10, 120), fontKey: 'ABCDEF+CambriaMath' }));

  const formulas = detectFormulas(
    pageOf([line('E = mc²', 100, 700, 10, 60), line('∫₀^∞ e^{-x²} dx = √π/2', 100, 688, 10, 180), line('正文', 100, 650, 10, 30)])
  );
  eq('相邻公式行合成 1 个区域', formulas.length, 1);
  const r = formulas[0];
  check('区域上下沿覆盖两行的 baseline', r.y <= 688 && r.y + r.height >= 700, r);

  // G1 验收：正文里夹着不等式的整行，不得被当成公式区域裁走
  const bodyWithFormula = pageOf([
    line('当 x ≤ 5 且 y ≥ 3 时取大值', 100, 700, 10, 200),
    line('多符号正文行也不该进公式区域', 100, 686, 10, 200),
  ]);
  eq('正文行不产生公式区域', detectFormulas(bodyWithFormula).length, 0);
  eq('detectRegions 不裁正文行', detectRegions(bodyWithFormula).length, 0);
}

// ---------------------------------------------------------------- 行归属
{
  const long = line('这一行从正文区一直延伸到表格里，大部分在表格外', 80, 690, 10, 480);
  const rect = { x: 300, y: 660, width: 245, height: 60 };
  eq('只有小部分落在框内的长行不算表格内容', linesInRect([long], rect).length, 0);

  const inside = line('表格里的单元格文字', 320, 690, 10, 120);
  eq('大部分落在框内的行算表格内容', linesInRect([inside], rect).length, 1);
}

// ---------------------------------------------------------------- 区域去重
{
  const table: Region = { kind: 'table', rect: { x: 100, y: 660, width: 300, height: 40 }, lineIndexes: [0, 1] };
  const formula: Region = { kind: 'formula', rect: { x: 120, y: 665, width: 200, height: 30 }, lineIndexes: [0] };
  const kept = dedupeRegions([formula, table]);
  eq('重叠时保留表格', kept.length, 1);
  eq('留下的是表格', kept[0].kind, 'table');
}

// ---------------------------------------------------------------- 拼装与替换
{
  const lines = [
    line('第一段正文，讲一件事。', 100, 720, 10, 200),
    line('项目 数量', 110, 690, 10, 100),
    line('硬件 2', 110, 678, 10, 80),
    line('第二段正文，又讲一件事。', 100, 640, 10, 200),
  ];
  const page = pageOf(lines, []);
  const tableRect = { x: 105, y: 672, width: 130, height: 26 };

  const ok = assemblePage(page, [
    { kind: 'table', rect: tableRect, replacement: '<table><tr><td>项目</td><td>数量</td></tr><tr><td>硬件</td><td>2</td></tr></table>', ok: true },
  ]);
  check('表格被替换成 HTML', ok.markdown.includes('<table>'), ok.markdown);
  check('原表格文本行被移除', !ok.markdown.includes('项目 数量'), ok.markdown);
  check('表外的正文保留', ok.markdown.includes('第一段正文') && ok.markdown.includes('第二段正文'));
  eq('替换计数', ok.applied.tables, 1);
  check('替换块与正文之间有空行', /\n\n<table>/.test(ok.markdown) || ok.markdown.startsWith('<table>'));

  const failed = assemblePage(page, [{ kind: 'table', rect: tableRect, replacement: '', ok: false }]);
  check('失败时保留原文', failed.markdown.includes('项目 数量'), failed.markdown);
  eq('失败计数', failed.applied.failed, 1);
  eq('表格失败单独记账', failed.applied.failedTables, 1);
  eq('表格失败不计进公式失败', failed.applied.failedFormulas, 0);
  check('失败给 warning', failed.warnings.length > 0);

  // 公式失败与表格失败要能分开：表格没还原就得整页回退 OCR，公式没还原保留原文即可
  const formulaFailed = assemblePage(page, [
    { kind: 'formula', rect: { x: 100, y: 600, width: 200, height: 20 }, replacement: '', ok: false },
  ]);
  eq('公式失败单独记账', formulaFailed.applied.failedFormulas, 1);
  eq('公式失败不计进表格失败', formulaFailed.applied.failedTables, 0);

  // 框内行宽度不一（模拟单元格文字长短不同）：都必须被认领，不能有漏网的行重复输出
  const mixed = pageOf([
    line('表前的正文。', 100, 740, 10, 120),
    line('单元格一比较长的一行文字', 120, 700, 10, 150),
    line('短', 120, 688, 10, 30),
    line('中等长度的单元格文字', 120, 676, 10, 100),
    line('表后的正文。', 100, 640, 10, 120),
  ]);
  const dup = assemblePage(mixed, [
    {
      kind: 'table',
      rect: { x: 110, y: 670, width: 200, height: 40 },
      replacement:
        '<table><tr><td>单元格一比较长的一行文字</td><td>短</td><td>中等长度的单元格文字</td></tr></table>',
      ok: true,
    },
  ]);
  eq('框内三行全部被认领', dup.applied.tables, 1);
  // 表格替换后，原来的行不能再作为正文重复输出一次（各行只应出现在表格里）
  const occurrences = (hay: string, needle: string) => hay.split(needle).length - 1;
  check(
    '替换后表格内的原始文字不再单独成行',
    occurrences(dup.markdown, '单元格一') === 1 && occurrences(dup.markdown, '中等长度') === 1,
    dup.markdown
  );
  check('表格前后的正文都保留', dup.markdown.includes('表前的正文') && dup.markdown.includes('表后的正文'), dup.markdown);

  const formula = assemblePage(pageOf([line('E = mc²', 100, 700, 10, 60)]), [
    { kind: 'formula', rect: { x: 96, y: 694, width: 76, height: 20 }, replacement: 'E = mc^{2}', ok: true },
  ]);
  check('公式包进 $$', formula.markdown.includes('$$') && formula.markdown.includes('E = mc^{2}'), formula.markdown);

  // 汉字门要覆盖假名/谚文：只认汉字时，日/韩正文行带着两个符号就会被裁成公式
  check('日文正文行不当公式', !looksLikeFormula(line('この値は x ≥ 2 のとき成り立つ', 100, 700, 10, 200)));
  check('韩文正文行不当公式', !looksLikeFormula(line('이 값은 x ≥ 2 이다', 100, 700, 10, 160)));
  check('纯公式行仍是公式', looksLikeFormula(line('E = mc²', 100, 700, 10, 60)));

  // G1 验收：区域盖到了正文行，而回填是纯 LaTeX —— 必须放弃替换，不能把汉字吞掉
  const bodyLine = pageOf([line('当 x ≤ 5 且 y ≥ 3 时取大值', 100, 700, 10, 200)]);
  const swallowed = assemblePage(bodyLine, [
    { kind: 'formula', rect: { x: 96, y: 690, width: 210, height: 20 }, replacement: 'x \\le 5 \\land y \\ge 3', ok: true },
  ]);
  check('会吞掉正文的替换被拒，整句汉字保留', swallowed.markdown.includes('当 x ≤ 5 且 y ≥ 3 时取大值'), swallowed.markdown);
  eq('被拒的替换不计入公式数', swallowed.applied.formulas, 0);
  eq('被拒的替换计入失败', swallowed.applied.failed, 1);
  check('被拒时给出 warning', swallowed.warnings.some((w) => w.includes('回填只剩')), swallowed.warnings);
  check('被拒时不出现 $$ 包裹', !swallowed.markdown.includes('$$'), swallowed.markdown);

  // 反过来：无汉字的纯公式区域照旧替换，保护不能误伤正常路径
  const pure = assemblePage(pageOf([line('x ≤ 5', 100, 700, 10, 50)]), [
    { kind: 'formula', rect: { x: 96, y: 694, width: 60, height: 20 }, replacement: 'x \\le 5', ok: true },
  ]);
  eq('无汉字的区域照旧被替换', pure.applied.formulas, 1);
}

// ---------------------------------------------------------------- 区域汇总
{
  const xs = [100, 200, 300];
  const ys = [700, 680, 660];
  const rules: Rule[] = [];
  for (const y of ys) rules.push({ x1: 100, y1: y, x2: 300, y2: y });
  for (const x of xs) rules.push({ x1: x, y1: 660, x2: x, y2: 700 });

  const page = pageOf([line('表头', 110, 690, 10, 40), line('数据', 110, 670, 10, 40), line('正文', 100, 600, 10, 40)], rules);
  const regions = detectRegions(page);
  eq('区域数 1（表格）', regions.length, 1);
  eq('表格覆盖 2 行', regions[0].lineIndexes.length, 2);
  check('区域外扩后仍在页面内', regions[0].rect.x >= 0 && regions[0].rect.y >= 0);
}

// ---------------------------------------------------------------- 段内拼接
{
  const lines = [line('第一行结尾没有标点', 100, 700, 10, 180), line('第二行接着写。', 100, 688, 10, 120)];
  eq('段内两行拼成一句', paragraphText(lines, [0, 1]), '第一行结尾没有标点第二行接着写。');
}

// ---------------------------------------------------------------- 抽取（假 pdfjs 页面）
{
  const OPS = {
    constructPath: 91,
    moveTo: 13,
    lineTo: 14,
    curveTo: 15,
    curveTo2: 16,
    curveTo3: 17,
    rectangle: 19,
    closePath: 18,
    strokedOps: [20, 21, 24, 25],
    fillOps: [22, 23],
  };
  const textItems = [
    { str: '标题', transform: [22, 0, 0, 22, 72, 760], width: 44, fontName: 'g_d0_f1' },
    { str: '正文第一行', transform: [10, 0, 0, 10, 72, 700], width: 50, fontName: 'g_d0_f2' },
    { str: '续写片段', transform: [10, 0, 0, 10, 122, 700], width: 40, fontName: 'g_d0_f2' },
  ];
  // 描边的矩形 → 框线；填充的矩形 → 底色，必须被丢掉
  const STROKE = 20;
  const FILL = 22;
  const fnArray = [OPS.constructPath, STROKE, OPS.constructPath, FILL];
  const argsArray = [
    [[OPS.rectangle], [0, 0, 0, 0], [100, 660, 300, 700]],
    null,
    [[OPS.rectangle], [0, 0, 0, 0], [120, 670, 200, 690]],
    null,
  ];
  const fakePage = {
    getViewport: () => ({ width: 595, height: 842 }),
    getTextContent: async () => ({ items: textItems }),
    getOperatorList: async () => ({ fnArray, argsArray }),
  };
  const page = await extractPageText(fakePage, { ops: OPS });
  eq('抽取行数', page.lines.length, 2);
  eq('标题字号', Math.round(page.lines[0].size), 22);
  eq('同一 baseline 的两个片段合并', page.lines[1].text, '正文第一行续写片段');
  eq('只有描边的矩形算框线（4 条）', page.rules.length, 4);
  check('页面尺寸来自 viewport', page.pageWidth === 595 && page.pageHeight === 842);
}

// ---------------------------------------------------------------- LaTeX 形状门
{
  check('正常 LaTeX 通过', looksLikeLatex('E = mc^{2}'));
  check('带反斜杠命令通过', looksLikeLatex('\\sum_{i=1}^{n} x_i'));
  check('普通文字被拒', !looksLikeLatex('E = mc²'));
  check('花括号不配平被拒', !looksLikeLatex('\\frac{a}{b'));
  check('空串被拒', !looksLikeLatex('   '));
  check('过长被拒', !looksLikeLatex('\\sum ' + 'x'.repeat(500)));
}

// ---------------------------------------------------------------- 编排与回退
{
  const page = pageOf([
    line('第一段正文，讲一件事。', 100, 720, 10, 200),
    line('第二段正文，又讲一件事。', 100, 700, 10, 200),
    line('第三段正文，再讲一件事。', 100, 680, 10, 200),
  ]);
  const crop = { kind: 'table' as const, rect: { x: 90, y: 690, width: 200, height: 20 }, dataUrl: 'stub' };

  const throwing = await runTextLayerPage({
    label: 'p1',
    pageText: page,
    crops: [crop],
    preset: 'standard',
    parallel: 1,
    identify: async () => {
      throw new Error('IPC 断了');
    },
  });
  check('identify 抛错时回退整页 OCR', 'fallback' in throwing && throwing.fallback.includes('IPC 断了'), throwing);

  const notOk = await runTextLayerPage({
    label: 'p1',
    pageText: page,
    crops: [crop],
    preset: 'standard',
    parallel: 1,
    identify: async () => ({ ok: false, error: '运行时缺失' }),
  });
  check('identify 返回失败时回退', 'fallback' in notOk && notOk.fallback.includes('运行时缺失'), notOk);

  const badGate = await runTextLayerPage({
    label: 'p1',
    pageText: pageOf([line('\ufffd', 100, 700)]),
    crops: [],
    preset: 'standard',
    parallel: 1,
    identify: async () => ({ ok: true, results: [] }),
  });
  check('质量门不过时回退', 'fallback' in badGate, badGate);

  const wrapped = (file: string, markdown: string): PageResult => ({
    file,
    task: 'document',
    markdown,
    summary: { chars: markdown.length, lines: 1, nonEmpty: 1, headings: 0, latexBlocks: 0, inlineLatex: 0, tables: 0 },
    timings: { wallMs: 10, promptTokens: 100, cachedTokens: null, predictedTokens: 10, prefillTps: 1000, decodeTps: 100 },
    attempts: [],
    finishReason: 'stop',
    degenerated: false,
    warnings: [],
    raw: markdown,
  });

  const happy = await runTextLayerPage({
    label: 'p1',
    pageText: page,
    crops: [crop],
    preset: 'standard',
    parallel: 1,
    identify: async () => ({
      ok: true,
      // 真实的表格回填会把单元格文字带回来（正文保护按「保住一半汉字」判）
      results: [wrapped('p1 table#0', '<table><tr><td>第二段正文，又讲一件事。</td></tr></table>')],
    }),
  });
  check('成功时返回结果并标记来源', 'result' in happy && happy.result.source === 'textlayer', happy);

  // 表格没还原 → 整页回退。表格页的文本层是「一格里几个字串在一起」的错行，
  // 保留原文等于把错的东西交给用户（实测一份规范 PDF 整张续表全是乱序字）。
  const tableLost = await runTextLayerPage({
    label: 'p1',
    pageText: page,
    crops: [crop],
    preset: 'standard',
    parallel: 1,
    identify: async () => ({ ok: true, results: [wrapped('p1 table#0', '<table><tr><td>a</td></tr></table>')] }),
  });
  check(
    '表格被正文保护拒掉时整页回退',
    'fallback' in tableLost && tableLost.fallback.includes('表格没能还原'),
    tableLost
  );

  const emptyTable = await runTextLayerPage({
    label: 'p1',
    pageText: page,
    crops: [crop],
    preset: 'standard',
    parallel: 1,
    identify: async () => ({ ok: true, results: [wrapped('p1 table#0', '  ')] }),
  });
  check('表格回填为空时整页回退', 'fallback' in emptyTable && emptyTable.fallback.includes('表格没能还原'), emptyTable);

  const notLatex = await runTextLayerPage({
    label: 'p1',
    pageText: pageOf([
      line('E = mc²', 100, 700, 10, 60),
      line('这一页有足够多的正文，否则会被质量门当成空页拦下来。', 100, 680, 10, 300),
      line('第二行正文同样要够长，才轮得到公式替换那段逻辑。', 100, 660, 10, 300),
    ]),
    crops: [{ kind: 'formula' as const, rect: { x: 96, y: 694, width: 80, height: 20 }, dataUrl: 'stub' }],
    preset: 'standard',
    parallel: 1,
    identify: async () => ({ ok: true, results: [wrapped('p1 formula#0', 'E = mc²')] }),
  });
  check('公式结果不像 LaTeX 时不替换', 'result' in notLatex && notLatex.result.markdown.includes('E = mc²'), 'result' in notLatex ? notLatex.result.markdown : notLatex);
  check('并且给出 warning', 'result' in notLatex && notLatex.result.warnings.some((w) => w.includes('不像 LaTeX')));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
