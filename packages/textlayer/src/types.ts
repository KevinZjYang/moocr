/**
 * 文本层的数据形状。
 *
 * 这里只有 PDF 文字层能给出的信息：精确字符、行坐标、字号、字体名，
 * 以及矢量框线（表格边界的唯一可靠来源）。
 *
 * 刻意不 import pdfjs：本包要能在 node 里直接单测，pdfjs 由调用方以「形状」注入。
 */

/** 一行文本（已按 baseline 聚合、行内按 x 排序） */
export interface TextLine {
  text: string;
  /** 字号（pt），取 transform 的纵向缩放 */
  size: number;
  /** PDF 用户空间坐标，原点在左下角；y 是 baseline */
  x: number;
  y: number;
  width: number;
  /** pdfjs 的 fontName，用于公式字体判定；缺失时不参与判定 */
  fontKey?: string;
}

/** 一条轴对齐线段，来自 PDF 的矢量路径（表格框线） */
export interface Rule {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PageText {
  /** false = 扫描件或纯图片页，没有任何文字层 */
  hasTextLayer: boolean;
  pageWidth: number;
  pageHeight: number;
  lines: TextLine[];
  rules: Rule[];
}

/** 矩形，PDF 用户空间，原点左下 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type RegionKind = 'table' | 'formula';

/** 需要局部 OCR 的一块区域 */
export interface Region {
  kind: RegionKind;
  rect: Rect;
  /** 该区域覆盖的 lines 下标（升序），用于替换正文 */
  lineIndexes: number[];
  /** 表格的网格尺寸，仅用于日志与探针输出 */
  rows?: number;
  cols?: number;
}

export function emptyPageText(): PageText {
  return { hasTextLayer: false, pageWidth: 0, pageHeight: 0, lines: [], rules: [] };
}

export function rectOfRegion(r: Rect, pad = 0, page?: { pageWidth: number; pageHeight: number }): Rect {
  let { x, y, width, height } = r;
  x -= pad;
  y -= pad;
  width += pad * 2;
  height += pad * 2;
  if (page) {
    const right = x + width;
    const top = y + height;
    x = Math.max(0, x);
    y = Math.max(0, y);
    width = Math.min(right, page.pageWidth) - x;
    height = Math.min(top, page.pageHeight) - y;
  }
  return { x, y, width, height };
}

export function iou(a: Rect, b: Rect): number {
  const ax2 = a.x + a.width;
  const ay2 = a.y + a.height;
  const bx2 = b.x + b.width;
  const by2 = b.y + b.height;
  const w = Math.max(0, Math.min(ax2, bx2) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(ay2, by2) - Math.max(a.y, b.y));
  const inter = w * h;
  if (inter <= 0) return 0;
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}
