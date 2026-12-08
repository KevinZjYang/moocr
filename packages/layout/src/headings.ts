/**
 * 标题层级推断与提升。
 *
 * 模型从不输出 `#`（实测 out/mix-en-zh.md 的「1. 引言」是纯文本），
 * 所以标题只能从 PDF 文字层反推：字号分档 + 编号语义 + 无文字层时的模式兜底。
 *
 * 贯穿始终的原则是「宁可少提，不可错提」：把正文错标成标题，
 * 比少一个标题更破坏文档结构。所有判定都有长度与标点的安全阀。
 */
import type { PageStructure } from './types.ts';
import { FIGURE_CAPTION } from './figures.ts';
import {
  existingHeadingLevel,
  isStructuralBlock,
  normalizeText,
  splitParagraphs,
  stripHeadingMark,
} from './paragraphs.ts';

export interface HeadingHint {
  level: 1 | 2 | 3;
  /** 来自文字层的原文 */
  text: string;
  source: 'numbering' | 'size' | 'pattern';
}

/** 归一化后比较（标点与空白全部丢弃）；与 paragraphs.normalizeText 同一实现 */
export const normalizeHeading = normalizeText;

/**
 * 句末标点：出现在末尾说明这是一段话，不是标题。
 * 注意与 assemble.ts 的同名常量用途不同：那边判断"要不要跨页续接"，逗号不算终止；这里判断"像不像标题"，逗号算。
 */
const TERMINAL = /[。．.！!？?…；;：:,，、）)\]】」』"'”’]$/;
/** `1`、`1.2`、`1.2.3` 开头的编号标题 */
const NUMBERING = /^(\d+(?:\.\d+)*)[.、)）]?(?:\s+|(?=[^\d.\s]))/;
const CN_CHAPTER = /^第[一二三四五六七八九十百零〇\d]+[章篇部]/;
const CN_SECTION = /^第[一二三四五六七八九十百零〇\d]+节/;
const KNOWN_HEADINGS =
  /^(摘要|abstract|关键词|关键字|key\s?words?|引言|前言|绪论|导论|结论|结语|结束语|参考文献|references|bibliography|附录|致谢|acknowledg)/i;

/** 标题候选的最大长度；再长基本是正文 */
const MAX_HEADING_CHARS = 60;

/**
 * 目录行：`2.1 基本要求 …… 2`。
 * 判断"另一个标题"很不可靠，但"标题后面跟着省略号加页码"几乎只可能是目录。
 */
const TOC_LINE = /(?:…+|\.{3,}|·{3,}|-{3,})\s*\d+\s*$/;

/** 兜底（扫描件）时，正文条款号会被当成标题：只认层级 ≤2 且很短的行 */
const MAX_PATTERN_HEADING_CHARS = 20;
const MAX_PATTERN_DEPTH = 2;

/** 全文档正文字号：出现行数最多的字号，并列取小的那个。 */
export function bodyFontSize(pages: PageStructure[]): number {
  const counts = new Map<number, number>();
  for (const p of pages) {
    if (!p.hasTextLayer) continue;
    for (const l of p.lines) counts.set(l.size, (counts.get(l.size) ?? 0) + 1);
  }
  let best = 0;
  let bestCount = -1;
  for (const [size, count] of counts) {
    if (count > bestCount || (count === bestCount && size < best)) {
      best = size;
      bestCount = count;
    }
  }
  return best;
}

/** 段首编号的首段数字，用于判断「连续编号」 */
function leadingNumber(text: string): number | null {
  const m = stripHeadingMark(text).match(/^(\d+)(?:[.、)）]|\s)/);
  return m ? Number(m[1]) : null;
}

/**
 * 编号层级。
 *
 * 四位数以上当成年份/页码而不是章节号 —— 「2023 年我们做了三件事」是正文，
 * 不是一级标题。
 */
function numberingLevel(text: string): 1 | 2 | 3 | null {
  if (CN_CHAPTER.test(text)) return 1;
  if (CN_SECTION.test(text)) return 2;
  const m = text.match(NUMBERING);
  if (!m) return null;
  const head = m[1].split('.')[0];
  if (head.length >= 4) return null;
  const dots = (m[1].match(/\./g) ?? []).length;
  return Math.min(3, dots + 1) as 1 | 2 | 3;
}

