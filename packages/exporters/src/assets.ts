/**
 * Markdown 导出的图片落地。
 *
 * 内联 data URI 的代价在长文档上直接暴露：一本 71 页的规范里那张整页扫描图
 * 让 md 从 100 KB 涨到 511 KB，粘到笔记软件里也是一串乱码。
 * 所以 md 改为把图片写到同级的 `<名字>.assets/` 目录，正文里用相对路径引用；
 * HTML 与 DOCX 仍然内嵌（它们本来就是单文件交付物）。
 */

export interface MarkdownAsset {
  /** 相对 md 文件的引用路径，如 `x.assets/img-1.png` */
  href: string;
  /** 相对 md 文件的写入路径（与 href 相同，便于调用方拼目录） */
  path: string;
  data: Buffer;
}

export interface SplitAssetsResult {
  markdown: string;
  assets: MarkdownAsset[];
}

const IMAGE_RE = /!\[([^\]]*)\]\((data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+))\)/g;

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
};

/**
 * 把 markdown 里的内联图片抽成旁置文件。
 *
 * @param markdown 已组装好的正文
 * @param dirName 资产目录名（相对 md 文件），例如 `报告.assets`
 */
export function splitMarkdownAssets(markdown: string, dirName: string): SplitAssetsResult {
  const assets: MarkdownAsset[] = [];
  let index = 0;

  const out = markdown.replace(IMAGE_RE, (_m, alt: string, _uri: string, mime: string, b64: string) => {
    const ext = EXT[mime.toLowerCase()] ?? 'png';
    const name = `img-${++index}.${ext}`;
    const rel = `${dirName}/${name}`;
    assets.push({ href: rel, path: rel, data: Buffer.from(b64.replace(/\s+/g, ''), 'base64') });
    return `![${alt}](${rel})`;
  });

  return { markdown: out, assets };
}
