/**
 * 把 PDF 里的内嵌图片插回识别出来的 markdown。
 *
 * 模型完全不输出图片（document prompt 只要正文），所以图上哪儿去只能靠原页的图注：
 * 文字层里 `Figure 1:` / `图 1` 这样的行就是锚点。
 *
 * 配对从「数量序」改成「几何关系」（capability-gaps G6）：
 * 原来的 `pairs = min(注数, 图数)` 按顺序一一配对，一页两图一注时注定错一个，
 * 图在上、注在下的页面还会整体错位。现在有图片位置就按「横向重叠 + 竖直最近」配，
 * 没有位置（抽不到变换矩阵）才退回数量序。
 *
 * 抽不到图（扫描件没有内嵌图）时留一行可见占位，读者至少知道原位有图。
 */
import type { PageStructure, StructureImage } from './types.ts';
import { normalizeText, splitParagraphs, joinParagraphs } from './paragraphs.ts';

/**
 * 图注 / 表注的编号：`1`、`1-1`、`1.2`、`A.1`、`一`。
 * 编号是必需的 —— 只认「图」这个字会把正文里「图所示」这类句子也算成图注。
 */
const CAPTION_NUM = '(?:[A-Za-z][.\\-]?)?[\\d一二三四五六七八九十]+(?:\\s*[-–—.．/／]\\s*\\d+)*';
/** 图注：图 / 圖 / Figure / Fig */
const FIGURE_HEAD = '(?:附\\s*)?(?:图|圖|figure|fig\\.?)';
const TABLE_HEAD = '(?:附\\s*)?(?:表|table)';

/**
 * 图注与表注的统一判据（`表` 也算 —— 原来只认图，表格的注完全不参与配对，
 * 而 assemble.ts 的续接判据认表，两处口径不一致）。
 */
export const CAPTION_LIKE = new RegExp(`^(?:${FIGURE_HEAD}|${TABLE_HEAD})\\s*${CAPTION_NUM}`, 'i');
/** 兼容旧名：标题推断用它把图注排除出标题候选；本仓库只此一处含义 */
export const FIGURE_CAPTION = CAPTION_LIKE;

const FIGURE_ONLY = new RegExp(`^${FIGURE_HEAD}\\s*${CAPTION_NUM}`, 'i');
const TABLE_ONLY = new RegExp(`^${TABLE_HEAD}\\s*${CAPTION_NUM}`, 'i');

export type CaptionKind = 'figure' | 'table';

export interface FigureCaption {
  text: string;
  /** 文字层里的纵坐标，越大越靠上 */
  y: number;
  x: number;
  width: number;
  kind: CaptionKind;
}

export function captionKind(text: string): CaptionKind {
  return TABLE_ONLY.test(text.trim()) ? 'table' : 'figure';
}

/** 按阅读顺序（自上而下）取出该页的图注 / 表注行 */
export function figureCaptions(structure: PageStructure): FigureCaption[] {
  if (!structure.hasTextLayer) return [];
  return structure.lines
    .filter((l) => FIGURE_ONLY.test(l.text.trim()) || TABLE_ONLY.test(l.text.trim()))
    .map((l) => ({ text: l.text.trim(), y: l.y, x: l.x, width: l.width, kind: captionKind(l.text) }))
    .sort((a, b) => b.y - a.y);
}

/**
 * 图注文本来源：
 * - 有文字层时用 PDF 里的图注行（顺序最可靠）；
 * - 扫描件没有文字层，只能在识别文本里认「图 1 / Figure 1」开头的段落。
 */
