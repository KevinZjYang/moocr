/**
 * 导出：Markdown / HTML / DOCX。
 *
 * 输入是逐页的 [{ label, markdown, structure }]，先由 packages/layout 组装成
 * 一份文档（补标题层级、插图片、插页锚点、跨页续接），再交给各格式渲染：
 *
 *     逐页结果 ──assembleDocument──> 一份带锚点的 markdown ──> md / html / docx
 *
 * 三种格式共用同一份组装结果，避免各自的「分页 / 续接 / 图片」逻辑分叉。
 */
import { assembleDocument, type AssemblePage, type PageMode } from '../../layout/src/assemble.ts';
import type { PageStructure } from '../../layout/src/types.ts';
import { toHtml, type HtmlDoc } from '../../postprocess/src/html.ts';
import { toDocx } from './docx.ts';
import {
  extractTables,
  tablesToCsvFiles,
  tablesToXlsx,
  type TableGrid,
} from './tables.ts';

export type { PageMode };

export interface ExportPage {
  label: string;
  markdown: string;
  /** 源 PDF 的结构提示；图片文件与扫描件没有（或为空结构） */
  structure?: PageStructure;
  /** 源 PDF 里的页码，缺省按顺序 */
  pageNo?: number;
}

export interface ExportOptions {
  title?: string;
  /** merge（默认）= 跨页续接；keep = 保留每页边界 */
  pageMode?: PageMode;
}

function assemble(pages: ExportPage[], opts: ExportOptions): string {
  const input: AssemblePage[] = pages.map((p) => ({
    label: p.label,
    markdown: p.markdown,
    pageNo: p.pageNo,
    structure: p.structure,
  }));
  return assembleDocument(input, { pageMode: opts.pageMode });
}

/** Markdown：keep 模式下用 `---` 把每页隔开；merge 模式只留不可见的页锚点注释。 */
export function toMarkdown(pages: ExportPage[], opts: ExportOptions = {}): string {
  const body = assemble(pages, opts);
  if (body.length === 0) return opts.title ? `# ${opts.title}\n` : '';
  if (opts.pageMode === 'keep') {
    // 分隔线插在第 2 页起的锚点之后：第 1 页开头不该先来一条横线
    return body.replace(/^(<!-- page (\d+)[\s\S]*?-->)$/gm, (all, _m, n: string) =>
      Number(n) > 1 ? `${all}\n\n---` : all
    );
  }
  return body;
}

/**
 * 汇总整篇里所有表格，供 CSV / XLSX 出口用。
 *
 * 走的是**组装后**的 markdown（跨页表已经接回一张），而不是逐页拼 ——
 * 否则跨页的表会各出一张工作表，用户还得自己在 Excel 里拼回去。
 */
export function collectTables(pages: ExportPage[], opts: ExportOptions = {}): TableGrid[] {
  return extractTables(assemble(pages, opts));
}

/** 表格 → xlsx（一张表一个工作表，合并单元格保留为 mergeCells） */
export function toXlsxBuffer(pages: ExportPage[], opts: ExportOptions = {}): Buffer {
  return tablesToXlsx(collectTables(pages, opts), opts.title ?? 'moocr 表格');
}

/** 表格 → CSV 文件（多表时按序号拆成多个文件） */
export function toCsvFiles(pages: ExportPage[], stem: string, opts: ExportOptions = {}): { path: string; data: string }[] {
  return tablesToCsvFiles(collectTables(pages, opts), stem);
}

export function toHtmlDocument(pages: ExportPage[], opts: ExportOptions = {}): string {
  const doc: HtmlDoc = {
    markdown: assemble(pages, opts),
    title: opts.title ?? 'moocr 识别结果',
    pageMode: opts.pageMode,
  };
  return toHtml(doc);
}

export async function toDocxBuffer(pages: ExportPage[], opts: ExportOptions = {}): Promise<Buffer> {
  return toDocx({
    markdown: assemble(pages, opts),
    title: opts.title,
    pageMode: opts.pageMode,
  });
}

export { toHtml };
export {
  extractTables,
  tableToGrid,
  gridToCsv,
  tablesToCsvFiles,
  tablesToXlsx,
  colName,
  type TableGrid,
  type GridCell,
} from './tables.ts';
export { zipStore, unzipStore, type ZipEntry } from './zip.ts';
export { splitMarkdownAssets, type MarkdownAsset } from './assets.ts';
