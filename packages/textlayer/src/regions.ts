/**
 * 表格与公式的区域检测。
 *
 * 表格：靠矢量框线。文字层没有行列语义，但原生 PDF 的表格一般画了边线，
 * 把线段聚成网格、再要求交叉点足够密，就能把「真表格」和「页面外框」区分开。
 * 无框线表格（只靠空白对齐）本版不认——重建准确率不够，宁可退化成文本行。
 *
 * 公式：靠字符集与字体名，按行判定、相邻行合并，裁出来交给模型转 LaTeX。
 */
import type { PageText, Rect, Region, Rule, TextLine } from './types.ts';
import { iou, rectOfRegion } from './types.ts';

const MATH_SYMBOLS = /[∑∏∫∮√≤≥±×÷∞∂∇∈∉⊂⊆→←⇒⇔≈≠≡⟨⟩⌈⌉⌊⌋⁰¹²³⁴⁵⁶⁷⁸⁹ⁿ₀₁₂₃₄₅₆₇₈₉]/g;
const CJK_ANY = /[\u3400-\u9fff]/;
const MATH_FONT = /math|stix|cambria|symbol|mtmi|cmex|msam|euclid/i;

/** 区域外扩量（pt）：边框线本身贴着文字，留点余量给模型认 */
const REGION_PAD = 4;

interface Cluster {
  /** 水平线簇：y；垂直线簇：x */
  pos: number;
  from: number;
  to: number;
}

function cluster(values: { pos: number; from: number; to: number }[], tolerance = 1.5): Cluster[] {
  const sorted = [...values].sort((a, b) => a.pos - b.pos);
  const out: Cluster[] = [];
  for (const v of sorted) {
    const last = out[out.length - 1];
    if (last && Math.abs(v.pos - last.pos) <= tolerance) {
      last.pos = (last.pos + v.pos) / 2;
      last.from = Math.min(last.from, v.from);
      last.to = Math.max(last.to, v.to);
    } else {
      out.push({ ...v });
    }
  }
  return out;
}

function splitRules(rules: Rule[]): { horizontal: Cluster[]; vertical: Cluster[] } {
  const h: { pos: number; from: number; to: number }[] = [];
  const v: { pos: number; from: number; to: number }[] = [];
  for (const r of rules) {
    if (Math.abs(r.y1 - r.y2) <= 0.6 && Math.abs(r.x1 - r.x2) > 0.6) {
      h.push({ pos: (r.y1 + r.y2) / 2, from: Math.min(r.x1, r.x2), to: Math.max(r.x1, r.x2) });
    } else if (Math.abs(r.x1 - r.x2) <= 0.6 && Math.abs(r.y1 - r.y2) > 0.6) {
      v.push({ pos: (r.x1 + r.x2) / 2, from: Math.min(r.y1, r.y2), to: Math.max(r.y1, r.y2) });
    }
  }
  return { horizontal: cluster(h), vertical: cluster(v) };
}

const crosses = (h: Cluster, v: Cluster, tol = 2): boolean =>
  v.pos >= h.from - tol && v.pos <= h.to + tol && h.pos >= v.from - tol && h.pos <= v.to + tol;

export interface TableCandidate {
  rect: Rect;
  rows: number;
  cols: number;
  closure: number;
}

/**
 * 框线 → 表格候选。
 * 要求：≥3 条横线 × ≥3 条竖线（即至少 2 行 2 列）、交叉点闭合率 ≥0.6。
 */
