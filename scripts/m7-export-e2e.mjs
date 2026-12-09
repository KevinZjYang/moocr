/**
 * 结构保真的端到端检查（不需要模型、不需要 Electron）。
 *
 * 真实结构来自 fixtures/synth/layout-3p.pdf（pdfjs 文本层 + 内嵌图），
 * 逐页 markdown 用手写的「模型典型输出」代替：没有 # 标题、图注在但没有图、
 * 句子断在页边界上、表格跨页且重复表头。
 *
 *   node scripts/m7-export-e2e.mjs
 *
 * 产物落到 out/_m7/，断言覆盖标题层级、图片、页锚点、跨页续接与两种分页模式。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractPageText } from '../packages/textlayer/src/index.ts';
import { extractImages, withImages } from '../packages/layout/src/extract.ts';
import { toMarkdown, toHtmlDocument, toDocxBuffer, splitMarkdownAssets } from '../packages/exporters/src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const PDF = path.join(ROOT, 'fixtures/synth/layout-3p.pdf');
const OUT = path.join(ROOT, 'out/_m7');

let pass = 0;
const fails = [];

function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fails.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** 从 docx（zip）里取一个条目；只需读 stored / deflate */
function readZipEntry(zip, name) {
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

/** pdfjs 路径指令编号，由调用方注入（与 apps/renderer/src/pdf.ts 一致） */
const PATH_OPS = {
  constructPath: pdfjs.OPS.constructPath,
  moveTo: pdfjs.OPS.moveTo,
  lineTo: pdfjs.OPS.lineTo,
  curveTo: pdfjs.OPS.curveTo,
  curveTo2: pdfjs.OPS.curveTo2,
  curveTo3: pdfjs.OPS.curveTo3,
  rectangle: pdfjs.OPS.rectangle,
  closePath: pdfjs.OPS.closePath,
  strokedOps: [pdfjs.OPS.stroke, pdfjs.OPS.closeStroke, pdfjs.OPS.fillStroke, pdfjs.OPS.eoFillStroke],
  fillOps: [pdfjs.OPS.fill, pdfjs.OPS.eoFill],
};

/** 把 PDF 三页抽成结构提示（文本层走 textlayer，图片走 layout） */
async function readStructures() {
  const data = new Uint8Array(fs.readFileSync(PDF));
  // node 里没有 canvas：用 fixture 里那张真 PNG 充当编码结果。
  // 像素级的编码路径由 scripts/m7-structure-probe.mjs（sharp）和渲染进程（canvas）各自覆盖，
  // 这里只关心「结构 → 导出」这一段，所以图片只要是真的 PNG 字节即可。
  const realPng = `data:image/png;base64,${fs
    .readFileSync(path.join(ROOT, 'fixtures/synth/table-simple.png'))
    .toString('base64')}`;
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true }).promise;
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale: 1 });
    const pageText = await extractPageText(page, { ops: PATH_OPS }).catch(() => ({
      hasTextLayer: false,
      pageWidth: viewport.width,
      pageHeight: viewport.height,
      lines: [],
      rules: [],
    }));
    const images = await extractImages(page, pageText, {
      imageXObjectCode: pdfjs.OPS.paintImageXObject,
      inlineImageCode: pdfjs.OPS.paintInlineImageXObject,
      encodeImage: async () => realPng,
    });
    out.push(withImages(pageText, images));
    page.cleanup();
  }
  await doc.destroy();
  return out;
}

