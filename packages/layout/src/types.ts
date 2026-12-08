/**
 * 结构提示的数据形状。
 *
 * 这里只有 PDF 能提供的信息（文字层的字号与坐标、内嵌图片），
 * 不包含任何识别结果 —— 它唯一的用途是导出时给流式文档补结构。
 *
 * 刻意不 import pdfjs：本包必须能在 node 里直接单测，
 * pdfjs 只在渲染进程里被调用。
 */

export interface StructureLine {
  text: string;
  /** 字号（pt），取 transform 的纵向缩放 */
  size: number;
  /** PDF 用户空间坐标，原点在左下角 */
  x: number;
  y: number;
  width: number;
}

export interface StructureImage {
  /** 页面内的出现顺序，从 0 开始 */
  index: number;
  /** PNG data URI，最长边已压到 maxEdge */
  dataUrl: string;
  width: number;
  height: number;
  /** 占整页面积的比例，用来滤掉图标与分隔线 */
  areaRatio: number;
}

export interface PageStructure {
  /** false = 扫描件或纯图片页，没有任何结构提示 */
  hasTextLayer: boolean;
  pageWidth: number;
  pageHeight: number;
  lines: StructureLine[];
  images: StructureImage[];
}

/** 空结构：图片文件与扫描件都用它，调用方不必区分「没有」和「空」。 */
export function emptyStructure(): PageStructure {
  return { hasTextLayer: false, pageWidth: 0, pageHeight: 0, lines: [], images: [] };
}
