/**
 * 从 pdfjs 的一页里抽文本层：原始文本项 + 矢量线段（框线）。
 *
 * 只依赖 pdfjs 的「形状」而不是它的模块，所以渲染进程与 node 探针
 * 可以各自用不同的 pdfjs 构建来跑同一份逻辑（渲染进程用普通构建，
 * node 探针用 legacy 构建），本包不被 pdfjs 绑住。
 *
 * 框线为什么重要：文字层只有字符，没有行列语义。原生 PDF 里的表格
 * 通常有矢量边框，把这些线段聚成网格是判断「这里是不是表格」最可靠的信号；
 * 纯空白对齐的表格判断不准，本版宁可不认（见 spec §S2.5）。
 */
import type { PageText, Rule, TextLine } from './types.ts';
import { groupLines, type RawTextItem } from './lines.ts';

/** pdfjs 文本项里我们用到的字段 */
interface TextItemLike {
  str?: string;
  transform?: number[];
  width?: number;
  fontName?: string;
}

/** pdfjs PDFPageProxy 里我们用到的方法 */
export interface PdfPageLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: unknown[] }>;
  /** pdf.js 的 argsArray 允许 null 元素（不传参数的算子），别收窄成 unknown[][] */
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: (unknown[] | null)[] }>;
}

/** pdfjs 的路径指令编号：各构建一致，但由调用方传进来，不在本包写死 */
export interface PathOpCodes {
  constructPath: number;
  /** 单独出现的路径指令（部分构建会把它们直接放进 operator list） */
  moveTo: number;
  lineTo: number;
  curveTo: number;
  curveTo2: number;
  curveTo3: number;
  rectangle: number;
  closePath: number;
  /** 这些指令表示「路径被描边」，只有描边过的路径才算框线 */
  strokedOps: number[];
  /** 这些指令表示「只填充不描边」，路径要丢弃（单元格底色） */
  fillOps: number[];
}

export interface ExtractOptions {
  ops: PathOpCodes;
  /** 判定「轴对齐」的容差（pt），默认 0.6 */
  axisTolerance?: number;
  /** 线段最短长度（pt），更短的当作装饰，默认 2 */
  minRuleLength?: number;
}

const DEFAULTS = { axisTolerance: 0.6, minRuleLength: 2 };

/** 把文本项转成未聚合的原始行（一个项可能只是行内一片段） */
function toRawItems(items: unknown[]): RawTextItem[] {
  const out: RawTextItem[] = [];
  for (const raw of items) {
    const it = raw as TextItemLike;
    if (typeof it.str !== 'string' || !it.transform || it.transform.length < 6) continue;
    const text = it.str;
    if (!text.trim()) continue;
    const [a, b, c, d, e, f] = it.transform;
    const size = Math.hypot(c, d) || Math.hypot(a, b) || 10;
    out.push({
      text,
      size,
      x: e,
      y: f,
      width: typeof it.width === 'number' ? it.width : text.length * size * 0.5,
      fontKey: it.fontName,
    });
  }
  return out;
}

/**
 * 路径指令 → 轴对齐线段。
 *
 * pdfjs 的 constructPath 参数形状是 `[ops, 立即参数, 变换后的点]`：最后一个数组
 * 才是「每条指令消耗若干个点」的扁平坐标。按这个形状走，而不是把参数当成
 * 一整条扁平坐标数组（那样一条框线都取不到）。
 *
 * 只有被**描边**过的路径才算框线：填充的矩形通常是单元格底色，不是表格边。
 */
