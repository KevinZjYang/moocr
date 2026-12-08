/**
 * 从 pdfjs 的一页里抽结构提示。
 *
 * 只依赖 pdfjs 的「形状」而不是它的模块，所以渲染进程和 node 探针
 * 可以各自用自己的 pdfjs 构建来调用同一份逻辑（渲染进程用普通构建，
 * node 用 legacy 构建），不用把 pdfjs 拖进本包的依赖里。
 */
import type { PageStructure, StructureImage, StructureLine } from './types.ts';

/** pdfjs 文本层 item 里我们用到的那几个字段 */
interface TextItemLike {
  str?: string;
  transform?: number[];
  width?: number;
}

/** pdfjs 解码出来的位图 */
export interface DecodedBitmap {
  width: number;
  height: number;
  /** pdfjs 的 ImageKind：1=灰度1bpp 2=RGB 3=RGBA */
  kind?: number;
  /** 原始像素（node / 关闭离屏画布时给这个） */
  data?: Uint8ClampedArray | Uint8Array;
  /**
   * 渲染进程里 pdfjs 走 worker + 离屏画布时，解码结果是 ImageBitmap 而不是原始像素，
   * 这时没有 data，只能交给调用方直接画到 canvas 上。
   */
  bitmap?: unknown;
}

/** pdfjs PDFPageProxy 里我们用到的方法（便于在 node 里用假对象测） */
export interface PdfPageLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: unknown[] }>;
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
  objs: { get(objId: string, callback: (image: unknown) => void): void };
}

export interface ExtractStructureOptions {
  /** pdfjs OPS.paintImageXObject 的数值；各构建一致但不写死 */
  imageXObjectCode: number;
  /** pdfjs OPS.paintInlineImageXObject 的数值 */
  inlineImageCode: number;
  /** 位图 → dataURL。渲染进程用 canvas 编码，测试与探针传桩。 */
  encodeImage: (bitmap: DecodedBitmap, maxEdge: number) => Promise<string | null>;
  /** 图片最长边上限，默认 1600（与拆页光栅化同口径） */
  maxEdge?: number;
  /** 面积小于整页这个比例的图直接丢掉，默认 2% */
  minAreaRatio?: number;
  /** 单页最多保留多少张图，默认 20 */
  maxImages?: number;
}

/** PDF 的 pt 换算成 px（96 dpi），用于把位图面积与页面面积放在同一个量纲上 */
const PT_TO_PX = 96 / 72;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function toLines(items: unknown[]): StructureLine[] {
  const out: StructureLine[] = [];
  for (const raw of items) {
    const it = raw as TextItemLike;
    if (typeof it.str !== 'string' || !it.transform || it.transform.length < 6) continue;
    const text = it.str.trim();
    if (!text) continue;
    const [a, b, c, d] = it.transform;
    out.push({
      text,
      size: round1(Math.hypot(c, d) || Math.hypot(a, b)),
      x: round1(it.transform[4]),
      y: round1(it.transform[5]),
      width: round1(it.width ?? 0),
    });
  }
  return out;
}

function decodeBitmap(raw: unknown): DecodedBitmap | null {
  const img = raw as DecodedBitmap | null;
  if (!img || typeof img !== 'object') return null;
  if (!Number.isFinite(img.width) || !Number.isFinite(img.height)) return null;
  if (img.width <= 0 || img.height <= 0) return null;
  return img;
}

async function toImages(
  page: PdfPageLike,
  ops: { fnArray: number[]; argsArray: unknown[][] },
  opts: ExtractStructureOptions,
  size: { width: number; height: number },
  hasTextLayer: boolean
): Promise<StructureImage[]> {
  const pageWidth = size.width;
  const pageHeight = size.height;
  const { imageXObjectCode, inlineImageCode, encodeImage } = opts;
  const maxEdge = opts.maxEdge ?? 1600;
  const minAreaRatio = opts.minAreaRatio ?? 0.02;
  const maxImages = opts.maxImages ?? 20;
  const pagePxArea = pageWidth * PT_TO_PX * pageHeight * PT_TO_PX || 1;

  const picked: { order: number; bitmap: DecodedBitmap; areaRatio: number }[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    if (fn !== imageXObjectCode && fn !== inlineImageCode) continue;

    const args = ops.argsArray[i] ?? [];
    let bitmap: DecodedBitmap | null;
    let key: string;

    if (fn === inlineImageCode) {
      // 内联图直接把位图塞在参数里，没有 objId
      bitmap = decodeBitmap(args[0]);
      key = `inline:${i}`;
    } else {
      const objId = typeof args[0] === 'string' ? args[0] : `obj:${i}`;
      key = objId;
      const resolved = await new Promise<unknown>((resolve) => {
        try {
          page.objs.get(objId, resolve);
        } catch {
          resolve(null);
        }
      });
      bitmap = decodeBitmap(resolved);
    }

    // 同一个 XObject 可能在一页里被画多次（页眉 logo），只取第一次
    if (!bitmap || seen.has(key)) continue;
    seen.add(key);

    const areaRatio = (bitmap.width * bitmap.height) / pagePxArea;
    if (areaRatio < minAreaRatio) continue;
    // 没有文本层时，页面内容基本是"一张大图 + 边缘留白"：这张图就是扫描稿本身，
    // 不是插图。它的文字已经通过 OCR 进了正文，再贴一次只会重复一页纸。
    if (!hasTextLayer && areaRatio > 0.4) continue;
    picked.push({ order: i, bitmap, areaRatio });
  }

  // 超大页可能塞几十张图；留最大的那些，顺序仍按出现先后
  const kept =
    picked.length > maxImages
      ? [...picked].sort((a, b) => b.areaRatio - a.areaRatio).slice(0, maxImages)
      : picked;
  kept.sort((a, b) => a.order - b.order);

  const out: StructureImage[] = [];
  for (const p of kept) {
    const dataUrl = await encodeImage(p.bitmap, maxEdge);
    if (!dataUrl) continue;
    out.push({
      index: out.length,
      dataUrl,
      width: p.bitmap.width,
      height: p.bitmap.height,
      areaRatio: Math.round(p.areaRatio * 1000) / 1000,
    });
  }
  return out;
}

export async function extractStructure(
  page: PdfPageLike,
  opts: ExtractStructureOptions
): Promise<PageStructure> {
  const viewport = page.getViewport({ scale: 1 });
  const pageWidth = viewport.width;
  const pageHeight = viewport.height;

  let lines: StructureLine[] = [];
  try {
    const tc = await page.getTextContent();
    lines = toLines(tc.items ?? []);
  } catch {
    // 坏 PDF 的文本层可能抛异常；结构提示是增强项，不能因此让整页失败
    lines = [];
  }

  let images: StructureImage[] = [];
  try {
    const ops = await page.getOperatorList();
    images = await toImages(
      page,
      ops,
      opts,
      { width: pageWidth, height: pageHeight },
      lines.length > 0
    );
  } catch {
    images = [];
  }

  return {
    hasTextLayer: lines.length > 0,
    pageWidth: round1(pageWidth),
    pageHeight: round1(pageHeight),
    lines,
    images,
  };
}
