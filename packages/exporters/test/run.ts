/**
 * 导出格式断言（node --experimental-strip-types 直接跑）。
 * 重点：文本必须 escape、表格标签必须原样保留、docx 必须是合法 zip。
 */
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import {
  toMarkdown,
  toHtmlDocument,
  toDocxBuffer,
  splitMarkdownAssets,
  extractTables,
  gridToCsv,
  tablesToCsvFiles,
  tablesToXlsx,
  toXlsxBuffer,
  unzipStore,
} from '../src/index.ts';
import { escapeOmmlText, normalizeMathGlyphs } from '../src/math-omml.ts';
import { parseTableHtml } from '../../postprocess/src/html.ts';

const ROOT = path.resolve(import.meta.dirname, '../../..');

/** 从内存里的 zip 取一个条目（只需支持 stored / deflate，够读 docx） */
function readZipEntry(zip: Buffer, name: string): string | null {
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;

  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);

  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) return null;
    const method = zip.readUInt16LE(p + 10);
    const compSize = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const localOff = zip.readUInt32LE(p + 42);
    const entry = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8');

    if (entry === name) {
      const lNameLen = zip.readUInt16LE(localOff + 26);
      const lExtraLen = zip.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const data = zip.subarray(start, start + compSize);
      return method === 0 ? data.toString('utf8') : zlib.inflateRawSync(data).toString('utf8');
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

let passed = 0;
const fails: string[] = [];

function ok(name: string, cond: boolean, extra = ''): void {
  if (cond) passed++;
  else fails.push(`${name}${extra ? ` — ${extra}` : ''}`);
}

function eq(name: string, actual: unknown, expected: unknown): void {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)}`);
}

// ---- 表格解析 ----
{
  const t = parseTableHtml(
    '<table><tbody><tr><th rowspan="2">季度</th><th colspan="2">产品线</th></tr>' +
      '<tr><td>硬件</td><td>软件</td></tr></tbody></table>'
  );
  eq('parse rows', t.rows.length, 2);
  eq('parse row0 cells', t.rows[0].length, 2);
  eq('parse rowspan', t.rows[0][0].rowspan, 2);
  eq('parse colspan', t.rows[0][1].colspan, 2);
  eq('parse header flag', t.rows[0][0].header, true);
  eq('parse row1 text', t.rows[1].map((c) => c.text), ['硬件', '软件']);
}

// ---- Markdown 拼接 ----
{
  const single = toMarkdown([{ label: 'a.png', markdown: '# T\n\nbody' }]);
  eq('md single no label', single.trim(), '# T\n\nbody');

  const multi = toMarkdown([
    { label: 'p1', markdown: 'one' },
    { label: 'p2', markdown: 'two' },
  ]);
  ok('md multi 用页锚点标页码', multi.includes('<!-- page 1: p1 -->') && multi.includes('<!-- page 2: p2 -->'), multi);
  ok('md multi 不再拿文件名冒充标题', !multi.includes('## p1'), multi);

  const kept = toMarkdown(
    [
      { label: 'p1', markdown: 'one' },
      { label: 'p2', markdown: 'two' },
    ],
    { pageMode: 'keep' }
  );
  ok('md keep 模式插分页分隔', kept.includes('\n\n---'), kept);
  ok('md merge 模式不插分隔', !multi.includes('\n\n---'), multi);

  const withTitle = toMarkdown([{ label: 'p1', markdown: 'x' }], { title: 'T' });
  eq('md single ignores title', withTitle.trim(), 'x');
}

// ---- HTML ----
{
  const html = toHtmlDocument([
    { label: 'p1', markdown: '# 标题\n\n正文 **粗** 与 `代码`' },
    { label: 'p2', markdown: '- a\n- b' },
  ]);
  ok('html doctype', html.startsWith('<!DOCTYPE html>'));
  ok('html h1', html.includes('<h1>标题</h1>'));
  ok('html bold', html.includes('<strong>粗</strong>'));
  ok('html code', html.includes('<code>代码</code>'));
  ok('html ul', html.includes('<ul><li>a</li><li>b</li></ul>'));
  ok('html page label', html.includes('page-label'));
  ok('html no script', !/<script/i.test(html));

  // 空标题必须回落：传空串会写出一个空标签页
  const emptyTitle = toHtmlDocument([{ label: 'p', markdown: 'x' }], { title: '' });
  ok('html 空标题回落成默认标题', emptyTitle.includes('<title>moocr 识别结果</title>'), 'no default title');
  const keptTitle = toHtmlDocument([{ label: 'p', markdown: 'x' }], { title: 'layout-3p' });
  ok('html 用了传入的标题', keptTitle.includes('<title>layout-3p</title>'));
}

// ---- XSS：模型输出里的标签必须被转义 ----
{
  const html = toHtmlDocument([{ label: 'p', markdown: 'hello <img src=x onerror=alert(1)> world' }]);
  ok('escape img', !html.includes('<img'), html.slice(html.indexOf('hello'), html.indexOf('hello') + 80));
  ok('escape text kept', html.includes('hello &lt;img src=x onerror=alert(1)&gt; world'));

  const html2 = toHtmlDocument([{ label: 'p', markdown: 'a <b>bold</b> c' }]);
  ok('escape bold tag', html2.includes('&lt;b&gt;bold&lt;/b&gt;'));
}

// ---- 表格块原样保留（是我们自己生成的） ----
{
  const table = '<table class="otsl-table"><tbody><tr><td colspan="2">x</td></tr></tbody></table>';
  const html = toHtmlDocument([{ label: 'p', markdown: `before\n\n${table}\n\nafter` }]);
  ok('table preserved', html.includes('<table class="otsl-table">'));
  ok('table colspan kept', html.includes('colspan="2"'));
  ok('text around table', html.includes('<p>before</p>') && html.includes('<p>after</p>'));
}

// ---- 公式：导出的 HTML 里必须是 MathML，不能是 LaTeX 源码 ----
{
  const inline = toHtmlDocument([{ label: 'p', markdown: 'value $E=mc^2$ end' }]);
  ok('inline math 渲染成 MathML', /<span class="math-inline"><math[ >]/.test(inline), inline.slice(0, 300));
  ok('inline math 不再留 $ 源码', !inline.includes('$E=mc^2$'));

  const inlineParen = toHtmlDocument([{ label: 'p', markdown: 'value \\(L_{0} \\leqslant 50\\) end' }]);
  ok('行内 \\(…\\) 也渲染', /<span class="math-inline"><math[ >]/.test(inlineParen), inlineParen.slice(0, 300));
  ok('leqslant 归一到 ≤', inlineParen.includes('≤'), 'glyph not normalized');

  const block = toHtmlDocument([{ label: 'p', markdown: '\\[\na^2+b^2=c^2\n\\]' }]);
  ok('block math 渲染成 MathML', block.includes('class="math-block math-rendered"') && block.includes('<math'), block.slice(0, 300));
  ok('block math 不再留源码', !block.includes('a^2+b^2=c^2</div>'));

  // 表格单元格里的公式（innerHTML 那条路，需要先还原实体）
  const table = toHtmlDocument([
    {
      label: 'p',
      markdown: '<table><tr><td>跨径 \\(L_{0}\\)</td><td>\\(50 &lt; L_{0} &lt; 150\\)</td></tr></table>',
    },
  ]);
  ok('表格单元格里的公式渲染', (table.match(/<math[ >]/g) ?? []).length === 2, table.slice(0, 400));
  ok('单元格里没有裸 \\(', !table.includes('\\('));

  // 渲染不出来就保留源码，不能吞掉
  const bad = toHtmlDocument([{ label: 'p', markdown: '\\[\\undefinedmacro{a}\\]' }]);
  ok('坏公式保留源码', bad.includes('undefinedmacro'), bad.slice(0, 240));
}

// ---- DOCX ----
{
  const buf = await toDocxBuffer([
    { label: 'p1', markdown: '# 标题\n\n段落 **粗**\n\n<table><tr><td rowspan="2">a</td><td>b</td></tr><tr><td>c</td></tr></table>' },
  ]);
  ok('docx is zip', buf.subarray(0, 2).toString('hex') === '504b', buf.subarray(0, 2).toString('hex'));
  ok('docx size sane', buf.length > 5000 && buf.length < 5_000_000, String(buf.length));
}

// ---- DOCX 公式必须是 OMML，不能是 LaTeX 源码 ----
// 真实输入：out/formula-simple.md 是单行 `\[\begin{array}{l} ... \\ ... \end{array}\]`
{
  const md =
    '\\[\\begin{array}{l} E = m c ^ {2} \\\\ ' +
    '\\int_ {- 0 ^ {\\infty}} e ^ {\\{- x ^ {2} \\}} d x = \\sqrt {\\pi} / 2 ' +
    '\\end{array}\\]\n\n行内 $a^2 + b^2 = c^2$ 随文字排版。';
  const buf = await toDocxBuffer([{ label: 'p3', markdown: md }]);
  const xml = readZipEntry(buf, 'word/document.xml') ?? '';

  const mathCount = (xml.match(/<m:oMath[ >]/g) ?? []).length;
  ok('docx 公式生成 OMML', mathCount >= 2, `oMath=${mathCount}`);
  ok('docx 无 LaTeX 源码残留', !/\\begin\{array\}|\\int_|\\sqrt/.test(xml));
  ok('docx 声明 m 命名空间', /xmlns:m=/.test(xml));
  ok('docx 行内公式也转 OMML', mathCount >= 2);
}

// 转换失败时不能整份崩掉：保留 LaTeX 原文但文档仍可生成
{
  const buf = await toDocxBuffer([{ label: 'x', markdown: '\\[\\undefinedmacro{a}\\]' }]);
  ok('docx 坏公式仍产出文件', buf.subarray(0, 2).toString('hex') === '504b');
  const xml = readZipEntry(buf, 'word/document.xml') ?? '';
  ok('docx 坏公式回退文本', xml.includes('undefinedmacro') || /<m:oMath[ >]/.test(xml));
}

// ---- 公式里的裸 `<` 必须转义，否则 xmldom 拒收、整份导出失败 ----
{
  eq('转义 m:t 里的裸 <', escapeOmmlText('<m:t>a<b</m:t>'), '<m:t>a&lt;b</m:t>');
  eq('不重复转义已有实体', escapeOmmlText('<m:t>a&amp;b</m:t>'), '<m:t>a&amp;b</m:t>');
  eq(
    '不动属性值里的字符',
    escapeOmmlText('<m:oMath m:val="a<b"><m:t>x</m:t></m:oMath>'),
    '<m:oMath m:val="a<b"><m:t>x</m:t></m:oMath>'
  );

  // 真实场景：模型吐出含 `<` 的公式，导出不能挂
  const md = '行内 $a < b$ 与块公式：\n\n\\[x < y + 1\\]\n\n后面还有正文。';
  const buf = await toDocxBuffer([{ label: 'p', markdown: md }]);
  const xml = readZipEntry(buf, 'word/document.xml') ?? '';
  ok('含 < 的公式不报错', buf.subarray(0, 2).toString('hex') === '504b');
  ok('含 < 的公式仍转成 OMML', /<m:oMath[ >]/.test(xml));
  ok('文本里的 < 被转义', xml.includes('a&lt;b') || xml.includes('x&lt;y'), xml.slice(0, 300));
  ok('公式后的正文还在', xml.includes('后面还有正文'));
}

// ---- 冷门不等号归一：⩾/⩽ 很多字体没有字形，会显示成空心方块 ----
{
  eq('⩾ 归一到 ≥', normalizeMathGlyphs('i⩾1'), 'i≥1');
  eq('⩽ 归一到 ≤', normalizeMathGlyphs('x⩽y'), 'x≤y');
  eq('常见写法不动', normalizeMathGlyphs('a ≥ b ≤ c'), 'a ≥ b ≤ c');

  const buf = await toDocxBuffer([{ label: 'p', markdown: '\\[\\sum_{i \\geqslant 1} G_{ik}\\]' }]);
  const xml = readZipEntry(buf, 'word/document.xml') ?? '';
  ok('docx 里不再出现 ⩾', !xml.includes('\u2A7E'), 'still has U+2A7E');
}

// ---- 图片：结构还原插回的 data URI 图 ----
// 用真实 fixture 的 PNG（结构还原产出的图就是 PNG 字节）
{
  const png = fs.readFileSync(path.join(ROOT, 'fixtures/synth/table-simple.png'));
  const src = `data:image/png;base64,${png.toString('base64')}`;
  const md = `Figure 1: embedded table screenshot\n\n![Figure 1: embedded table screenshot](${src})\n\n正文继续。`;

  const html = toHtmlDocument([{ label: 'p1', markdown: md }]);
  ok('html 输出 figure', html.includes('<figure>'), html.slice(0, 200));
  ok('html 输出 img 且是 data URI', html.includes('src="data:image/png;base64,'), 'no data uri');
  ok('html 图注进 figcaption', html.includes('<figcaption>Figure 1: embedded table screenshot</figcaption>'));
  ok('html 图片不进正文段落', !/<p>!\[/.test(html));

  const docx = await toDocxBuffer([{ label: 'p1', markdown: md }]);
  const xml = readZipEntry(docx, 'word/document.xml') ?? '';
  ok('docx 嵌入图片对象', /<w:drawing/.test(xml) && /a:blip/.test(xml), xml.slice(0, 300));
  ok('docx 打包了 media 文件', docx.includes(Buffer.from('word/media/', 'utf8')));
  ok('docx 图注是独立段落', xml.includes('Figure 1: embedded table screenshot'));

  // 图注在但没有图（扫描件/早期结果）：留可见标记，不能崩
  const noImage = await toDocxBuffer([{ label: 'p2', markdown: '![正文里的图]()' }]);
  ok('docx 无图时不崩', noImage.subarray(0, 2).toString('hex') === '504b');

  // G7：非 PNG 图片按魔数认类型，不能退化成 `[图]`
  // 最小 JPEG：SOI + JFIF 段 + SOF0（200×100） + EOI
  const jpeg = Buffer.from(
    'ffd8ffe000104a46494600010100000100010000ffc0001108006400c803011100021101031101ffd9',
    'hex'
  );
  const jpegMd = `![图 2 照片](data:image/jpeg;base64,${jpeg.toString('base64')})`;
  const jpegDocx = await toDocxBuffer([{ label: 'p3', markdown: jpegMd }]);
  const jpegXml = readZipEntry(jpegDocx, 'word/document.xml') ?? '';
  ok('docx 收 JPEG（有 drawing 对象）', /<w:drawing/.test(jpegXml) && /a:blip/.test(jpegXml), jpegXml.slice(0, 200));
  ok('docx 的 JPEG 不渲染成 [图]', !jpegXml.includes('[图]'));
  ok('docx 打包了 .jpeg 媒体文件', jpegDocx.includes(Buffer.from('word/media/', 'utf8')) && /\.jpe?g/.test(jpegDocx.toString('latin1', 0, jpegDocx.length)));
}

// ---- 页标签：页码只出现一次 ----
{
  const suffixLabel = await toDocxBuffer([
    { label: 'layout-3p.pdf p1', markdown: 'a' },
    { label: 'layout-3p.pdf p2', markdown: 'b' },
  ]);
  const xml = readZipEntry(suffixLabel, 'word/document.xml') ?? '';
  ok('docx 页标签不重复拼页码', xml.includes('p1 · layout-3p.pdf') && !xml.includes('p1 · layout-3p.pdf p1'), xml.slice(0, 200));

  const prefixLabel = await toDocxBuffer([
    { label: 'p1 混合排版', markdown: 'a' },
    { label: 'p2 表格', markdown: 'b' },
  ]);
  const xml2 = readZipEntry(prefixLabel, 'word/document.xml') ?? '';
  ok('docx 前缀式页标签也不重复', xml2.includes('p1 · 混合排版') && !xml2.includes('p1 · p1 混合排版'), xml2.slice(0, 200));
}

// ---- Markdown 图片旁置 ----
{
  const png = fs.readFileSync(path.join(ROOT, 'fixtures/synth/table-simple.png'));
  const src = `data:image/png;base64,${png.toString('base64')}`;
  const md = `正文\n\n![图 1 示意](${src})\n\n后续`;
  const { markdown, assets } = splitMarkdownAssets(md, '报告.assets');
  ok('图片被抽成旁置文件', assets.length === 1 && markdown.includes('![图 1 示意](报告.assets/img-1.png)'), markdown.slice(0, 120));
  ok('旁置文件是原始字节', assets[0]?.data.equals(png), `${assets[0]?.data.length} vs ${png.length}`);
  ok('md 里不再有 base64', !markdown.includes('base64'), markdown.slice(0, 120));

  const none = splitMarkdownAssets('没有图片的正文', 'x.assets');
  ok('没有图片时不产生资产', none.assets.length === 0 && none.markdown === '没有图片的正文');
}

// ---- keep 模式：分隔线不在第一页开头 ----
{
  const md = toMarkdown(
    [
      { label: 'a.pdf p1', markdown: '第一页' },
      { label: 'a.pdf p2', markdown: '第二页' },
    ],
    { pageMode: 'keep' }
  );
  ok('第一页之前没有 ---', !md.trimStart().startsWith('---'), md.slice(0, 40));
  ok('页之间有 ---', /<!-- page 2[\s\S]{0,40}-->\n\n---/.test(md), md);
}

// ---- G23：表格导 CSV / XLSX ----
{
  const tbl = (head: string, rows: string) => `<table><tr>${head}</tr>${rows}</table>`;
  const md = [
    '表 1 参数',
    '',
    tbl('<th>名称</th><th colspan="2">取值</th>', '<tr><td>甲</td><td rowspan="2">一</td><td>1</td></tr><tr><td>乙</td><td>2</td></tr>'),
    '',
    '正文。',
    '',
    '表 2 结果',
    '',
    tbl('<th>项</th><th>值</th>', '<tr><td>准确率</td><td>97%</td></tr>'),
    '',
    '表 3 清单',
    '',
    tbl('<th>序号</th>', '<tr><td>1</td></tr>'),
  ].join('\n');

  const tables = extractTables(md);
  eq('抠出 3 张表', tables.length, 3);
  eq('表题进了 caption', tables[0].caption, '表 1 参数');
  eq('colspan 展开成 3 列', tables[0].colCount, 3);

  const csv = gridToCsv(tables[0]);
  ok('CSV 带 BOM（Excel 才不乱码）', csv.startsWith('\ufeff'), csv.slice(0, 3));
  ok('CSV 用 CRLF 换行', csv.includes('\r\n'));
  ok('CSV 表头把跨列格铺平', csv.replace(/^\ufeff/, '').split('\r\n')[0] === '名称,取值,', csv.split('\r\n')[0]);

  const files = tablesToCsvFiles(tables, 'sample');
  eq('多表拆成多份 CSV', files.map((f) => f.path), ['sample-表1.csv', 'sample-表2.csv', 'sample-表3.csv']);
  eq('单表不拆', tablesToCsvFiles([tables[0]], 'one').map((f) => f.path), ['one.csv']);

  const xlsx = tablesToXlsx(tables, 'demo');
  ok('xlsx 是 zip', xlsx.subarray(0, 2).toString('hex') === '504b');
  const wb = unzipStore(xlsx, 'xl/workbook.xml')?.toString('utf8') ?? '';
  eq('xlsx 有 3 个工作表', (wb.match(/<sheet /g) ?? []).length, 3);
  ok('工作表名用表题', wb.includes('表 1 参数'), wb.slice(0, 200));
  const sheet1 = unzipStore(xlsx, 'xl/worksheets/sheet1.xml')?.toString('utf8') ?? '';
  ok('sheet1 有横向合并 B1:C1', sheet1.includes('ref="B1:C1"'), sheet1.slice(0, 300));
  ok('sheet1 有纵向合并 B2:B3', sheet1.includes('ref="B2:B3"'), sheet1);
  ok('纯数字写成数值单元格（Excel 能算）', /<c r="C2"><v>1<\/v><\/c>/.test(sheet1), sheet1);
  const types = unzipStore(xlsx, '[Content_Types].xml')?.toString('utf8') ?? '';
  eq('每个工作表都登记了 content type', (types.match(/spreadsheetml\.worksheet\+xml/g) ?? []).length, 3);

  const fromPages = toXlsxBuffer([{ label: 'p1', markdown: md }]);
  ok('从逐页结果也能导 xlsx', fromPages.subarray(0, 2).toString('hex') === '504b');
}

// ---------------------------------------------------------------- XLSX 良构
{
  // 一条非法控制字符就能让 Excel 报「文件已损坏」，而且坏的不是那一格 ——
  // 整个工作簿打不开。所以这里不检查"我们写出来的字符串长什么样"，
  // 而是把产物当黑盒：解出每个 part，做 Excel 会做的两件事——非法字符检查
  // 和标签配平检查。
  function balancedTags(xml: string): boolean {
    const stack: string[] = [];
    const re = /<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml))) {
      const [, closing, name, , selfClose] = m;
      if (selfClose) continue;
      if (closing) {
        if (stack.pop() !== name) return false;
      } else {
        stack.push(name);
      }
    }
    return stack.length === 0;
  }

  const mkTable = (head: string, rows: string) => `<table><tr>${head}</tr>${rows}</table>`;
  const nasty = [
    mkTable('<th>编号</th>', '<tr><td>007</td></tr><tr><td>-5</td></tr><tr><td>a\u000Bb\u000Cc</td></tr>'),
    mkTable('<th>公式</th>', '<tr><td>=1+1</td></tr>'),
  ].join('\n');
  const tables = extractTables(nasty);
  eq('两张表都抽出来', tables.length, 2);

  const csv0 = gridToCsv(tables[0]);
  // CSV 没有「文本格式」这回事，Excel 双击仍会把 007 转成 7 —— 这是格式的锅，
  // 这里只保证不改写原文；要保住编号请导 XLSX。
  ok('CSV 原样输出编号文本', csv0.includes('007'), csv0);
  ok('CSV 剔掉控制字符', !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(csv0), csv0);
  ok('CSV 负数是数据，不加引号', csv0.includes('-5') && !csv0.includes("'-5"), csv0);
  const csv1 = gridToCsv(tables[1]);
  ok('CSV 给公式前缀加引号挡注入', csv1.includes("'=1+1"), csv1);

  const xlsx = tablesToXlsx(tables, 'nasty');
  for (const part of [
    'xl/workbook.xml',
    'xl/worksheets/sheet1.xml',
    'xl/worksheets/sheet2.xml',
    'xl/styles.xml',
    '[Content_Types].xml',
  ]) {
    const xml = unzipStore(xlsx, part)?.toString('utf8');
    ok(`${part} 解得出`, !!xml);
    if (!xml) continue;
    ok(`${part} 无 XML 非法控制字符`, !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(xml), xml.slice(0, 160));
    ok(`${part} 标签配平`, balancedTags(xml), xml.slice(0, 240));
  }
  const sheet1 = unzipStore(xlsx, 'xl/worksheets/sheet1.xml')?.toString('utf8') ?? '';
  ok('前导零按文本写并套文本格式（不能变成 7）', /<c r="A2"[^>]*t="inlineStr"[^>]*s="1"/.test(sheet1), sheet1);
  ok('正文里的 0x0B 被剔掉、同格其余字符保留', sheet1.includes('abc'), sheet1);
}

console.log(`${passed} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log(`  FAIL ${f}`);
  process.exitCode = 1;
}
