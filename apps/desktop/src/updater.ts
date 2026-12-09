/**
 * 版本更新：查 GitHub Releases，有新版就提示并在应用内下载安装包。
 *
 * 为什么不上 electron-updater：它要求打包时产出 latest.yml 并配 publish，
 * 那套脚手架会把「装包」和「发版」绑在一起；本仓库的发布是手动 `npm run pack` +
 * 上传 Release 资产。这里按同样的资产约定走：有 `moocr-*-setup-*.exe` 就下载它、
 * 下载完直接调起安装程序，用户不用去浏览器里找。
 *
 * 网络不通、限流、仓库私有都只当作「没有更新」，绝不打断启动。
 */

export interface UpdateInfo {
  version: string;
  /** 安装包直链；没有资产时为 null（只提示，不下载） */
  assetUrl: string | null;
  assetName: string | null;
  notes: string;
  pageUrl: string;
}

const DEFAULT_REPO = 'KevinZjYang/moocr';

/** 版本比较：只认 `x.y.z`，其余字符（v 前缀、-beta）忽略 */
export function isNewer(latest: string, current: string): boolean {
  const parse = (s: string) =>
    s
      .replace(/^v/i, '')
      .split(/[.\-+]/)
      .map((n) => Number.parseInt(n, 10))
      .map((n) => (Number.isFinite(n) ? n : 0));
  const a = parse(latest);
  const b = parse(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

interface ReleaseJson {
  tag_name?: string;
  body?: string;
  html_url?: string;
  assets?: { name?: string; browser_download_url?: string }[];
}

/** 查最新 Release。失败返回 null（含离线、限流、404）。 */
export async function checkForUpdate(current: string, repo = DEFAULT_REPO): Promise<UpdateInfo | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'moocr-updater' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as ReleaseJson;
    const version = (json.tag_name ?? '').replace(/^v/i, '');
    if (!version || !isNewer(version, current)) return null;

    const assets = json.assets ?? [];
    const setup =
      assets.find((a) => /moocr-.*-setup-.*\.exe$/i.test(a.name ?? '')) ??
      assets.find((a) => /\.exe$/i.test(a.name ?? '')) ??
      null;

    return {
      version,
      assetUrl: setup?.browser_download_url ?? null,
      assetName: setup?.name ?? null,
      notes: (json.body ?? '').slice(0, 2000),
      pageUrl: json.html_url ?? `https://github.com/${repo}/releases`,
    };
  } catch {
    return null;
  }
}

/**
 * 下载安装包到指定目录，返回本地路径。
 * 边下边写临时文件，完成后再 rename —— 中断不会留下半个 exe 被误执行。
 */
export async function downloadUpdate(
  info: UpdateInfo,
  dir: string,
  onProgress?: (received: number, total: number) => void
): Promise<string> {
  if (!info.assetUrl || !info.assetName) throw new Error('这个版本没有可下载的安装包');
  const fs = await import('node:fs');
  const path = await import('node:path');
  fs.mkdirSync(dir, { recursive: true });

  const target = path.join(dir, info.assetName);
  const tmp = `${target}.part`;
  const res = await fetch(info.assetUrl, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);

  const total = Number(res.headers.get('content-length') ?? 0);
  let received = 0;
  const out = fs.createWriteStream(tmp);
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    out.write(Buffer.from(chunk));
    received += chunk.byteLength;
    onProgress?.(received, total);
  }
  await new Promise<void>((resolve, reject) => out.end(() => resolve()).on('error', reject));
  fs.renameSync(tmp, target);
  return target;
}
