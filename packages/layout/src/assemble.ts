/**
 * 多页组装：把逐页的 markdown 拼成一份文档，并补上页锚点与跨页续接。
 *
 * 走的是「流式文档」路线（见 docs/compose/spec/flow-structure.md）：
 * 不还原原页版式，只保证阅读起来是一篇文章，而不是一叠页。
 *
 * 顺序：提标题 → 插图片 → 插页锚点 → 跨页续接。
 */
import type { PageStructure } from './types.ts';
import { emptyStructure } from './types.ts';
import { inferHeadings, promoteHeadings } from './headings.ts';
import { placeFigures, CAPTION_LIKE } from './figures.ts';
import { existingHeadingLevel, isStructuralBlock, joinParagraphs, normalizeText, splitParagraphs } from './paragraphs.ts';

export type PageMode = 'merge' | 'keep';

export interface AssemblePage {
  label: string;
  /** 源文件里的页码，从 1 开始；缺省按数组顺序 */
  pageNo?: number;
  markdown: string;
  structure?: PageStructure;
}

export interface AssembleOptions {
  /** merge（默认）= 跨页续接；keep = 保留每页边界，不续接 */
  pageMode?: PageMode;
}

/**
 * 行末句末标点：有它说明这段话讲完了，不用和下一页续接。
 *
 * 逗号、顿号**不算**终止：中文段落被页边界切开时，上一页常常正断在逗号上
 * （「本文提出了新方法，」/「该方法效果最好。」），把它们当终止等于让续接对中文永远不生效。
 */
const TERMINAL = /[。．.！!？?…；;：:”）)\]】」』"'”’]$/;
/**
 * 图注行：图注本身常常没有句末标点，不能被误当成"断在半句上"。
 * 判据与图注配对共用一份（figures.ts 的 CAPTION_LIKE），否则「表 3-2」在这里算图注、
 * 在配对那里不算，同一份文档两处口径打架。
 * 另外要认出我们自己写的占位块（`[图 · p2 …]`），否则会被上一页的正文吸过去。
 */