function clampLevel(n: number): 1 | 2 | 3 {
  return Math.max(1, Math.min(3, Math.round(n))) as 1 | 2 | 3;
}

/** 一行能不能当标题候选：短、不以句末标点结尾、不是孤立符号、不是目录行 */
function plausibleHeading(text: string): boolean {
  const t = text.trim();
  if (t.length < 2 || t.length > MAX_HEADING_CHARS) return false;
  if (TERMINAL.test(t)) return false;
  if (TOC_LINE.test(t)) return false;
  if (!/[\p{L}\p{N}]/u.test(t)) return false;
  return true;
}

/**
 * 从多页结构推断每页的候选标题。
 *
 * 判定优先级：编号 > 字号 > （无文字层时的）模式兜底。
 * 编号带语义，比字号稳；字号档只用来在没有编号时给出层级。
 *
 * 还有一个文档级修正：若首页存在「不编号的最大字号标题」，它就是文档标题
 * （论文的题目、报告的封面标题），其余标题整体下沉一级 ——
 * 否则「Document Title」和「1 Introduction」会都落在 H1，层级被压平。
 */
export function inferHeadings(pages: PageStructure[]): HeadingHint[][] {
  const body = bodyFontSize(pages);
  const raw: HeadingHint[][] = [];
  const titleTexts = new Set<string>();

  // 首页的最大字号、且不带编号的候选，认作文档标题
  if (pages.length > 0 && pages[0].hasTextLayer && body > 0) {
    const first = pages[0];
    const limit = first.pageWidth > 0 ? first.pageWidth * 0.9 : Infinity;
    const cands = first.lines.filter(
      (l) =>
        l.size >= body * 1.12 &&
        l.width < limit &&
        plausibleHeading(l.text) &&
        // 大号图注（「图 1 系统总体架构」）不能认成文档标题，否则全篇标题都会跟着下沉
        !FIGURE_CAPTION.test(l.text.trim())
    );
    const topSize = cands.reduce((m, l) => Math.max(m, l.size), 0);
    for (const l of cands) {
      if (l.size === topSize && !numberingLevel(l.text) && !CN_CHAPTER.test(l.text)) {
        titleTexts.add(normalizeHeading(l.text));
      }
    }
  }
  const offset = titleTexts.size > 0 ? 1 : 0;

  for (const page of pages) {
    const hints: HeadingHint[] = [];
    if (!page.hasTextLayer || body <= 0) {
      raw.push(hints);
      continue;
    }

    const limit = page.pageWidth > 0 ? page.pageWidth * 0.9 : Infinity;
    const candidates = page.lines.filter(
      (l) => l.size >= body * 1.12 && l.width < limit && plausibleHeading(l.text)
    );

    // 字号去重降序 → 第 1 档 H1、第 2 档 H2、其余 H3
    const tiers = [...new Set(candidates.map((l) => l.size))].sort((a, b) => b - a);
    const seen = new Set<string>();

    for (const line of candidates) {
      // 图注不是标题：它常常带粗体或比正文稍大，只靠字号过滤不可靠
      if (FIGURE_CAPTION.test(line.text.trim())) continue;
      const key = normalizeHeading(line.text);
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const byNumber = numberingLevel(line.text);
      const base = byNumber ?? clampLevel(tiers.indexOf(line.size) + 1);
      const isTitle = titleTexts.has(key);
      const level = isTitle ? 1 : clampLevel(base + offset);
      hints.push({ level, text: line.text, source: byNumber ? 'numbering' : 'size' });
    }
    raw.push(hints);
  }

  return raw;
}

/**
 * 连续编号的短段是有序列表，不是标题。
 *
 * 两层判断：
 *   1. 相邻且编号连续（n、n+1）的一对，两个都算列表项 —— 只看"下一段"会漏掉最后一项；
 *   2. 整页有 ≥3 个编号开头的段落、且多数递增 → 这一页就是清单（术语表、符号表、
 *      条款内的枚举），全部按列表处理。术语表的条目之间隔着定义段，
 *      单看相邻关系抓不到，必须看整页。
 */
