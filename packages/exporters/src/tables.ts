/**
 * 表格出口：Markdown 里的 `<table>` → CSV / XLSX。
 *
 * 原来只有 md / html / docx 三个出口，用户抽出一堆表想进 Excel 还得手工转
 * （capability-gaps G23）。这里做两件事：
 *
 *   1. 从整篇 markdown 里把表格抠出来，按 colspan/rowspan 铺成网格；
 *   2. 网格 → CSV（单表）或 XLSX（每张表一个工作表，合并单元格保留为 mergeCells）。
 *
 * 表格本身来自模型（HTML），所以这里有 HTML 解析但没有 HTML 重建；
 * 合并单元格的语义在 grid 里就展开了，CSV 只能平铺（多行多列上下对齐），
 * XLSX 才保留 merge 信息 —— 这不是丢数据，是 CSV 这个格式没有合并的概念。
 */
import { parseTableHtml } from '../../postprocess/src/html.ts';
import { zipStore, unzipStore } from './zip.ts';

/** 网格里的一格；跨行跨列的格只在左上角出现一次 */
export interface GridCell {
  text: string;
  header: boolean;
  colspan: number;
  rowspan: number;
  /** 被别的格跨过来占住的位置：不写入内容 */
  covered?: boolean;
}

export interface TableGrid {
  /** 表序（从 1 开始），用于工作表名 */
  index: number;
  /** 表题：表格前面最近的一行「表 3-2 参数」 */
  caption?: string;
  rows: GridCell[][];
  colCount: number;
}

const TABLE_RE = /<table[^>]*>[\s\S]*?<\/table>/gi;
const CAPTION_BEFORE =
  /(?:^|\n)\s*(?:表|table)\s*(?:[A-Za-z][.\-]?)?[\d一二三四五六七八九十]+[^\n]{0,80}$/i;

/** 表格前面最近的一行表题（没有就 undefined） */
function captionBefore(markdown: string, at: number): string | undefined {
  const before = markdown.slice(0, at);
  const tail = before.split('\n').filter((l) => l.trim()).slice(-2).join('\n');
  const m = tail.match(CAPTION_BEFORE);
  return m ? m[0].trim() : undefined;
}

/** HTML 表格 → 铺开的网格（被跨占的位置标 covered） */
export function tableToGrid(html: string): { rows: GridCell[][]; colCount: number } {
  const parsed = parseTableHtml(html);
  const rows: GridCell[][] = [];
  /** 每一列还欠多少行被跨占 */
  const pending: number[] = [];

  for (let r = 0; r < parsed.rows.length; r++) {
    const line: GridCell[] = [];
    let c = 0;
    for (const cell of parsed.rows[r]) {
      const colspan = Math.max(1, cell.colspan ?? 1);
      const rowspan = Math.max(1, cell.rowspan ?? 1);
      // 跳过被上面行跨占的列
      while ((pending[c] ?? 0) > 0) {
        line[c] = { text: '', header: false, colspan: 1, rowspan: 1, covered: true };
        pending[c] = (pending[c] ?? 0) - 1;
        c++;
      }
      line[c] = { text: cell.text, header: cell.header, colspan, rowspan };
      for (let k = 1; k < colspan; k++) {
        line[c + k] = { text: '', header: false, colspan: 1, rowspan: 1, covered: true };
        pending[c + k] = (pending[c + k] ?? 0) + (rowspan - 1);
      }
      pending[c] = (pending[c] ?? 0) + (rowspan - 1);
      c += colspan;
    }
    // 行尾还欠着的列补空，保证网格是矩形
    for (let k = 0; k < pending.length; k++) {
      if (line[k]) continue;
      line[k] = { text: '', header: false, colspan: 1, rowspan: 1, covered: true };
      if ((pending[k] ?? 0) > 0) pending[k] = (pending[k] ?? 0) - 1;
    }
    rows.push(line);
  }

  const colCount = rows.reduce((n, r) => Math.max(n, r.length), 0);
  for (const r of rows) {
    while (r.length < colCount) r.push({ text: '', header: false, colspan: 1, rowspan: 1, covered: true });
  }
  return { rows, colCount };
}

/** 从整篇 markdown 里抠出所有表格 */
export function extractTables(markdown: string): TableGrid[] {
  const out: TableGrid[] = [];
  for (const m of markdown.matchAll(TABLE_RE)) {
    const at = m.index ?? 0;
    const grid = tableToGrid(m[0]);
    if (grid.rows.length === 0) continue;
    out.push({ index: out.length + 1, caption: captionBefore(markdown, at), ...grid });
  }
  return out;
}

