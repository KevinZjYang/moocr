/**
 * 列表与选择的状态模型：文件组 → 页（见 docs/compose/spec/usability.md S2.1）。
 *
 * 这里刻意不碰 React，也不 import './pdf'（它带 Vite 专属的 worker `?url` 导入）：
 * 分组、可见顺序、选中范围、识别范围、导出范围的判定都是纯函数，
 * 能直接在 node 里对着反例跑 —— see apps/renderer/test/run.ts。
 */
import type { PageStructure } from '../../../packages/layout/src/types.ts';
import type { PageText } from '../../../packages/textlayer/src/index.ts';
import { revise, revert } from '../../../packages/core/src/revisions.ts';
import { SAMPLE_AGREE_MIN } from '../../../packages/core/src/risk.ts';

export interface PageTimings {
  wallMs: number;
  promptTokens: number | null;
  cachedTokens: number | null;
  predictedTokens: number | null;
  prefillTps: number | null;
  decodeTps: number | null;
}

export interface Attempt {
  task: string;
  finishReason: string;
  chars: number;
  degenerated: boolean;
  wallMs: number;
}

/** 主进程 identify 回传的一页结果（与 core 的 PageResult 相比多了缓存与文本层标记） */
export interface PageResult {
  file: string;
  task: string;
  markdown: string;
  summary: {
    chars: number;
    lines: number;
    nonEmpty: number;
    headings: number;
    latexBlocks: number;
    inlineLatex: number;
    tables: number;
  };
  timings: PageTimings;
  attempts: Attempt[];
  finishReason: string;
  degenerated: boolean;
  warnings: string[];
  json?: unknown;
  cached?: boolean;
  /** 本页正文来源：OCR / PDF 文本层（文本层页只有表格与公式走模型） */
  source?: 'ocr' | 'textlayer';
  patchSummary?: { tables: number; formulas: number; failed: number };
  /** 产出这一页时实际用的档位（自动选档 / 升档后与请求上的不同） */
  preset?: string;
  /** 页级风险信号（G8） */
  risk?: { score: number; level: 'ok' | 'watch' | 'high'; reasons: string[] };
  /** 二次采样两次结果的相似度（0–1）；没开、不支持或第二次失败时没有这个字段 */
  sampleAgreement?: number;
  /** 手工修订（G22）：base 是首次编辑前的原文 */
  revisions?: { at: number; del: number; ins: string }[];
  base?: string;
  raw?: string;
}

export type PageStatus = 'idle' | 'loading' | 'running' | 'done' | 'error';

export interface PageItem {
  /** 全局唯一，也是 React key */
  key: string;
  /** 所属文件绝对路径：图片要靠它让主进程从磁盘读图 */
  path: string;
  /** 发给主进程的 label，必须全局唯一（结果按它回填） */
  label: string;
  /** 行内显示名：图片 = 文件名，PDF 页 = `p3` */
  name: string;
  pageNo?: number;
  dataUrl?: string;
  /** 位图像素尺寸（PDF 页渲染结果）；按页估算复杂度时用 */
  width?: number;
  height?: number;
  /** PDF 页的结构提示（文本层 + 内嵌图），导出时用于还原标题层级与图表 */
  structure?: PageStructure;
  /** PDF 页的文本层；与 structure 共用同一份行数据 */
  textLayer?: PageText;
  /** 文本层页里需要局部 OCR 的区域，图已裁好 */
  crops?: { kind: 'table' | 'formula'; rect: { x: number; y: number; width: number; height: number }; dataUrl: string }[];
  /**
   * 这一页用哪条路：`text` = 用 PDF 文本层拼正文，`ocr` = 整页送给模型。
   * 不填就跟随工具栏的全局开关（见 `usesTextLayer`）。
   */
  pageMode?: 'text' | 'ocr';
  /**
   * 上一次跑文本层时被判定不可用、已改走 OCR 的原因。
   * 左栏据此标「转 OCR」——用户得知道这页为什么没走文本层。
   */
  textLayerFallback?: string;
  /**
   * 位图不在内存里，滚到跟前再向已打开的 PDF 要（G24）。
   * 200 页 PDF 全留位图要几百 MB，而用户一次只看一两页。
   */
  needsBitmap?: boolean;
  /** 手动框选区域的识别结果（G14）：只取框内内容，token 远低于整页 */
  regionResult?: {
    rect: { x: number; y: number; width: number; height: number };
    task: 'table' | 'formula';
    markdown: string;
    promptTokens: number | null;
  };
  result?: PageResult;
  error?: string;
  status: PageStatus;
  /** 产出当前 result 时用的任务与预设，用来判断结果是否过期 */
  resultTask?: string;
  resultPreset?: string;
}