/** 模型对这些页的典型输出：没有标题标记、没有图、断句与跨页表格都在 */
function ocrPages() {
  const table = (rows) =>
    `<table class="otsl-table">\n<tbody>\n${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('\n')}\n</tbody>\n</table>`;
  return [
    {
      label: 'layout-3p.pdf p1',
      pageNo: 1,
      markdown: [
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
        '',
        'The paragraph below the figure runs on past the page and is deliberately left without a closing punctuation mark on this page, and the paragraph continues on the',
      ].join('\n'),
    },
    {
      label: 'layout-3p.pdf p2',
      pageNo: 2,
      markdown: [
        'next page and stops here.',
        '',
        '2 Experiments',
        '',
        'We report the accuracy of each variant below; the table spans two pages and repeats its header row.',
        '',
        // 公式三种位置都要能渲染：独立成行、正文行内、表格单元格里
        '\\[\\sum_{i \\geqslant 1} G_{ik} + \\gamma_P P \\tag{2-1}\\]',
        '',
        '跨径 \\(L_{0} \\leqslant 50\\) 时按 3.0 取值。',
        '',
        table([
          ['Model', 'Score', 'Delta'],
          ['baseline', '92.6', '0.0'],
        ]),
      ].join('\n'),
    },
    {
      label: 'layout-3p.pdf p3',
      pageNo: 3,
      markdown: [
        table([
          ['Model', 'Score', 'Delta'],
          ['ours', '96.8', '+4.2'],
          ['ours+cr', '97.1', '+4.5'],
        ]),
        '',
        '3 Conclusion',
        '',
        'Structure is recovered from the text layer, not the model.',
        '',
        'References',
        '',
        '[1] A. Author. A paper about layout. 2024.',
      ].join('\n'),
    },
  ];
}

console.log(`\n# 结构来源 ${path.relative(ROOT, PDF)}`);
const structures = await readStructures();
for (const [i, st] of structures.entries()) {
  console.log(
    `  p${i + 1}: hasTextLayer=${st.hasTextLayer} lines=${st.lines.length} images=${st.images.length}`
  );
}
ok('三页都有文字层', structures.every((s) => s.hasTextLayer));
ok('第 1 页抽到 1 张内嵌图', structures[0].images.length === 1, String(structures[0].images.length));

const pages = ocrPages().map((p, i) => ({ ...p, structure: structures[i] }));

fs.mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- merge（默认）
console.log('\n[merge] 跨页续接（默认）');
const mdMerged = toMarkdown(pages, { title: 'layout-3p' });
fs.writeFileSync(path.join(OUT, 'layout-merged.md'), mdMerged, 'utf8');

ok('标题层级被补回', mdMerged.includes('## 1 Introduction') && mdMerged.includes('## 2 Experiments'), mdMerged.slice(0, 200));
ok('小节是三级标题', mdMerged.includes('### 1.1 Scope of the probe'));
ok('跨页断句接成一句', mdMerged.includes('continues on the next page and stops here.'));
ok('页锚点保留页码', mdMerged.includes('<!-- page 1: ') && mdMerged.includes('<!-- page 3: '));
ok('图片按图注插回', /!\[Figure 1: embedded table screenshot\]\(data:image\/png;base64,/.test(mdMerged));
ok('跨页重复表头的表格合成一张', (mdMerged.match(/<table/g) ?? []).length === 1, String((mdMerged.match(/<table/g) ?? []).length));
ok('合并后的表头只出现一次', (mdMerged.match(/>Model</g) ?? []).length === 1);

const htmlMerged = toHtmlDocument(pages, { title: 'layout-3p' });
fs.writeFileSync(path.join(OUT, 'layout-merged.html'), htmlMerged, 'utf8');
ok('html 有 figure', htmlMerged.includes('<figure>'));
ok(
  '图注只出现一次（不再和图注段落重复）',
  (htmlMerged.match(/>Figure 1: embedded table screenshot/g) ?? []).length === 1,
  `可见出现 ${(htmlMerged.match(/>Figure 1: embedded table screenshot/g) ?? []).length} 次`
);
ok('重复图注时不再额外输出 figcaption', !htmlMerged.includes('<figcaption>'), '图注段落已在正下方');
ok('html 没有给页标签加强制分页', !/class="page-label page-break"/.test(htmlMerged), 'keep 专用类不该出现在 merge 模式');
ok('html 页标签带页码', /class="page-label" data-page="1"/.test(htmlMerged));
// 公式必须在导出的 HTML 里就渲染成 MathML，不能留 LaTeX 源码（预览与导出同一套实现）
ok('html 里公式渲染成 MathML', (htmlMerged.match(/<math[ >]/g) ?? []).length > 0, 'no <math>');
ok('html 里没有残留的 \\[ 源码', !htmlMerged.includes('\\['), 'raw block math left');
ok('html 里没有残留的 \\( 源码', !htmlMerged.includes('\\('), 'raw inline math left');

const docxMerged = await toDocxBuffer(pages, { title: 'layout-3p' });
fs.writeFileSync(path.join(OUT, 'layout-merged.docx'), docxMerged);
const mergedXml = readZipEntry(docxMerged, 'word/document.xml') ?? '';
ok('docx 内嵌图片', /<w:drawing/.test(mergedXml) && docxMerged.includes(Buffer.from('word/media/', 'utf8')));
ok('docx merge 模式不加分页符', !/<w:pageBreakBefore/.test(mergedXml));
ok('docx 标题用了 Heading 样式', /w:val="Heading2"/.test(mergedXml) || /Heading2/.test(mergedXml));

// ---------------------------------------------------------------- keep
console.log('\n[keep] 保留原分页');
const mdKeep = toMarkdown(pages, { title: 'layout-3p', pageMode: 'keep' });
fs.writeFileSync(path.join(OUT, 'layout-keep.md'), mdKeep, 'utf8');
ok('keep 模式不合并断句', !mdKeep.includes('continues on the next page and stops here.'));
ok('keep 模式插了分页分隔', (mdKeep.match(/\n\n---/g) ?? []).length >= 2);

const htmlKeep = toHtmlDocument(pages, { title: 'layout-3p', pageMode: 'keep' });
fs.writeFileSync(path.join(OUT, 'layout-keep.html'), htmlKeep, 'utf8');
const keepLabelClasses = [...htmlKeep.matchAll(/<div class="(page-label[^"]*)" data-page="/g)].map((m) => m[1]);
ok('html keep 有页标签', keepLabelClasses.length === 3, keepLabelClasses.join(' | '));
ok(
  'html keep 首页标签不带分页（否则前面多一张空白页）',
  keepLabelClasses[0] === 'page-label',
  keepLabelClasses.join(' | ')
);
ok(
  'html keep 后续页标签带分页',
  keepLabelClasses.slice(1).every((c) => c.includes('page-break')),
  keepLabelClasses.join(' | ')
);

