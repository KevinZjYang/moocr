/**
 * 版本更新：先查自建下载中心，失败再退回 GitHub Releases；有新版就提示并下载安装包。
 *
 * 为什么不上 electron-updater：它要求打包时产出 latest.yml 并配 publish，
 * 那套脚手架会把「装包」和「发版」绑在一起；本仓库的发布是手动 `npm run pack` +
 * 上传 Release 资产。这里按同样的资产约定走：有 `moocr-*-setup-*.exe` 就下载它。
 *
 * 为什么两条通道：api.github.com 在国内会限流/连不上，那时「检查更新」实际上一次都没查成。
 * 下载中心（dl.yiun.top）由自己维护、带版本清单与 sha256，先问它；它没发布或不可达才问 GitHub。
 * 下载中心成功即短路，不再打 GitHub —— 代价是「忘了把版本发到下载中心」会让客户端看不到这次
 * 更新，由 `npm run hub:verify` 对比两边版本、落后时报警兜住。
 *
 * 下载完**不直接执行**：主进程先拿摘要对账，再由用户在确认框里
 * （带来源 URL 与文件名）点头 —— 「全程本地、不联网就不该有第二轮网络请求」这款产品
 * 承诺之下，唯一允许的联网动作必须每一步都看得见、可拒绝。
 *
 * 网络不通、限流、私有仓库都只当作「没有更新」，绝不打断启动。
 */

/** 更新来自哪条通道：界面要如实说明，不能把下载中心说成 GitHub */
export type UpdateSource = 'hub' | 'github';

export interface UpdateInfo {
  version: string;
  /** 安装包直链；没有资产时为 null（只提示，不下载） */
  assetUrl: string | null;
  assetName: string | null;
  /** 发布方给的资产摘要（`sha256:<hex>`）；老 Release 可能没有 */
  digest?: string | null;
  notes: string;
  pageUrl: string;
  source: UpdateSource;
}

const DEFAULT_REPO = 'KevinZjYang/moocr';

/** 自建下载中心：项目/渠道在发布脚本里也是同一组常量 */
export const DEFAULT_HUB_BASE = 'https://dl.yiun.top';
export const HUB_PROJECT = 'moocr';
export const HUB_CHANNEL = 'stable';

/** 开源项目的两个固定地址：界面上要给用户看得见、点得到（不接收渲染层传入的任意 URL） */
export const PROJECT_URL = `https://github.com/${DEFAULT_REPO}`;
export const RELEASES_URL = `https://github.com/${DEFAULT_REPO}/releases/latest`;

const trimBase = (base: string) => String(base ?? '').replace(/\/+$/, '');

/** 渠道的固定下载地址（始终指向该渠道当前版本的主文件） */
export function hubStableUrl(base = DEFAULT_HUB_BASE): string {
  return `${trimBase(base)}/u/${HUB_PROJECT}/${HUB_CHANNEL}`;
}

/** 渠道的版本清单：版本号、更新说明与全部文件的 sha256 都在这里 */
export function hubManifestUrl(base = DEFAULT_HUB_BASE): string {
  return `${hubStableUrl(base)}/manifest.json`;
}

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
      source: 'github',
    },
  };
}

/** 下载中心 `/u/{project}/{channel}/manifest.json` 的响应体（服务端 Hub.manifest 的形状） */
export interface HubManifestJson {
  project?: string;
  channel?: string;
  version?: string;
  notes?: string | null;
  published_at?: string | null;
  assets?: {
    id?: number;
    filename?: string;
    size?: number;
    sha256?: string;
    platform?: string;
    arch?: string;
    primary?: boolean;
    url?: string;
  }[];
}

/**
 * 解析下载中心的版本清单。
 *
 * 与 GitHub 通道的关键差别：清单里**每个文件都带 sha256**，所以走这条路一定拿得到摘要，
 * 下载后能真校验，而不是只有「发布方没给摘要」这一种结局。
 */
