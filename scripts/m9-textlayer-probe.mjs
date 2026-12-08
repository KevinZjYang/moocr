/**
 * 文本层探针：用真实 pdfjs（legacy 构建）跑一遍抽取 + 区域检测 + 质量门。
 *
 * 它验证的是「pdfjs 真的给了我们这些数据」，而不是我们的纯函数逻辑（那在单测里）。
 * 框线尤其需要真样本：operator list 的形状只能靠跑才知道。
 *
 * 用法：
 *   node scripts/m9-textlayer-probe.mjs                          # 默认跑 fixture 与纯图片 PDF
 *   node scripts/m9-textlayer-probe.mjs path/to/file.pdf
 */
import fs from 'node:fs';
import path from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractPageText, checkTextLayer, detectTables, detectFormulas, detectRegions } from '../packages/textlayer/src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const targets = process.argv.slice(2).length
  ? process.argv.slice(2).map((p) => path.resolve(p))
  : [path.join(ROOT, 'fixtures/synth/textlayer-2p.pdf'), path.join(ROOT, 'fixtures/synth/sample-3p.pdf')];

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

let failed = 0;
const expect = (name, cond, detail) => {
  if (cond) console.log(`  ok   ${name}`);
  else {
    failed++;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
};

for (const file of targets) {
  if (!fs.existsSync(file)) {
    console.log(`跳过（不存在）：${file}`);
    continue;
  }
  const data = new Uint8Array(fs.readFileSync(file));
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true }).promise;
  console.log(`\n=== ${path.basename(file)}（${doc.numPages} 页）===`);

  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const t0 = Date.now();
    const text = await extractPageText(page, { ops: OPS });
    const ms = Date.now() - t0;
    const gate = checkTextLayer(text);
    const tables = detectTables(text);
    const formulas = detectFormulas(text);
    const regions = detectRegions(text);

    console.log(
      `  p${n}: hasTextLayer=${text.hasTextLayer} 行=${text.lines.length} 框线=${text.rules.length} ` +
        `表格=${tables.length} 公式=${formulas.length} 区域=${regions.length} 抽取=${ms}ms`
    );
    console.log(`       gate: usable=${gate.usable} chars=${gate.chars} reasons=${gate.reasons.join('|') || '-'}`);
    if (text.lines.length) {
      console.log(`       首行: ${JSON.stringify(text.lines[0].text)} size=${text.lines[0].size.toFixed(1)}`);
      console.log(`       末行: ${JSON.stringify(text.lines[text.lines.length - 1].text)}`);
    }
    for (const t of tables) {
      console.log(`       表格 ${t.rows}x${t.cols} closure=${t.closure.toFixed(2)} rect=${JSON.stringify(roundRect(t.rect))}`);
    }
    for (const r of regions) {
      console.log(`       区域 ${r.kind} 覆盖 ${r.lineIndexes.length} 行 rect=${JSON.stringify(roundRect(r.rect))}`);
    }

    if (path.basename(file) === 'textlayer-2p.pdf') {
      expect(`p${n} 有文本层`, text.hasTextLayer);
      expect(`p${n} 质量门放行`, gate.usable, gate.reasons);
      if (n === 1) {
        expect('p1 检出 1 个表格', tables.length === 1, tables.length);
        expect('p1 表格 3 列', tables[0]?.cols === 3, tables[0]?.cols);
        expect('p1 表格 3 行（表头 + 2 行数据）', tables[0]?.rows === 3, tables[0]?.rows);
        expect('p1 框线数量足够', text.rules.length >= 10, text.rules.length);
        expect('p1 检出公式区域 ≥1', formulas.length >= 1, formulas.length);
        expect('p1 区域里有表格', regions.some((r) => r.kind === 'table'));
      }
      if (n === 2) expect('p2 无框线不被误判成表格', tables.length === 0, tables.length);
    }
    if (path.basename(file) === 'sample-3p.pdf') {
      expect(`p${n} 纯图片页无文本层`, !text.hasTextLayer);
      expect(`p${n} 质量门拦截`, !gate.usable);
    }

    page.cleanup();
  }
  await doc.destroy();
}

function roundRect(r) {
  const f = (n) => Math.round(n * 10) / 10;
  return { x: f(r.x), y: f(r.y), w: f(r.width), h: f(r.height) };
}

console.log(failed === 0 ? '\n探针全部通过' : `\n${failed} 项未通过`);
process.exit(failed === 0 ? 0 : 1);