function csvCell(text: string): string {
  // 控制字符在 CSV 里同样有害（Excel/WPS 会把整行认坏），顺便在这里剔掉
  let t = text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/\r?\n/g, ' ')
    .replace(/"/g, '""');
  // CSV 注入（CWE-1236）：Excel 会把 = + - @ 开头的格子当公式求值，OCR 出来的
  // 「=SUM(...)」在别人机器上双击打开就执行了。负数是合法数据，不能一律加引号，
  // 所以只给「不是纯数字、但以公式前缀开头」的格子加前置单引号。
  const isPlainNumber = /^-?\d+(?:\.\d+)?$/.test(t);
  if (!isPlainNumber && /^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[",;\t]/.test(t) ? `"${t}"` : t;
}

/**
 * 网格 → CSV。
 *
 * 带上 BOM：Excel 双击打开 UTF-8 CSV 不带 BOM 会把中文认成乱码 ——
 * 这个出口的全部意义就是「进 Excel 能直接用」。
 * 被跨占的格子写空字符串，保证每行列数一致（CSV 没有 merge 可言）。
 */
export function gridToCsv(grid: TableGrid): string {
  const lines = grid.rows.map((r) => r.map((c) => csvCell(c.covered ? '' : c.text)).join(','));
  return `\ufeff${lines.join('\r\n')}\r\n`;
}

/** 一张表一个 CSV；多表时文件名带序号 */
export function tablesToCsvFiles(
  tables: TableGrid[],
  stem: string
): { path: string; data: string }[] {
  if (tables.length === 0) return [];
  if (tables.length === 1) return [{ path: `${stem}.csv`, data: gridToCsv(tables[0]) }];
  return tables.map((t) => ({ path: `${stem}-表${t.index}.csv`, data: gridToCsv(t) }));
}

// ---------------------------------------------------------------- XLSX

/**
 * XML 文本转义。
 *
 * 除了五个实体，还必须剔掉 XML 1.0 里的非法字符：0x00–0x08 / 0x0B / 0x0C /
 * 0x0E–0x1F / FFFE / FFFF。这些字符在 OCR 输出里并不罕见（换页符、软换行、
 * 项目符号的残余），而只要有一个落进 `<t>`，Excel 打开就会报「文件已损坏」，
 * 整个工作簿作废 —— 不是那一格坏，是全部导不出来。
 */
function esc(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 0 → A、25 → Z、26 → AA */
export function colName(n: number): string {
  let s = '';
  let x = n;
  do {
    s = String.fromCharCode(65 + (x % 26)) + s;
    x = Math.floor(x / 26) - 1;
  } while (x >= 0);
  return s;
}

/** 工作表名：Excel 限制 31 字符、禁用 []:*?/\，且不能重名 */
function sheetNames(tables: TableGrid[]): string[] {
  const seen = new Set<string>();
  return tables.map((t) => {
    const raw = (t.caption ?? `表 ${t.index}`).replace(/[[\]:*?/\\]/g, ' ').trim() || `表 ${t.index}`;
    let name = raw.slice(0, 31);
    let n = 2;
    while (seen.has(name)) {
      const suffix = ` (${n++})`;
      name = `${raw.slice(0, 31 - suffix.length)}${suffix}`;
    }
    seen.add(name);
    return name;
  });
}

/**
 * 数字单元格写成数值，让 Excel 能求和；其余一律 inlineStr（不需要共享字符串表）。
 *
 * 前导零不能当数字：规范条文号 `007`、图纸编号 `0012` 转成数值后 Excel 显示成 7，
 * 编号就没了。同理超长数字（≥16 位）按文本处理，否则会掉精度。
 */
function cellXml(ref: string, cell: GridCell): string {
  if (cell.covered || cell.text === '') return '';
  const text = cell.text;
  const looksNumeric = /^-?\d+(?:\.\d+)?$/.test(text) && text.length <= 15;
  const leadingZero = /^-?0\d/.test(text);
  if (looksNumeric && !leadingZero) return `<c r="${ref}"><v>${text}</v></c>`;
  const numericId = /^-?\d{16,}$/.test(text);
  return `<c r="${ref}" t="inlineStr"${numericId || leadingZero ? ' s="1"' : ''}><is><t xml:space="preserve">${esc(text)}</t></is></c>`;
}

function sheetXml(grid: TableGrid): string {
  const rows = grid.rows
    .map((row, r) => {
      const cells = row.map((cell, c) => cellXml(`${colName(c)}${r + 1}`, cell)).join('');
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join('');

  const merges: string[] = [];
  grid.rows.forEach((row, r) => {
    row.forEach((cell, c) => {
      if (cell.covered) return;
      const r2 = r + Math.max(1, cell.rowspan) - 1;
      const c2 = c + Math.max(1, cell.colspan) - 1;
      if (r2 > r || c2 > c) merges.push(`${colName(c)}${r + 1}:${colName(c2)}${r2 + 1}`);
    });
  });

  const mergeXml = merges.length ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : '';

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${rows}</sheetData>${mergeXml}</worksheet>`
  );
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

/** 一个最小样式表：s=1 是「文本格式」，给超长数字串用，避免被 Excel 转成科学计数 */
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="1"><fill><patternFill patternType="none"/></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>
</styleSheet>`;

/** 多张表 → 一个 xlsx（每张表一个工作表） */
export function tablesToXlsx(tables: TableGrid[], title = 'moocr'): Buffer {
  const names = sheetNames(tables);
  const sheets = tables.map((t, i) => ({ name: names[i], xml: sheetXml(t) }));

  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    sheets
      .map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join('') +
    '</sheets></workbook>';

  const wbRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets
      .map(
        (s, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
      )
      .join('') +
    `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>';

  const entries = [
    { name: '[Content_Types].xml', data: withSheetOverrides(CONTENT_TYPES, sheets.length) },
    { name: '_rels/.rels', data: ROOT_RELS },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/styles.xml', data: STYLES },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: s.xml })),
    { name: 'docProps/core.xml', data: coreProps(title) },
  ];
  return zipStore(entries);
}

function withSheetOverrides(base: string, count: number): string {
  const extra = Array.from(
    { length: count },
    (_v, i) =>
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
  ).join('');
  return base.replace('</Types>', `${extra}</Types>`);
}

function coreProps(title: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    `<dc:title>${esc(title)}</dc:title><dc:creator>moocr</dc:creator></cp:coreProperties>`
  );
}

export { unzipStore };
