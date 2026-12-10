/**
 * 结果的「最小编辑 + 可回滚」。
 *
 * 用户遇到模型错一个字，只能导出到 Word 里改、改完再导一遍（capability-gaps G22）。
 * 这里给 PageResult 一个修订概念：每改一次记一条「在哪个位置删了多少、插了什么」，
 * 而不是整篇替换 —— 整篇替换既看不出改了什么，也没法在重新识别后重放。
 *
 * 契约与 online-verify 的 `revisions` 同构（最小编辑 + 唯一定位 + 从 raw 回滚），
 * 那份 spec 否决的是「在线校验默认开启」，没有否决「手工编辑 + 可回滚」；
 * 手工编辑反而是它的前置：数据模型里先有修订，将来接任何校验器都不用改结构。
 */

export interface Revision {
  /** 相对**当前文本**的起始下标；按数组顺序依次应用 */
  at: number;
  /** 删除的字符数 */
  del: number;
  /** 插入的内容 */
  ins: string;
}

export interface RevisionState {
  /** 首次编辑前的原文（回滚目标）；没编辑过就是 undefined */
  base?: string;
  revisions?: Revision[];
}

function commonPrefix(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i++;
  return i;
}

function commonSuffix(a: string, b: string, prefix: number): number {
  const max = Math.min(a.length, b.length) - prefix;
  let i = 0;
  while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

/**
 * 两次文本之间的**单段**最小编辑。
 *
 * 只表达一段连续变化（改一个字、删一段、粘一段）。多处分散修改会退化成一整段
 * 覆盖 —— 这在「记录我改了什么」上是可接受的近似，也保证重放一定等价。
 * 完全相同时返回 null。
 */
export function diffRevision(before: string, after: string): Revision | null {
  if (before === after) return null;
  const prefix = commonPrefix(before, after);
  const suffix = commonSuffix(before, after, prefix);
  const del = before.length - prefix - suffix;
  const ins = after.slice(prefix, after.length - suffix);
  return { at: prefix, del, ins };
}

/** 依次重放修订，得到当前文本 */
export function applyRevisions(base: string, revisions: Revision[]): string {
  let out = base;
  for (const r of revisions) {
    const at = Math.max(0, Math.min(r.at, out.length));
    out = out.slice(0, at) + r.ins + out.slice(Math.min(at + r.del, out.length));
  }
  return out;
}

/**
 * 记一次编辑。
 *
 * @param current 当前展示的文本
 * @param next 用户改完的文本
 * @param state 已有的修订状态（首次编辑时 base 为空，用 current 作基准）
 */
export function revise(
  current: string,
  next: string,
  state: RevisionState = {}
): { markdown: string; base: string; revisions: Revision[] } {
  const base = state.base ?? current;
  const revisions = [...(state.revisions ?? [])];
  const delta = diffRevision(current, next);
  if (delta) revisions.push(delta);
  // 以重放结果为准：即使某次 diff 退化成一整段覆盖，展示与记录也不会不一致
  const replayed = applyRevisions(base, revisions);
  return { markdown: replayed, base, revisions };
}

/** 还原到首次编辑前的原文 */
export function revert(state: RevisionState, fallback: string): { markdown: string; base: string; revisions: Revision[] } {
  const base = state.base ?? fallback;
  return { markdown: base, base, revisions: [] };
}

/** 改过没有：界面据此显示「已修订」徽标 */
export function isRevised(state: RevisionState): boolean {
  return (state.revisions?.length ?? 0) > 0;
}