export interface FileGroup {
  /** 文件绝对路径 */
  id: string;
  path: string;
  name: string;
  kind: 'image' | 'pdf';
  collapsed: boolean;
  /** PDF 逐页渲染中；图片恒为 null */
  loading: { done: number; total: number | null } | null;
  error?: string;
  pages: PageItem[];
  /** PDF 的文档真实页数；图片与打不开的文件为 undefined */
  totalPages?: number;
  /**
   * 文档页数超过单次载入上限，列表里只有前 N 页。
   * 必须显性告诉用户 —— 静默截断等于让他交出少了三分之一的稿子（capability-gaps G2）。
   */
  truncated?: boolean;
}

export type Scope = 'all' | 'group' | 'selection';

/** 一页的 key：同一文件内按页号区分，图片用 0 */
export function pageKey(groupId: string, pageNo?: number): string {
  return `${groupId}#${pageNo ?? 0}`;
}

/**
 * 发给主进程的 label。
 *
 * 原先 PDF 用 `baseName(p) p${n}`：两个同名 PDF 放不同目录会得到相同 label，
 * 而结果是按 `result.file` 回填的，此时会串页。带上完整路径即不可能撞。
 */
export function pageLabel(path: string, pageNo?: number): string {
  return pageNo === undefined ? path : `${path} · p${pageNo}`;
}

/** 结果不是用当前设置跑出来的 —— 界面要提示重跑 */
export function isStale(p: PageItem, task: string, preset: string): boolean {
  // 自动选档时每页的档位本来就不同，没有「过期」可言
  if (preset === 'auto') return p.status === 'done' && !!p.result && p.resultTask !== task;
  return p.status === 'done' && !!p.result && (p.resultTask !== task || p.resultPreset !== preset);
}

/** 待识别：没跑过、失败过、或结果过期 */
export function isPending(p: PageItem, task: string, preset: string): boolean {
  return p.status === 'idle' || p.status === 'error' || isStale(p, task, preset);
}

/**
 * 这一页该不该用 PDF 文本层。
 *
 * 默认**不用**（工具栏「文本层」开关默认关）：文本层看似正常、字却全错的情况
 * 无法自动识别（详见 docs/compose/spec/textlayer-first.md S2.11），只能由用户显式开启。
 * 单页的 `pageMode` 优先于全局开关。
 */
export function usesTextLayer(p: PageItem, textLayerMode: boolean): boolean {
  return p.pageMode ? p.pageMode === 'text' : textLayerMode;
}

/**
 * 二次采样两次结果差异大的相似度（0–1）；不是这种页就返回 null。
 *
 * 阈值与管线共用 `SAMPLE_AGREE_MIN`：左栏按一个数标、结果区按另一个数告警，
 * 用户会看到「列表里没标，结果里却说这页不稳」。
 * 需重跑的页不标：它反正要重做，再叠一个「不稳」只会让人分不清先看哪个。
 */
export function sampleUnstable(p: PageItem, task: string, preset: string): number | null {
  const agree = p.result?.sampleAgreement;
  if (agree === undefined || agree >= SAMPLE_AGREE_MIN) return null;
  if (isStale(p, task, preset)) return null;
  return agree;
}

/** 折叠的组不参与可见顺序：键盘导航与 Shift 范围选中都以它为准 */
export function flattenVisible(groups: FileGroup[]): PageItem[] {
  const out: PageItem[] = [];
  for (const g of groups) if (!g.collapsed) out.push(...g.pages);
  return out;
}

