/**
 * 单页 / 批量识别管线。
 *
 * 关键设计来自 docs/CAPABILITY.md §4（退化处理）与 §2（质量预设）：
 *   1. 每页只发一次请求（temperature=0，实测 100% 确定性），
 *   2. 只有 `text` 任务实测出现退化（nonce-cjk 55.9%），`document` 任务 12 组退化扫描全 0%
 *      → 退化时：非 document 任务先换 document prompt 重试一次；仍退化则截断尾部重复。
 *   3. finish_reason=length 单独告警，不与退化混为一谈。
 */
import { PROMPTS, DEFAULT_MAX_TOKENS, TASK_LABELS, buildKiePrompt, type TaskKind } from './prompts.ts';
import { complete, imageDataUri, type CompletionResponse } from '../../inference/src/server.ts';
import { normalizeMarkdown, summarizeMarkdown, stripCodeFence, type MarkdownSummary } from '../../postprocess/src/markdown.ts';
import { otslToHtml, looksLikeOtsl } from '../../postprocess/src/otsl.ts';
import {
  findDuplicatedParagraphs,
  repeatStats,
  truncateDegeneration,
} from '../../postprocess/src/degeneration.ts';
import { assessRisk, textSimilarity, SAMPLE_AGREE_MIN, type RiskSignal } from './risk.ts';
import type { Revision } from './revisions.ts';

export type { TaskKind };
export { PROMPTS, TASK_LABELS, DEFAULT_MAX_TOKENS };

export interface PageTimings {
  wallMs: number;
  promptTokens: number | null;
  /** 命中 KV 前缀缓存的 token（同图同 prompt 复跑时 >0） */
  cachedTokens: number | null;
  predictedTokens: number | null;
  prefillTps: number | null;
  decodeTps: number | null;
}

export interface AttemptInfo {
  task: TaskKind;
  finishReason: string;
  chars: number;
  degenerated: boolean;
  wallMs: number;
}

export interface PageResult {
  file: string;
  task: TaskKind;
  markdown: string;
  summary: MarkdownSummary;
  timings: PageTimings;
  attempts: AttemptInfo[];
  finishReason: string;
  degenerated: boolean;
  warnings: string[];
  /** 模型原始输出，便于排查（不进 UI 主视图） */
  raw: string;
  /** kie 任务解析成功的 JSON（解析失败则 undefined，markdown 里保留原文） */
  json?: unknown;
  /** 命中本地结果缓存：timings 是首次识别的，不代表本次耗时 */
  cached?: boolean;
  /** 本页正文来源：模型识别 / PDF 文本层（文本层页只有表格与公式走模型） */
  source?: 'ocr' | 'textlayer';
  /** 文本层页里局部 OCR 的统计 */
  patchSummary?: { tables: number; formulas: number; failed: number };
  /**
   * 页级风险信号（capability-gaps G8）。只用于排序与提示：
   * `high` 的页在界面里带黄标，用户仍可照常导出。
   */
  risk?: RiskSignal;
  /**
   * 二次采样两次结果的相似度（0–1，G12）。没开二次采样、任务不支持（kie）、
   * 或第二次调用失败时为 undefined。
   *
   * 单独存一份数值而不是只写进 warnings：文件列表要按它标出「这页不稳」，
   * 靠匹配中文告警文案来识别，改一个字就全线失效。
   */
  sampleAgreement?: number;
  /** 产出这一页时实际用的档位；自动选档 / 升档后与请求上的 preset 可能不同 */
  preset?: string;
  /** 手工修订记录（G22）；base 是首次编辑前的原文 */
  revisions?: Revision[];
  base?: string;
}