export function parseHubManifest(
  json: HubManifestJson,
  current: string,
  hubBase = DEFAULT_HUB_BASE
): UpdateCheck {
  const version = String(json.version ?? '').replace(/^v/i, '');
  if (!version) return { kind: 'failed', reason: '下载中心清单里没有版本号' };
  if (!isNewer(version, current)) return { kind: 'current' };

  const assets = (json.assets ?? []).filter((a) => typeof a?.url === 'string' && a.url);
  const exes = assets.filter((a) => /\.exe$/i.test(a.filename ?? ''));
  const setup =
    exes.find((a) => /moocr-.*-setup-.*\.exe$/i.test(a.filename ?? '')) ??
    exes.find((a) => a.primary) ??
    exes[0] ??
    null;
  const sha = /^[0-9a-f]{64}$/i.test(String(setup?.sha256 ?? '').trim())
    ? String(setup?.sha256).trim().toLowerCase()
    : null;
  // 清单里的 url 按文档是相对路径（/f/{id}/{filename}），但下载只认 https；
  // 这里统一补成绝对地址，免得「verify 能过、客户端下不了」
  let assetUrl: string | null = null;
  if (setup?.url) {
    try {
      assetUrl = new URL(setup.url, `${trimBase(hubBase)}/`).toString();
    } catch {
      assetUrl = null;
    }
  }

  return {
    kind: 'newer',
    info: {
      version,
      assetUrl,
      assetName: setup?.filename ?? null,
      digest: sha ? `sha256:${sha}` : null,
      notes: String(json.notes ?? '').slice(0, 2000),
      pageUrl: hubStableUrl(hubBase),
      source: 'hub',
    },
  };
}

export interface CheckForUpdateOptions {
  repo?: string;
  hubBase?: string;
  /** 测试注入用；默认用全局 fetch */
  fetchImpl?: typeof fetch;
}

/**
 * 查最新版本：下载中心优先，GitHub 兜底。
 *
 * 早先所有失败都返回 null，于是「连不上 GitHub / 被限流 / 仓库还没发布」在界面上
 * 和「已是最新版本」长得一模一样 —— 用户以为检查过了，其实一次都没查成。
 * 现在把失败原因带回去，调用方必须分别说人话；两条通道都失败时把两边的原因都带上。
 */
export async function checkForUpdate(
  current: string,
  opts: CheckForUpdateOptions = {}
): Promise<UpdateCheck> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const hubBase = opts.hubBase ?? DEFAULT_HUB_BASE;
  const repo = opts.repo ?? DEFAULT_REPO;

  const hub = await checkHub(current, hubBase, fetchImpl);
  // current / newer 是下载中心的权威结论；「没发布」与「查不成」都还要问 GitHub
  if (hub.kind === 'newer' || hub.kind === 'current') return hub;

  const gh = await checkGithub(current, repo, fetchImpl);
  if (gh.kind !== 'failed') {
    // GitHub 说「仓库还没发布」时，下载中心连不上的原因也不能吞掉：
    // 否则用户看到「还没有发布版本」，而真正的问题是自己的下载中心不可达。
    if (gh.kind === 'no-releases' && hub.kind === 'failed') {
      return { kind: 'failed', reason: `下载中心：${hub.reason}；GitHub：还没有发布版本` };
    }
    return gh;
  }

  const hubReason = hub.kind === 'failed' ? hub.reason : '还没有发布版本';
  return { kind: 'failed', reason: `下载中心：${hubReason}；GitHub：${gh.reason}` };
}

async function checkHub(
  current: string,
  hubBase: string,
  fetchImpl: typeof fetch
): Promise<UpdateCheck> {
  let res: Response;
  try {
    res = await fetchImpl(hubManifestUrl(hubBase), {
      headers: { accept: 'application/json', 'user-agent': 'moocr-updater' },
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    return { kind: 'failed', reason: `连不上下载中心（${(e as Error).message || '网络不可用'}）` };
  }
  // 渠道还没发布过：当成「这里没有」，让调用方去问 GitHub
  if (res.status === 404) return { kind: 'no-releases' };
  if (!res.ok) return { kind: 'failed', reason: `下载中心返回 ${res.status}` };
  try {
    return parseHubManifest((await res.json()) as HubManifestJson, current, hubBase);
  } catch {
    return { kind: 'failed', reason: '下载中心清单解析失败' };
  }
}

async function checkGithub(
  current: string,
  repo: string,
  fetchImpl: typeof fetch
): Promise<UpdateCheck> {
  let res: Response;
  try {
    res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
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
