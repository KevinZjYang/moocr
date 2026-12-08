/**
 * 把 PDF 里的内嵌图片插回识别出来的 markdown。
 *
 * 模型完全不输出图片（document prompt 只要正文），所以图上哪儿去只能靠原页的图注：
 * 文字层里 `Figure 1:` / `图 1` 这样的行就是锚点，图片按出现顺序与图注配对，
 * 插在图注段落之前。
 *
 * 抽不到图（扫描件没有内嵌图）时留一行可见占位，读者至少知道原位有图。
 */
import type { PageStructure } from './types.ts';
import { normalizeText, splitParagraphs, joinParagraphs } from './paragraphs.ts';

/** 图注行：Figure / Fig / 图 + 编号 */
export const FIGURE_CAPTION = /^(图|圖|figure|fig(?:ure)?\.?)\s*([0-9]+|[一二三四五六七八九十百]+)\s*[.、:：\-–—]?/i;

export interface FigureCaption {
  text: string;
  /** 文字层里的纵坐标，越大越靠上 */
  y: number;
}

/** 按阅读顺序（自上而下）取出该页的图注行 */
export function figureCaptions(structure: PageStructure): FigureCaption[] {
  if (!structure.hasTextLayer) return [];
  return structure.lines
    .filter((l) => FIGURE_CAPTION.test(l.text.trim()))
    .map((l) => ({ text: l.text.trim(), y: l.y }))
    .sort((a, b) => b.y - a.y);
}

/**
 * 图注文本来源：
 * - 有文字层时用 PDF 里的图注行（顺序最可靠）；
 * - 扫描件没有文字层，只能在识别文本里认「图 1 / Figure 1」开头的段落。
 */
function captionTextsFor(structure: PageStructure, paragraphs: string[]): string[] {
  const fromLayer = figureCaptions(structure).map((c) => c.text);
  if (fromLayer.length > 0) return fromLayer;
  return paragraphs
    .map((p) => p.split('\n')[0].replace(/^#{1,6}\s+/, '').trim())
    .filter((first) => FIGURE_CAPTION.test(first) && first.length <= 120);
}

function imageMarkdown(caption: string | null, dataUrl: string): string {
  const alt = (caption ?? '图').replace(/[[\]]/g, '');
  return `![${alt}](${dataUrl})`;
}

function placeholderMarkdown(caption: string, pageNo?: number): string {
  const where = pageNo ? `p${pageNo} ` : '';
  return `[图 · ${where}原页有图，本页没有可抽取的内嵌图片]`;
}

export interface PlaceFiguresOptions {
  /** 页码（从 1 开始），只用于占位文案 */
  pageNo?: number;
  /**
   * 抽不到图时是否留占位。只有「这一页确实来自 PDF」时才该留 ——
   * 单张图片输入没有原页，说「原页有图」是错的。
   */
  allowPlaceholders?: boolean;
}

/**
 * 返回插好图片的 markdown。
 *
 * 配对规则：图注数 == 图片数时按顺序一一配对；数量不等时能配的配上，
 * 多出来的图片追加到页末，多出来的图注在原位留占位。
 */
export function placeFigures(
  markdown: string,
  structure: PageStructure,
  opts: PlaceFiguresOptions = {}
): { markdown: string; placed: number; placeholders: number } {
  const images = structure.images;
  const allowPlaceholders = opts.allowPlaceholders !== false;

  if (images.length === 0 && !structure.hasTextLayer && !/[图圖]|figure|fig\./i.test(markdown)) {
    // 扫描件且文本里连图注都没有：没什么可补的
    return { markdown, placed: 0, placeholders: 0 };
  }

  const paragraphs = splitParagraphs(markdown);
  const captionTexts = captionTextsFor(structure, paragraphs);
  if (captionTexts.length === 0 && images.length === 0) {
    return { markdown, placed: 0, placeholders: 0 };
  }

  const trailingNewline = markdown.endsWith('\n');
  /** 段落索引 → 插在它前面的块 */
  const before = new Map<number, string[]>();
  const append: string[] = [];

  const findCaptionParagraph = (caption: string): number => {
    const key = normalizeText(caption);
    if (!key) return -1;
    return paragraphs.findIndex((p) => normalizeText(p).startsWith(key));
  };

  const pairs = Math.min(captionTexts.length, images.length);
  let placed = 0;
  let placeholders = 0;

  for (let i = 0; i < pairs; i++) {
    const caption = captionTexts[i];
    const block = imageMarkdown(caption, images[i].dataUrl);
    const at = findCaptionParagraph(caption);
    if (at >= 0) {
      before.set(at, [...(before.get(at) ?? []), block]);
    } else {
      append.push(block);
    }
    placed++;
  }

  // 图注多出来的：原页有图注但没抽出图（扫描件），原位留占位
  for (let i = pairs; i < captionTexts.length; i++) {
    if (!allowPlaceholders) break;
    const block = placeholderMarkdown(captionTexts[i], opts.pageNo);
    const at = findCaptionParagraph(captionTexts[i]);
    if (at >= 0) {
      before.set(at, [...(before.get(at) ?? []), block]);
    } else {
      append.push(block);
    }
    placeholders++;
  }

  // 图片多出来的：没有图注可锚定，追加到页末。
  // 面积过半又没有图注的图多半是整页扫描稿/装订边，插进正文只会添乱。
  for (let i = pairs; i < images.length; i++) {
    if (images[i].areaRatio > 0.5) continue;
    append.push(imageMarkdown(null, images[i].dataUrl));
  }

  if (before.size === 0 && append.length === 0) {
    return { markdown, placed: 0, placeholders: 0 };
  }

  const rebuilt: string[] = [];
  for (let i = 0; i < paragraphs.length; i++) {
    const extra = before.get(i);
    if (extra) rebuilt.push(...extra);
    rebuilt.push(paragraphs[i]);
  }
  rebuilt.push(...append);

  return { markdown: joinParagraphs(rebuilt, trailingNewline), placed, placeholders };
}