function collectRules(fnArray: number[], argsArray: (unknown[] | null)[], opts: Required<ExtractOptions>): Rule[] {
  const o = opts.ops;
  const rules: Rule[] = [];
  let pending: Rule[] = [];
  let polyline: { x: number; y: number }[] = [];
  let startPt: { x: number; y: number } | null = null;

  const addSegment = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length < opts.minRuleLength) return;
    const horizontal = Math.abs(a.y - b.y) <= opts.axisTolerance;
    const vertical = Math.abs(a.x - b.x) <= opts.axisTolerance;
    if (horizontal && !vertical) {
      pending.push({ x1: Math.min(a.x, b.x), y1: a.y, x2: Math.max(a.x, b.x), y2: a.y });
    } else if (vertical && !horizontal) {
      pending.push({ x1: a.x, y1: Math.min(a.y, b.y), x2: a.x, y2: Math.max(a.y, b.y) });
    }
  };

  const flushPolyline = () => {
    for (let i = 1; i < polyline.length; i++) addSegment(polyline[i - 1], polyline[i]);
    polyline = [];
    startPt = null;
  };

  const commit = () => {
    flushPolyline();
    for (const r of pending) rules.push(r);
    pending = [];
  };

  const discard = () => {
    pending = [];
    polyline = [];
    startPt = null;
  };

  const walk = (ops: number[], coords: number[]) => {
    let p = 0;
    const takePoints = (n: number): { x: number; y: number }[] => {
      const out: { x: number; y: number }[] = [];
      for (let i = 0; i < n; i++) {
        if (p + 1 >= coords.length) return out;
        out.push({ x: coords[p], y: coords[p + 1] });
        p += 2;
      }
      return out;
    };

    for (const op of ops) {
      if (op === o.moveTo) {
        const pts = takePoints(1);
        if (!pts.length) continue;
        flushPolyline();
        startPt = pts[0];
        polyline = [pts[0]];
      } else if (op === o.lineTo) {
        const pts = takePoints(1);
        if (pts.length) polyline.push(pts[0]);
      } else if (op === o.curveTo) {
        const pts = takePoints(3);
        if (pts.length === 3) polyline.push(pts[2]);
      } else if (op === o.curveTo2 || op === o.curveTo3) {
        const pts = takePoints(2);
        if (pts.length === 2) polyline.push(pts[1]);
      } else if (op === o.rectangle) {
        const pts = takePoints(2);
        if (pts.length !== 2) continue;
        const [a, b] = pts;
        const x1 = Math.min(a.x, b.x);
        const x2 = Math.max(a.x, b.x);
        const y1 = Math.min(a.y, b.y);
        const y2 = Math.max(a.y, b.y);
        for (const seg of [
          { x1, y1, x2, y2: y1 },
          { x1, y1: y2, x2, y2 },
          { x1, y1, x2: x1, y2 },
          { x1: x2, y1, x2, y2 },
        ]) {
          const length = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);
          if (length >= opts.minRuleLength) pending.push(seg);
        }
      } else if (op === o.closePath) {
        if (startPt && polyline.length) polyline.push({ ...startPt });
      }
    }
  };

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const raw = argsArray[i];
    const args = Array.isArray(raw) ? raw : [];

    if (fn === o.constructPath) {
      // [ops, 立即参数, 变换后的点]
      const ops = args[0];
      const coords = args[args.length - 1];
      if (Array.isArray(ops) && Array.isArray(coords)) walk(ops as number[], coords as number[]);
    } else if (fn === o.moveTo || fn === o.lineTo || fn === o.curveTo || fn === o.curveTo2 || fn === o.curveTo3) {
      walk([fn], args as number[]);
    } else if (fn === o.rectangle) {
      walk([fn], args as number[]);
    } else if (o.strokedOps.includes(fn)) {
      commit();
    } else if (o.fillOps.includes(fn)) {
      // 填充但不描边：单元格底色，不是边线
      discard();
    }
  }
  return dedupeRules(rules);
}

/** 同一条线常常被重复描边（PDF 里一个矩形既画边又画底），去重避免网格计数翻倍 */
function dedupeRules(rules: Rule[]): Rule[] {
  const seen = new Set<string>();
  const out: Rule[] = [];
  for (const r of rules) {
    const key = [r.x1, r.y1, r.x2, r.y2].map((n) => n.toFixed(1)).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

export async function extractPageText(page: PdfPageLike, opts: ExtractOptions): Promise<PageText> {
  const cfg = { ...DEFAULTS, ...opts };
  const view = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const rawItems = toRawItems(content.items);

  // 只兜 getOperatorList 本身：collectRules 里的编程错误要被暴露出来，不能被当成「这页没有框线」
  let opList: Awaited<ReturnType<PdfPageLike['getOperatorList']>> | null = null;
  try {
    opList = await page.getOperatorList();
  } catch {
    opList = null;
  }
  const rules: Rule[] = opList ? collectRules(opList.fnArray, opList.argsArray, cfg) : [];

  const lines: TextLine[] = groupLines(rawItems);
  return {
    hasTextLayer: lines.length > 0,
    pageWidth: view.width,
    pageHeight: view.height,
    lines,
    rules,
  };
}
