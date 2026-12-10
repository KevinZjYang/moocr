/**
 * 文本层 → markdown 的最小拼装。
 *
 * 只做三件事：行拼段（中英混排的空格、行尾软连字符）、段间空行、区域替换。
 * 标题层级、图片回填、跨页合并都不在这里（见 spec §S3）。
 */
import type { PageText, Rect, RegionKind, TextLine } from './types.ts';
import { dropMarginalLines, orderLines, segmentParagraphs } from './lines.ts';
import { linesInRect } from './regions.ts';

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\u3040-\u30ff\uac00-\ud7af]/;
/** 只数汉字：判断「这段原文里有没有正文」用 */
const HAN = /[\u3400-\u9fff]/g;

const endsCjk = (s: string) => CJK.test([...s].pop() ?? '');
const startsCjk = (s: string) => CJK.test(String.fromCodePoint(s.codePointAt(0) ?? 0));
const hanCount = (s: string) => (s.match(HAN) || []).length;

/** 把一组行拼成一段：CJK 之间不插空格，拉丁之间插一个空格，行尾软连字符接回 */
export function paragraphText(lines: TextLine[], idx: number[]): string {
  let out = '';
  for (const i of idx) {
    const text = lines[i].text.trim();
    if (!text) continue;
    if (!out) {
      out = text;
      continue;
    }
    if (out.endsWith('-') && /^[a-z]/.test(text)) {
      out = out.slice(0, -1) + text;
    } else if (endsCjk(out) || startsCjk(text)) {
      out += text;
    } else {
      out += ' ' + text;
    }
  }
  return out.trim();
}

export interface PatchInput {
  kind: RegionKind;
  rect: Rect;
  /** 模型给出的替代内容：表格是 HTML，公式是 LaTeX 源码 */
  replacement: string;
  /** false 表示模型失败，正文保留文本层原文 */
  ok: boolean;
}

export interface AssembleResult {
  markdown: string;
  warnings: string[];
  applied: {
    tables: number;
    formulas: number;
    /** 两块失败数之和，界面一直用它 */
    failed: number;
    /** 表格区域没能还原的个数：表格页没有别的退路，编排层据此整页回退 OCR */
    failedTables: number;
    failedFormulas: number;
  };
}

function normalizeReplacement(patch: PatchInput): string {
  const body = patch.replacement.trim();
  if (!body) return '';
  if (patch.kind === 'formula') {
    if (/^\$\$[\s\S]*\$\$$/.test(body)) return body;
    return `$$\n${body}\n$$`;
  }
  return body;
}

/**
 * 拼装一页。
 *
 * 顺序必须是「先定阅读顺序、再去页眉页脚、再切段」，最后才做区域替换：
 * 替换是按行的坐标判定的，坐标与顺序无关，但段落切分依赖顺序。
 */
export function assemblePage(page: PageText, patches: PatchInput[]): AssembleResult {
  const warnings: string[] = [];
  const ordered = orderLines(page.lines, page.pageWidth);
  const lines = dropMarginalLines(ordered, page.pageHeight);
  const blocks = segmentParagraphs(lines);

  // 每个 patch 认领它覆盖的行；失败的 patch 不认领（原文保留）
  const claimedBy = new Map<number, number>();
  const claimOf: { first: number; replacement: string }[] = [];
  let tables = 0;
  let formulas = 0;
  let failed = 0;
  let failedTables = 0;
  let failedFormulas = 0;
  /** 失败要分种类记账：表格没还原这页就该整页回退 OCR，公式没有这个必要 */
  const reject = (kind: RegionKind, reason: string) => {
    failed++;
    if (kind === 'table') failedTables++;
    else failedFormulas++;
    warnings.push(reason);
  };

  patches.forEach((patch, pi) => {
    if (!patch.ok) {
      reject(
        patch.kind,
        patch.kind === 'table' ? '有表格区域的局部 OCR 失败，已保留文本层原文' : '有公式区域的局部 OCR 失败，已保留文本层原文'
      );
      return;
    }
    const replacement = normalizeReplacement(patch);
    if (!replacement) {
      reject(patch.kind, '局部 OCR 返回空内容，已保留文本层原文');
      return;
    }
    const idxs = linesInRect(lines, patch.rect);
    if (!idxs.length) {
      reject(patch.kind, '局部 OCR 的区域在文本层里找不到对应行，已忽略该结果');
      return;
    }
    // 正文保护：区域里认领到的行带汉字，回填内容却把这些汉字丢了大半
    // → 这次替换会把句子（或表格里的中文）换成别的东西，属于静默丢数据。
    // 宁可放弃这次替换（原文照旧留在正文里），也不输出一句被吞掉的话。
    //
    // 判据对公式与表格用同一条「保住一半」：模型正常输出表格时会把单元格文字
    // 原样带回来，截断或只回了表头时丢的是成片内容。早先只挡「零汉字」，
    // 实测 164 个汉字的表回填只剩 3 个也能通过 —— 那是 144 个字静默消失。
    const sourceHan = hanCount(idxs.map((i) => lines[i].text).join(''));
    const keptHan = hanCount(replacement);
    if (sourceHan > 0 && keptHan * 2 < sourceHan) {
      reject(
        patch.kind,
        `${
          patch.kind === 'table' ? '表格' : '公式'
        }区域的原文含 ${sourceHan} 个汉字，回填只剩 ${keptHan} 个，已保留文本层原文`
      );
      return;
    }
    idxs.forEach((i) => claimedBy.set(i, pi));
    claimOf[pi] = { first: Math.min(...idxs), replacement };
    if (patch.kind === 'table') tables++;
    else formulas++;
  });

  const emitted = new Set<number>();
  const parts: string[] = [];
  const pushRun = (run: string[]) => {
    const body = run.filter(Boolean).join('\n');
    if (body.trim()) parts.push(body);
  };

  for (const block of blocks) {
    let run: string[] = [];
    for (const i of block.lines) {
      const pi = claimedBy.get(i);
      if (pi === undefined) {
        const text = paragraphText(lines, [i]);
        if (text) run.push(text);
        continue;
      }
      if (emitted.has(pi)) continue;
      const claim = claimOf[pi];
      if (claim.first !== i && claimedBy.has(claim.first) && block.lines.includes(claim.first)) continue;
      pushRun(run);
      run = [];
      parts.push(claim.replacement);
      emitted.add(pi);
    }
    pushRun(run);
  }

  return {
    markdown: parts.join('\n\n').trim() + (parts.length ? '\n' : ''),
    warnings,
    applied: { tables, formulas, failed, failedTables, failedFormulas },
  };
}
