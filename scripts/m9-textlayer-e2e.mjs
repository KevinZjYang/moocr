/**
 * 文本层 vs OCR 的对照脚本。
 *
 * 它跑的是真实代码：pdfjs 抽文本层 → 质量门 → 区域检测 → 组装；
 * 只有「模型」是桩（表格返回一段 HTML、公式返回一段 LaTeX）。
 * 这样在没有 GPU 的机器上也能验证「文本层页不再调用模型认字」这条承诺。
 *
 * 用法：
 *   node scripts/m9-textlayer-e2e.mjs
 *   node scripts/m9-textlayer-e2e.mjs path/to/file.pdf
 */
import fs from 'node:fs';
import path from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractPageText, checkTextLayer, detectRegions } from '../packages/textlayer/src/index.ts';
import { runTextLayerPage } from '../apps/renderer/src/textlayer-run.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const target = path.resolve(process.argv[2] ?? path.join(ROOT, 'fixtures/synth/textlayer-2p.pdf'));
const OPS = {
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

/** 整页 OCR 的参考耗时，来自 docs/BAKEOFF.md 的 A 组实测（现役模型） */
const OCR_REFERENCE_MS = 5800;

const fakeResult = (file, markdown) => ({
  file,
  task: 'document',
  markdown,
  summary: { chars: markdown.length, lines: 1, nonEmpty: 1, headings: 0, latexBlocks: 0, inlineLatex: 0, tables: 0 },
  timings: { wallMs: 120, promptTokens: 400, cachedTokens: null, predictedTokens: 60, prefillTps: 1000, decodeTps: 160 },
  attempts: [],
  finishReason: 'stop',
  degenerated: false,
  warnings: [],
  raw: markdown,
});

const calls = [];
const identify = async (req) => {
  for (const t of req.targets) calls.push(`${req.task}:${t.label}`);
  return {
    ok: true,
    results: req.targets.map((t) =>
      req.task === 'table'
        ? fakeResult(t.label, '<table><tr><td>项目</td><td>数量</td><td>金额</td></tr><tr><td>笔记本电脑</td><td>2</td><td>11998.00</td></tr></table>')
        : fakeResult(t.label, '\\sum x_i = \\sqrt{n\\pi}')
    ),
  };
};

let failed = 0;
const expect = (name, cond, detail) => {
  if (cond) console.log(`  ok   ${name}`);
  else {
    failed++;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
};

if (!fs.existsSync(target)) {
  console.log(`文件不存在：${target}`);
  process.exit(1);
}

const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(target)), isEvalSupported: false, useSystemFonts: true }).promise;
console.log(`=== ${path.basename(target)}（${doc.numPages} 页）===`);
console.log('  页码  文本层  行数  区域  文本层耗时  字数  说明');

let textLayerTotal = 0;
let ocrTotal = 0;

for (let n = 1; n <= doc.numPages; n++) {
  const page = await doc.getPage(n);
  const t0 = Date.now();
  const pageText = await extractPageText(page, { ops: OPS });
  const gate = checkTextLayer(pageText);
  const regions = gate.usable ? detectRegions(pageText) : [];
  const crops = regions.map((r, i) => ({ kind: r.kind, rect: r.rect, dataUrl: `stub:${n}:${i}` }));

  const outcome = gate.usable
    ? await runTextLayerPage({ label: `p${n}`, pageText, crops, identify, preset: 'standard', parallel: 1 })
    : { fallback: gate.reasons.join('、') };
  const result = 'result' in outcome ? outcome.result : null;
  const ms = Date.now() - t0;
  textLayerTotal += ms;

  const chars = result?.summary.chars ?? 0;
  if (!result) ocrTotal += OCR_REFERENCE_MS;

  console.log(
    `  p${n}    ${pageText.hasTextLayer ? 'yes' : 'no '}     ${String(pageText.lines.length).padStart(2)}    ${String(regions.length).padStart(2)}    ` +
      `${String(ms).padStart(4)}ms      ${String(chars).padStart(4)}  ${result ? `局部 OCR ${result.patchSummary.tables}表/${result.patchSummary.formulas}式` : `回退 OCR（${gate.reasons.join('、')}）`}`
  );

  if (result) {
    expect(`p${n} 走了文本层`, result.source === 'textlayer');
    expect(`p${n} 正文里没有模型认的字`, result.markdown.includes('OCR 正文') === false);
  }
  page.cleanup();
}
await doc.destroy();

const modelCalls = calls.length;
const pageCalls = calls.filter((c) => c.startsWith('document:'));
expect('没有任何整页 document 调用', pageCalls.length === 0, pageCalls);
expect('模型调用只出现在局部区域', calls.every((c) => c.startsWith('table:') || c.startsWith('formula:')), calls);

console.log(`\n汇总：文本层路径 ${textLayerTotal} ms（${doc.numPages} 页），模型调用 ${modelCalls} 次（全部是局部区域）`);
const ocrRef = doc.numPages * OCR_REFERENCE_MS;
console.log(`参考：同样这些页走整页 OCR 约 ${ocrRef} ms（docs/BAKEOFF.md 实测每页约 ${OCR_REFERENCE_MS} ms 起，含模型）`);
if (textLayerTotal > 0) console.log(`文本层的本地计算只占参考耗时的 ${((textLayerTotal / ocrRef) * 100).toFixed(1)}%`);

console.log(failed === 0 ? '\n全部断言通过' : `\n${failed} 项未通过`);
process.exit(failed === 0 ? 0 : 1);
