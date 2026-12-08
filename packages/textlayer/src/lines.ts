/**
 * 文本项 → 行 → 段落，以及阅读顺序。
 *
 * pdfjs 的文本项是「一片片段」而不是一行：同一行会被拆成好几段，
 * 双栏页的内容流顺序还可能左右交错。这里做的是最保守的重建：
 * 只按 baseline 聚行、按间隙补空格、按行距与标点切段，双栏才重排。
 */
import type { TextLine } from './types.ts';

export interface RawTextItem {
  text: string;
  size: number;
  x: number;
  y: number;
  width: number;
  fontKey?: string;
}

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\u3040-\u30ff\uac00-\ud7af]/;

function firstChar(s: string): string {
  return String.fromCodePoint(s.codePointAt(0) ?? 0);
}

function lastChar(s: string): string {
  const arr = [...s];
  return arr.length ? arr[arr.length - 1] : '';
}

const isCjk = (ch: string) => CJK.test(ch);

/** 一行内多个片段拼接：CJK 之间不插空格，拉丁词之间按原间隙补一个空格 */
function joinItems(items: RawTextItem[]): string {
  let text = '';
  let prevEnd: number | null = null;
  let prevSize = 10;
  for (const it of items) {
    const chunk = it.text.replace(/[\r\n\t]+/g, ' ');
    if (prevEnd !== null && chunk) {
      const gap = it.x - prevEnd;
      const noSpace =
        !text ||
        text.endsWith(' ') ||
        chunk.startsWith(' ') ||
        isCjk(lastChar(text)) ||
        isCjk(firstChar(chunk));
      if (!noSpace && gap > 0.25 * Math.max(it.size, prevSize)) text += ' ';
      // 行内软连字符：`inter-` + `national` 这种要接回去
      if (text.endsWith('-') && /^[a-z]/.test(chunk)) text = text.slice(0, -1);
    }
    text += chunk;
    prevEnd = it.x + it.width;
    prevSize = it.size;
  }
  return text.replace(/[ \t]{2,}/g, ' ').trim();
}

/** 按 baseline 聚行：容差取行内最大字号的一半 */
export function groupLines(items: RawTextItem[], toleranceRatio = 0.5): TextLine[] {
  if (!items.length) return [];
  const sorted = [...items].sort((a, b) => (Math.abs(a.y - b.y) > 1e-6 ? b.y - a.y : a.x - b.x));

  const rows: RawTextItem[][] = [];
  let current: RawTextItem[] = [sorted[0]];
  let baseY = sorted[0].y;
  let maxSize = sorted[0].size;

  for (let i = 1; i < sorted.length; i++) {
    const it = sorted[i];
    if (Math.abs(it.y - baseY) > toleranceRatio * Math.max(maxSize, it.size)) {
      rows.push(current);
      current = [it];
      baseY = it.y;
      maxSize = it.size;
    } else {
      current.push(it);
      maxSize = Math.max(maxSize, it.size);
    }
  }
  rows.push(current);

  const out: TextLine[] = [];
  for (const row of rows) {
    const ordered = [...row].sort((a, b) => a.x - b.x);
    const left = Math.min(...ordered.map((i) => i.x));
    const right = Math.max(...ordered.map((i) => i.x + i.width));
    const text = joinItems(ordered);
    if (!text) continue;
    const line: TextLine = {
      text,
      size: Math.max(...ordered.map((i) => i.size)),
      x: left,
      y: ordered[0].y,
      width: right - left,
    };
    const font = ordered.find((i) => i.fontKey)?.fontKey;
    if (font) line.fontKey = font;
    out.push(line);
  }
  return out;
}

/**
 * 阅读顺序：只有检测到明显双栏时才重排，单栏一律保持内容流顺序。
 * 判据：页面横向存在一条宽于 6% 页宽的空白带，且两侧各有 ≥3 行。
 */
export function orderLines(lines: TextLine[], pageWidth: number): TextLine[] {
  if (lines.length < 6 || pageWidth <= 0) return lines;

  const spans = lines.map((l) => [l.x, l.x + l.width] as [number, number]).sort((a, b) => a[0] - b[0]);
  let cursor = spans[0][0];
  let bestGap = 0;
  let gapStart = 0;
  let gapEnd = 0;
  for (const [s, e] of spans) {
    if (s - cursor > bestGap) {
      bestGap = s - cursor;
      gapStart = cursor;
      gapEnd = s;
    }
    cursor = Math.max(cursor, e);
  }
  if (bestGap <= pageWidth * 0.06) return lines;
  if (gapStart <= pageWidth * 0.1 || gapEnd >= pageWidth * 0.9) return lines;

  const mid = (gapStart + gapEnd) / 2;
  const left = lines.filter((l) => l.x + l.width / 2 < mid);
  const right = lines.filter((l) => l.x + l.width / 2 >= mid);
  if (left.length < 3 || right.length < 3) return lines;

  const byY = (a: TextLine, b: TextLine) => b.y - a.y;
  return [...left.sort(byY), ...right.sort(byY)];
}

/** 句末标点：这些字符结尾才认为一句话说完了，可以另起一段 */
const SENTENCE_END = /[。．.！!？?；;：:…][」』”’"')）\]]?$/;

/** 页眉页脚：页面上下边缘、短、且像页码/页眉的行直接丢掉 */
export function dropMarginalLines(lines: TextLine[], pageHeight: number): TextLine[] {
  if (pageHeight <= 0) return lines;
  return lines.filter((l) => {
    const nearTop = l.y > pageHeight * 0.93;
    const nearBottom = l.y < pageHeight * 0.07;
    if (!nearTop && !nearBottom) return true;
    const short = l.text.trim().length <= 24;
    const pageNumberish = /^[\s\-–—·()\[\]第页]*\d{1,4}[\s\-–—·()\[\]页]*$/u.test(l.text.trim());
    return !(short && pageNumberish);
  });
}

export interface ParagraphBlock {
  kind: 'paragraph' | 'lines';
  lines: number[];
}

/**
 * 切段。规则按保守程度排序：
 *   1. 行距突然变大（> 1.7 × 行内最大字号）→ 新段
 *   2. 上一行以句末标点结尾 → 新段
 *   3. 首行缩进 ≥ 2 × 字号 → 新段
 * 返回的是「lines 下标」的分组，正文拼装与替换都在下标上做，不复制文本。
 */
export function segmentParagraphs(lines: TextLine[]): ParagraphBlock[] {
  if (!lines.length) return [];
  const blocks: ParagraphBlock[] = [];
  let cur: number[] = [0];

  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1];
    const line = lines[i];
    const gap = prev.y - line.y;
    const biggerGap = gap > 1.7 * Math.max(prev.size, line.size);
    const indent = line.x - lines[cur[0]].x > 2 * line.size;
    const prevEnds = SENTENCE_END.test(prev.text);
    if (biggerGap || prevEnds || indent) {
      blocks.push({ kind: 'paragraph', lines: cur });
      cur = [i];
    } else {
      cur.push(i);
    }
  }
  blocks.push({ kind: 'paragraph', lines: cur });
  return blocks;
}
