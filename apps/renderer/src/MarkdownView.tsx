/**
 * 极简 Markdown 渲染器：只支持模型实际会输出的结构。
 *
 * 公式走 temml（LaTeX → MathML，离线、不联网、无需额外字体），
 * 渲染不出来就退回原文，不能让一条坏公式把整页预览搞挂。
 *
 * 安全边界：全文走 React 元素，两处 innerHTML 例外——
 *   1. 表格：必须先过 sanitizeTableHtml，只允许 table/thead/tbody/tr/th/td + colspan/rowspan；
 *   2. 公式：只允许 temml 产出的 MathML，过 sanitizeMath 去掉脚本与链接。
 * 模型输出是不可信数据，不做白名单就等于在 Electron 里执行任意 HTML。
 */
import React from 'react';
import temml from 'temml';
import 'temml/dist/Temml-Local.css';

const CELL_TAGS = /^<(\/?)(table|thead|tbody|tr|th|td)((?:\s+(?:colspan|rowspan|class)="[^"]*")*)\s*(\/?)>$/;

export function sanitizeTableHtml(html: string): string | null {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, '');
  // 文本节点里不能出现裸 '<'
  if (cleaned.replace(/<[^>]*>/g, '').includes('<')) return null;

  let bad = false;
  const out = cleaned.replace(/<\/?[a-zA-Z][^>]*>/g, (tag) => {
    const m = tag.match(CELL_TAGS);
    if (!m) {
      bad = true;
      return '';
    }
    const attrs = (m[3] ?? '')
      .replace(/\s+class="[^"]*"/g, '')
      .replace(/(colspan|rowspan)="(\d{1,3})"/g, (_, k: string, v: string) => ` ${k}="${Math.min(64, Number(v))}"`);
    return `<${m[1]}${m[2]}${attrs}>`;
  });
  return bad ? null : out;
}

/**
 * 公式 HTML 的白名单清洗。
 *
 * temml 的模板自己只产 MathML，但 `\text{}`、`\href{}` 这些入口吃的是模型文本，
 * 所以照样去掉脚本、内联事件与链接（包一层链接在公式里没有意义）。
 */
