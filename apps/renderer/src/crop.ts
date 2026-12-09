/**
 * 手动框选区域裁剪（capability-gaps G14）。
 *
 * 扫描件的区域裁剪本来只存在于「有文本层」的 PDF 上（那时能靠框线与公式行定位）。
 * flow-structure 的 S3 明确不引入版面检测模型，所以这里只做不违反那条边界的形态：
 * 用户自己框一块，我们把框内那部分裁出来单独识别 —— 整页进模型的 prefill
 * 成本是裁片的十几倍，而结果通常不更好（页面其它内容会干扰表格输出）。
 */
export interface CropRect {
  /** 相对整图的像素坐标 */
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 从 dataURL 里裁一块，返回 PNG dataURL。太小的框直接返回 null（多半是误点） */
export async function cropDataUrl(dataUrl: string, rect: CropRect): Promise<string | null> {
  if (rect.width < 16 || rect.height < 16) return null;
  const img = await loadImage(dataUrl);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(rect.width));
  canvas.height = Math.max(1, Math.round(rect.height));
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return null;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, rect.x, rect.y, rect.width, rect.height, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

/** 图片的原始像素尺寸；拿不到时返回 0 */
export async function imageSize(dataUrl: string): Promise<{ width: number; height: number }> {
  try {
    const img = await loadImage(dataUrl);
    return { width: img.naturalWidth || img.width, height: img.naturalHeight || img.height };
  } catch {
    return { width: 0, height: 0 };
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片加载失败'));
    img.src = src;
  });
}
