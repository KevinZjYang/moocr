/**
 * LaTeX → MathML，供「所有要显示公式的地方」共用。
 *
 * 预览（apps/renderer/src/MarkdownView.tsx）与导出的 HTML 都走这里，
 * 免得两边各写一套渲染与归一，最后公式在预览里正常、在导出里还是源码。
 *
 * 选 temml 的理由：它已经是依赖（DOCX 转 OMML 用的就是它），纯 JS、离线、
 * 不需要额外的字体包；输出 MathML，Electron/Chromium 与主流浏览器原生渲染。
 *
 * 同步 API：temml 的 renderToString 本来就是同步的，这里静态引入，
 * 调用方不必为了渲染公式把整条导出链路改成 async。
 */
import temml from 'temml';

type TemmlApi = { renderToString: (tex: string, opts?: Record<string, unknown>) => string };

const api = ((temml as unknown as { default?: TemmlApi }).default ?? temml) as TemmlApi;

/** 同一个模块实例里缓存渲染结果：一页里同一条公式常常出现多次 */
const cache = new Map<string, string | null>();

/** ⩾/⩽ 这类冷门不等号很多字体没有字形，归一到 ≥/≤ */
const GLYPH_FALLBACK: Record<string, string> = { '⩾': '≥', '⩽': '≤', '≧': '≥', '≦': '≤' };

export function normalizeMathGlyphs(text: string): string {
  return text.replace(/[⩾⩽≧≦]/g, (c) => GLYPH_FALLBACK[c] ?? c);
}

/**
 * 公式 HTML 的白名单清洗。
 *
 * temml 的模板自己只产 MathML，但 `\text{}`、`\href{}` 这些入口吃的是模型文本，
 * 所以照样去掉脚本、内联事件与链接（包一层链接在公式里没有意义）。
 */
export function sanitizeMath(html: string): string | null {
  if (/<\s*(script|style|iframe|object|embed|link|meta)\b/i.test(html)) return null;
  return html
    .replace(/<\s*a\b[^>]*>/gi, '')
    .replace(/<\/\s*a\s*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(?:href|src|xlink:href)\s*=\s*("javascript:[^"]*"|'javascript:[^']*')/gi, '');
}

/** 渲染一条公式；失败返回 null（调用方回退成源码） */
export function renderMath(tex: string, display: boolean): string | null {
  const src = tex.trim();
  if (!src) return null;

  const key = `${display ? 'd' : 'i'}:${src}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;

  let out: string | null = null;
  try {
    const html = api.renderToString(src, { displayMode: display, throwOnError: false, annotate: false });
    out = html && html.includes('<math') ? sanitizeMath(normalizeMathGlyphs(html)) : null;
  } catch {
    out = null;
  }

  if (cache.size > 800) cache.clear();
  cache.set(key, out);
  return out;
}

/** 行内公式：`$…$` 或 `\(…\)` */
export const INLINE_MATH_RE = /\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g;

function unescapeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/** 从匹配结果里取出公式源码（`\(…\)` 或 `$…$`） */
export function mathSourceFromMatch(paren: string | undefined, dollar: string | undefined): string {
  return unescapeEntities(paren ?? dollar ?? '').trim();
}

/**
 * 把 HTML 文本节点里的公式换成 MathML。
 *
 * 表格走的是 innerHTML 路线（单元格文本已被转义），所以公式源码要先还原实体，
 * 否则 `50 &lt; L` 会被渲染成字面的 `&lt;`。只处理标签之间的文本，属性值不碰。
 */
export function renderMathInHtml(html: string): string {
  return html.replace(/>([^<]*)</g, (_m, text: string) => {
    const replaced = text.replace(INLINE_MATH_RE, (all, paren: string | undefined, dollar: string | undefined) =>
      renderMath(mathSourceFromMatch(paren, dollar), false) ?? all
    );
    return `>${replaced}<`;
  });
}
