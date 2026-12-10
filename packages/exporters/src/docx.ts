/**
 * Markdown → DOCX。
 *
 * 只用 docx 库的基础构件，不做花哨排版：
 *   - 标题 → HeadingLevel
 *   - 段落 → Paragraph（行内 code/bold/italic 转 TextRun）
 *   - HTML 表格 → docx Table（保留 colspan/rowspan）
 *   - LaTeX → 真正的 Word 公式（OMML）
 *
 * 公式为什么必须转 OMML：Word 不认 LaTeX，早先直接塞等宽文本，
 * 用户看到的是 `E = m c ^{2}\] \[ \int_...` 这种源码。现在走
 * temml(MathML) → mathml2omml(OMML)，失败才回退纯文本 —— 一条公式
 * 转不出来不该让整份文档失败。
 */
import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  ImageRun,
  ImportedXmlComponent,
  Packer,
  Paragraph,
  type ParagraphChild,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import { parseTableHtml, splitBlocks, type PageMode } from '../../postprocess/src/html.ts';
import { latexToOmml, splitInlineMath, withMathNs } from './math-omml.ts';

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
];

const MONO = 'Consolas';
const SANS = 'Microsoft YaHei';
/** 图片在 Word 里的最大宽度（px）≈ 14.8 cm，A4 默认页边距内安全 */
const IMAGE_MAX_WIDTH = 560;

type Run = TextRun | ImportedXmlComponent;

/**
 * `Run` → `ParagraphChild`。
 *
 * docx 的 `ParagraphChild` 联合类型里没有 `ImportedXmlComponent`，而公式（OMML）
 * 正是用它拼出来的：运行时 `Paragraph` 接受任意 XML 组件，类型定义没跟上。
 * 这一处断言是必需的，否则整条公式链路在类型上就不成立（G25）。
 */
const asChild = (run: Run): ParagraphChild => run as unknown as ParagraphChild;
const asChildren = (runs: Run[]): ParagraphChild[] => runs as unknown as ParagraphChild[];

/** `data:image/png;base64,...` → mime 与字节 */
function parseDataUri(src: string): { mime: string; data: Buffer } | null {
  const m = src.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
  if (!m) return null;
  try {
    return { mime: m[1].toLowerCase(), data: Buffer.from(m[2], 'base64') };
  } catch {
    return null;
  }
}

type ImageType = 'png' | 'jpg' | 'gif' | 'bmp';

/**
 * 按魔数认图片类型与尺寸。
 *
 * 原来只认 PNG（读 IHDR），非 PNG 一律退化成 `[图]` 文本 —— 而 docx 库本身
 * 是支持 JPEG/GIF/BMP 的。图片来自别处（Markdown 外链、其它格式）时，
 * 用户看到的是一行 `[图]` 加一条没有 warning 的静默降级（capability-gaps G7）。
 * 认魔数而不是信 data URI 的 mime：mime 是调用方随手写的，字节不会说谎。
 */
function imageInfo(buf: Buffer): { kind: ImageType; width: number; height: number } | null {
  // PNG：8 字节签名 + IHDR
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString('ascii', 12, 16) === 'IHDR') {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { kind: 'png', width, height } : null;
  }
  // GIF87a / GIF89a
  if (buf.length > 10 && buf.toString('ascii', 0, 4) === 'GIF8') {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { kind: 'gif', width, height } : null;
  }
  // BMP
  if (buf.length > 26 && buf.toString('ascii', 0, 2) === 'BM') {
    const width = Math.abs(buf.readInt32LE(18));
    const height = Math.abs(buf.readInt32LE(22));
    return width > 0 && height > 0 ? { kind: 'bmp', width, height } : null;
  }
  // JPEG：扫段找 SOFn（C0-C3 / C5-C7 / C9-CB / CD-CF），宽高在段内 +5 / +7
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        const height = buf.readUInt16BE(i + 5);
        const width = buf.readUInt16BE(i + 7);
        return width > 0 && height > 0 ? { kind: 'jpg', width, height } : null;
      }
      i += 2 + len;
    }
  }
  return null;
}

/** 去掉标点与空白，只用于比较两段文字是不是同一句话 */
function loose(s: string): string {
  return s.replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
}

/**
 * OMML 塞进 docx 时还要被 xmldom 解析一次，解析失败会抛异常 ——
 * 一条公式写得不对不能把整份文档的导出拖垮，所以这里兜住，调用方退回纯文本。
 */
function ommlComponent(omml: string): ImportedXmlComponent | null {
  try {
    return ImportedXmlComponent.fromXmlString(withMathNs(omml));
  } catch {
    return null;
  }
}

