/**
 * PDF 逐页转位图 + 抽文本层。
 *
 * 为什么在渲染进程做：pdfjs 需要 canvas，主进程没有 DOM。
 * 代价是每页的 PNG/JPEG 要经 IPC 传给主进程识别（走 dataURL）。
 *
 * 尺寸策略来自 M0 实测（docs/CAPABILITY.md）：印刷文档在低 token 预算下
 * 准确率反而更高（630 tok 得 97%），所以长边压到 1600 足够；
 * 更大的位图只会让 prefill 超线性变慢。
 *
 * 同一趟里顺手把文本层抽出来（见 docs/compose/spec/textlayer-first.md）：
 * 有文本层的页不必再让模型认字，只需要把表格与公式这两类文本层表达不了的区域
 * 裁成小图交给模型。裁剪必须在这里做——只有这里有 canvas 与 PDF 的坐标变换。
 */
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { detectRegions, extractPageText, type PageText, type Rect, type RegionKind } from '../../../packages/textlayer/src/index.ts';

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
  /** 该页的文本层；扫描件 hasTextLayer=false */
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
  /** 最多渲染多少页（防御超大文档），默认 200 */
  maxPages?: number;
  /** 是否抽文本层与裁剪区域，默认 true */
  textLayer?: boolean;
}

export async function renderPdf(data: Uint8Array, opts: RenderPdfOptions = {}): Promise<PdfPageImage[]> {
  const { maxEdge = 1600, quality = 0.9, onPage, maxPages = 200, textLayer = true } = opts;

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

    // 抽文本层要在渲染之前：先用它算出区域，渲染完才能从同一张 canvas 上裁
    const pageText = textLayer
      ? await extractPageText(page, { ops: PATH_OPS }).catch(() => ({
          hasTextLayer: false,
          pageWidth: base.width,
          pageHeight: base.height,
          lines: [],
          rules: [],
        }))
      : { hasTextLayer: false, pageWidth: base.width, pageHeight: base.height, lines: [], rules: [] };

    await page.render({ canvasContext: ctx, viewport }).promise;

    const crops: PdfCrop[] = [];
    if (textLayer && pageText.hasTextLayer) {
      for (const region of detectRegions(pageText)) {
        const cropped = cropRegion(canvas, viewport, region.rect);
        if (cropped) crops.push({ kind: region.kind, rect: region.rect, dataUrl: cropped });
      }
    }

    out.push({
      pageNo: n,
      dataUrl: canvas.toDataURL('image/jpeg', quality),
      width: canvas.width,
      height: canvas.height,
      textLayer: pageText,
      crops,
    });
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