function markListLike(paragraphs: string[]): Set<number> {
  const marked = new Set<number>();
  const numbers = paragraphs.map((p) => leadingNumber(p));

  for (let i = 0; i < paragraphs.length - 1; i++) {
    const a = numbers[i];
    const b = numbers[i + 1];
    if (a === null || b === null) continue;
    if (b !== a + 1) continue;
    if (paragraphs[i].length > 80 || paragraphs[i + 1].length > 80) continue;
    marked.add(i);
    marked.add(i + 1);
  }

  const numbered = numbers.map((n, i) => ({ n, i })).filter((x) => x.n !== null) as { n: number; i: number }[];
  if (numbered.length >= 3) {
    let rising = 0;
    for (let k = 1; k < numbered.length; k++) if (numbered[k].n > numbered[k - 1].n) rising++;
    if (rising / (numbered.length - 1) >= 0.6) for (const x of numbered) marked.add(x.i);
  }

  return marked;
}

export interface PromoteOptions {
  /**
   * 没有字号线索时是否允许按编号/常见标题词兜底。
   *
   * 默认只在「这一页一条字号候选都没有」时启用：有文字层的页已经有字号档可依，
   * 再跑兜底会把「2023 年我们做了三件事」这类正文误提成标题。扫描件没有字号，才靠它。
   */
  allowPattern?: boolean;
}

interface PendingParagraph {
  text: string;
  /** 同一段里的行，promote 时保留换行 */
  level: number | null;
}

/**
 * 把候选标题提升成 markdown 标题。
 *
 * 匹配条件（比"相似度阈值"更严、更可预测）：
 *   1. 段落归一化文本必须**以**候选标题开头（不能只包含）；
 *   2. 段落长度不超过 max(2 × 标题长度, 60 字) —— 模型常把标题和正文并成一段，
 *      这时加 `#` 会把正文也变成标题，宁可不提。
 */
export function promoteHeadings(
  markdown: string,
  hints: HeadingHint[],
  opts: PromoteOptions = {}
): { markdown: string; promoted: number } {
  const { allowPattern = true } = opts;
  const byText = new Map<string, HeadingHint>();
  for (const h of hints) {
    const key = normalizeHeading(h.text);
    if (key && !byText.has(key)) byText.set(key, h);
  }
  // 有候选就按候选来；一条都没有（多半是扫描件）才用模式兜底
  const patternAllowed = allowPattern && byText.size === 0;

  const paragraphs = splitParagraphs(markdown);
  const plan: PendingParagraph[] = paragraphs.map((text) => ({ text, level: null }));
  const listLike = markListLike(paragraphs);
  let promoted = 0;

  for (let i = 0; i < plan.length; i++) {
    const p = plan[i];
    if (p.level !== null || isStructuralBlock(p.text)) continue;
    const firstLine = stripHeadingMark(p.text.split('\n')[0] ?? '');
    const normPara = normalizeHeading(p.text);

    // 1) 命中文字层推断出的标题
    let hit: { level: 1 | 2 | 3 } | null = null;
    for (const [key, hint] of byText) {
      if (!normPara.startsWith(key)) continue;
      const limit = Math.max(hint.text.length * 2, MAX_HEADING_CHARS);
      if (p.text.length > limit) continue;
      hit = { level: hint.level };
      break;
    }

    // 2) 兜底：编号 / 常见标题词
    if (!hit && patternAllowed && plausibleHeading(firstLine)) {
      const byNumber = numberingLevel(firstLine);
      const bare = stripHeadingMark(firstLine).replace(/^(\d+(?:\.\d+)*)[.、)）]?\s*/, '');
      // 层级太深的编号是条款正文（2.5.3 …），长句也不是标题 —— 兜底只有在这一页
      // 完全没有字号线索（扫描件）时才跑，必须比字号路径更保守
      const headingish = byNumber !== null && byNumber <= MAX_PATTERN_DEPTH && bare.length <= MAX_PATTERN_HEADING_CHARS;
      if (headingish && !listLike.has(i)) {
        hit = { level: byNumber };
      } else if (KNOWN_HEADINGS.test(firstLine) && firstLine.length <= 24) {
        hit = { level: 1 };
      }
    }

    if (hit) {
      p.level = hit.level;
      promoted++;
    }
  }

  const rebuilt = plan
    .map((p) => {
      if (p.level === null) return p.text;
      const level = Math.max(p.level, existingHeadingLevel(p.text) || 1);
      return `${'#'.repeat(level)} ${stripHeadingMark(p.text)}`;
    })
    .join('\n\n');

  return { markdown: rebuilt + (markdown.endsWith('\n') ? '\n' : ''), promoted };
}