export function sanitizeMath(html: string): string | null {
  if (/<\s*(script|style|iframe|object|embed|link|meta)\b/i.test(html)) return null;
  const cleaned = html
    .replace(/<\s*a\b[^>]*>/gi, '')
    .replace(/<\/\s*a\s*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(?:href|src|xlink:href)\s*=\s*("javascript:[^"]*"|'javascript:[^']*')/gi, '');
  return cleaned;
}

/** 同一页里同一条公式会重复渲染很多次（比如公式编号），结果按 tex 缓存 */
const mathCache = new Map<string, string | null>();

/** ⩾/⩽ 这类冷门不等号很多字体没有字形，归一到 ≥/≤（与 DOCX 导出保持一致） */
const GLYPH_FALLBACK: Record<string, string> = { '⩾': '≥', '⩽': '≤', '≧': '≥', '≦': '≤' };

function renderMath(tex: string, display: boolean): string | null {
  const src = tex.trim();
  if (!src) return null;
  const key = `${display ? 'd' : 'i'}:${src}`;
  const hit = mathCache.get(key);
  if (hit !== undefined) return hit;

  let out: string | null = null;
  try {
    const html = temml.renderToString(src, { displayMode: display, throwOnError: false, annotate: false });
    const safe = html && html.includes('<math') ? sanitizeMath(html) : null;
    out = safe ? safe.replace(/[⩾⩽≧≦]/g, (c) => GLYPH_FALLBACK[c] ?? c) : null;
  } catch {
    out = null;
  }

  if (mathCache.size > 800) mathCache.clear();
  mathCache.set(key, out);
  return out;
}

/**
 * 表格单元格里的公式。
 *
 * 表格走的是 innerHTML 白名单那条路，绕过了 inline()，所以单元格里的
 * `\(L_{0} \leqslant 50\)` 会原样显示成源码。这里在注入前把文本节点里的公式换成 MathML。
 * 只处理标签之间的文本（`>…<`），属性值不碰。
 *
 * 注意单元格文本是转义过的（`50 &lt; L`），公式源码必须先还原成 `<` 再交给 temml，
 * 否则会渲染出字面的 `&lt;`。
 */
function renderMathInHtml(html: string): string {
  const inlineMath = /\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g;
  return html.replace(/>([^<]*)</g, (_m, text: string) => {
    const replaced = text.replace(inlineMath, (all, paren: string | undefined, dollar: string | undefined) => {
      const tex = (paren ?? dollar ?? '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .trim();
      return renderMath(tex, false) ?? all;
    });
    return `>${replaced}<`;
  });
}

/** 行内：`code`、**粗体**、*斜体*、$公式$、\(公式\) */
function inline(text: string, keyBase: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\$[^$\n]+\$)|(\\\([\s\S]+?\\\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const tok = m[0];
    const k = `${keyBase}-${i++}`;
    if (m[1]) nodes.push(<code key={k}>{tok.slice(1, -1)}</code>);
    else if (m[2]) nodes.push(<strong key={k}>{tok.slice(2, -2)}</strong>);
    else if (m[3]) nodes.push(<em key={k}>{tok.slice(1, -1)}</em>);
    else {
      const tex = m[4] ? tok.slice(1, -1) : tok.slice(2, -2);
      const html = renderMath(tex, false);
      if (html) {
        nodes.push(<span key={k} className="math-inline math-rendered" dangerouslySetInnerHTML={{ __html: html }} />);
      } else {
        nodes.push(<code key={k}>{tex}</code>);
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function renderBlock(block: string, idx: number, olStart = 1): React.ReactNode {
  const key = `b${idx}`;

  if (block.startsWith('<table')) {
    const safe = sanitizeTableHtml(block);
    if (safe) {
      return (
        <div
          key={key}
          className="table-wrap"
          dangerouslySetInnerHTML={{ __html: renderMathInHtml(safe) }}
        />
      );
    }
    return (
      <pre key={key} className="raw-block" title="表格 HTML 未通过白名单校验，按原文显示">
        {block}
      </pre>
    );
  }

  const heading = block.match(/^(#{1,6})\s+(.*)$/);
  if (heading) {
    const level = heading[1].length;
    const Tag = `h${level}` as 'h1';
    return React.createElement(Tag, { key }, inline(heading[2], key));
  }

  // 整块 LaTeX：\[ ... \] 或 $$ ... $$
  const blockMath = block.trim().match(/^\\\[([\s\S]*)\\\]$|^\$\$([\s\S]*)\$\$$/);
  if (blockMath) {
    const tex = (blockMath[1] ?? blockMath[2] ?? '').trim();
    const html = renderMath(tex, true);
    if (html) {
      return (
        <div key={key} className="math-block math-rendered" dangerouslySetInnerHTML={{ __html: html }} />
      );
    }
    return (
      <pre key={key} className="math-block" title="这条公式渲染失败，按原文显示">
        {block.trim()}
      </pre>
    );
  }

  const lines = block.split('\n');
  if (lines.every((l) => /^\s*([-*]|\d+\.)\s+/.test(l))) {
    const ordered = /^\s*\d+\./.test(lines[0]);
    const items = lines.map((l, j) => (
      <li key={`${key}-${j}`}>{inline(l.replace(/^\s*([-*]|\d+\.)\s+/, ''), `${key}-${j}`)}</li>
    ));
    return ordered ? (
      <ol key={key} start={olStart}>
        {items}
      </ol>
    ) : (
      <ul key={key}>{items}</ul>
    );
  }

  return <p key={key}>{inline(block, key)}</p>;
}

export function MarkdownView({ markdown }: { markdown: string }): React.ReactElement {
  const blocks = markdown.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);

  // 模型输出的有序列表常被空行拆成多块（`1. 引言` / 空行 / 正文 / `2. 方法`），
  // 每块单独从 1 开始会显示成「1. 1. 1.」。跨块延续编号，遇到标题才归零。
  let olNext = 1;

  return (
    <div className="markdown">
      {blocks.map((b, i) => {
        if (b.startsWith('#')) olNext = 1;
        const ordered = b.split('\n').every((l) => /^\s*\d+\.\s+/.test(l));
        let start = 1;
        if (ordered) {
          start = olNext;
          olNext += b.split('\n').length;
        }
        return renderBlock(b, i, start);
      })}
    </div>
  );
}
