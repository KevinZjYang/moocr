/**
 * markdown 的轻量段落切分。
 *
 * 不追求完整的 markdown 语义（那是 packages/postprocess 的 splitBlocks 干的事），
 * 这里只做「结构增强」需要的最小切分：按空行分段，能认出哪些段整块不能动。
 */

/** 按空行切段，保留段内换行 */
export function splitParagraphs(markdown: string): string[] {
  return markdown
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((s) => s.trimEnd())
    .filter((s) => s.trim().length > 0);
}

/** 与 splitParagraphs 对称：段间留一个空行 */
export function joinParagraphs(paragraphs: string[], trailingNewline = false): string {
  const body = paragraphs.join('\n\n');
  return trailingNewline && body ? `${body}\n` : body;
}

/**
 * 归一化：只保留字母、数字与汉字。
 * 「1. Introduction」与模型转写出的「1、Introduction」要能对上，所以标点与空白全部丢弃。
 */
export function normalizeText(text: string): string {
  return text
    .replace(/[*_`#>|]/g, '')
    .replace(/\[\^?\d+\]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();
}

/** 这些段落整块跳过：表格、公式、代码、图片、页锚点，改它们只会毁结构 */
export function isStructuralBlock(para: string): boolean {
  const t = para.trimStart();
  return (
    t.startsWith('<table') ||
    t.startsWith('\\[') ||
    t.startsWith('$$') ||
    t.startsWith('```') ||
    t.startsWith('![') ||
    t.includes('\\begin{') ||
    /^<!--/.test(t)
  );
}

/** 段落是否已经带 markdown 标题，返回级别（0 = 没有） */
export function existingHeadingLevel(para: string): number {
  const m = para.match(/^(#{1,6})\s+/);
  return m ? m[1].length : 0;
}

/** 去掉段首的 `#` 标记 */
export function stripHeadingMark(para: string): string {
  return para.replace(/^#{1,6}\s+/, '');
}