export interface PageRequest {
  file: string;
  baseUrl: string;
  task?: TaskKind;
  maxTokens?: number;
  timeoutMs?: number;
  /** 便于测试注入；默认走真实 HTTP */
  completeFn?: (req: Parameters<typeof complete>[0]) => Promise<CompletionResponse>;
  /** 便于测试跳过 base64 读取 */
  imageUri?: string;
  /** kie 任务的字段 schema（对象或 JSON 文本），默认 KIE_SCHEMA */
  kieSchema?: Record<string, unknown> | string;
  /**
   * 这一页文本层的字数与汉字集合（文本层页才有）。
   * 用于「输出明显短于页面文本」「汉字覆盖不全」这两路风险信号（G8）。
   */
  pageTextChars?: number;
  pageHan?: string;
  /**
   * 二次短采样（G12）：同页用低预算再跑一次，比对两次结果的相似度。
   * 默认关闭 —— 它会让每页多一次前向，且必然打破「同图同设置结果逐字一致」。
   */
  secondSample?: boolean;
  /**
   * 这一页请求的档位（`fast` / `standard` / `accurate` 之类，取值由调用方定义）。
   * 管线不认识档位名，只负责把它原样回填到 `PageResult.preset`：调用方可能在
   * `escalate` 里换了档却没换请求，让管线猜「实际用了哪档」必然猜错。
   */
  preset?: string;
}

function aggregate(attempts: AttemptInfo[], responses: CompletionResponse[]): PageTimings {
  const wallMs = responses.reduce((s, r) => s + r.timings.wallMs, 0);
  const last = responses[responses.length - 1];
  const promptTokens = responses.reduce<number | null>(
    (s, r) => (s === null && r.timings.promptTokens === null ? null : (s ?? 0) + (r.timings.promptTokens ?? 0)),
    null
  );
  const predictedTokens =
    last.timings.predictedTokens === null
      ? null
      : responses.reduce((s, r) => s + (r.timings.predictedTokens ?? 0), 0);
  const cachedTokens = responses.some((r) => (r.timings.cachedTokens ?? 0) > 0)
    ? responses.reduce((s, r) => s + (r.timings.cachedTokens ?? 0), 0)
    : null;
  return {
    wallMs,
    promptTokens,
    cachedTokens,
    predictedTokens,
    prefillTps: last.timings.prefillTps,
    decodeTps: last.timings.decodeTps,
  };
}

/** 任务相关的最小后处理：表格任务整体转 HTML，kie 解析 JSON，其余走通用 markdown 归一。 */
function render(
  task: TaskKind,
  raw: string,
  kieSchema?: Record<string, unknown> | string
): { markdown: string; warnings: string[]; json?: unknown } {
  const warnings: string[] = [];
  const body = stripCodeFence(raw).trim();

  if (task === 'kie') {
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      // 模型偶尔在 JSON 前后加一句话；取第一个 { 到最后一个 } 再试一次
      const a = body.indexOf('{');
      const b = body.lastIndexOf('}');
      if (a >= 0 && b > a) {
        try {
          json = JSON.parse(body.slice(a, b + 1));
        } catch {
          /* 保持失败 */
        }
      }
    }
    if (json !== undefined) {
      // 模型有时把单条结果包成 [{...}]；单元素数组直接解包，多元素保留
      if (Array.isArray(json) && json.length === 1 && json[0] && typeof json[0] === 'object') {
        json = json[0];
      }
      return { markdown: '```json\n' + JSON.stringify(json, null, 2) + '\n```', warnings, json };
    }
    void kieSchema;
    warnings.push('KIE 输出不是合法 JSON，已按原文返回');
    return { markdown: body, warnings };
  }

  if (task === 'table') {
    if (looksLikeOtsl(body)) {
      const res = otslToHtml(body);
      warnings.push(...res.warnings);
      const tail = res.table.trailing.trim();
      return { markdown: tail ? `${res.html}\n\n${tail}` : res.html, warnings };
    }
    if (body.includes('<table')) return { markdown: body, warnings };
    warnings.push('表格任务输出未识别为 OTSL，按纯文本返回');
    return { markdown: body, warnings };
  }

  if (task === 'formula' || task === 'text') {
    return { markdown: body, warnings };
  }

  const norm = normalizeMarkdown(raw);
  warnings.push(...norm.warnings);
  return { markdown: norm.markdown, warnings };
}

export interface RunPageOptions {
  /**
   * 升档重试（capability-gaps G9）。
   *
   * 退化之后管线其实已经知道「这页难」，原来却只写一句「可改用高保真档重跑」，
   * 让用户自己去找那一页、记住档位名、点行内 ↻。这里把判断交回管线：
   * 调用方注入「怎么升一档」，管线负责再跑一次并在结果更好时采用。
   *
   * 为什么由调用方注入：换 preset 在桌面端等于重启 sidecar，管线不该知道 sidecar。
   * 只有单页重试才该升档 —— 一批页里每页都重启一次比不升更慢。
   */
  escalate?: (req: PageRequest, info: { attempts: number }) => Promise<EscalationStep | null>;
  /**
   * 管线内部用：本次是升档后的重跑，只给一次前向。
   *
   * 对外也开放，因为 `runBatch` 的 runner 注入口共用这个类型 —— 传入即关掉所有重试。
   * 升档后的重跑再换 prompt、再升档，就是「重试叠乘」，见 MAX_FORWARDS_PER_PAGE。
   */
  singleForward?: boolean;
}

