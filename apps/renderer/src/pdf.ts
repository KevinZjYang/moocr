/**
 * PDF 逐页转位图 + 抽文本层 + 抽内嵌图片。
 *
 * 为什么在渲染进程做：pdfjs 需要 canvas，主进程没有 DOM。
 * 代价是每页的 PNG/JPEG 要经 IPC 传给主进程识别（走 dataURL）。
 *
 * 尺寸策略来自 M0 实测（docs/CAPABILITY.md）：印刷文档在低 token 预算下
 * 准确率反而更高（630 tok 得 97%），所以长边压到 1600 足够；
 * 更大的位图只会让 prefill 超线性变慢。
 *
 * 同一趟里做三件事，operator list 与 canvas 都只碰一次：
 *   1. 文本层（见 docs/compose/spec/textlayer-first.md）：有文本层的页不必再让模型认字，
 *      只需要把表格与公式这两类文本层表达不了的区域裁成小图交给模型；
 *   2. 内嵌图片（见 docs/compose/spec/flow-structure.md）：模型不输出图片，
 *      导出时要靠它把图表补回流式文档；
 *   3. 整页位图：扫描件与回退路径用。
 */
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  detectRegions,
  extractPageText,
  stripMarginal,
  type PageText,
  type Rect,
  type RegionKind,
} from '../../../packages/textlayer/src/index.ts';
import { extractImages, withImages, type DecodedBitmap } from '../../../packages/layout/src/extract.ts';
import type { PageStructure } from '../../../packages/layout/src/types.ts';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** pdfjs 的路径指令编号：每个构建一致，但由调用方传入、不在包里写死 */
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

export interface PdfCrop {
  kind: RegionKind;
  /** PDF 用户空间坐标（已外扩） */
  rect: Rect;
  /** PNG data URI，供主进程做局部识别 */
  dataUrl: string;
}

export interface PdfPageImage {
  pageNo: number;
  dataUrl: string;
  width: number;
  height: number;
  /** 该页的结构提示（文本层 + 内嵌图）；扫描件 hasTextLayer=false */
  structure: PageStructure;
  /** 该页的文本层；与 structure 共用同一份行数据 */
  textLayer: PageText;
  /** 需要局部 OCR 的区域（表格 / 公式），已裁好图 */
  crops: PdfCrop[];
}

export interface RenderPdfOptions {
  /** 长边像素上限，默认 1600 */
  maxEdge?: number;
  /** 质量，默认 0.9（JPEG） */
  quality?: number;
  /** 逐页回调，便于 UI 显示进度 */
  onPage?: (pageNo: number, total: number) => void;
  /**
   * 每渲完一页就回调一次，让列表逐页入列 —— 整本渲完才显示的话，
   * 打开一本 200 页的文档要空等很久（见 docs/compose/spec/usability.md S2.8）。
   * 注意这不改变内存模型：所有页的位图仍会全部生成并留在 items 里。
   */
  onRenderedPage?: (page: PdfPageImage) => void;
  /** 最多渲染多少页（防御超大文档），默认 200 */
  maxPages?: number;
  /** 是否抽文本层与裁剪区域，默认 true */
  textLayer?: boolean;
  /** 是否抽内嵌图片，默认 true */
  structure?: boolean;
  /**
   * 文档总页数与实际上限的对照，拿到 document 后立刻回调一次。
   * 200 页是防御性上限，但截断不能是静默的：调用方要据此告诉用户
   * 「共 N 页，只载入了前 M 页」（capability-gaps G2）。
   */
  onDocumentInfo?: (info: PdfDocumentInfo) => void;
}

export interface PdfDocumentInfo {
  /** 文档真实总页数 */
  totalPages: number;
  /** 本次实际渲染的页数 */
  renderedPages: number;
  /** 是否因为 maxPages 截断 */
  truncated: boolean;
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
  const {
    maxEdge = 1600,
    quality = 0.9,
    onPage,
    onRenderedPage,
    maxPages = 200,
    textLayer = true,
    structure = true,
    onDocumentInfo,
  } = opts;
  const imageOpts = {
    imageXObjectCode: pdfjs.OPS.paintImageXObject,
    inlineImageCode: pdfjs.OPS.paintInlineImageXObject,
    encodeImage: encodeBitmap,
    maxEdge,
  };