/** 全部页（含折叠组），导出与统计用 */
export function flattenAll(groups: FileGroup[]): PageItem[] {
  const out: PageItem[] = [];
  for (const g of groups) out.push(...g.pages);
  return out;
}

export interface VisibleBlock {
  group: FileGroup;
  page: PageItem;
}

/** 中栏与右栏要按同一份顺序堆叠，锚点才对得上 */
export function visibleBlocks(groups: FileGroup[]): VisibleBlock[] {
  const out: VisibleBlock[] = [];
  for (const g of groups) if (!g.collapsed) for (const p of g.pages) out.push({ group: g, page: p });
  return out;
}

export function labelIndex(groups: FileGroup[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const g of groups) for (const p of g.pages) map.set(p.label, p.key);
  return map;
}

export interface GroupStats {
  total: number;
  done: number;
  pending: number;
  failed: number;
  running: number;
  stale: number;
  /** 二次采样差异大的页数：组头据此说「这个文件里有几页要核对」 */
  unstable: number;
}

export function groupStats(group: FileGroup, task: string, preset: string): GroupStats {
  const s: GroupStats = {
    total: group.pages.length,
    done: 0,
    pending: 0,
    failed: 0,
    running: 0,
    stale: 0,
    unstable: 0,
  };
  for (const p of group.pages) {
    if (p.status === 'running' || p.status === 'loading') s.running++;
    else if (p.status === 'error') s.failed++;
    else if (p.status === 'done' && p.result) {
      s.done++;
      if (isStale(p, task, preset)) s.stale++;
      if (sampleUnstable(p, task, preset) !== null) s.unstable++;
    }
    if (isPending(p, task, preset)) s.pending++;
  }
  return s;
}

