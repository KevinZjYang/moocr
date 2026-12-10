/**
 * 从 dataURI 头部读出图片的像素量（百万像素）。
 *
 * 为什么不能拿 base64 长度估：页面位图是 canvas 导出的 PNG，一页纯文字扫描件
 * 能压到 300 KB —— 按「PNG 2.2 字节/像素」一算只剩 0.14 MP，auto 档位判定会以为
 * 整批都是小图，永远选 standard（G13 的自动选档等于没开）。宽高就写在文件头里，
 * 读前几十 KB 就够，不需要对几十 MB 的图做全量解码。
 *
 * 认不出的格式退回按字节估（粗也比没有这个维度强）；两者都拿不到就返回 undefined，
 * 让调用方把它当「未知」而不是 0。
 */

/** 头部最多解这么多 base64 字符（≈48 KB 原始字节）：JPEG 的 SOF 通常在 EXIF 之后但远在这个范围内 */
const HEAD_B64_CHARS = 64 * 1024;

/** dataURI 的 base64 头几个字节；不是 base64 dataURI 就返回 null */
function headBytes(uri: string): Buffer | null {
  if (!uri.startsWith('data:')) return null;
  const comma = uri.indexOf(',');
  if (comma < 0) return null;
  const meta = uri.slice(5, comma).toLowerCase();
  if (!meta.includes('base64')) return null;
  const start = comma + 1;
  // 切片长度必须是 4 的倍数，否则 base64 解码会从尾部拉进半个字节
  const end = Math.min(uri.length, start + HEAD_B64_CHARS);
  const aligned = start + Math.floor((end - start) / 4) * 4;
  try {
    return Buffer.from(uri.slice(start, aligned), 'base64');
  } catch {
    return null;
  }
}

interface Size {
  width: number;
  height: number;
}

function pngSize(b: Buffer): Size | null {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('ascii', 12, 16) === 'IHDR') {
    const width = b.readUInt32BE(16);
    const height = b.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/** JPEG：逐段跳到 SOF，宽高在那里（DHT/JPG/DAC 也落在 0xC0–0xCF，要排除） */
function jpegSize(b: Buffer): Size | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = b[i + 1];
    // 无长度字段的标记：TEM、RSTn、SOI
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = b.readUInt16BE(i + 5);
      const width = b.readUInt16BE(i + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    i += 2 + len;
  }
  return null;
}

function gifSize(b: Buffer): Size | null {
  if (b.length > 10 && b.toString('ascii', 0, 4) === 'GIF8') {
    const width = b.readUInt16LE(6);
    const height = b.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function bmpSize(b: Buffer): Size | null {
  if (b.length > 26 && b.toString('ascii', 0, 2) === 'BM') {
    const width = Math.abs(b.readInt32LE(18));
    const height = Math.abs(b.readInt32LE(22));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/** 兜底：按每像素字节数粗估（JPEG 0.6、其余 2.2），只为「有这个维度」 */
function byteEstimate(uri: string, payloadChars: number): number | undefined {
  if (payloadChars <= 0) return undefined;
  const bytes = Math.floor((payloadChars * 3) / 4);
  const perPixel = /^data:image\/(png|bmp|tiff?)/i.test(uri) ? 2.2 : 0.6;
  return bytes / perPixel / 1_000_000;
}

export function imageMegapixels(uri: string): number | undefined {
  const comma = uri.startsWith('data:') ? uri.indexOf(',') : -1;
  if (comma < 0) return undefined;
  const head = headBytes(uri);
  if (head) {
    const size = pngSize(head) ?? jpegSize(head) ?? gifSize(head) ?? bmpSize(head);
    if (size) return (size.width * size.height) / 1_000_000;
  }
  return byteEstimate(uri, uri.length - comma - 1);
}
