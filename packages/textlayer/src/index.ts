export * from './types.ts';
export { extractPageText, type ExtractOptions, type PathOpCodes, type PdfPageLike } from './extract.ts';
export { checkTextLayer, isBadLine, GATE_DEFAULTS, type GateResult } from './gate.ts';
export {
  groupLines,
  orderLines,
  dropMarginalLines,
  isMarginalLine,
  stripMarginal,
  segmentParagraphs,
  type RawTextItem,
  type ParagraphBlock,
} from './lines.ts';
export {
  detectTables,
  detectRulerTables,
  detectFormulas,
  detectRegions,
  looksLikeFormula,
  linesInRect,
  dedupeRegions,
  type TableCandidate,
} from './regions.ts';
export { assemblePage, paragraphText, type PatchInput, type AssembleResult } from './fill.ts';
