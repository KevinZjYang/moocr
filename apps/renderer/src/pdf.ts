/**
 * PDF 逐页转位图 + 抽结构提示。
 *
 * 为什么在渲染进程做：pdfjs 需要 canvas，主进程没有 DOM。
 * 代价是每页的 PNG/JPEG 要经 IPC 传给主进程识别（走 dataURL）。
 *
 * 尺寸策略来自 M0 实测（docs/CAPABILITY.md）：印刷文档在低 token 预算下
 * 准确率反而更高（630 tok 得 97%），所以长边压到 1600 足够；
 * 更大的位图只会让 prefill 超线性变慢。
 *
 * 同一趟里还要抽结构提示（字号/行坐标/内嵌图）：模型不输出这些，
 * 而导出时要靠它把标题层级和图片补回流式文档。见 docs/compose/spec/flow-structure.md。
 */
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { extractStructure, type DecodedBitmap } from '../../../packages/layout/src/extract.ts';
import type { PageStructure } from '../../../packages/layout/src/types.ts';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export interface PdfPageImage {
  pageNo: number;
  dataUrl: string;
  width: number;
  height: number;
  /** 该页的结构提示；扫描件为 hasTextLayer=false */
  structure: PageStructure;
}

export interface RenderPdfOptions {
  /** 长边像素上限，默认 1600 */
  maxEdge?: number;
  /** 质量，默认 0.9（JPEG） */
  quality?: number;
  /** 逐页回调，便于 UI 显示进度 */
  onPage?: (pageNo: number, total: number) => void;
  /** 最多渲染多少页（防御超大文档），默认 200 */
  maxPages?: number;
  /** 是否抽结构提示，默认 true */
  structure?: boolean;
}

/** pdfjs 的 ImageKind：2=RGB 24bpp，3=RGBA 32bpp */
const KIND_RGB = 2;
const KIND_RGBA = 3;

/** pdfjs 位图 → PNG dataURL，最长边压到 maxEdge。灰度 1bpp 等少见格式返回 null。 */
async function encodeBitmap(bitmap: DecodedBitmap, maxEdge: number): Promise<string | null> {
  const { width, height, kind, data } = bitmap;
  if (!width || !height) return null;

  // 渲染进程里 pdfjs 用 worker + 离屏画布解码，拿到的是 ImageBitmap：直接画，不碰通道
  const decoded = (bitmap as { bitmap?: CanvasImageSource & { width?: number; height?: number } }).bitmap;
  if (decoded) {
    const w = Number(decoded.width) || width;
    const h = Number(decoded.height) || height;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(decoded, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  }

  if (!data) return null;
  const px = width * height;

  const native = document.createElement('canvas');
  native.width = width;
  native.height = height;
  const nctx = native.getContext('2d');
  if (!nctx) return null;

  const imageData = nctx.createImageData(width, height);
  const dst = imageData.data;
  if (kind === KIND_RGBA || data.length >= px * 4) {
    dst.set(data.subarray(0, px * 4));
  } else if (kind === KIND_RGB || data.length >= px * 3) {
    for (let i = 0, j = 0; i < px; i++, j += 3) {
      dst[i * 4] = data[j];
      dst[i * 4 + 1] = data[j + 1];
      dst[i * 4 + 2] = data[j + 2];
      dst[i * 4 + 3] = 255;
    }
  } else {
    return null;
  }
  nctx.putImageData(imageData, 0, 0);

  const scale = Math.min(1, maxEdge / Math.max(width, height));
  if (scale >= 1) return native.toDataURL('image/png');

  const target = document.createElement('canvas');
  target.width = Math.max(1, Math.round(width * scale));
  target.height = Math.max(1, Math.round(height * scale));
  const tctx = target.getContext('2d');
  if (!tctx) return null;
  tctx.drawImage(native, 0, 0, target.width, target.height);
  return target.toDataURL('image/png');
}

export async function renderPdf(data: Uint8Array, opts: RenderPdfOptions = {}): Promise<PdfPageImage[]> {
  const { maxEdge = 1600, quality = 0.9, onPage, maxPages = 200, structure = true } = opts;
  const extractOpts = {
    imageXObjectCode: pdfjs.OPS.paintImageXObject,
    inlineImageCode: pdfjs.OPS.paintInlineImageXObject,
    encodeImage: encodeBitmap,
    maxEdge,
  };

  // isEvalSupported:false —— 渲染进程 CSP 禁止 eval，pdfjs 会退回解释器
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true }).promise;
  const total = Math.min(doc.numPages, maxPages);
  const out: PdfPageImage[] = [];

  for (let n = 1; n <= total; n++) {
    onPage?.(n, total);
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(3, maxEdge / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('无法创建 canvas 上下文');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;

    // 结构抽不出来不该让这一页失败：extractStructure 内部已兜底成空结构
    const pageStructure = structure
      ? await extractStructure(page, extractOpts)
      : { hasTextLayer: false, pageWidth: 0, pageHeight: 0, lines: [], images: [] };

    out.push({
      pageNo: n,
      dataUrl: canvas.toDataURL('image/jpeg', quality),
      width: canvas.width,
      height: canvas.height,
      structure: pageStructure,
    });
    page.cleanup();
  }

  await doc.destroy();
  return out;
}
