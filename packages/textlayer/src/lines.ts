/**
 * 文本项 → 行 → 段落，以及阅读顺序。
 *
 * pdfjs 的文本项是「一片片段」而不是一行：同一行会被拆成好几段，
 * 双栏页的内容流顺序还可能左右交错。这里做的是最保守的重建：
 * 只按 baseline 聚行、按间隙补空格、按行距与标点切段，双栏才重排。
 */
import type { PageText, TextLine } from './types.ts';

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
      const wideGap = gap > 1.2 * Math.max(it.size, prevSize);
      const noSpace = !text || text.endsWith(' ') || chunk.startsWith(' ');
      // CJK 之间通常不插空格，但明显是两栏/两列对齐时要保留那个间隙，
      // 否则「模型      分数      差值」会被粘成「模型分数差值」，等于毁掉无框线表格的对齐
      if (!noSpace && (wideGap || (!isCjk(lastChar(text)) && !isCjk(firstChar(chunk))))) {
        if (wideGap || gap > 0.25 * Math.max(it.size, prevSize)) text += ' ';
      }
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
 * 判据三条同时成立：页面横向存在一条宽于 6% 页宽的空白带；空白带不在页面边缘；
 * 两侧各有 ≥3 行，且**两侧的行在纵向上确实重叠**（否则是「正文 + 右侧旁注/图注」，
 * 不是双栏，重排会把旁注整体搬到后面）。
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
  if (left.length < 2 || right.length < 2) return lines;

  // 关键判据：**每一侧的行要基本填满自己那一栏**，且**两侧栏宽要相近**。
  // 真双栏是两端对齐的，行宽接近栏宽、两栏宽度也差不多；
  // 「正文 + 右侧旁注/图注」的旁注是窄行，一栏宽 200 一栏宽 50，比值就露出来了。
  // 用这两条替代「纵向高度接近」：既能排除全长旁注，又不漏结尾页那种右栏只剩几行的双栏。
  const widest = (list: TextLine[]) => Math.max(...list.map((l) => l.width));
  const fillsColumn = (list: TextLine[]) => {
    const w = widest(list);
    return w > 0 && median(list.map((l) => l.width)) >= w * 0.6;
  };
  if (!fillsColumn(left) || !fillsColumn(right)) return lines;
  const wl = widest(left);
  const wr = widest(right);
  if (Math.min(wl, wr) / Math.max(wl, wr) < 0.5) return lines;

  const ys = (list: TextLine[]) => ({
    top: Math.max(...list.map((l) => l.y)),
    bottom: Math.min(...list.map((l) => l.y)),
  });
  const l = ys(left);
  const r = ys(right);
  const overlap = Math.min(l.top, r.top) - Math.max(l.bottom, r.bottom);
  if (overlap <= 0) return lines;

  const byY = (a: TextLine, b: TextLine) => b.y - a.y;
  return [...left.sort(byY), ...right.sort(byY)];
}

