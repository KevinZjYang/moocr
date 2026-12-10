/**
 * 从一页 PDF 里把内嵌图片抽出来，补进结构提示。
 *
 * 文本层（字符/坐标/字号/框线）由 packages/textlayer 抽好传进来，这里只负责图片：
 * 同一个 operator list 只走一次，避免两个包各解析一遍 PDF。
 *
 * pdfjs 以「形状」注入，所以本包不 import pdfjs，node 里可以直接单测。
 */
import type { PageText } from '../../textlayer/src/types.ts';
import type { PageStructure, StructureImage } from './types.ts';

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
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
  objs: { get(objId: string, callback: (image: unknown) => void): void };
}

export interface ExtractImagesOptions {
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
  /**
   * 不传就拿不到图片在页面上的位置，图注配对只能退回「数量序」（G6）。
   * 三个都是 pdfjs 的 OPS 编号，由调用方注入。
   */
  transformCode?: number;
  saveCode?: number;
  restoreCode?: number;
}

/** PDF 的 pt 换算成 px（96 dpi），用于把位图面积与页面面积放在同一个量纲上 */
const PT_TO_PX = 96 / 72;

/** PDF 变换矩阵 [a b c d e f]，与 pdfjs 的 OPS.transform 参数同序 */
type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** m1 ∘ m2：先应用 m1，再应用 m2（与 PDF 的 cm 语义一致） */
function multiply(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

function asMatrix(args: unknown[]): Matrix {
  const [a, b, c, d, e, f] = args as number[];
  return [a, b, c, d, e, f].every((n) => Number.isFinite(n)) ? [a, b, c, d, e, f] : IDENTITY;
}

/**
 * 图片画的是单位正方形经当前变换矩阵映射后的区域。
 * 只取外接矩形：图片一般不带旋转，外接框已经够图注配对用。
 */
function imageRect(m: Matrix): { x: number; y: number; width: number; height: number } {
  const pt = (x: number, y: number) => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] });
  const corners = [pt(0, 0), pt(1, 0), pt(0, 1), pt(1, 1)];
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function decodeBitmap(raw: unknown): DecodedBitmap | null {
  const img = raw as DecodedBitmap | null;
  if (!img || typeof img !== 'object') return null;
  if (!Number.isFinite(img.width) || !Number.isFinite(img.height)) return null;
  if (img.width <= 0 || img.height <= 0) return null;
  return img;
}

export async function extractImages(
  page: PdfPageLike,
  pageText: PageText,
  opts: ExtractImagesOptions
): Promise<StructureImage[]> {
  const { imageXObjectCode, inlineImageCode, encodeImage } = opts;
  const maxEdge = opts.maxEdge ?? 1600;
  const minAreaRatio = opts.minAreaRatio ?? 0.02;
  const maxImages = opts.maxImages ?? 20;
  const pageWidth = pageText.pageWidth;
  const pageHeight = pageText.pageHeight;
  const pagePxArea = pageWidth * PT_TO_PX * pageHeight * PT_TO_PX || 1;

  let ops: { fnArray: number[]; argsArray: unknown[][] };
  try {
    ops = await page.getOperatorList();
  } catch {
    return [];
  }

  const picked: { order: number; bitmap: DecodedBitmap; areaRatio: number; rect?: ReturnType<typeof imageRect> }[] = [];
  const seen = new Set<string>();
  const { transformCode, saveCode, restoreCode } = opts;
  let ctm: Matrix = IDENTITY;
  const stack: Matrix[] = [];

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];

    // 变换矩阵要先跟：图片的落点只体现在 cm 操作符里，位图本身没有坐标
    if (transformCode !== undefined && fn === transformCode) {
      ctm = multiply(ctm, asMatrix(ops.argsArray[i] ?? []));
      continue;
    }
    if (saveCode !== undefined && fn === saveCode) {
      stack.push(ctm);
      continue;
    }
    if (restoreCode !== undefined && fn === restoreCode) {
      ctm = stack.pop() ?? IDENTITY;
      continue;
    }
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
    if (!pageText.hasTextLayer && areaRatio > 0.4) continue;
    const rect = transformCode === undefined ? undefined : imageRect(ctm);
    picked.push({ order: i, bitmap, areaRatio, ...(rect ? { rect } : {}) });
  }

  // 超大页可能塞几十张图；留最大的那些，顺序仍按出现先后
  const kept =
    picked.length > maxImages ? [...picked].sort((a, b) => b.areaRatio - a.areaRatio).slice(0, maxImages) : picked;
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
      ...(p.rect ? { rect: p.rect } : {}),
    });
  }
  return out;
}

/** 把文本层与图片合成一页的结构提示 */
export function withImages(pageText: PageText, images: StructureImage[]): PageStructure {
  return { ...pageText, images };
}
