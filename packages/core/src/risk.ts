/**
 * 页级风险信号。
 *
 * 产品原来没有任何「这一页可能不对」的信号：模型不吐置信度、不吐坐标，
 * 管线只能假定每页都对，把「哪页该重做」整个推给用户一页页肉眼看
 * （capability-gaps G8）。这里把**已经存在的**几路信号合成一个分数：
 *
 *   1. 退化守卫命中（packages/postprocess/degeneration）—— 已有；
 *   2. finish_reason = length —— 已有；
 *   3. 重试次数 —— attempts 里已有；
 *   4. 输出长度与页面文本量的比值 —— 异常短 = 疑似漏段；
 *   5. 文本层交叉校验 —— 页面上的汉字有多大比例出现在结果里（只看汉字集合，
 *      不看顺序：这句是「有没有整块漏掉」，不是「有没有错字」）。
 *
 * 刻意不做的事：不猜「哪个字错了」（模型不吐坐标，猜出来也无法定位），
 * 不给「准确率」这种没有依据的数。分数只用于排序与提示，用户仍可无视它导出。
 *
 * 每个信号对应一种**不同的**失败形态，别把它们混成一句「可能错了」：
 *   - 近空输出 + 有文本层 → 整页漏识别（文本层证明这页真有一整页字，结果却是空的）；
 *   - 近空输出 + 没有文本层 → 只记弱分：扫描件里的空白页、签字页、整页图本来就该几乎没字，
 *     「没有文本层」本身不是错误信号，它就是扫描件；
 *   - degenerated → 模型陷入重复，内容被自己截断；
 *   - finish_reason=length → 预算不够（设置问题，不是模型看错）；
 *   - attempts>1 → 这页前向走过不止一次，说明前面失败过（信号最弱）；
 *   - 输出远短于文本层 / 汉字覆盖率低 → 整块漏段，或整段被跳过；
 *   - baselineChars → 同批里异常短（单页识别时没有这个信号）。
 */
import type { PageResult } from './pipeline.ts';

export type RiskLevel = 'ok' | 'watch' | 'high';

export interface RiskSignal {
  /** 0–1，越大越可疑 */
  score: number;
  level: RiskLevel;
  /** 人话原因，直接显示在结果区 */
  reasons: string[];
}

export interface RiskInput {
  markdown: string;
  degenerated: boolean;
  finishReason: string;
  attempts: number;
  /**
   * 这一页文本层的字数。**null/undefined 表示这页没有文本层**（扫描件、图片页），
   * 不等于「这页有 0 个字」：没有文本层时我们对页面本来有多少内容一无所知，
   * 不能用它反推「输出近空=漏识别」。
   */
  pageTextChars?: number | null;
  /** 这一页文本层的汉字集合（去重后拼起来即可） */
  pageHan?: string | null;
  /** 同批页的输出字数中位数：单页识别时没有，跳过该信号 */
  baselineChars?: number | null;
  source?: 'ocr' | 'textlayer';
}

/** 页面汉字出现在结果里的比例；页面汉字太少时返回 null（样本不够，不给结论） */
export function hanCoverage(pageHan: string | null | undefined, markdown: string): number | null {
  if (!pageHan) return null;
  const uniq = [...new Set(pageHan)];
  if (uniq.length < 20) return null;
  const present = new Set(markdown);
  let hit = 0;
  for (const ch of uniq) if (present.has(ch)) hit++;
  return hit / uniq.length;
}

/** 阈值只有两个：≥0.5 高、≥0.25 留意。低于 0.25 一律当干净页，避免人人都是黄标 */
export const RISK_HIGH = 0.5;
export const RISK_WATCH = 0.25;

/**
 * 二次采样「两次结果差异大」的门槛（G12）。
 *
 * 同一页用低预算再跑一次，两次都该说出同样的字；相似度掉到 0.7 以下，
 * 说明模型对这页的读法在摇摆，这一页的人工核对优先级最高。
 * 校准与 UI 必须共用这一个值：界面按自己的数字标黄、管线按另一个数字告警，
 * 会出现「列表里没标、结果里却说一致性偏低」。
 */
export const SAMPLE_AGREE_MIN = 0.7;