function captionTextsFor(structure: PageStructure, paragraphs: string[]): FigureCaption[] {
  const fromLayer = figureCaptions(structure);
  if (fromLayer.length > 0) return fromLayer;
  return paragraphs
    .map((p) => p.split('\n')[0].replace(/^#{1,6}\s+/, '').trim())
    .filter((first) => CAPTION_LIKE.test(first) && first.length <= 120)
    .map((text) => ({ text, y: 0, x: 0, width: 0, kind: captionKind(text) }));
}

function imageMarkdown(caption: string | null, dataUrl: string): string {
  const alt = (caption ?? '图').replace(/[[\]]/g, '');
  return `![${alt}](${dataUrl})`;
}

function placeholderMarkdown(caption: string, pageNo?: number): string {
  const where = pageNo ? `p${pageNo} ` : '';
  return `[图 · ${where}原页有图，本页没有可抽取的内嵌图片]`;
}

export interface ImageCaptionPair {
  image: StructureImage;
  caption: FigureCaption;
  /** 图片是否在注之上（PDF 坐标 y 向上） */
  imageAbove: boolean;
  /** 供测试断言的竖直间距 */
  gap: number;
}

/**
 * 按几何关系配对。
 *
 * 判定：横向重叠 ≥ 两框较窄者的 50%，竖直间距 ≤ max(页高 12%, 3 倍字号)，
 * 然后按间距从近到远贪心占用。图注优先于表注：一页里既有图表又有表注时，
 * 表注抢走插图是最常见的错配来源。
 */
export function pairCaptions(structure: PageStructure, captions: FigureCaption[]): ImageCaptionPair[] {
  const pageH = structure.pageHeight || 0;
  const limit = pageH > 0 ? pageH * 0.12 : 90;
  const images = structure.images;

  const cands: { i: number; c: number; gap: number; above: boolean }[] = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img.rect) continue;
    for (let c = 0; c < captions.length; c++) {
      const cap = captions[c];
      if (cap.width <= 0) continue;
      const overlap = Math.min(img.rect.x + img.rect.width, cap.x + cap.width) - Math.max(img.rect.x, cap.x);
      if (overlap <= 0) continue;
      if (overlap < Math.min(img.rect.width, cap.width) * 0.5) continue;

      // 注在图下（cap.y 更小）或注在图上的两种排法都要认
      const below = img.rect.y - cap.y;
      const above = cap.y - (img.rect.y + img.rect.height);
      const gap = below >= 0 ? below : above;
      if (gap < 0 || gap > Math.max(limit, 3 * 10)) continue;
      cands.push({ i, c, gap, above: below < 0 });
    }
  }

  const rank = (c: { c: number }) => (captions[c.c].kind === 'figure' ? 0 : 1);
  cands.sort((a, b) => rank(a) - rank(b) || a.gap - b.gap);

  const usedImage = new Set<number>();
  const usedCaption = new Set<number>();
  const out: ImageCaptionPair[] = [];
  for (const cand of cands) {
    if (usedImage.has(cand.i) || usedCaption.has(cand.c)) continue;
    usedImage.add(cand.i);
    usedCaption.add(cand.c);
    out.push({ image: images[cand.i], caption: captions[cand.c], imageAbove: !cand.above, gap: cand.gap });
  }
  return out;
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
 * 配对规则：有位置按几何关系配（见 pairCaptions），剩下的按数量序补齐；
 * 多出来的图片追加到页末，多出来的图注在原位留占位。
 * 插入位置跟着几何走：图在注之上 → 插在注的段落前；注在图之上 → 插在段落之后。
 */
export function placeFigures(
  markdown: string,
  structure: PageStructure,
  opts: PlaceFiguresOptions = {}
): { markdown: string; placed: number; placeholders: number } {
  const images = structure.images;
  const allowPlaceholders = opts.allowPlaceholders !== false;

  if (images.length === 0 && !structure.hasTextLayer && !/[图圖表]|figure|fig\.|table/i.test(markdown)) {
    // 扫描件且文本里连图注都没有：没什么可补的
    return { markdown, placed: 0, placeholders: 0 };
  }

  const paragraphs = splitParagraphs(markdown);
  const captions = captionTextsFor(structure, paragraphs);
  if (captions.length === 0 && images.length === 0) {
    return { markdown, placed: 0, placeholders: 0 };
  }

  const trailingNewline = markdown.endsWith('\n');
  /** 段落索引 → 插在它前面的块 */
  const before = new Map<number, string[]>();
  /** 段落索引 → 插在它后面的块（注在图之上时用） */
  const after = new Map<number, string[]>();
  const append: string[] = [];

  const findCaptionParagraph = (caption: string): number => {
    const key = normalizeText(caption);
    if (!key) return -1;
    return paragraphs.findIndex((p) => normalizeText(p).startsWith(key));
  };

  const pairs = pairCaptions(structure, captions);
  const usedImages = new Set(pairs.map((p) => p.image.index));
  const usedCaptions = new Set(pairs.map((p) => captions.indexOf(p.caption)));
  let placed = 0;

  const put = (caption: FigureCaption, block: string, imageAbove: boolean) => {
    const at = findCaptionParagraph(caption.text);
    if (at < 0) {
      append.push(block);
      return;
    }
    if (imageAbove) before.set(at, [...(before.get(at) ?? []), block]);
    else after.set(at, [...(after.get(at) ?? []), block]);
  };

  for (const pair of pairs) {
    put(pair.caption, imageMarkdown(pair.caption.text, pair.image.dataUrl), pair.imageAbove);
    placed++;
  }

  // 没有位置信息（或几何上谁都不沾）时退回数量序：能配几张配几张
  const restImages = images.filter((img) => !usedImages.has(img.index));
  const restCaptions = captions.filter((_c, i) => !usedCaptions.has(i));
  const fallback = Math.min(restImages.length, restCaptions.length);
  for (let k = 0; k < fallback; k++) {
    put(restCaptions[k], imageMarkdown(restCaptions[k].text, restImages[k].dataUrl), true);
    usedImages.add(restImages[k].index);
    usedCaptions.add(captions.indexOf(restCaptions[k]));
    placed++;
  }

  let placeholders = 0;
  for (let i = 0; i < captions.length; i++) {
    if (usedCaptions.has(i) || !allowPlaceholders) continue;
    const block = placeholderMarkdown(captions[i].text, opts.pageNo);
    const at = findCaptionParagraph(captions[i].text);
    if (at >= 0) before.set(at, [...(before.get(at) ?? []), block]);
    else append.push(block);
    placeholders++;
  }

  // 图片多出来的：没有图注可锚定，追加到页末。
  // 面积过半又没有图注的图多半是整页扫描稿/装订边，插进正文只会添乱。
  for (const img of images) {
    if (usedImages.has(img.index)) continue;
    if (img.areaRatio > 0.5) continue;
    append.push(imageMarkdown(null, img.dataUrl));
  }

  if (before.size === 0 && after.size === 0 && append.length === 0) {
    return { markdown, placed: 0, placeholders: 0 };
  }

  const rebuilt: string[] = [];
  for (let i = 0; i < paragraphs.length; i++) {
    const lead = before.get(i);
    if (lead) rebuilt.push(...lead);
    rebuilt.push(paragraphs[i]);
    const trail = after.get(i);
    if (trail) rebuilt.push(...trail);
  }
  rebuilt.push(...append);

  return { markdown: joinParagraphs(rebuilt, trailingNewline), placed, placeholders };
}