/** 升一档的结果。`preset` 是该次重跑**实际**用的档位，不填则管线不标、留给调用方兜底。 */
export interface EscalationStep {
  req: PageRequest;
  note: string;
  preset?: string;
}

/**
 * 单页允许的前向次数上限：基础一次 + 一次补救。
 *
 * 一次补救要么是换 prompt 重试（退化守卫 / 表格 prompt），要么是升档重跑，二选一，
 * 所以整页最多 2 次前向、最多 1 次升档。之前升档是完整递归 runPage：外层可能已经换过
 * prompt（2 次），内层又把换 prompt 与升档各来一遍（2 次），一页烧 4 次前向，档位还能
 * 连升两档（内层再升一次 = accurate → extreme），每次都要重启 sidecar。
 */
export const MAX_FORWARDS_PER_PAGE = 3;

export async function runPage(req: PageRequest, opts: RunPageOptions = {}): Promise<PageResult> {
  const task = req.task ?? 'document';
  const maxTokens = req.maxTokens ?? DEFAULT_MAX_TOKENS[task];
  const imageUri = req.imageUri ?? (await imageDataUri(req.file));
  const call0 = req.completeFn ?? complete;

  const attempts: AttemptInfo[] = [];
  const responses: CompletionResponse[] = [];
  const warnings: string[] = [];

  /** 取当前任务实际要发的 prompt：kie 需要把 schema 拼在指令后面 */
  const promptFor = (t: TaskKind): string => (t === 'kie' ? buildKiePrompt(req.kieSchema) : PROMPTS[t]);

  const call = async (t: TaskKind, budget?: number): Promise<CompletionResponse> => {
    const res = await call0({
      baseUrl: req.baseUrl,
      prompt: promptFor(t),
      imageUri,
      maxTokens: budget ?? (t === task ? maxTokens : DEFAULT_MAX_TOKENS[t]),
      timeoutMs: req.timeoutMs,
    });
    responses.push(res);
    return res;
  };

  let res = await call(task);
  let stats = repeatStats(res.text);
  let degenerated = stats.degenerated;
  attempts.push({
    task,
    finishReason: res.finishReason,
    chars: res.text.length,
    degenerated,
    wallMs: res.timings.wallMs,
  });

  /** 还能再做一次补救吗：升档后的重跑只给一次前向，其余情况受整页上限约束 */
  const canRetry = (): boolean => !opts.singleForward && attempts.length < MAX_FORWARDS_PER_PAGE;

  // 退化守卫：document 实测 12 组全 0%，其余任务可能退化。
  // 非 document 任务退回整页 prompt 重试一次；kie 必须保持自己的 prompt
  // （换成 document prompt 会丢掉 JSON 结构），故同 prompt 重试一次。
  if (degenerated && task !== 'document' && canRetry()) {
    const retryAs: TaskKind = task === 'kie' ? 'kie' : 'document';
    warnings.push(
      retryAs === 'kie'
        ? `${TASK_LABELS[task]}输出发生退化，已重试一次`
        : `${TASK_LABELS[task]}输出发生退化，已改用整页 prompt 重试`
    );
    res = await call(retryAs);
    stats = repeatStats(res.text);
    degenerated = stats.degenerated;
    attempts.push({
      task: retryAs,
      finishReason: res.finishReason,
      chars: res.text.length,
      degenerated,
      wallMs: res.timings.wallMs,
    });
  }

  // 整页任务也在大表格上退化过（GB 55001 一张 13 行多层表头，重复出现在表格中途，
  // 截断只会留下半张表）。重试同样的输入没意义（temperature=0，输出完全一致），
  // 所以换成 table prompt —— 它对表格更专注，输出仍是 OTSL，一样能渲染成表格。
  if (degenerated && task === 'document' && canRetry()) {
    const cutAt = stats.runs.reduce((min, r) => Math.min(min, r.offset), Number.POSITIVE_INFINITY);
    const beforeCut = Number.isFinite(cutAt) ? res.text.slice(0, cutAt) : res.text;
    const insideTable = /<[felux]cel>|<table|^\s*\|/im.test(beforeCut);
    if (insideTable) {
      warnings.push('整页输出在表格中途出现重复，已改用表格 prompt 重试一次');
      const retry = await call('table', Math.max(maxTokens, DEFAULT_MAX_TOKENS.table));
      const retryStats = repeatStats(retry.text);
      attempts.push({
        task: 'table',
        finishReason: retry.finishReason,
        chars: retry.text.length,
        degenerated: retryStats.degenerated,
        wallMs: retry.timings.wallMs,
      });
      // 只有重试确实不退化、而且内容不比截断后的残表少时才采用
      const truncatedLen = truncateDegeneration(res.text).text.length;
      if (!retryStats.degenerated && retry.text.length >= truncatedLen) {
        res = retry;
        stats = retryStats;
        degenerated = false;
      }
    }
  }

  let raw = res.text;

  // 仍然退化 → 升档重跑一次（G9）。升档后仍退化、或内容比现在还少，就保留原路径的结果。
  //
  // 上限见 MAX_FORWARDS_PER_PAGE：已经换过 prompt 的页不再升档（补救只用一次），
  // 升档后的重跑也只跑一次前向（singleForward），所以一页不会超过 2 次前向。
  if (degenerated && opts.escalate && canRetry()) {
    let esc: EscalationStep | null = null;
    try {
      esc = await opts.escalate(req, { attempts: attempts.length });
    } catch (e) {
      // 升档本身失败（端口被占、sidecar 起不来）必须留下可见记录：静默吞掉的话
      // 用户只看到「输出有重复」，永远不知道自动升档这条路走不通。
      // 但这也不该把整页判死 —— 原档位的结果仍然在手上。
      warnings.push(`升一档重跑没能开始：${(e as Error).message}；已保留原档位的结果`);
    }
    if (esc) {
      try {
        const up = await runPage(esc.req, { singleForward: true });
        const upChars = up.markdown.replace(/\s/g, '').length;
        // 判据只要求「升档后不再退化、且不是空的」：退化输出的长度本来就不可比
        // （重复段落会把它撑得很长），拿字数去卡会永远判原结果更好。
        if (!up.degenerated && upChars >= 10) {
          const adopted: PageResult = {
            ...up,
            // 两次前向都花掉了，要把次数与墙钟时间算在一页上，否则这一页看起来只跑了升档那一次
            attempts: [...attempts, ...up.attempts].slice(0, MAX_FORWARDS_PER_PAGE),
            timings: { ...up.timings, wallMs: up.timings.wallMs + aggregate(attempts, responses).wallMs },
            warnings: [...warnings, esc.note, ...up.warnings],
          };
          // 实际档位只有调用方知道：报了就用它的，没报就别拿请求上的旧档位充数
          // （`up.preset` 是升档前请求上的档位，标上去就是错的），留空让调用方兜底。
          if (esc.preset) adopted.preset = esc.preset;
          else delete adopted.preset;
          return adopted;
        }
        warnings.push(`${esc.note}，但输出仍有重复或为空，已保留原结果`);
      } catch (e) {
        warnings.push(`${esc.note}失败：${(e as Error).message}`);
      }
    }
  }

  if (degenerated) {
    const trunc = truncateDegeneration(raw);
    if (trunc.cut) {
      const dropped = res.text.length - trunc.text.length;
      raw = trunc.text;
      warnings.push(`已截断尾部重复输出（丢弃 ${dropped} 字符）`);
    }
    warnings.push('输出仍存在重复，结果可能不完整；可把这一页单独改用「高保真」档重跑');
  }

  // 段落级整段重复：模型把整张表/整段文字又写了一遍，这种只重复两次的形态
  // detectRuns（要求同一片段连续 ≥4 次）抓不到，单独处理
  if (!degenerated) {
    const dup = findDuplicatedParagraphs(raw);
    if (dup) {
      raw = raw.slice(0, dup.at).replace(/\s+$/, '');
      warnings.push(`已去掉重复的整段内容（${dup.length} 字符）`);
    }
  }

  if (res.finishReason === 'length') {
    warnings.push(`输出达到 ${maxTokens} token 上限被截断，可提高 --max-tokens`);
  }

  // 二次短采样（G12，默认关闭）：同页用低预算再跑一次，两次差太多说明这页不稳。
  // 只做「像不像」，不改主结果 —— 改成取多数票会打破确定性，代价远大于收益。
  let similarity: number | null = null;
  let extraMs = 0;
  if (req.secondSample && task !== 'kie') {
    const t0 = Date.now();
    try {
      const again = await call0({
        baseUrl: req.baseUrl,
        prompt: promptFor(task),
        imageUri,
        maxTokens: Math.min(384, Math.max(128, Math.round(maxTokens / 4))),
        timeoutMs: req.timeoutMs,
      });
      extraMs = Date.now() - t0;
      similarity = textSimilarity(raw, again.text);
      if (similarity < SAMPLE_AGREE_MIN) {
        warnings.push(
          `二次采样一致性偏低（相似度 ${(similarity * 100).toFixed(0)}%），这一页的输出不稳定，建议核对`
        );
      }
    } catch (e) {
      extraMs = Date.now() - t0;
      warnings.push(`二次采样失败：${(e as Error).message}`);
    }
  }

  const rendered = render(attempts[attempts.length - 1].task, raw, req.kieSchema);
  warnings.push(...rendered.warnings);

  const timings = aggregate(attempts, responses);
  if (extraMs > 0) timings.wallMs += extraMs;

  // 页级风险分（G8）：只汇总已有信号，不猜「哪个字错了」
  const risk = assessRisk({
    markdown: rendered.markdown,
    degenerated,
    finishReason: res.finishReason,
    attempts: attempts.length,
    pageTextChars: req.pageTextChars ?? null,
    pageHan: req.pageHan ?? null,
    baselineChars: null,
  });
  if (similarity !== null && similarity < SAMPLE_AGREE_MIN) {
    risk.score = Math.round(Math.min(1, risk.score + 0.3) * 100) / 100;
    risk.level = risk.score >= 0.5 ? 'high' : risk.score >= 0.25 ? 'watch' : 'ok';
    risk.reasons.push('二次采样两次结果差异较大');
  }

  return {
    file: req.file,
    task,
    markdown: rendered.markdown,
    summary: summarizeMarkdown(rendered.markdown),
    timings,
    attempts,
    finishReason: res.finishReason,
    degenerated,
    warnings,
    raw: res.text,
    risk,
    // 相似度原样带回界面：列表要按它标「不稳 NN%」，阈值判断放在用它的地方
    ...(similarity === null ? {} : { sampleAgreement: Math.round(similarity * 1000) / 1000 }),
    // 这一页跑的就是请求上的档位，原样标出来：调用方可能在升档回调里把「当前档位」
    // 换成了新档（sidecar 已经重启），不标的话这页会被打成它没用过的档位。
    ...(req.preset === undefined ? {} : { preset: req.preset }),
    ...(rendered.json === undefined ? {} : { json: rendered.json }),
  };
}

/**
 * 简单并发池：保持输入顺序，单页失败不影响其余页。
 *
 * `shouldStop` 只决定「还要不要派下一张」：已开工的页照常跑完并回传结果，
 * 这样取消不会产生半张页，也不会把已经烧掉的算力白扔。
 * 被取消时尾部会是空槽（undefined），调用方按原始下标取即可。
 */
export async function runBatch(
  requests: PageRequest[],
  concurrency: number,
  onDone?: (result: PageResult | { file: string; error: string }, index: number) => void,
  /** 单页执行器，默认 runPage；桌面端注入带崩溃自愈的版本 */
  runner: (req: PageRequest) => Promise<PageResult> = runPage,
  shouldStop?: () => boolean
): Promise<(PageResult | { file: string; error: string } | undefined)[]> {
  const out: (PageResult | { file: string; error: string } | undefined)[] = new Array(requests.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, requests.length)) }, async () => {
    for (;;) {
      if (shouldStop?.()) return;
      const i = next++;
      if (i >= requests.length) return;
      try {
        out[i] = await runner(requests[i]);
      } catch (e) {
        out[i] = { file: requests[i].file, error: (e as Error).message };
      }
      onDone?.(out[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}
