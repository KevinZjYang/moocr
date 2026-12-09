/**
 * 结构提示的数据形状。
 *
 * 行数据直接复用 packages/textlayer 的 PageText（同一趟解析出来的字符、坐标、字号、
 * 矢量框线），这里只多挂一项「页内嵌图片」。两份包各解析一遍 PDF 文本层是浪费：
 * 打开 PDF 时 operator list 只该走一次。
 */
import type { PageText } from '../../textlayer/src/types.ts';

export type { TextLine } from '../../textlayer/src/types.ts';

export interface StructureImage {
  /** 页面内的出现顺序，从 0 开始 */
  index: number;
  /** PNG data URI，最长边已压到 maxEdge */
  dataUrl: string;
  width: number;
  height: number;
  /** 占整页面积的比例，用来滤掉图标与分隔线 */
  areaRatio: number;
  /**
   * 图片在页面上的位置（PDF 用户空间，原点左下，y 向上）。
   *
   * 图注配对不能靠「数量序」：一页两图一注时，数量法会把注配给第一张，
   * 第二张变占位；图在上、注在下的页面还会整体错位。有了位置才能按
   * 「最近且横向重叠」配对（capability-gaps G6）。
   * 拿不到变换矩阵时缺省，配对退回数量序。
   */
  rect?: { x: number; y: number; width: number; height: number };
}

/** 一页的结构提示：文本层 + 页内嵌图片 */
export interface PageStructure extends PageText {
  images: StructureImage[];
}

/** 空结构：图片文件与扫描件都用它，调用方不必区分「没有」和「空」。 */
export function emptyStructure(): PageStructure {
  return { hasTextLayer: false, pageWidth: 0, pageHeight: 0, lines: [], rules: [], images: [] };
}
