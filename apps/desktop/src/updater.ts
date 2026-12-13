/**
 * 版本更新：查 GitHub Releases，有新版就提示并在应用内下载安装包。
 *
 * 为什么不上 electron-updater：它要求打包时产出 latest.yml 并配 publish，
 * 那套脚手架会把「装包」和「发版」绑在一起；本仓库的发布是手动 `npm run pack` +
 * 上传 Release 资产。这里按同样的资产约定走：有 `moocr-*-setup-*.exe` 就下载它。
 *
 * 下载完**不直接执行**：主进程先拿 Release 的 digest 对账，再由用户在确认框里
 * （带来源 URL 与文件名）点头 —— 「全程本地、不联网就不该有第二轮网络请求」这款产品
 * 承诺之下，唯一允许的联网动作必须每一步都看得见、可拒绝。
 *
 * 网络不通、限流、私有仓库都只当作「没有更新」，绝不打断启动。
 */

export interface UpdateInfo {
  version: string;
  /** 安装包直链；没有资产时为 null（只提示，不下载） */
  assetUrl: string | null;
  assetName: string | null;
  /** GitHub 给的资产摘要（`sha256:<hex>`）；老 Release 可能没有 */
  digest?: string | null;
  notes: string;
  pageUrl: string;
}

const DEFAULT_REPO = 'KevinZjYang/moocr';

/** 开源项目的两个固定地址：界面上要给用户看得见、点得到（不接收渲染层传入的任意 URL） */
export const PROJECT_URL = `https://github.com/${DEFAULT_REPO}`;
export const RELEASES_URL = `https://github.com/${DEFAULT_REPO}/releases/latest`;

/** 下载完的安装包：`sha256` 是本地实算值，用来和 Release 上的 digest 对账 */
export interface DownloadedUpdate {
  path: string;
  sha256: string;
}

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
  assets?: { name?: string; browser_download_url?: string; digest?: string | null }[];
}

/**
 * 资产名落盘前必须洗干净。
 *
 * `assets[].name` 是上传者可控的字符串：一个叫 `..\..\..\Windows\System32\x.exe` 的资产
 * 直接喂给 `path.join(dir, name)` 会写到 updates 目录外面去，而下载完的结果又要被
 * `shell.openPath` 执行 —— 这条链子上不能有任何由远端决定的路径分量。
 *
 * 规则：只留最后一段（顺手挡掉 `/`、`\`、`.`、`..`），再过一遍白名单
 * （安装包名里的空格、括号、+ 是常见的，保留），`..` 折叠成一个点，开头的点去掉。
 */
export function safeAssetName(raw: string): string {
  const base =
    String(raw ?? '')
      .replace(/[\\/]+/g, '/')
      .split('/')
      .filter((s) => s !== '' && s !== '.' && s !== '..')
      .pop() ?? '';
  const cleaned = base
    .replace(/[^A-Za-z0-9._()+\- ]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[. ]+/, '')
    .trim();
  return cleaned === '' ? 'moocr-update.bin' : cleaned;
}

/** 只接受 https：http 直链既可能是被劫持的，也可能被中间层替换 */
export function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export type DigestVerdict = 'ok' | 'mismatch' | 'absent';

/**
 * 拿 Release 上的 digest 和本地实算的 sha256 对账。
 *
 * `absent` 不等于通过：它只说明发布方没提供摘要，调用方必须把「没有摘要」这件事
 * 明确摆到用户面前（确认框里写清来源与文件名），不能当成校验成功静默放行。
 */
export function verifyDigest(expected: string | null | undefined, actualSha256: string): DigestVerdict {
  const m = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(String(expected ?? '').trim());
  if (!m) return 'absent';
  return m[1].toLowerCase() === String(actualSha256).trim().toLowerCase() ? 'ok' : 'mismatch';
}

/** 检查更新的结果：必须把「没有新版本」「连不上/被限流」「这个仓库还没有发布」分开 */
export type UpdateCheck =
  | { kind: 'newer'; info: UpdateInfo }
  | { kind: 'current' }
  | { kind: 'no-releases' }
  | { kind: 'failed'; reason: string };