/** 把一段纯文本按 **粗体** / *斜体* / `代码` 拆成 TextRun */
function styledRuns(text: string, base: { font?: string; size?: number } = {}): TextRun[] {
  const runs: TextRun[] = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text))) {
    if (m.index > last) runs.push(new TextRun({ text: text.slice(last, m.index), ...base }));
    const tok = m[0];
    if (tok.startsWith('`')) {
      runs.push(new TextRun({ text: tok.slice(1, -1), font: MONO, ...base, size: base.size }));
    } else if (tok.startsWith('**')) {
      runs.push(new TextRun({ text: tok.slice(2, -2), bold: true, ...base }));
    } else {
      runs.push(new TextRun({ text: tok.slice(1, -1), italics: true, ...base }));
    }
    last = m.index + tok.length;
  }
  if (last < text.length) runs.push(new TextRun({ text: text.slice(last), ...base }));
  return runs;
}

/** 行内标记 + 行内公式 → runs（公式优先，避免 $..$ 里的 * 被当强调） */
async function inlineRuns(text: string, base: { font?: string; size?: number } = {}): Promise<Run[]> {
  const runs: Run[] = [];
  for (const part of splitInlineMath(text)) {
    if (!part.math) {
      runs.push(...styledRuns(part.text, base));
      continue;
    }
    const omml = await latexToOmml(part.text, false);
    const comp = omml ? ommlComponent(omml) : null;
    if (comp) runs.push(comp);
    else runs.push(new TextRun({ text: `$${part.text}$`, font: MONO, ...base }));
  }
  return runs.length ? runs : [new TextRun({ text: '', ...base })];
}

/**
 * 模型常把一整页公式写成 `\begin{array}{l} A \\ B \\ C \end{array}`。
 * 拆成一行一条，各自成段，比塞进一个矩阵好看得多。
 */
function splitArrayRows(tex: string): string[] | null {
  const m = tex.match(/^\s*\\begin\{array\}\{[^}]*\}([\s\S]*?)\\end\{array\}\s*$/);
  if (!m) return null;
  const rows = m[1]
    .split(/\\\\/)
    .map((r) => r.replace(/^\s*\[[^\]]*\]/, '').trim())
    .filter((r) => r.length > 0);
  return rows.length > 0 ? rows : null;
}

/** 块公式 → 居中段落；转不出来就退回等宽源码 + 明确标记 */
async function mathParagraphs(tex: string): Promise<Paragraph[]> {
  const src = tex.trim();
  if (!src) return [];

  const rows = splitArrayRows(src) ?? [src];
  const out: Paragraph[] = [];
  const leftovers: string[] = [];

  for (const row of rows) {
    const omml = await latexToOmml(row, true);
    const comp = omml ? ommlComponent(omml) : null;
    if (comp) {
      out.push(
        new Paragraph({
          children: [asChild(comp)],
          alignment: AlignmentType.CENTER,
          spacing: { before: 120, after: 120 },
        })
      );
    } else {
      leftovers.push(row);
    }
  }

  if (leftovers.length > 0) {
    out.push(
      new Paragraph({
        children: [new TextRun({ text: leftovers.join('\n'), font: MONO, size: 20 })],
        indent: { left: 360 },
        spacing: { before: 120, after: 120 },
      })
    );
  }
  return out;
}

async function tableFromHtml(html: string): Promise<Table | null> {
  const parsed = parseTableHtml(html);
  if (!parsed.rows.length) return null;

  const rows: TableRow[] = [];
  for (const cells of parsed.rows) {
    const tcs: TableCell[] = [];
    for (const c of cells) {
      const children = await inlineRuns(c.text, { font: SANS, size: 20 });
      tcs.push(
        new TableCell({
          children: [new Paragraph({ children: asChildren(children) })],
          columnSpan: c.colspan > 1 ? c.colspan : undefined,
          rowSpan: c.rowspan > 1 ? c.rowspan : undefined,
          margins: { top: 60, bottom: 60, left: 100, right: 100 },
          ...(c.header ? { shading: { fill: 'F2F4F7' } } : {}),
        })
      );
    }
    rows.push(new TableRow({ children: tcs, tableHeader: cells.every((c) => c.header) }));
  }

  return new Table({
    rows,
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: 'C8CCD2' },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: 'C8CCD2' },
      left: { style: BorderStyle.SINGLE, size: 4, color: 'C8CCD2' },
      right: { style: BorderStyle.SINGLE, size: 4, color: 'C8CCD2' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: 'C8CCD2' },
      insideVertical: { style: BorderStyle.SINGLE, size: 4, color: 'C8CCD2' },
    },
  });
}