const docxKeep = await toDocxBuffer(pages, { title: 'layout-3p', pageMode: 'keep' });
fs.writeFileSync(path.join(OUT, 'layout-keep.docx'), docxKeep);
const keepXml = readZipEntry(docxKeep, 'word/document.xml') ?? '';
const breakCount = (keepXml.match(/<w:pageBreakBefore/g) ?? []).length;
// 精确等于「页数 - 1」：写成 >= 2 就放过了「首页也分页 → 多一张空白页」这个回归
ok('docx keep 模式恰好每页一个分页符', breakCount === 2, `pageBreakBefore=${breakCount}`);
ok('keep 模式保留两张表', (mdKeep.match(/<table/g) ?? []).length === 2);

// ---------------------------------------------------------------- 扫描件退化
console.log('\n[scan] 没有文字层时退化');
const scanPages = [
  {
    label: 'sample-3p.pdf p1',
    pageNo: 1,
    markdown: ['图 1 系统结构', '', '混合排版测试 Mixed Layout Test'].join('\n'),
    structure: { hasTextLayer: false, pageWidth: 528, pageHeight: 213, lines: [], images: [] },
  },
  {
    label: 'sample-3p.pdf p2',
    pageNo: 2,
    markdown: ['参考文献', '', '1. 第一条', '', '2. 第二条'].join('\n'),
    structure: { hasTextLayer: false, pageWidth: 319, pageHeight: 112, lines: [], images: [] },
  },
];
const mdScan = toMarkdown(scanPages, { title: 'scan' });
fs.writeFileSync(path.join(OUT, 'layout-scan.md'), mdScan, 'utf8');
ok('扫描件按图注留占位', mdScan.includes('[图 · p1 '), mdScan);
ok('扫描件按常见标题词兜底', mdScan.includes('# 参考文献'));
ok('有序列表没被误提升', !mdScan.includes('# 1. 第一条'), mdScan);

console.log(`\n产物：${path.relative(ROOT, OUT)}/`);
console.log(`${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log(`  FAIL ${f}`);
  process.exit(1);
}
