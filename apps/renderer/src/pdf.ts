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
  /**
   * 是否把这一页的位图留在结果里（G24）。
   *
   * 默认全留 —— 那是原来的行为。桌面端只给「首屏附近的页」留位图，
   * 其余页打开时只抽文本层/结构，滚动到跟前再去 openPdf().renderPage 要位图，
   * 这样 200 页 PDF 的常驻内存不再随页数线性增长。
   */
  keepBitmap?: (pageNo: number) => boolean;
  /** 取消点：返回 true 就停止渲染，已渲好的页照常回传（G24） */
  shouldCancel?: () => boolean;
  /**
   * 加密 PDF 的密码（G19）。opened 时被调用；输错会带 `wrong=true` 再问一次。
   * 返回 null 表示用户放弃 —— 打开流程以 canceled 结束，而不是报「渲染失败」。
   */
  getPassword?: (attempt: number, wrong: boolean) => Promise<string | null>;
}

export interface PdfPageImage {
  pageNo: number;
  /** 整页 JPEG dataURI；keepBitmap 返回 false 的页这里是空串，需要时再按需渲染 */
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
  const doc = await openPdf(data, opts);
  const out: PdfPageImage[] = [];
  try {
    for (let n = 1; n <= doc.renderedPages; n++) {
      opts.onPage?.(n, doc.renderedPages);
      const page = await doc.renderPage(n);
      if (!page) break;
      out.push(page);
      opts.onRenderedPage?.(page);
    }
  } finally {
    await doc.close();
  }
  return out;
}

/** 一份已打开的 PDF：按需渲染单页，位图由调用方决定留不留 */
export interface OpenedPdf {
  /** 文档真实页数 */
  totalPages: number;
  /** 本次允许渲染的页数（受 maxPages 限制） */
  renderedPages: number;
  /** 是否因 maxPages 截断 */
  truncated: boolean;
  /**
   * 渲染第 n 页（1 起）。
   * 返回 null 表示用户在密码框里放弃，或这一页渲染失败（页面损坏不该拖垮整本）。
   */
  renderPage(n: number): Promise<PdfPageImage | null>;
  close(): Promise<void>;
}

/**
 * 打开 PDF（G19 密码 / G24 按需渲染）。
 *
 * 为什么要把「打开」与「渲染」拆开：整本一次性渲染会把所有位图留在内存里，
 * 200 页 A4 约 300–600 MB，1000 页直接上 GB；而用户实际一次只看一两页。
 * 拆开之后，打开阶段只渲染到「够填满首屏」，其余页滚到跟前再渲。
 *
 * 加密文档走 pdfjs 的 onPassword：输错会带着 wrong=true 再问一次，
 * 用户取消就整本结束 —— 不再是一句「PDF 渲染失败」（G19）。
 */
export async function openPdf(data: Uint8Array, opts: RenderPdfOptions = {}): Promise<OpenedPdf> {
  const {
    maxEdge = 1600,
    quality = 0.9,
    maxPages = 200,
    textLayer = true,
    structure = true,
    onDocumentInfo,
    keepBitmap,
    shouldCancel,
    getPassword,
  } = opts;

  const imageOpts = {
    imageXObjectCode: pdfjs.OPS.paintImageXObject,
    inlineImageCode: pdfjs.OPS.paintInlineImageXObject,
    encodeImage: encodeBitmap,
    maxEdge,
    // 图片位置：图注配对要用（G6）。不传就只能按数量序配。
    transformCode: pdfjs.OPS.transform,
    saveCode: pdfjs.OPS.save,
    restoreCode: pdfjs.OPS.restore,
  };

  // isEvalSupported:false —— 渲染进程 CSP 禁止 eval，pdfjs 会退回解释器
  //
  // cMap / standard_fonts 必须显式给：中文 PDF 常用 CID 字体，缺 cmap 时 pdf.js
  // 拿不到字形映射，`render()` 会卡在字体加载上不 resolve —— 表现是「既不报错，
  // 也不出图」，按需渲染的页会一直停在占位符。这两个目录由 scripts/build-renderer.mjs
  // 从 pdfjs-dist 拷到 dist/renderer/ 下，路径按 index.html 的位置算。
  //
  // useWorkerFetch: false 是必须的：默认让 worker 去取这些资源，而打包版页面跑在
  // file:// 下，worker 里取 file:// 会一直挂着（既不 reject 也不 resolve）。
  // 主线程取同一个地址是通的（实测 fetch 与 XHR 都 200），所以交给主线程。
  const assetBase = new URL('./', document.baseURI).href;
  const task = pdfjs.getDocument({
    data,
    isEvalSupported: false,
    useSystemFonts: true,
    useWorkerFetch: false,
    cMapUrl: `${assetBase}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assetBase}standard_fonts/`,
  });
  let passwordAsked = 0;
  task.onPassword = (updatePassword: (pw: string) => void, reason: number) => {
    void (async () => {
      passwordAsked++;
      const wrong = reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD;
      const pw = getPassword ? await getPassword(passwordAsked, wrong) : null;
      if (pw === null) {
        void task.destroy();
        return;
      }
      updatePassword(pw);
    })();
  };

  const doc = await task.promise;
  const total = Math.min(doc.numPages, maxPages);
  onDocumentInfo?.({ totalPages: doc.numPages, renderedPages: total, truncated: doc.numPages > total });

  const renderOne = async (n: number): Promise<PdfPageImage | null> => {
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

    const wantBitmap = keepBitmap ? keepBitmap(n) : true;
    const rendered: PdfPageImage = {
      pageNo: n,
      dataUrl: wantBitmap ? canvas.toDataURL('image/jpeg', quality) : '',
      width: canvas.width,
      height: canvas.height,
      structure: withImages(cleanText, images),
      textLayer: cleanText,
      crops,
    };

    // 显式释放画布：不释放的话，即便 dataUrl 没留，浏览器也要等 GC 才回收
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
    return rendered;
  };

  return {
    totalPages: doc.numPages,
    renderedPages: total,
    truncated: doc.numPages > total,
    async renderPage(n: number) {
      if (n < 1 || n > total) return null;
      if (shouldCancel?.()) return null;
      try {
        return await renderOne(n);
      } catch {
        return null;
      }
    },
    async close() {
      await doc.destroy();
    },
  };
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