async function blockChildren(markdown: string, pageMode: PageMode): Promise<(Paragraph | Table)[]> {
  const out: (Paragraph | Table)[] = [];
  // 模型输出的有序列表常被空行拆成多个块（`1. 引言` / 空行 / 正文 / `2. 方法`），
  // 每块单独从 1 开始会变成「1. 1. 1.」。这里跨块延续编号，遇到非列表块才归零。
  let olNext = 1;
  // 第一页的标签不能带 pageBreakBefore，否则文档开头会多出一张空白页
  let pageSeen = 0;
  const blocks = splitBlocks(markdown);

  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    if (b.kind === 'heading') olNext = 1;

    switch (b.kind) {
      case 'table': {
        const t = await tableFromHtml(b.html ?? '');
        if (t) out.push(t);
        else out.push(new Paragraph({ children: asChildren(await inlineRuns(b.html ?? '', { font: SANS })) }));
        break;
      }
      case 'math':
        out.push(...(await mathParagraphs(b.text ?? '')));
        break;
      case 'image': {
        const parsed = parseDataUri(b.src ?? '');
        const info = parsed ? imageInfo(parsed.data) : null;
        if (!parsed || !info) {
          // 图注还在但图没了（早期结果或异常数据）：至少留一个可见标记
          out.push(
            new Paragraph({
              children: [new TextRun({ text: b.alt ? `[图] ${b.alt}` : '[图]', font: SANS, color: '6B7280', size: 18 })],
              alignment: AlignmentType.CENTER,
              spacing: { before: 160, after: 160 },
            })
          );
          break;
        }
        const scale = Math.min(1, IMAGE_MAX_WIDTH / info.width);
        out.push(
          new Paragraph({
            children: [
              new ImageRun({
                type: info.kind,
                data: parsed.data,
                transformation: {
                  width: Math.round(info.width * scale),
                  height: Math.round(info.height * scale),
                },
              }),
            ],
            alignment: AlignmentType.CENTER,
            spacing: { before: 160, after: b.alt ? 40 : 160 },
          })
        );
        // 图片与紧随其后的段落是同一句图注时，只保留段落，避免图注出现两遍
        const nextBlock = blocks[bi + 1];
        const nextText = nextBlock && nextBlock.lines ? nextBlock.lines.join('\n') : '';
        const duplicated =
          !!b.alt && !!nextText && loose(nextText) === loose(b.alt);
        if (b.alt && !duplicated) {
          out.push(
            new Paragraph({
              children: [new TextRun({ text: b.alt, italics: true, size: 18, color: '6B7280', font: SANS })],
              alignment: AlignmentType.CENTER,
              spacing: { after: 160 },
            })
          );
        }
        break;
      }
      case 'code':
        for (const line of (b.text ?? '').split('\n')) {
          out.push(new Paragraph({ children: [new TextRun({ text: line, font: MONO, size: 20 })] }));
        }
        break;
      case 'heading':
        out.push(
          new Paragraph({
            children: asChildren(await inlineRuns(b.text ?? '', { font: SANS })),
            heading: HEADINGS[Math.min((b.level ?? 1) - 1, HEADINGS.length - 1)],
            spacing: { before: 240, after: 120 },
          })
        );
        break;
      case 'page': {
        const breakHere = pageMode === 'keep' && pageSeen > 0;
        pageSeen++;
        // 页标签常常已经带页码（`xx.pdf p2` 或 `p1 混合排版`），别再拼一遍
        const label = (b.text ?? '').trim();
        const prefix = new RegExp(`^p${b.level}\\s*[·:：-]?\\s*`, 'i');
        const suffix = new RegExp(`\\s*[·:：-]?\\s*p${b.level}$`, 'i');
        const cleaned = label.replace(prefix, '').replace(suffix, '').trim();
        const text = cleaned ? `p${b.level} · ${cleaned}` : `p${b.level}`;
        out.push(
          new Paragraph({
            children: [
              new TextRun({
                text,
                bold: true,
                size: 18,
                color: '6B7280',
                font: SANS,
              }),
            ],
            spacing: { before: 240, after: 120 },
            ...(breakHere ? { pageBreakBefore: true } : {}),
          })
        );
        break;
      }
      case 'ul':
        for (const line of b.lines ?? []) {
          out.push(new Paragraph({ children: asChildren(await inlineRuns(line, { font: SANS })), bullet: { level: 0 } }));
        }
        break;
      case 'ol': {
        const lines = b.lines ?? [];
        for (const line of lines) {
          out.push(
            new Paragraph({
              children: [new TextRun({ text: `${olNext++}. `, font: SANS }), ...asChildren(await inlineRuns(line, { font: SANS }))],
              indent: { left: 360, hanging: 180 },
            })
          );
        }
        break;
      }
      case 'p':
        out.push(
          new Paragraph({
            children: asChildren(await inlineRuns((b.lines ?? []).join('\n'), { font: SANS })),
            alignment: AlignmentType.LEFT,
            spacing: { after: 120 },
          })
        );
        break;
    }
  }

  return out;
}

export interface DocxDoc {
  /** 已组装好的正文（含页锚点、图片、标题标记） */
  markdown: string;
  title?: string;
  /** keep = 每页另起一页（硬分页符） */
  pageMode?: PageMode;
}

export async function toDocx(doc: DocxDoc): Promise<Buffer> {
  const children: (Paragraph | Table)[] = [];

  if (doc.title) {
    children.push(
      new Paragraph({ children: [new TextRun({ text: doc.title, bold: true, size: 32 })], spacing: { after: 240 } })
    );
  }

  children.push(...(await blockChildren(doc.markdown, doc.pageMode ?? 'merge')));

  const doc2 = new Document({
    styles: {
      default: {
        document: {
          run: { font: SANS, size: 22 },
          paragraph: { spacing: { line: 300 } },
        },
      },
    },
    sections: [{ children }],
  });

  return Packer.toBuffer(doc2);
}