export function assessRisk(input: RiskInput): RiskSignal {
  const chars = input.markdown.replace(/\s/g, '').length;
  let score = 0;
  const reasons: string[] = [];

  // 页面本来有多少字，决定「近空输出」能不能算异常。
  const pageChars = input.pageTextChars ?? null;

  // 近空页：只有「页面确实有一整页字」时才是漏识别。
  // 有文本层且字数够（≥40）= 硬信号；没有文本层 = 软信号，单独不够黄标（阈值 0.25），
  // 只有和「比同批其它页短很多」(+0.2) 叠加才提级 —— 扫描件里的空白页、签字页、
  // 整页图本来就该几乎没字，把它们一律标黄等于让每份扫描件都有假警报。
  if (chars < 10) {
    if (pageChars !== null && pageChars >= 40) {
      score += 0.45;
      reasons.push('这一页几乎没有输出内容');
    } else if (pageChars === null) {
      score += 0.2;
      reasons.push('这一页几乎没有输出内容（没有文本层可比对，可能是整页图或空白页）');
    }
  }
  if (input.degenerated) {
    score += 0.5;
    reasons.push('输出出现重复片段，内容可能不完整');
  }
  if (input.finishReason === 'length') {
    score += 0.3;
    reasons.push('输出被 token 上限截断');
  }
  if (input.attempts > 1) {
    // 没有文本层时「重试过」说明不了什么：扫描件本来就可能要重跑一次，
    // 而这条 +0.1 会和「比同批短」的 +0.2 叠加，把空白页/签字页稳稳推进黄标。
    if (pageChars !== null) {
      score += 0.1;
      reasons.push(`经过 ${input.attempts - 1} 次重试才出结果`);
    }
  }

  if (pageChars && pageChars >= 80 && chars < pageChars * 0.55) {
    score += 0.3;
    reasons.push(`输出 ${chars} 字，明显少于本页文本层的 ${pageChars} 字（疑似漏段）`);
  }

  const cov = hanCoverage(input.pageHan, input.markdown);
  if (cov !== null && cov < 0.6) {
    score += 0.35;
    reasons.push(`本页文本层只有 ${Math.round(cov * 100)}% 的汉字出现在结果里（疑似漏段或看错字）`);
  }

  const base = input.baselineChars ?? null;
  if (base && base >= 150 && chars < base * 0.45 && pageChars !== null) {
    score += 0.2;
    reasons.push(`比同批其它页短很多（${chars} 字 vs 中位 ${base} 字）`);
  }

  score = Math.round(Math.min(1, score) * 100) / 100;
  const level: RiskLevel = score >= RISK_HIGH ? 'high' : score >= RISK_WATCH ? 'watch' : 'ok';
  return { score, level, reasons };
}

/**
 * 两段文字的相似度（Sørensen–Dice 二元组系数，0–1）。
 *
 * 给「同一页再跑一次、两次结果差多少」用（capability-gaps G12）。用二元组而不是
 * 编辑距离：不求最小编辑脚本，只求一个稳定的「像不像」，且线性复杂度，
 * 一页几千字也是微秒级。
 */
export function textSimilarity(a: string, b: string): number {
  const norm = (s: string) => s.replace(/\s+/g, '');
  const x = norm(a);
  const y = norm(b);
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return x === y ? 1 : 0;

  const grams = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) {
    const g = x.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let hit = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.slice(i, i + 2);
    const n = grams.get(g) ?? 0;
    if (n > 0) {
      hit++;
      grams.set(g, n - 1);
    }
  }
  const total = x.length - 1 + (y.length - 1);
  return total > 0 ? (2 * hit) / total : 0;
}

/** 同批页的输出字数中位数（偶数个取中间两个的均值，取整） */export function medianChars(values: number[]): number | null {
  const xs = values.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (xs.length < 3) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : Math.round((xs[mid - 1] + xs[mid]) / 2);
}

/**
 * 给一批结果补上「比同批短很多」这一路信号。
 *
 * 单页识别时天然没有同批可比，所以这一步是可选的；批内比较也只在≥3 页时才做，
 * 两页之间比大小没有统计意义。
 */
export function withBatchBaseline(results: PageResult[]): PageResult[] {
  const base = medianChars(results.map((r) => r.markdown.replace(/\s/g, '').length));
  if (base === null) return results;
  return results.map((r) => {
    if (!r.risk) return r;
    const chars = r.markdown.replace(/\s/g, '').length;
    if (chars >= base * 0.45) return r;
    const extra = `比同批其它页短很多（${chars} 字 vs 中位 ${base} 字）`;
    if (r.risk.reasons.includes(extra)) return r;
    const score = Math.round(Math.min(1, r.risk.score + 0.2) * 100) / 100;
    return {
      ...r,
      risk: {
        score,
        level: score >= RISK_HIGH ? 'high' : score >= RISK_WATCH ? 'watch' : 'ok',
        reasons: [...r.risk.reasons, extra],
      },
    };
  });
}