/** 解析 releases/latest 的响应体。抽成纯函数是因为它含全部判定逻辑，且不依赖网络。 */
export function parseRelease(json: ReleaseJson, current: string): UpdateCheck {
  const version = (json.tag_name ?? '').replace(/^v/i, '');
  if (!version) return { kind: 'failed', reason: '发布信息里没有版本号' };
  if (!isNewer(version, current)) return { kind: 'current' };

  const assets = json.assets ?? [];
  const setup =
    assets.find((a) => /moocr-.*-setup-.*\.exe$/i.test(a.name ?? '')) ??
    assets.find((a) => /\.exe$/i.test(a.name ?? '')) ??
    null;

  return {
    kind: 'newer',
    info: {
      version,
      assetUrl: setup?.browser_download_url ?? null,
      assetName: setup?.name ?? null,
      digest: setup?.digest ?? null,
      notes: (json.body ?? '').slice(0, 2000),
      pageUrl: json.html_url ?? `https://github.com/${DEFAULT_REPO}/releases`,
    },
  };
}

/**
 * 查最新 Release。
 *
 * 早先所有失败都返回 null，于是「连不上 GitHub / 被限流 / 仓库还没发布」在界面上
 * 和「已是最新版本」长得一模一样 —— 用户以为检查过了，其实一次都没查成。
 * 现在把失败原因带回去，调用方必须分别说人话。
 */
export async function checkForUpdate(current: string, repo = DEFAULT_REPO): Promise<UpdateCheck> {
  let res: Response;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'moocr-updater' },
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    return { kind: 'failed', reason: `连不上 GitHub（${(e as Error).message || '网络不可用'}）` };
  }
  if (res.status === 404) return { kind: 'no-releases' };
  if (!res.ok) {
    const hint = res.status === 403 || res.status === 429 ? '（可能被限流，稍后再试）' : '';
    return { kind: 'failed', reason: `GitHub 返回 ${res.status}${hint}` };
  }
  try {
    return parseRelease((await res.json()) as ReleaseJson, current);
  } catch {
    return { kind: 'failed', reason: '发布信息解析失败' };
  }
}

/**
 * 下载安装包到指定目录，返回本地路径与实算摘要。
 * 边下边写临时文件，完成后再 rename —— 中断不会留下半个 exe 被误执行。
 *
 * 摘要在这里算：调用方（主进程）拿它跟 Release 的 digest 对账，对不上就删掉不执行。
 */
export async function downloadUpdate(
  info: UpdateInfo,
  dir: string,
  onProgress?: (received: number, total: number) => void,
  deps: { fetchImpl?: typeof fetch } = {}
): Promise<DownloadedUpdate> {
  if (!info.assetUrl || !info.assetName) throw new Error('这个版本没有可下载的安装包');
  if (!isHttpsUrl(info.assetUrl)) throw new Error(`安装包直链不是 https，已拒绝下载：${info.assetUrl}`);
  const fs = await import('node:fs');
  const path = await import('node:path');
  const crypto = await import('node:crypto');
  const { Readable, Transform } = await import('node:stream');
  const { pipeline } = await import('node:stream/promises');
  fs.mkdirSync(dir, { recursive: true });

  const target = path.join(dir, safeAssetName(info.assetName));
  const tmp = `${target}.part`;
  const res = await (deps.fetchImpl ?? fetch)(info.assetUrl, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);

  const total = Number(res.headers.get('content-length') ?? 0);
  const hash = crypto.createHash('sha256');
  let received = 0;
  const out = fs.createWriteStream(tmp);
  const meter = new Transform({
    transform(chunk: Buffer | Uint8Array, _encoding, callback) {
      try {
        const buf = Buffer.from(chunk);
        hash.update(buf);
        received += buf.byteLength;
        onProgress?.(received, total);
        callback(null, buf);
      } catch (e) {
        callback(e as Error);
      }
    },
  });
  try {
    // pipeline propagates backpressure from disk to the response stream and rejects on
    // either source or file errors, so a slow disk cannot accumulate the whole installer in RAM.
    await pipeline(
      Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>),
      meter,
      out
    );
  } catch (e) {
    // 半截文件必须清掉：updates 目录里的任何 exe 都不该是意外出现的
    out.destroy();
    try {
      await fs.promises.rm(tmp, { force: true });
    } catch {
      /* 删不掉也不影响抛错 */
    }
    throw e;
  }
  await fs.promises.rename(tmp, target);
  return { path: target, sha256: hash.digest('hex') };
}