export function toggleSelection(sel: Set<string>, key: string): Set<string> {
  const next = new Set(sel);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** Shift 范围选中：按可见顺序的下标闭区间，其余已选项保留 */
export function selectRange(sel: Set<string>, order: PageItem[], fromKey: string, toKey: string): Set<string> {
  const a = order.findIndex((p) => p.key === fromKey);
  const b = order.findIndex((p) => p.key === toKey);
  if (a < 0 || b < 0) return new Set(sel);
  const next = new Set(sel);
  for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(order[i].key);
  return next;
}

export function selectGroup(sel: Set<string>, group: FileGroup, on: boolean): Set<string> {
  const next = new Set(sel);
  for (const p of group.pages) {
    if (on) next.add(p.key);
    else next.delete(p.key);
  }
  return next;
}

/** 组头 checkbox 的三态：全选 / 部分选中（indeterminate） */
export function groupSelection(sel: Set<string>, group: FileGroup): { all: boolean; partial: boolean } {
  let picked = 0;
  for (const p of group.pages) if (sel.has(p.key)) picked++;
  return { all: group.pages.length > 0 && picked === group.pages.length, partial: picked > 0 && picked < group.pages.length };
}

export interface ScopePlan {
  scope: Scope;
  /** 范围内的页，排除正在跑的 */
  pages: PageItem[];
  /** 其中待识别的（没跑过 / 失败 / 结果过期） */
  pending: PageItem[];
  /** 按钮实际执行的集合：有 pending 就跑 pending，否则全部重跑 */
  targets: PageItem[];
}

/**
 * 解析识别范围。三个入口（工具栏、组头、单页）共用一套判定，
 * 避免「识别」与「重跑」在三个地方各长一套语义。
 */
export function planScope(
  groups: FileGroup[],
  sel: Set<string>,
  scope: Scope,
  task: string,
  preset: string,
  groupId?: string
): ScopePlan {
  let pages: PageItem[];
  if (scope === 'group') pages = groups.find((g) => g.id === groupId)?.pages ?? [];
  else if (scope === 'selection') pages = flattenAll(groups).filter((p) => sel.has(p.key));
  else pages = flattenAll(groups);

  pages = pages.filter((p) => p.status !== 'running' && p.status !== 'loading');
  const pending = pages.filter((p) => isPending(p, task, preset));
  return { scope, pages, pending, targets: pending.length > 0 ? pending : pages };
}

/** 键盘 / 点击导航：可见顺序上的一步 */
export function moveActive(order: PageItem[], key: string | null, action: 'prev' | 'next' | 'first' | 'last'): string | null {
  if (order.length === 0) return null;
  if (action === 'first') return order[0].key;
  if (action === 'last') return order[order.length - 1].key;
  const i = key ? order.findIndex((p) => p.key === key) : -1;
  if (i < 0) return action === 'prev' ? order[0].key : order[0].key;
  const j = action === 'prev' ? i - 1 : i + 1;
  if (j < 0 || j >= order.length) return order[i].key;
  return order[j].key;
}

export interface ExportPage {
  label: string;
  markdown: string;
  pageNo?: number;
  structure?: PageStructure;
  /** 来自哪个文件：默认文件名要按它判断「是不是只有一份文件」 */
  groupId: string;
  /** 源文件名；多文件导出时用于按文件拆分并生成可辨认的输出名 */
  sourceName: string;
}

/** 导出时写进页锚点的名字：`<!-- page 3: spec.pdf p3 -->` —— 跨文件导出要能看出页属于哪份 */
export function exportLabel(p: PageItem): string {
  const file = baseName(p.path);
  return p.pageNo ? `${file} p${p.pageNo}` : file;
}

/**
 * 导出内容：按组顺序 + 页序，只取已完成的页。
 *
 * 不能沿用「插入顺序的 doneItems」：跨页续接（packages/layout）要求页是按文档顺序排的，
 * 先开 A 再开 B 再回头看 A 的另一段，插入顺序就会把页打乱。
 */
export function exportPages(groups: FileGroup[], scope: Scope, sel: Set<string>, groupId?: string): ExportPage[] {
  const pick =
    scope === 'group'
      ? groups.find((g) => g.id === groupId)?.pages ?? []
      : scope === 'selection'
        ? flattenAll(groups).filter((p) => sel.has(p.key))
        : flattenAll(groups);
  return pick
    .filter((p) => p.status === 'done' && p.result)
    .map((p) => ({
      label: exportLabel(p),
      markdown: p.result!.markdown,
      pageNo: p.pageNo,
      structure: p.structure,
      groupId: groups.find((g) => g.pages.includes(p))?.id ?? p.path,
      sourceName: groups.find((g) => g.pages.includes(p))?.name ?? baseName(p.path),
    }));
}

/**
 * 导出提示里的范围说明。
 *
 * 只在「一个文件、且导出的页数少于这个文件的总页数」时追加 —— 别的场合
 * 「共 3 页中的 3 页」只是噪声。页数小于总页数的成因有两种：PDF 超过单次载入
 * 上限被截断，或者用户只导了一部分页；两种都该让用户看见（capability-gaps G2）。
 */
export function exportRangeNote(groups: FileGroup[], exported: ExportPage[]): string {
  const ids = new Set(exported.map((p) => p.groupId));
  if (ids.size !== 1) return '';
  const g = groups.find((x) => x.id === [...ids][0]);
  if (!g || !g.totalPages || exported.length >= g.totalPages) return '';
  return `（共 ${g.totalPages} 页中的 ${exported.length} 页）`;
}

/** 导出默认文件名：只涉及一个文件就用文件名，否则按页数 */
export function exportName(groups: FileGroup[], exported: ExportPage[], groupId?: string): string {
  const single = groupId && exported.every((p) => p.groupId === groupId) ? groupId : null;
  const ids = new Set(exported.map((p) => p.groupId));
  const only = single ?? (ids.size === 1 ? [...ids][0] : null);
  if (only) {
    const g = groups.find((x) => x.id === only);
    if (g) return g.kind === 'image' ? stem(g.name) : `${stem(g.name)}-${exported.length}页`;
  }
  return `moocr-${exported.length}pages`;
}

export function baseName(p: string): string {
  const seg = p.split(/[\\/]/);
  return seg[seg.length - 1] ?? p;
}function stem(name: string): string {
  const n = baseName(name);
  const i = n.lastIndexOf('.');
  return i > 0 ? n.slice(0, i) : n;
}

export const isPdf = (p: string): boolean => /\.pdf$/i.test(p);

// ---------------------------------------------------------------- 自动选档（G13）

const MATH_SYMBOLS = /[∑∏∫∮√≤≥±×÷∞∂∇∈∉⊂⊆→←⇒⇔≈≠≡⁰¹²³⁴⁵⁶⁷⁸⁹ⁿ₀₁₂₃₄₅₆₇₈₉]/g;

/**
 * 一页的「复杂度特征」，喂给 packages/core 的 autoPreset。
 *
 * 有文本层就用文本层的字数与数学符号占比（最准）；没有就只看像素量。
 * 这里不猜手写 —— 猜错要整页重跑，比升一档更贵。
 */
export function pageFeature(p: PageItem): {
  textChars: number;
  crops: number;
  mathRatio: number;
  imageOnly: boolean;
  megapixels?: number;
} {
  const lines = p.textLayer?.lines ?? [];
  const text = lines.map((l) => l.text).join('');
  const chars = text.replace(/\s/g, '').length;
  const math = (text.match(MATH_SYMBOLS) ?? []).length;
  const mp = p.width && p.height ? (p.width * p.height) / 1_000_000 : undefined;
  return {
    textChars: chars,
    crops: p.crops?.length ?? 0,
    mathRatio: chars > 0 ? math / chars : 0,
    imageOnly: !p.textLayer?.hasTextLayer,
    ...(mp === undefined ? {} : { megapixels: mp }),
  };
}

/**
 * 本页文本层里的汉字集合（去重后拼成一个字符串）。
 *
 * 风险分用它算「结果覆盖了本页多少汉字」（G8）：漏段与看错字都不会让模型复读，
 * 只会让某些汉字从结果里消失。传比例没用 —— 那是另一件事，比的是长度。
 */
export function pageHanChars(p: PageItem): string {
  const text = (p.textLayer?.lines ?? []).map((l) => l.text).join('');
  return [...new Set(text.match(/[\u3400-\u9fff]/g) ?? [])].join('');
}

// ---------------------------------------------------------------- 搜索与跳页（G21）

/** 关键词命中的页；大小写不敏感，只搜结果正文 */
export function matchPages(groups: FileGroup[], query: string): Set<string> {
  const q = query.trim().toLowerCase();
  const hits = new Set<string>();
  if (!q) return hits;
  for (const g of groups) {
    for (const p of g.pages) {
      const text = p.result?.markdown;
      if (text && text.toLowerCase().includes(q)) hits.add(p.key);
    }
  }
  return hits;
}

/**
 * 可见页里的命中。
 *
 * 「命中几页」与「跳到下一处」必须走这一条：matchPages 连折叠组一起扫，
 * 而跳转只能在可见顺序上走，两边用不同的页集合就会出现「数得到、跳不到」。
 */
export function visibleHits(groups: FileGroup[], hits: Set<string>): PageItem[] {
  return flattenVisible(groups).filter((p) => hits.has(p.key));
}

/**
 * 「跳到第 N 页」。
 *
 * 先在本文件里找物理页号；找不到（图片文件、或该页被截断）再退回可见顺序里
 * 数第 N 个块 —— 两种理解用户都可能指，先满足更具体的那个。
 */
export function jumpTarget(groups: FileGroup[], activeKey: string | null, pageNo: number): string | null {
  if (!Number.isFinite(pageNo) || pageNo < 1) return null;
  const group = groups.find((g) => g.pages.some((p) => p.key === activeKey));
  if (group) {
    const hit = group.pages.find((p) => p.pageNo === pageNo);
    if (hit) return hit.key;
  }
  const order = flattenVisible(groups);
  return order[pageNo - 1]?.key ?? null;
}

// ---------------------------------------------------------------- 手工修订（G22）

/**
 * 记一次手工编辑。
 *
 * 修订按「最小编辑」存（位置 + 删多少 + 插什么），而不是整篇替换：
 * 整篇替换看不出改了什么，也没法在重新识别后重放。
 */
export function revisePage(p: PageItem, next: string): PageItem {
  if (!p.result) return p;
  const { markdown, base, revisions } = revise(p.result.markdown, next, {
    base: p.result.base ?? p.result.markdown,
    revisions: p.result.revisions ?? [],
  });
  return { ...p, result: { ...p.result, markdown, base, revisions } };
}

/** 还原到首次编辑前的原文 */
export function revertPage(p: PageItem): PageItem {
  if (!p.result) return p;
  const { markdown, base } = revert(
    { base: p.result.base ?? p.result.markdown, revisions: p.result.revisions ?? [] },
    p.result.markdown
  );
  return { ...p, result: { ...p.result, markdown, base, revisions: [] } };
}

/** 这一页改过没有 */
export function pageRevised(p: PageItem): boolean {
  return (p.result?.revisions?.length ?? 0) > 0;
}

// ---------------------------------------------------------------- 位图驻留（G24）

/**
 * 该淘汰哪一页的位图。
 *
 * 位图驻留上限之外的页要被释放；优先释放「离当前页最远」的，
 * 因为用户最可能滚回去看的是当前页附近。当前页与正在识别的页永远不淘汰。
 */
export function pickEviction(
  groups: FileGroup[],
  activeKey: string | null,
  keep: Set<string>,
  maxResident: number,
  /** 当前已驻留的 key（按最近使用排序，旧的在前） */
  resident: string[]
): string[] {
  const live = resident.filter((k) => !keep.has(k) && k !== activeKey);
  const excess = resident.length - maxResident;
  return excess > 0 ? live.slice(0, excess) : [];
}

/** 一页位图的渲染最多试几次 */
export const BITMAP_MAX_ATTEMPTS = 2;

/**
 * 记一次位图渲染失败后的处置。
 *
 * 必须有上限：失败后把 needsBitmap 原样写回去会改 groups，而渲染靠「依赖 groups
 * 的 effect」触发，于是同一页会自己把自己叫起来，永远渲不完也永远报不完错。
 */
export function bitmapRetry(triesSoFar: number): { tries: number; retry: boolean } {
  const tries = triesSoFar + 1;
  return { tries, retry: tries < BITMAP_MAX_ATTEMPTS };
}

/**
 * 会话恢复时这一页该是什么状态。
 *
 * 上一轮的 error 一律不继承：它可能是当次取消了打开、模型还没就绪、或文件临时
 * 读不到 —— 这些都不该在下次启动时继续显示成红的。真有毛病，这一轮按需渲染或
 * 识别时会自己再报出来，而且报的是当下的原因。
 */
export function restoredStatus(status: string | undefined): PageStatus {
  // running/loading 正常不会进快照（保存时已过滤），这里兜底是为了「手改过或旧版本
  // 留下的快照」不会让界面停在一个永远不会推进的中间态
  if (status === 'error' || status === 'running' || status === 'loading') return 'idle';
  return ((status ?? 'idle') as PageStatus) || 'idle';
}

/** 最近使用排序：刚碰过的挪到末尾，淘汰时才挑得到真正最旧的那张 */
export function touchResident(resident: string[], key: string): string[] {
  return [...resident.filter((k) => k !== key), key];
}

/**
 * 驻留表里只留还存在的页。
 *
 * 页被删了而 key 还留在表里时，pickEviction 的「超限多少」会算大，
 * 被挑中的可能是已经不存在的 key —— 真正的旧位图反而一个都淘汰不掉。
 */
export function liveResident(groups: FileGroup[], resident: string[]): string[] {
  const live = new Set(flattenAll(groups).map((p) => p.key));
  return resident.filter((k) => live.has(k));
}

/** 整组被移除后，驻留表里属于它的位图 key 一并作废 */
export function forgetResident(resident: string[], groupId: string): string[] {
  return resident.filter((k) => !k.startsWith(`${groupId}#`));
}
