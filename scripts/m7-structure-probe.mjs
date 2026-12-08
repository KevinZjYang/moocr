/**
 * T1 验收探针：把 fixtures 里的 PDF 过一遍结构抽取（文本层 + 内嵌图片），
 * 打印每页的字号分档与图片。
 *
 * 文本层走 packages/textlayer（与界面同一条路径），图片走 packages/layout。
 * 用 pdfjs 的 legacy 构建（node 没有 canvas），图片编码优先走 sharp，
 * 拿不到 sharp 就用桩并明确标注「dataURL 未真正编码」。
 *
 *   node scripts/m7-structure-probe.mjs fixtures/synth/layout-3p.pdf
 *   node scripts/m7-structure-probe.mjs fixtures/synth/sample-3p.pdf
 */
import fs from 'node:fs';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractPageText } from '../packages/textlayer/src/index.ts';
import { extractImages, withImages } from '../packages/layout/src/extract.ts';

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('用法: node scripts/m7-structure-probe.mjs <pdf> [pdf...]');
  process.exit(2);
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

let sharp = null;
for (const spec of ['sharp', process.env.MIMO_NODE_MODULES ? `${process.env.MIMO_NODE_MODULES}/sharp/lib/index.js` : null]) {
  if (!spec) continue;
  try {
    const url = spec.startsWith('sharp') ? spec : new URL(`file:///${spec.replace(/\\/g, '/')}`).href;
    sharp = (await import(url)).default;
    break;
  } catch {
    sharp = null;
  }
}
console.log(sharp ? '# 图片编码: sharp' : '# 图片编码: 桩（没找到 sharp，dataURL 未真正编码）');

/** 把 pdfjs 位图按 kind 展开成 RGBA 后编码成 PNG dataURL */
async function encodeImage(bitmap, maxEdge) {
  const { width, height, kind, data } = bitmap;
  if (!data) return null;
  if (!sharp) return `data:image/png;base64,stub-${width}x${height}`;

  const px = width * height;
  let rgb;
  if (kind === 3 || data.length === px * 4) {
    rgb = Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, px * 4);
    rgb = await sharp(rgb, { raw: { width, height, channels: 4 } })
      .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
    return `data:image/png;base64,${rgb.toString('base64')}`;
  }
  if (kind === 2 || data.length === px * 3) {
    // RGB + 补 alpha
    const src = Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, px * 3);
    const rgba = Buffer.allocUnsafe(px * 4);
    for (let i = 0, j = 0; i < px * 3; i += 3, j += 4) {
      rgba[j] = src[i];
      rgba[j + 1] = src[i + 1];
      rgba[j + 2] = src[i + 2];
      rgba[j + 3] = 255;
    }
    rgb = await sharp(rgba, { raw: { width, height, channels: 4 } })
      .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
    return `data:image/png;base64,${rgb.toString('base64')}`;
  }
  return null;
}

const imageOpts = {
  imageXObjectCode: pdfjs.OPS.paintImageXObject,
  inlineImageCode: pdfjs.OPS.paintInlineImageXObject,
  encodeImage,
};

let failures = 0;

for (const file of files) {
  const data = new Uint8Array(fs.readFileSync(file));
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true }).promise;
  console.log(`\n### ${file} · ${doc.numPages} 页 · ${Math.round(fs.statSync(file).size / 1024)} KB`);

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
    const images = await extractImages(page, pageText, imageOpts);
    const st = withImages(pageText, images);

    const hist = new Map();
    for (const l of st.lines) hist.set(l.size, (hist.get(l.size) ?? 0) + 1);
    const sizes = [...hist.entries()].sort((a, b) => b[0] - a[0]);

    console.log(
      `  p${n} ${Math.round(st.pageWidth)}x${Math.round(st.pageHeight)} ` +
        `hasTextLayer=${st.hasTextLayer} lines=${st.lines.length} rules=${st.rules.length} images=${st.images.length}`
    );
    console.log(`      字号：${sizes.map(([s, c]) => `${s}pt×${c}`).join(' · ') || '（无）'}`);
    for (const l of st.lines.slice(0, 4)) {
      console.log(`      [${l.size}pt] ${JSON.stringify(l.text.slice(0, 44))}`);
    }
    for (const img of st.images) {
      console.log(
        `      image#${img.index} ${img.width}x${img.height} area=${(img.areaRatio * 100).toFixed(1)}% ` +
          `dataUrl=${img.dataUrl.slice(0, 32)}… (${img.dataUrl.length} B)`
      );
    }

    if (st.hasTextLayer && st.lines.length === 0) failures++;
    for (const img of st.images) if (!/^data:image\/png;base64,.{40,}/.test(img.dataUrl)) failures++;
    if (!st.hasTextLayer && st.images.length > 0) {
      console.log(`      注意：无文本层却抽到 ${st.images.length} 张图`);
    }
    page.cleanup();
  }
  await doc.destroy();
}

if (failures > 0) {
  console.error(`\n${failures} 项异常`);
  process.exit(1);
}
console.log('\n结构抽取无异常');
