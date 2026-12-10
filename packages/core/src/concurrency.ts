/**
 * 并发按页复杂度分桶。
 *
 * 实测结论（docs/M4.md）：「并发只对 prefill 密集的大页有效（1.59×），短页反而更慢」。
 * 现在的并发是 `min(parallel, 页数, 4)` 一个数管全批：默认 1 路跑 100 页短段落，
 * 把本来能并行的时间浪费掉；手调到 4 又会在大页上互相拖慢（capability-gaps G16）。
 *
 * 这里只做**排队策略**：把一批页按「这一页值不值得并行」分成两桶，分别用不同并发。
 * 不动 sidecar 的槽位配置（那是启动参数，改一次要重启）：桶内并发不超过已启动的槽数，
 * 短页那桶按 1 路喂，长页那桶按槽数喂。
 */

export type Weight = 'light' | 'heavy';

export interface Weighted<T> {
  item: T;
  weight: Weight;
}

/**
 * 重页判据：输出会长、prefill 会重的那一类。
 *
 * 优先用输出侧证据（文本层字数），没有时退回像素面积 —— 扫描件只能看像素。
 * 阈值刻意偏保守：把短页误判成重页只会让它慢一点，反过来会让整批互相拖。
 */
export function pageWeight(f: { textChars?: number; megapixels?: number; crops?: number }): Weight {
  if ((f.crops ?? 0) >= 2) return 'heavy';
  if ((f.textChars ?? 0) >= 600) return 'heavy';
  if ((f.megapixels ?? 0) >= 2.2) return 'heavy';
  return 'light';
}

export function bucketByWeight<T>(items: T[], weightOf: (t: T) => Weight): { light: T[]; heavy: T[] } {
  const light: T[] = [];
  const heavy: T[] = [];
  for (const item of items) (weightOf(item) === 'heavy' ? heavy : light).push(item);
  return { light, heavy };
}

/**
 * 每一桶用多少路。
 *
 * 轻页固定 1 路：它们的耗时由固定开销主导，并行只会互相抢 CPU 解码。
 * 重页用满槽位，但不超过 4（A770 16G 上 4 槽约 8G 显存，再高会 OOM）。
 */
export function concurrencyFor(weight: Weight, slots: number): number {
  const max = Math.max(1, Math.min(slots, 4));
  return weight === 'heavy' ? max : 1;
}