export function detectTables(page: PageText, minClosure = 0.6): TableCandidate[] {
  if (page.rules.length < 4) return [];
  const { horizontal, vertical } = splitRules(page.rules);
  if (horizontal.length < 3 || vertical.length < 3) return [];

  // 连通分量：横线与竖线在交叉点相连
  const parent = new Map<string, string>();
  const key = (kind: 'h' | 'v', i: number) => `${kind}${i}`;
  const find = (x: string): string => {
    let cur = x;
    while (parent.get(cur) !== undefined && parent.get(cur) !== cur) cur = parent.get(cur)!;
    return cur;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (let i = 0; i < horizontal.length; i++) parent.set(key('h', i), key('h', i));
  for (let j = 0; j < vertical.length; j++) parent.set(key('v', j), key('v', j));

  for (let i = 0; i < horizontal.length; i++) {
    for (let j = 0; j < vertical.length; j++) {
      if (crosses(horizontal[i], vertical[j])) union(key('h', i), key('v', j));
    }
  }

  const groups = new Map<string, { hs: number[]; vs: number[] }>();
  for (let i = 0; i < horizontal.length; i++) {
    const root = find(key('h', i));
    const g = groups.get(root) ?? { hs: [], vs: [] };
    g.hs.push(i);
    groups.set(root, g);
  }
  for (let j = 0; j < vertical.length; j++) {
    const root = find(key('v', j));
    const g = groups.get(root) ?? { hs: [], vs: [] };
    g.vs.push(j);
    groups.set(root, g);
  }

  const out: TableCandidate[] = [];
  for (const g of groups.values()) {
    if (g.hs.length < 3 || g.vs.length < 3) continue;
    let crossings = 0;
    for (const i of g.hs) for (const j of g.vs) if (crosses(horizontal[i], vertical[j])) crossings++;
    const closure = crossings / (g.hs.length * g.vs.length);
    if (closure < minClosure) continue;

    const xs = g.vs.map((j) => vertical[j].pos);
    const ys = g.hs.map((i) => horizontal[i].pos);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    out.push({
      rect: { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y },
      rows: g.hs.length - 1,
      cols: g.vs.length - 1,
      closure,
    });
  }
  return out.sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
}

/**
 * 公式行判定：数学符号够多，或字体名像数学字体。
 *
 * 汉字门必须在最前面，而不是挂在某一个分支上：含汉字的行是**正文语境**
 * （「当 x ≤ 5 且 y ≥ 3 时取大值」），整行裁下来换 LaTeX 会把句子里的汉字一起换掉，
 * 属于静默丢数据（capability-gaps G1）。宁可漏识一条公式（原文照旧留在正文里），
 * 也不能吞掉一句话 —— 公式漏了用户看得见，句子少了用户看不见。
 */
export function looksLikeFormula(line: TextLine): boolean {
  const text = line.text.trim();
  if (CJK_ANY.test(text)) return false;
  if (line.fontKey && MATH_FONT.test(line.fontKey)) return true;
  const symbols = (text.match(MATH_SYMBOLS) || []).length;
  if (symbols >= 2) return true;
  // 单个符号 + 整行很短：典型的一行一条公式
  return symbols >= 1 && text.length <= 12;
}

/** 相邻的公式行合成一个区域，避免一条多行公式被切碎 */
export function detectFormulas(page: PageText): Rect[] {
  const hits = page.lines.map((l, i) => (looksLikeFormula(l) ? i : -1)).filter((i) => i >= 0);
  if (!hits.length) return [];

  const groups: number[][] = [];
  let cur: number[] = [hits[0]];
  for (let k = 1; k < hits.length; k++) {
    const prev = page.lines[hits[k - 1]];
    const line = page.lines[hits[k]];
    const gap = Math.abs(prev.y - line.y);
    if (gap <= 1.6 * Math.max(prev.size, line.size)) cur.push(hits[k]);
    else {
      groups.push(cur);
      cur = [hits[k]];
    }
  }
  groups.push(cur);

  return groups.map((idx) => bounds(page.lines, idx));
}

function bounds(lines: TextLine[], idx: number[]): Rect {
  const xs = idx.map((i) => lines[i].x);
  const xe = idx.map((i) => lines[i].x + lines[i].width);
  const ys = idx.map((i) => lines[i].y);
  const h = Math.max(...idx.map((i) => lines[i].size));
  const x = Math.min(...xs);
  const y = Math.min(...ys) - h * 0.3;
  return { x, y, width: Math.max(...xe) - x, height: Math.max(...ys) + h * 0.3 - y };
}

/**
 * 落在矩形内的行下标。
 *
 * 判据两条，缺一不可：
 *   1. 行中心在框内 —— 保证「框内的行都被认领」，否则没认领的行既被 HTML 替换不掉、
 *      又会作为正文再输出一遍（重复内容）；
 *   2. 行宽不超过框宽的 1.2 倍 —— 比表格宽得多的行是跨栏正文，换掉它会把正文吃掉。
 */
export function linesInRect(lines: TextLine[], rect: Rect, maxWidthRatio = 1.2): number[] {
  const out: number[] = [];
  const x1 = rect.x;
  const x2 = rect.x + rect.width;
  const y1 = rect.y;
  const y2 = rect.y + rect.height;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const cx = l.x + l.width / 2;
    const cy = l.y + l.size / 2;
    if (cx < x1 || cx > x2 || cy < y1 || cy > y2) continue;
    if (l.width > rect.width * maxWidthRatio) continue;
    out.push(i);
  }
  return out;
}

/** 去重：区域重叠时保留面积大的（表格优先于公式），避免同一块被替换两次 */
export function dedupeRegions(regions: Region[], threshold = 0.3): Region[] {
  const sorted = [...regions].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'table' ? -1 : 1;
    return b.rect.width * b.rect.height - a.rect.width * a.rect.height;
  });
  const kept: Region[] = [];
  for (const r of sorted) {
    if (kept.some((k) => iou(k.rect, r.rect) > threshold)) continue;
    kept.push(r);
  }
  return kept;
}

/** 汇总：一页里所有需要局部 OCR 的区域（已外扩、已去重） */
export function detectRegions(page: PageText, alreadyOrdered?: TextLine[]): Region[] {
  const lines = alreadyOrdered ?? page.lines;
  const regions: Region[] = [];

  for (const t of detectTables(page)) {
    const rect = rectOfRegion(t.rect, REGION_PAD, page);
    regions.push({ kind: 'table', rect, rows: t.rows, cols: t.cols, lineIndexes: linesInRect(lines, rect) });
  }
  for (const r of detectFormulas({ ...page, lines })) {
    const rect = rectOfRegion(r, REGION_PAD, page);
    regions.push({ kind: 'formula', rect, lineIndexes: linesInRect(lines, rect) });
  }

  return dedupeRegions(regions).filter((r) => r.lineIndexes.length > 0);
}
