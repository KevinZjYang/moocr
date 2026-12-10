/**
 * 文本层页的编排：正文本地生成，只把表格与公式区域送模型。
 *
 * 这一层刻意不直接持有 IPC：`identify` 由调用方注入。
 * 好处是它能被单独跑（node 里传个假实现即可），也避免渲染进程的模块互相 import。
 */
import type { PageResult } from '../../../packages/core/src/pipeline.ts';
import { normalizeMarkdown, summarizeMarkdown } from '../../../packages/postprocess/src/markdown.ts';
import { assemblePage, checkTextLayer, type PageText, type PatchInput } from '../../../packages/textlayer/src/index.ts';
import type { PdfCrop } from './pdf';

export interface CropRequest {
  targets: { label: string; imageUri: string }[];
  task: 'table' | 'formula';
  preset: string;
  parallel: number;
}

export interface CropResponse {
  ok: boolean;
  results?: PageResult[];
  error?: string;
  code?: string;
}

export type IdentifyFn = (req: CropRequest) => Promise<CropResponse>;

export interface TextLayerInput {
  /** 页面的 label，与界面上的 label 一致 */
  label: string;
  pageText: PageText;
  crops: PdfCrop[];
  identify: IdentifyFn;
  preset: string;
  parallel: number;
}

/** 走不了文本层就返回 fallback 原因，调用方据此回退整页 OCR —— 不产生半成品 */
export type TextLayerOutcome = { result: PageResult } | { fallback: string };

/**
 * 模型返回的是不是一段像样的 LaTeX。
 *
 * 不做这件事的后果：模型可能只回一段普通文字（「E = mc²」），我们会把它包进 `$$` 塞进正文，
 * 导出的 Word 里就多出一条假公式。宁可不替换、保留文本层原文。
 */
export function looksLikeLatex(text: string): boolean {
  const body = text.trim().replace(/^\$\$?|\$\$?$/g, '').trim();
  if (body.length < 2 || body.length > 400) return false;
  if (!/[\\^_]/.test(body)) return false;
  let depth = 0;
  for (const ch of body) {
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/**
 * 文本层整页结果的缓存指纹（capability-gaps G15）。
 *
 * 文本层页的正文在渲染进程里组装，主进程插不上手，所以由这里算出指纹、
 * 交给主进程按指纹落盘。指纹取「页文本层 + 裁片位置与内容 + 档位 + 版本」：
 * 任何一样变了组装结果就可能变，缓存必须失效。
 *
 * 版本常量改一次 = 旧缓存全部作废。改 normalize/assemble 的行为时要加一，
 * 否则用户会拿到上一版逻辑拼出来的结果（与主进程 PIPELINE_VERSION 同理）。
 */
export const TEXTLAYER_CACHE_VERSION = 3;

/** FNV-1a 32 位：够短（8 位十六进制）且不需要额外依赖 */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function textLayerFingerprint(input: { pageText: PageText; crops: PdfCrop[]; preset: string }): string {
  const text = input.pageText.lines.map((l) => l.text).join('\u0001');
  const crops = input.crops
    .map((c) => `${c.kind}:${Math.round(c.rect.x)},${Math.round(c.rect.y)},${Math.round(c.rect.width)},${Math.round(c.rect.height)}:${c.dataUrl.length}`)
    .join('\u0002');
  return `tl${TEXTLAYER_CACHE_VERSION}-${fnv1a(`${input.preset}\u0003${text}\u0003${crops}`)}`;
}

export async function runTextLayerPage(input: TextLayerInput): Promise<TextLayerOutcome> {
  const gate = checkTextLayer(input.pageText);
  if (!gate.usable) return { fallback: gate.reasons.join('；') };

  const patches: PatchInput[] = [];
  const warnings: string[] = [];
  let wallMs = 0;
  let promptTokens = 0;
  let predictedTokens = 0;
  let tokenCalls = 0;

  const byKind = new Map<'table' | 'formula', PdfCrop[]>();
  for (const crop of input.crops) {
    const list = byKind.get(crop.kind) ?? [];
    list.push(crop);
    byKind.set(crop.kind, list);
  }

  for (const [kind, crops] of byKind) {
    let res: CropResponse;
    try {
      res = await input.identify({
        targets: crops.map((c, i) => ({ label: `${input.label} ${kind}#${i}`, imageUri: c.dataUrl })),
        task: kind,
        preset: input.preset,
        parallel: input.parallel,
      });
    } catch (e) {
      // 模型不可用（没下载权重、sidecar 起不来、IPC 抛错）：整页回退 OCR
      return { fallback: `局部识别失败：${(e as Error).message}` };
    }
    if (!res.ok) return { fallback: res.error ?? '局部识别失败' };

    const byLabel = new Map((res.results ?? []).map((r) => [r.file, r]));
    crops.forEach((crop, i) => {
      const r = byLabel.get(`${input.label} ${kind}#${i}`);
      if (!r || !r.markdown.trim()) {
        patches.push({ kind, rect: crop.rect, replacement: '', ok: false });
        return;
      }
      if (r.degenerated) {
        warnings.push(`有一处${kind === 'table' ? '表格' : '公式'}的局部识别发生退化，已保留文本层原文`);
        patches.push({ kind, rect: crop.rect, replacement: '', ok: false });
        return;
      }
      if (kind === 'formula' && !looksLikeLatex(r.markdown)) {
        warnings.push('有一处公式的局部识别结果不像 LaTeX，已保留文本层原文');
        patches.push({ kind, rect: crop.rect, replacement: '', ok: false });
        return;
      }
      wallMs += r.timings.wallMs;
      promptTokens += r.timings.promptTokens ?? 0;
      predictedTokens += r.timings.predictedTokens ?? 0;
      if (r.timings.promptTokens !== null) tokenCalls++;
      patches.push({ kind, rect: crop.rect, replacement: r.markdown, ok: true });
    });
  }

  const assembled = assemblePage(input.pageText, patches);
  // 表格没还原就不能交这份结果：表格页的文本层是「一格里几个字串在一起」的错行，
  // 保留原文等于把错的东西交给用户（实测一份国产规范 PDF 整张续表全是乱序字）。
  // 公式失败没有这个性质，保留原文反而是对的（漏一条公式看得见，句子没被吞）。
  if (assembled.applied.failedTables > 0) {
    return {
      fallback: `这一页有 ${assembled.applied.failedTables} 处表格没能还原，文本层原文是错行的，已改用整页识别`,
    };
  }
  // 与 OCR 路径同一套规范化（去代码围栏、OTSL→HTML 之类），否则两条路的产出不等价
  const normalized = normalizeMarkdown(assembled.markdown);
  if (!normalized.markdown.trim()) return { fallback: '文本层组装结果为空' };

  return {
    result: {
      file: input.label,
      task: 'document',
      markdown: normalized.markdown,
      summary: summarizeMarkdown(normalized.markdown),
      timings: {
        wallMs,
        promptTokens: tokenCalls ? promptTokens : null,
        cachedTokens: null,
        predictedTokens: tokenCalls ? predictedTokens : null,
        prefillTps: null,
        decodeTps: null,
      },
      attempts: [],
      finishReason: 'stop',
      degenerated: false,
      warnings: [...assembled.warnings, ...normalized.warnings, ...warnings],
      raw: normalized.markdown,
      source: 'textlayer',
      patchSummary: assembled.applied,
    },
  };
}