  // isEvalSupported:false —— 渲染进程 CSP 禁止 eval，pdfjs 会退回解释器
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true }).promise;
  const total = Math.min(doc.numPages, maxPages);
  onDocumentInfo?.({ totalPages: doc.numPages, renderedPages: total, truncated: doc.numPages > total });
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

    // 渲染必须先于文本层抽取：浏览器构建里先 getOperatorList 再 render，
    // render 的 promise 会一直不 resolve（pdf.js 的 intent state 互相等待）。
    // 裁表格/公式区域本来就是在渲染之后从同一张 canvas 上裁，顺序不受影响。
    await page.render({ canvasContext: ctx, viewport }).promise;

    const pageText = textLayer
      ? await extractPageText(page, { ops: PATH_OPS }).catch(() => ({
          hasTextLayer: false,
          pageWidth: base.width,
          pageHeight: base.height,
          lines: [],
          rules: [],
        }))
      : { hasTextLayer: false, pageWidth: base.width, pageHeight: base.height, lines: [], rules: [] };

    // 页眉页脚在这里一次清掉，再做区域检测与结构构造：
    // 正文（fill）、标题推断（headings）、图注配对（figures）必须共享同一份干净的行，
    // 否则页脚会进大纲、页眉会顶掉图注（capability-gaps G4）。
    const cleanText = stripMarginal(pageText);

    const crops: PdfCrop[] = [];
    if (textLayer && cleanText.hasTextLayer) {
      for (const region of detectRegions(cleanText)) {
        const cropped = cropRegion(canvas, viewport, region.rect);
        if (cropped) crops.push({ kind: region.kind, rect: region.rect, dataUrl: cropped });
      }
    }

    // 内嵌图片抽不出来不该让这一页失败：extractImages 内部已兜底成空数组
    const images = structure ? await extractImages(page, cleanText, imageOpts) : [];

    const rendered: PdfPageImage = {
      pageNo: n,
      dataUrl: canvas.toDataURL('image/jpeg', quality),
      width: canvas.width,
      height: canvas.height,
      structure: withImages(cleanText, images),
      textLayer: cleanText,
      crops,
    };
    out.push(rendered);
    onRenderedPage?.(rendered);
    page.cleanup();
  }

  await doc.destroy();
  return out;
}

/**
 * 从已渲染的整页 canvas 上裁一块。
 *
 * 坐标要从 PDF 用户空间换到 canvas 像素：viewport.convertToViewportRectangle 给出
 * 的是视口坐标（已含 scale 与页面旋转），再夹到画布范围内。
 * 太小的裁片（< 8px）直接丢掉——那多半是误检的细线。
 */
function cropRegion(
  canvas: HTMLCanvasElement,
  viewport: { convertToViewportRectangle(r: number[]): number[] },
  rect: Rect
): string | null {
  const [vx0, vy0, vx1, vy1] = viewport.convertToViewportRectangle([rect.x, rect.y, rect.x + rect.width, rect.y + rect.height]);
  const x = Math.max(0, Math.floor(Math.min(vx0, vx1)));
  const y = Math.max(0, Math.floor(Math.min(vy0, vy1)));
  const w = Math.min(canvas.width - x, Math.ceil(Math.abs(vx1 - vx0)));
  const h = Math.min(canvas.height - y, Math.ceil(Math.abs(vy1 - vy0)));
  if (w < 8 || h < 8) return null;

  const tmp = document.createElement('canvas');
  tmp.width = w;
  tmp.height = h;
  const g = tmp.getContext('2d', { alpha: false });
  if (!g) return null;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, h);
  g.drawImage(canvas, x, y, w, h, 0, 0, w, h);
  return tmp.toDataURL('image/png');
}