/** 句末标点：这些字符结尾才认为一句话说完了，可以另起一段 */
const SENTENCE_END = /[。．.！!？?；;：:…][」』”’"')）\]]?$/;

/**
 * 页眉页脚：页面上下边缘、且**像页码/版权行**的文字直接丢掉。
 *
 * 判定分两档长度：
 *   - 短行（≤24）认页码的各种写法：`7`、`- 7 -`、`7 / 10`、`Page 7 of 10`、
 *     `第 7 页 共 10 页`、`- vii -`、`VII`；
 *   - 版权行放宽到 120 字：`©` / `Copyright` / `版权所有` 开头的整行本来就是页脚。
 * 四位数不认作页码 —— 页边的「2024」多半是年份；页眉书名也一律保留。
 */
const MARGIN_BAND = 0.07;
const MARGINAL_MAX = 24;
const COPYRIGHT_MAX = 120;

const PAGE_NUMBER = /^[\s\-–—·.()\[\]]*\d{1,3}[\s\-–—·.()\[\]]*$/u;
/** `7 / 10`、`7／10` */
const PAGE_OF = /^[\s\-–—·.()\[\]]*\d{1,4}\s*[/／]\s*\d{1,4}[\s\-–—·.()\[\]]*$/u;
/** `Page 7`、`Page 7 of 10` */
const PAGE_WORD = /^page\s*\d{1,4}(?:\s*(?:of|[/／])\s*\d{1,4})?$/iu;
/** `第 7 页`、`第 7 页 共 10 页` */
const CN_PAGE = /^第\s*\d{1,4}\s*页(?:\s*[/／,，]?\s*共\s*\d{1,4}\s*页)?$/u;
/** 罗马数字页码：`VII`，以及带装饰的 `- vii -` / `(vii)`（不加装饰的单个拉丁词会误伤正文） */
// 严格的罗马数字文法：`[IVXLCDM]{1,7}` 会把 CIVIL / XML / LCD / MIX 这类
// 页眉单词全吃进来（它们是书名/章节名的运行页眉，删掉就丢了信息）。
const ROMAN_UPPER = /^(?=[IVXLCDM]+$)M{0,4}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/;
const ROMAN_DECORATED = /^[-–—·.(\[]\s*[ivxlcdm]{1,7}\s*[-–—·.)\]]$/iu;
const COPYRIGHT = /^(?:©|\(c\)|copyright\b|all rights reserved\b|版权所有|本页版权)/iu;

/** 这一行是不是页眉页脚（页码的常见写法与版权行） */
export function isMarginalLine(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (t.length <= MARGINAL_MAX) {
    if (PAGE_NUMBER.test(t) || PAGE_OF.test(t) || PAGE_WORD.test(t) || CN_PAGE.test(t)) return true;
    if (ROMAN_UPPER.test(t) || ROMAN_DECORATED.test(t)) return true;
  }
  return t.length <= COPYRIGHT_MAX && COPYRIGHT.test(t);
}

export function dropMarginalLines(lines: TextLine[], pageHeight: number): TextLine[] {
  if (pageHeight <= 0) return lines;
  return lines.filter((l) => {
    const nearTop = l.y > pageHeight * (1 - MARGIN_BAND);
    const nearBottom = l.y < pageHeight * MARGIN_BAND;
    if (!nearTop && !nearBottom) return true;
    return !isMarginalLine(l.text);
  });
}

/**
 * 在构造 PageStructure 之前清一次页眉页脚。
 *
 * 原来只有正文拼装（fill.ts）调 dropMarginalLines，标题推断与图注配对拿到的仍是未清洗的行，
 * 于是一条大字号的页眉会进标题候选、一条页脚版权行会被当成图注 —— 三条消费者必须在
 * 同一个源头上共享同一份「干净的行」（capability-gaps G4）。
 */
export function stripMarginal(page: PageText): PageText {
  if (!page.hasTextLayer || page.lines.length === 0) return page;
  const lines = dropMarginalLines(page.lines, page.pageHeight);
  return lines.length === page.lines.length ? page : { ...page, lines };
}

export interface ParagraphBlock {
  kind: 'paragraph' | 'lines';
  lines: number[];
}

/**
 * 切段。规则按保守程度排序：
 *   1. 行距突然变大（> 1.7 × 行内最大字号）→ 新段
 *   2. 首行缩进 ≥ 2 × 字号 → 新段
 *   3. 上一行以句末标点结尾**且上一行不是满行宽** → 新段
 *
 * 第 3 条的后半句是关键：中文正文是两端对齐的，句子结束点经常正好落在行尾，
 * 只看标点会把「一句话一段」。满行宽说明这句是被排版折下来的，段落还没完。
 *
 * 返回的是「lines 下标」的分组，正文拼装与替换都在下标上做，不复制文本。
 */
export function segmentParagraphs(lines: TextLine[]): ParagraphBlock[] {
  if (!lines.length) return [];
  // 正文宽度取「行宽中位数」，不能取最大值：页面上只要有一条跨栏标题或通栏图注，
  // 最大值就会变成那条线，于是所有正文行都不算「满行宽」，切段立刻退回一句话一段。
  const bodyWidth = median(lines.map((l) => l.width));
  const blocks: ParagraphBlock[] = [];
  let cur: number[] = [0];

  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1];
    const line = lines[i];
    const gap = prev.y - line.y;
    const biggerGap = gap > 1.7 * Math.max(prev.size, line.size);
    const indent = line.x - lines[cur[0]].x > 2 * line.size;
    const prevEnds = SENTENCE_END.test(prev.text);
    const prevFull = bodyWidth > 0 && prev.width >= bodyWidth * 0.9;
    if (biggerGap || indent || (prevEnds && !prevFull)) {
      blocks.push({ kind: 'paragraph', lines: cur });
      cur = [i];
    } else {
      cur.push(i);
    }
  }
  blocks.push({ kind: 'paragraph', lines: cur });
  return blocks;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
