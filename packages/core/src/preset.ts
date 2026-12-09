/**
 * 画质档：从「用户盲选」到「按页判」。
 *
 * 现状是四档由顶栏下拉手选、整批单值：选高了，一页短段落用 accurate 要多等好几倍
 * （prefill 随像素超线性增长，约 950 token/MP）；选低了，手写页、密集公式页结果不可用
 * （capability-gaps G13）。这里给一个**只看页面自身特征**的判定函数：
 *
 *   - 有文本层：字数少且没有表格/公式 → fast；公式密集或区域多 → accurate；其余 standard
 *   - 没有文本层（扫描件/照片）：大页且密集 → accurate；其余 standard
 *
 * 刻意不做的：不猜「是不是手写」。模型不输入这个信息，猜错就得整页重跑，
 * 比升一档更贵；手写页交给退化后的升档（G9）兜底。
 *
 * 换档在桌面端意味着重启 sidecar，所以调用方必须**按档位分桶**处理：
 * 一批页里每页都换一次档，比不自动选档还慢。
 */

export const PRESET_ORDER = ['fast', 'standard', 'accurate', 'extreme'] as const;
export type PresetId = (typeof PRESET_ORDER)[number];

/** 与 apps/desktop/src/main.ts 的 PRESETS 同源：这里的值只用来排序与展示 */
export const PRESET_TOKENS: Record<PresetId, number> = {
  fast: 1024,
  standard: 2560,
  accurate: 6144,
  extreme: 12288,
};

export function isPreset(id: string): id is PresetId {
  return (PRESET_ORDER as readonly string[]).includes(id);
}

/** 升一档；已经是最高档返回 null（调用方据此避免无意义的重启） */
export function nextPreset(id: string): PresetId | null {
  const i = PRESET_ORDER.indexOf(id as PresetId);
  if (i < 0) return 'standard';
  return i + 1 < PRESET_ORDER.length ? PRESET_ORDER[i + 1] : null;
}

export interface PageFeature {
  /** 页面像素面积（百万像素）；拿不到时省略 */
  megapixels?: number;
  /** 文本层字数；没有文本层就是 0 */
  textChars?: number;
  /** 需要局部识别的区域数（表格 + 公式） */
  crops?: number;
  /** 文本层里数学符号的占比（0–1） */
  mathRatio?: number;
  /** 纯图片页（扫描件、照片、截图） */
  imageOnly?: boolean;
}

/** 短页阈值：中文字符。低于它的整页正文一屏就能看完，2560 token 是浪费 */
const SHORT_PAGE_CHARS = 300;
/** 公式密集：数学符号占全部字符的 3% 以上（一页两三条行内公式就够） */
const MATH_HEAVY = 0.03;
/** 区域多：一页 3 个以上表格/公式裁片，说明这页排版密集 */
const MANY_CROPS = 3;
/** 大页：2 MP 以上（1600 长边的一页 A4 约 1.5 MP） */
const BIG_PAGE_MEGAPIXELS = 2.2;

export function autoPreset(f: PageFeature): PresetId {
  const chars = f.textChars ?? 0;
  const crops = f.crops ?? 0;
  const math = f.mathRatio ?? 0;
  const mp = f.megapixels ?? 0;

  if (f.imageOnly || chars === 0) {
    // 没有文本层就无从判断字号与公式密度，只能按像素量：大页细节多，给小档会糊
    return mp >= BIG_PAGE_MEGAPIXELS ? 'accurate' : 'standard';
  }

  if (math >= MATH_HEAVY || crops >= MANY_CROPS) return 'accurate';
  if (chars <= SHORT_PAGE_CHARS && crops === 0) return 'fast';
  return 'standard';
}

/**
 * 整批算一个档位，而不是逐页各算一个。
 *
 * 换 preset 必然重启 sidecar，逐页换档就是逐页重启 —— 一批混合页会比不换档更慢。
 * 所以 auto 的粒度是「一次识别」：取批内各页档位的众数，票数相同时取更高的一档
 * （宁可为难页多花时间，也不要让它欠采样）。
 */
export function autoPresetForBatch(features: PageFeature[]): PresetId {
  if (!features.length) return 'standard';
  const votes = new Map<PresetId, number>();
  for (const f of features) {
    const p = autoPreset(f);
    votes.set(p, (votes.get(p) ?? 0) + 1);
  }
  let best: PresetId = 'standard';
  let bestCount = -1;
  for (const [p, n] of votes) {
    const higher = PRESET_ORDER.indexOf(p) > PRESET_ORDER.indexOf(best);
    if (n > bestCount || (n === bestCount && higher)) {
      best = p;
      bestCount = n;
    }
  }
  return best;
}

/**
 * 按档位分桶：同档的页放一起跑，一批最多重启一次 sidecar
 * （capability-gaps G13 的最小形态 —— 不重启换 imageMaxTokens 要先解 sidecar 生命周期）。
 */
export function bucketByPreset<T>(items: T[], presetOf: (t: T) => string): { preset: PresetId; items: T[] }[] {
  const map = new Map<PresetId, T[]>();
  for (const item of items) {
    const raw = presetOf(item);
    const preset: PresetId = isPreset(raw) ? raw : 'standard';
    const list = map.get(preset) ?? [];
    list.push(item);
    map.set(preset, list);
  }
  // 顺序固定：同一批的跑法不随 Map 插入顺序漂移，日志与耗时可比
  return PRESET_ORDER.filter((p) => map.has(p)).map((p) => ({ preset: p, items: map.get(p)! }));
}
