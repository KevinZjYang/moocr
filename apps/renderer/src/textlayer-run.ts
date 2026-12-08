/**
 * 文本层页的编排：正文本地生成，只把表格与公式区域送模型。
 *
 * 这一层刻意不直接持有 IPC：`identify` 由调用方注入。
 * 好处是它能被单独跑（node 里传个假实现即可），也避免渲染进程的模块互相 import。
 */
import type { PageResult } from '../../../packages/core/src/pipeline.ts';
import { summarizeMarkdown } from '../../../packages/postprocess/src/markdown.ts';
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

/**
 * 返回 null 表示这页不该走文本层（质量门不过、或局部 OCR 用不了），
 * 调用方据此回退到整页 OCR —— 不产生半成品。
 */
export async function runTextLayerPage(input: TextLayerInput): Promise<PageResult | null> {
  const gate = checkTextLayer(input.pageText);
  if (!gate.usable) return null;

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
    const res = await input.identify({
      targets: crops.map((c, i) => ({ label: `${input.label} ${kind}#${i}`, imageUri: c.dataUrl })),
      task: kind,
      preset: input.preset,
      parallel: input.parallel,
    });
    // 模型不可用（没下载权重、sidecar 起不来）：整页回退 OCR，让上层走同一条提示路径
    if (!res.ok) return null;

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
      wallMs += r.timings.wallMs;
      promptTokens += r.timings.promptTokens ?? 0;
      predictedTokens += r.timings.predictedTokens ?? 0;
      if (r.timings.promptTokens !== null) tokenCalls++;
      patches.push({ kind, rect: crop.rect, replacement: r.markdown, ok: true });
    });
  }

  const assembled = assemblePage(input.pageText, patches);
  if (!assembled.markdown.trim()) return null;

  return {
    file: input.label,
    task: 'document',
    markdown: assembled.markdown,
    summary: summarizeMarkdown(assembled.markdown),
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
    warnings: [...assembled.warnings, ...warnings],
    raw: assembled.markdown,
    source: 'textlayer',
    patchSummary: assembled.applied,
  };
}
