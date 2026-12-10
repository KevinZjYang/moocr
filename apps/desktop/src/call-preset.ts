/**
 * `preset: 'auto'` 的**整批**解析（纯函数）。
 *
 * 换档在桌面端等于重启 sidecar，所以 auto 不能逐页解析：一页一次重启，
 * 叠加文本层裁片逐页换档时可能每页都重启一次，比不自动选档还慢。
 * 这里把整批摊平成一次判断：多数页自己需要哪一档，整批就用哪一档 ——
 * 一次调用最多因档位重启一次。
 *
 * 为什么取「过半」而不是「最费的那一页」：50 页里有一页密集公式就要全批 accurate，
 * 代价是整批慢好几倍；而真正难的那几页在退化后还有单页升档兜底（escalateEligible）。
 * 反之，过半页都需要高保真时（整本扫描件）逐页升档会把重启次数乘以页数，只能整批升。
 */
import { autoPreset, type PageFeature, type PresetId } from '../../../packages/core/src/preset.ts';

/** 过半页自己就需要高保真时，整批升到高保真 */
const ACCURATE_SHARE = 0.5;

export function resolveCallPreset(pages: PageFeature[]): PresetId {
  if (pages.length === 0) return 'standard';
  const votes = pages.map((p) => autoPreset(p));
  const accurate = votes.filter((v) => v === 'accurate').length;
  if (accurate >= votes.length * ACCURATE_SHARE) return 'accurate';
  // 只有全批都是短文本层页时才降到轻量档：有任何一页需要标准档，降档就要重跑
  if (votes.every((v) => v === 'fast')) return 'fast';
  return 'standard';
}
