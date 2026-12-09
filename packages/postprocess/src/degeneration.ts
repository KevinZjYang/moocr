/**
 * 退化（重复输出）检测。
 *
 * 依据 docs/CAPABILITY.md §3.2：正常文档 / 退化扫描 / 密集公式 / 手写页的退化率都是 0%；
 * 只有在「分布外输入（生僻字）+ text prompt」时才出现真实的连续重复
 * （实测尾部单字符连续重复 81 次，占输出 55.9%）。
 *
 * 关键教训：不能用「n-gram 出现频率」判定退化 —— 公式里
 * `\boldsymbol{k}_{[t]}^{i^\top}` 合法出现 7 次会被误判为 11.2%~17.7% 重复。
 * 必须只认「同一 n-gram 连续重复」。
 */

export interface RepeatRun {
  offset: number;
  gram: string;
  n: number;
  reps: number;
  covered: number;
}

export interface RepeatStats {
  /** 被判为连续重复的字符数 / 总字符数 */
  ratio: number;
  runs: RepeatRun[];
  degenerated: boolean;
}

export interface DetectOptions {
  maxN?: number;
  minReps?: number;
  minN?: number;
  /** ratio 超过该阈值判定为退化 */
  threshold?: number;
}

const DEFAULTS: Required<Omit<DetectOptions, 'threshold'>> = {
  maxN: 32,
  minReps: 4,
  minN: 1,
};

/**
 * 把表格标记掩码掉，用于重复判定。
 *
 * 单元格标记 `<fcel>`/`<ucel>`/`<nl>` 里的字母会混进 gram，让「四列都是 100」这种正常数据
 * 看起来像文字重复。掩码成同一个分隔符之后，`<fcel>100` 连写就退化成「100|100|100|100」，
 * hasSubstance 里再去掉数字，就不会误判了。
 */
function maskTableMarkers(text: string): string {
  return text.replace(/<\/?[a-zA-Z][^>]*>/g, '\u0001').replace(/<[a-z]cel>|<nl>/gi, '\u0001');
}

/**
 * 这个重复片段算不算"有实质内容"。
 *
 * 表格里 `<fcel>100<fcel>100<fcel>100<fcel>100` 这种「四列都是 100」是正常数据，
 * 但按"连续重复 ≥4 次"会被判成退化，进而把整张表截断（GB 55001 的工作年限表就是这么丢的）。
 * 所以：去掉数字与标点后，剩下的必须是真正的文字（汉字/字母）才算重复。
 */
function hasSubstance(gram: string): boolean {
  const bare = gram.replace(/[\s\d.,;:%+\-—–/\\()\[\]{}|]/g, '');
  return /\p{L}/u.test(bare);
}

export function detectRuns(text: string, options: DetectOptions = {}): RepeatRun[] {
  const cfg = { ...DEFAULTS, ...options };
  const masked = maskTableMarkers(text);
  const chars = [...masked];
  const runs: RepeatRun[] = [];
  let i = 0;

  while (i < chars.length) {
    let best: RepeatRun | null = null;
    for (let n = cfg.minN; n <= cfg.maxN && i + n * cfg.minReps <= chars.length; n++) {
      const gram = chars.slice(i, i + n).join('');
      let reps = 1;
      let j = i + n;
      while (j + n <= chars.length && chars.slice(j, j + n).join('') === gram) {
        reps += 1;
        j += n;
      }
      if (reps >= cfg.minReps && hasSubstance(gram)) {
        const covered = reps * n;
        if (!best || covered > best.covered) best = { offset: i, gram, n, reps, covered };
      }
    }
    if (best) {
      runs.push(best);
      i = best.offset + best.covered;
    } else {
      i += 1;
    }
  }
  return runs;
}

export function repeatStats(text: string, options: DetectOptions = {}): RepeatStats {
  const threshold = options.threshold ?? 0.05;
  const runs = detectRuns(text, options);
  const total = [...text].length || 1;
  const covered = runs.reduce((s, r) => s + r.covered, 0);
  const ratio = covered / total;
  return { ratio, runs, degenerated: ratio >= threshold };
}

/** 把退化段裁掉，保留退化前的内容（用于重试也失败时的兜底） */
export function truncateDegeneration(text: string, options: DetectOptions = {}): { text: string; cut: boolean } {
  const runs = detectRuns(text, options);
  if (runs.length === 0) return { text, cut: false };
  const first = runs.reduce((a, b) => (a.offset <= b.offset ? a : b));
  const chars = [...text];
  return { text: chars.slice(0, first.offset).join('').replace(/\s+$/, ''), cut: true };
}

/**
 * 段落级的「整段重复」。
 *
 * `detectRuns` 只认「同一个 n-gram 连续 ≥4 次」，抓不到「整张表/整段文字又原样写一遍」
 * 这种只重复两次的形态。这里按段落比：某个段落块紧挨着又出现一遍（后一段允许是被
 * maxTokens 截断的前缀），就去掉后面那份。
 *
 * 门槛 200 字是刻意的：正常文档里不会有两段 200 字以上的相邻段落完全一致，
 * 门槛抬高之后基本只会命中模型复读，不会误删正文。
 */
export function findDuplicatedParagraphs(
  text: string,
  minChars = 200
): { at: number; length: number } | null {
  const parts = text.split(/\n{2,}/);
  if (parts.length < 2) return null;

  const starts: number[] = [];
  let cursor = 0;
  for (const p of parts) {
    starts.push(cursor);
    cursor += p.length;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
  }

  const norm = (s: string): string => s.replace(/\s+/g, '').toLowerCase();

  for (let i = 0; i + 1 < parts.length; i++) {
    const a = norm(parts[i]);
    const b = norm(parts[i + 1]);
    if (a.length < minChars || !b) continue;
    if (a === b) {
      const at = starts[i + 1];
      return { at, length: text.length - at };
    }
    // 后一段被截断：它是前一段的前缀
    if (b.length >= minChars && a.startsWith(b)) {
      const at = starts[i + 1];
      return { at, length: text.length - at };
    }
  }
  return null;
}
