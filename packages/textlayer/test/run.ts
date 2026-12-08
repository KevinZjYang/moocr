/**
 * textlayer 单测：不联网、不碰 pdfjs，全部用纯数据。
 *   node packages/textlayer/test/run.ts
 */
import { groupLines, orderLines, dropMarginalLines, segmentParagraphs, type RawTextItem } from '../src/lines.ts';
import { checkTextLayer, isBadLine } from '../src/gate.ts';
import { detectTables, detectFormulas, detectRegions, looksLikeFormula } from '../src/regions.ts';
import { assemblePage, paragraphText } from '../src/fill.ts';
import type { PageText, Rule, TextLine } from '../src/types.ts';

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
    item('线性注意力', 100, 700),
    item('机制', 160, 700),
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
}

// ---------------------------------------------------------------- 页眉页脚
{
  const lines = [line('7', 300, 20, 9, 5), line('正文', 100, 400, 10, 40), line('页眉书名', 100, 820, 9, 80)];
  const kept = dropMarginalLines(lines, 842);
  eq('页码被丢掉', kept.length, 2);
  check('页眉书名保留（不是纯页码）', kept.some((l) => l.text === '页眉书名'));
}

// ---------------------------------------------------------------- 切段
{
  const lines = [
    line('第一段的第一行。', 100, 700),
    line('第一段结束在这里。', 100, 685),
    line('第二段从这一行开始', 100, 670),
    line('然后行距变大', 100, 600),
  ];
  const blocks = segmentParagraphs(lines);
  check('句末标点处切段', blocks.length >= 2, blocks.map((b) => b.lines.length));
  eq('第一段只有第一行（它以句号结尾）', blocks[0].lines.join(','), '0');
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

  // 页面外框只有 2×2 条线，不该判成表格
  const frame: Rule[] = [
    { x1: 50, y1: 50, x2: 545, y2: 50 },
    { x1: 50, y1: 800, x2: 545, y2: 800 },
    { x1: 50, y1: 50, x2: 50, y2: 800 },
    { x1: 545, y1: 50, x2: 545, y2: 800 },
  ];
  eq('页面外框不判为表格', detectTables(pageOf([line('正文', 100, 400)], frame)).length, 0);

  // 无框线：一行行文本不该判成表格
  const textOnly = pageOf([line('项目 数量 单价', 100, 700, 10, 200), line('硬件 2 3', 100, 685, 10, 120)]);
  eq('无框线不误判', detectTables(textOnly).length, 0);
}

// ---------------------------------------------------------------- 公式区域
{
  check('数学字体判为公式', looksLikeFormula({ ...line('E = mc', 100, 700, 10, 60), fontKey: 'ABCDEF+CambriaMath' }));
  check('多符号判为公式', looksLikeFormula(line('∑ ∫ x dx', 100, 700)));
  check('普通正文不是公式', !looksLikeFormula(line('这是一段普通的中文正文内容。', 100, 700, 10, 200)));

  const formulas = detectFormulas(
    pageOf([line('E = mc²', 100, 700, 10, 60), line('∫₀^∞ e^{-x²} dx = √π/2', 100, 688, 10, 180), line('正文', 100, 650, 10, 30)])
  );
  eq('相邻公式行合成 1 个区域', formulas.length, 1);
  const r = formulas[0];
  check('区域上下沿覆盖两行的 baseline', r.y <= 688 && r.y + r.height >= 700, r);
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

  const failed = assemblePage(page, [
    { kind: 'table', rect: tableRect, replacement: '', ok: false },
  ]);
  check('失败时保留原文', failed.markdown.includes('项目 数量'), failed.markdown);
  eq('失败计数', failed.applied.failed, 1);
  check('失败给 warning', failed.warnings.length > 0);

  const formula = assemblePage(pageOf([line('E = mc²', 100, 700, 10, 60)]), [
    { kind: 'formula', rect: { x: 96, y: 694, width: 76, height: 20 }, replacement: 'E = mc^{2}', ok: true },
  ]);
  check('公式包进 $$', formula.markdown.includes('$$') && formula.markdown.includes('E = mc^{2}'), formula.markdown);
}

// ---------------------------------------------------------------- 区域汇总
{
  const xs = [100, 200, 300];
  const ys = [700, 680, 660];
  const rules: Rule[] = [];
  for (const y of ys) rules.push({ x1: 100, y1: y, x2: 300, y2: y });
  for (const x of xs) rules.push({ x1: x, y1: 660, x2: x, y2: 700 });

  const page = pageOf(
    [line('表头', 110, 690, 10, 40), line('数据', 110, 670, 10, 40), line('正文', 100, 600, 10, 40)],
    rules
  );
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

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
