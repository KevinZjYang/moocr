/**
 * 质量门：判断一页的文本层能不能直接用。
 *
 * 文本层不是永远可信——字体缺 ToUnicode 时 pdfjs 会吐出乱码或 `(cid:123)` 这类裸标记，
 * 这种页用文本层反而比 OCR 更差。所以宁可保守：任一判据不过就整页回退 OCR，
 * 线上表现与现在完全一致。
 */
import type { PageText } from './types.ts';

export interface GateOptions {
  /** 有效字符数下限 */
  minChars?: number;
  /** 行数下限 */
  minLines?: number;
  /** 乱码行占比上限 */
  maxBadLineRatio?: number;
}

export interface GateResult {
  usable: boolean;
  reasons: string[];
  chars: number;
  lines: number;
  badLineRatio: number;
}

export const GATE_DEFAULTS: Required<GateOptions> = {
  minChars: 32,
  minLines: 3,
  maxBadLineRatio: 0.2,
};

const PRIVATE_USE = /[\ue000-\uf8ff]/g;
const CID_MARK = /\(cid:\d+\)/;
const MEANINGFUL = /[\p{L}\p{N}]/u;

/** 一行是否像乱码：替换字符、裸 CID 标记、私有区字符过多、或者干脆没有字母数字 */
export function isBadLine(text: string): boolean {
  if (text.includes('\ufffd')) return true;
  if (CID_MARK.test(text)) return true;
  const chars = [...text.replace(/\s/g, '')];
  if (!chars.length) return true;
  const privateUse = (text.match(PRIVATE_USE) || []).length;
  if (privateUse / chars.length > 0.2) return true;
  return !MEANINGFUL.test(text);
}

export function checkTextLayer(page: PageText, opts: GateOptions = {}): GateResult {
  const cfg = { ...GATE_DEFAULTS, ...opts };
  const reasons: string[] = [];
  const lines = page.lines.length;
  const chars = page.lines.reduce((n, l) => n + [...l.text.replace(/\s/g, '')].length, 0);
  const bad = page.lines.filter((l) => isBadLine(l.text)).length;
  const badLineRatio = lines ? bad / lines : 1;
  // 替换字符与裸 CID 是「字体缺 ToUnicode」的铁证：出现一次就整页不可信，
  // 不跟乱码行占比混在一起算（一页 5 行里坏 1 行也会被 20% 阈值放行）。
  const hardDamage = page.lines.filter((l) => l.text.includes('\ufffd') || CID_MARK.test(l.text)).length;

  if (!page.hasTextLayer || lines === 0) reasons.push('没有文本层');
  if (hardDamage > 0) reasons.push(`有 ${hardDamage} 行出现替换字符或裸 CID 标记`);
  if (chars < cfg.minChars) reasons.push(`有效字符只有 ${chars}`);
  if (lines < cfg.minLines) reasons.push(`只有 ${lines} 行文本`);
  if (badLineRatio > cfg.maxBadLineRatio) {
    reasons.push(`乱码行占 ${Math.round(badLineRatio * 100)}%`);
  }

  return { usable: reasons.length === 0, reasons, chars, lines, badLineRatio };
}