const PLACEHOLDER = /^\[图\s*·/;
const isCaptionish = (text: string): boolean => CAPTION_LIKE.test(text) || PLACEHOLDER.test(text);
/**
 * 判断一个字符是不是「不需要空格分隔」的东亚字符。
 *
 * 必须把中日韩标点、全角标点以及破折号/省略号这些通用标点都算进来：
 * 中文段落断在「，」或「——」上时，续接后不能出现「新方法， 该方法」这种空格。
 */
const CJK =
  /[\u2010-\u2027\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/;
const LIST_LIKE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/;
const ROW = /<tr[^>]*>[\s\S]*?<\/tr>/gi;
const CELL = /<(td|th)[^>]*>([\s\S]*?)<\/\1>/gi;

/** 页锚点：`<!-- page 3: sample.pdf p3 -->`。渲染层各自解析这一行。 */
export function pageAnchor(pageNo: number, label: string): string {
  return `<!-- page ${pageNo}: ${label.replace(/-->/g, '->')} -->`;
}

function firstLine(text: string): string {
  return (text.split('\n')[0] ?? '').trim();
}

function lastLine(text: string): string {
  const lines = text.split('\n');
  return (lines[lines.length - 1] ?? '').trim();
}

function canMergeParagraphs(prev: string, next: string): boolean {
  if (isStructuralBlock(prev) || isStructuralBlock(next)) return false;
  if (existingHeadingLevel(prev) > 0 || existingHeadingLevel(next) > 0) return false;
  // 两侧都不能是列表：上一页以列表收尾时，下一页的正文不是这个列表项的延续
  if (LIST_LIKE.test(firstLine(next)) || LIST_LIKE.test(lastLine(prev))) return false;
  // 图注两侧都不能续接：图注既不承接上文，也不该被下一页正文接上
  if (isCaptionish(firstLine(prev)) || isCaptionish(firstLine(next))) return false;
  if (TERMINAL.test(prev.trimEnd())) return false;
  return true;
}

/** 拼接两段断开的文字：连字符断词直接接上，中英之间补空格 */
export function joinContinuation(prev: string, next: string): string {
  const a = prev.replace(/\s+$/, '');
  const b = next.replace(/^\s+/, '');
  if (/-$/.test(a) && /^[a-z]/.test(b)) return a.slice(0, -1) + b;
  const sep = CJK.test(a.slice(-1)) && CJK.test(b.slice(0, 1)) ? '' : ' ';
  return a + sep + b;
}

function cellTexts(row: string): string[] {
  const out: string[] = [];
  for (const m of row.matchAll(CELL)) out.push(normalizeText(m[2].replace(/<[^>]*>/g, '')));
  return out;
}

/**
 * 跨页表格续接：下一张表的首行与上一张表首行逐格相同（重复表头）时，
 * 丢掉重复表头，把其余行接到上一张表里。返回 null 表示不该合并。
 */
export function mergeTables(prev: string, next: string): string | null {
  if (!/^\s*<table/i.test(prev) || !/^\s*<table/i.test(next)) return null;
  const prevRows = [...prev.matchAll(ROW)].map((m) => m[0]);
  const nextRows = [...next.matchAll(ROW)].map((m) => m[0]);
  if (prevRows.length === 0 || nextRows.length === 0) return null;

  const head1 = cellTexts(prevRows[0]);
  const head2 = cellTexts(nextRows[0]);
  if (head1.length === 0 || head1.length !== head2.length) return null;
  if (head1.join('\u0001') !== head2.join('\u0001')) return null;

  const bodyRows = nextRows.slice(1);
  // 行必须插在 </tbody> 之前，否则会跑到表体外面去
  const tbodyAt = prev.lastIndexOf('</tbody>');
  const insertAt = tbodyAt >= 0 ? tbodyAt : prev.lastIndexOf('</table>');
  if (insertAt < 0) return null;
  // 只剩重复表头、没有新行：合并结果就是上一张表本身
  return prev.slice(0, insertAt) + bodyRows.join('') + prev.slice(insertAt);
}

interface FlatItem {
  pageNo: number;
  /** 非 null 表示这是一个页锚点项，text 为空 */
  anchor: string | null;
  text: string;
}

/**
 * 把多页拼成一份 markdown。
 *
 * 单页输入不插页锚点、也不做续接 —— 没有页边界要处理。
 */
export function assembleDocument(pages: AssemblePage[], opts: AssembleOptions = {}): string {
  const pageMode: PageMode = opts.pageMode ?? 'merge';
  if (pages.length === 0) return '';
  if (pages.length === 1) {
    const only = pages[0];
    const structure = only.structure ?? emptyStructure();
    const promoted = promoteHeadings(only.markdown, inferHeadings([structure])[0] ?? [], {
      // 有文字层的页一律以字号为准：这一页"没有字号候选"不等于"没有标题"，
      // 更不该让编号兜底去猜（术语表、目录、条款页都栽在这里）
      allowPattern: !structure.hasTextLayer,
    }).markdown;
    const placed = placeFigures(promoted, structure, {
      pageNo: only.pageNo ?? 1,
      // 单张图片输入没有原页，不该冒出「原页有图」的占位
      allowPlaceholders: !!only.structure,
    }).markdown;
    return placed.endsWith('\n') ? placed : `${placed}\n`;
  }

  const structures = pages.map((p) => p.structure ?? emptyStructure());
  const hints = inferHeadings(structures);
  const pageParagraphs = pages.map((p, i) => {
    const promoted = promoteHeadings(p.markdown, hints[i] ?? [], {
      allowPattern: !structures[i].hasTextLayer,
    });
    return splitParagraphs(
      placeFigures(promoted.markdown, structures[i], {
        pageNo: p.pageNo ?? i + 1,
        allowPlaceholders: !!p.structure,
      }).markdown
    );
  });

  const flat: FlatItem[] = [];
  pages.forEach((p, i) => {
    const pageNo = p.pageNo ?? i + 1;
    flat.push({ pageNo, anchor: p.label, text: '' });
    for (const text of pageParagraphs[i]) flat.push({ pageNo, anchor: null, text });
  });

  if (pageMode === 'merge') {
    let i = 0;
    while (i < flat.length) {
      if (!flat[i].anchor) {
        i++;
        continue;
      }
      let prevIdx = i - 1;
      while (prevIdx >= 0 && !flat[prevIdx].text) prevIdx--;
      let nextIdx = i + 1;
      while (nextIdx < flat.length && !flat[nextIdx].text) nextIdx++;

      if (prevIdx >= 0 && nextIdx < flat.length) {
        const prev = flat[prevIdx].text;
        const next = flat[nextIdx].text;
        let merged: string | null = null;
        if (canMergeParagraphs(prev, next)) merged = joinContinuation(prev, next);
        else merged = mergeTables(prev, next);

        if (merged !== null) {
          flat[prevIdx] = { ...flat[prevIdx], text: merged };
          flat.splice(nextIdx, 1);
        }
      }
      i++;
    }
  }

  const out = flat
    .map((item) => (item.anchor ? pageAnchor(item.pageNo, item.anchor) : item.text.trim()))
    .filter((s) => s.length > 0);

  return joinParagraphs(out, true);
}
