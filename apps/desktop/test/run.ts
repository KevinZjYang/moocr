/**
 * 主进程冒烟测试：不启动 Electron，只核对 IPC 契约与提示载荷。
 *   node apps/desktop/test/run.ts
 *
 * 为什么是「读源码 + 对契约」而不是起一个真进程：main.ts 一 import 就要 electron，
 * node 里跑不起来。而 capability-gaps G3 那类故障（同一个 notice 事件五种载荷形状）
 * 恰好是**形状**问题，静态核对就能挡住 —— 把 `noticePayload(...)` 改回
 * `{ level, message }`，这个文件会失败并指出是哪一行、哪个通道。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  INVOKE_CHANNELS,
  RECEIVE_CHANNELS,
  PUSH_CHANNELS,
  NOTICE_KINDS,
  NOTICE_ACTIONS,
  isNoticePayload,
  noticePayload,
} from '../src/ipc-contract.ts';
import { ResultCache } from '../src/result-cache.ts';
import { StartGate } from '../src/start-gate.ts';
import { resolveCallPreset } from '../src/call-preset.ts';
import {
  safeAssetName,
  verifyDigest,
  isHttpsUrl,
  parseRelease,
  parseHubManifest,
  checkForUpdate,
  downloadUpdate,
  hubManifestUrl,
} from '../src/updater.ts';
import { planEvictions, pathKey } from '../src/housekeeping.ts';
import { imageMegapixels } from '../src/image-size.ts';
import {
  cpuTick,
  cpuUsage,
  gpuUtilization,
  memUsage,
  parseTypeperfHeader,
  parseTypeperfRow,
  startPerfSampler,
} from '../src/perf.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.join(root, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

const mainSrc = read('src/main.ts');
const preloadSrc = read('src/preload.ts');
const overlaySrc = read('src/overlay-preload.ts');

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : detail);
  }
}

function eq<T>(name: string, actual: T, expected: T): void {
  check(name, Object.is(actual, expected), `实际 ${String(actual)} 期望 ${String(expected)}`);
}

function eqList(name: string, actual: string[], expected: string[]): void {
  const a = [...actual].sort().join(',');
  const b = [...expected].sort().join(',');
  check(name, a === b, `实际 [${actual.sort().join(', ')}] 期望 [${expected.sort().join(', ')}]`);
}

/** 源码里所有 `xxx('通道名'` 的通道名 */
function channels(src: string, re: RegExp): string[] {
  return [...src.matchAll(re)].map((m) => m[1]).filter((v, i, arr) => arr.indexOf(v) === i);
}

const lineOf = (src: string, at: number) => src.slice(0, at).split('\n').length;

// ── 通道齐备 ───────────────────────────────────────────────────
console.log('IPC 通道');
{
  const handled = channels(mainSrc, /ipcMain\.handle\(\s*'([^']+)'/g);
  eqList('main 的 ipcMain.handle 与契约一致', handled, [...INVOKE_CHANNELS]);

  const received = channels(mainSrc, /ipcMain\.on\(\s*'([^']+)'/g);
  eqList('main 的 ipcMain.on 与契约一致', received, [...RECEIVE_CHANNELS]);

  // main 里的 send(...) 既包括模块内的 send()，也包括 webContents.send()
  const pushed = channels(mainSrc, /\bsend\(\s*'([^']+)'/g);
  eqList('main 推送的事件与契约一致', pushed, [...PUSH_CHANNELS]);

  const preloadInvoke = channels(preloadSrc, /ipcRenderer\.invoke\(\s*'([^']+)'/g);
  const overlayInvoke = channels(overlaySrc, /ipcRenderer\.invoke\(\s*'([^']+)'/g);
  const invoked = [...new Set([...preloadInvoke, ...overlayInvoke])];
  check(
    'preload 调用的通道都在契约里',
    invoked.every((c) => (INVOKE_CHANNELS as readonly string[]).includes(c)),
    invoked.filter((c) => !(INVOKE_CHANNELS as readonly string[]).includes(c))
  );
  check(
    'preload 调用的通道主进程都 handle 了',
    invoked.every((c) => handled.includes(c)),
    invoked.filter((c) => !handled.includes(c))
  );

  const preloadOn = channels(preloadSrc, /ipcRenderer\.on\(\s*'([^']+)'/g);
  eqList('preload 监听了全部推送事件', preloadOn, [...PUSH_CHANNELS]);

  const overlaySend = channels(overlaySrc, /ipcRenderer\.send\(\s*'([^']+)'/g);
  check(
    '覆盖层发出的通道主进程都在收',
    overlaySend.every((c) => received.includes(c)),
    overlaySend.filter((c) => !received.includes(c))
  );
}

// ── notice 载荷形状（G3） ─────────────────────────────────────
console.log('notice 载荷');
{
  const payload = noticePayload('warn', '预热失败');
  check('载荷只有 kind 与 text 两个键', JSON.stringify(Object.keys(payload).sort()) === '["kind","text"]', payload);
  check('noticePayload 的产物被 isNoticePayload 接受', isNoticePayload(payload));
  check(
    '旧的 { level, message } 形状被拒',
    !isNoticePayload({ level: 'warn', message: '预热失败' }),
    '这是 G3 的原形：渲染层只读 text，界面上闪出来是空的'
  );
  check('缺 kind 的 { text } 被拒', !isNoticePayload({ text: '只有文本' }));
  check('空 text 被拒', !isNoticePayload({ kind: 'warn', text: '   ' }));
  check('非对象被拒', !isNoticePayload(null) && !isNoticePayload('notice'));

  // 「去看一眼」按钮只允许这两个固定页面：渲染层不能借它打开任意 URL
  for (const action of NOTICE_ACTIONS) {
    check(`action「${action}」可用`, isNoticePayload(noticePayload('info', 'x', { action })));
  }
  check(
    '未知 action 被拒',
    !isNoticePayload({ kind: 'info', text: 'x', action: 'open-anything' }),
    '否则渲染层能顺带打开任意地址'
  );
  check(
    '不带 action 时载荷不多出键',
    JSON.stringify(Object.keys(noticePayload('info', 'x')).sort()) === '["kind","text"]'
  );

  for (const kind of NOTICE_KINDS) check(`kind「${kind}」可用`, isNoticePayload(noticePayload(kind, 'x')));

  // 静态核对：每一处 send('notice', …) 的载荷都必须是 noticePayload(...)
  const bad: string[] = [];
  for (const m of mainSrc.matchAll(/'notice'\s*,/g)) {
    const at = m.index ?? 0;
    const after = mainSrc.slice(at + m[0].length).replace(/^\s+/, '');
    if (!after.startsWith('noticePayload(')) {
      const snippet = mainSrc.slice(at, at + 90).split('\n')[0];
      bad.push(`main.ts:${lineOf(mainSrc, at)} → ${snippet.trim()}`);
    }
  }
  check('所有 notice 都走 noticePayload', bad.length === 0, bad);

  const kinds = [...mainSrc.matchAll(/noticePayload\(\s*'([a-z]+)'/g)].map((m) => m[1]);
  check('notice 的 kind 都合法', kinds.every((k) => (NOTICE_KINDS as readonly string[]).includes(k)), kinds);
  check('notice 至少有一处发送（扫到的数量不为 0）', kinds.length > 0, kinds.length);
}

// ── 缓存键：档位与二次采样都要进键 ─────────────────────────────
console.log('结果缓存键');
{
  const cache = new ResultCache(path.join(os.tmpdir(), 'moocr-test-cache'), path.join(os.tmpdir(), 'no-model.gguf'));
  const uri = 'data:image/png;base64,AAAA';
  const base = cache.key(uri, 'document', 'standard');
  check('同输入同键', base === cache.key(uri, 'document', 'standard'));
  check('换档位换键', base !== cache.key(uri, 'document', 'accurate'));
  check('二次采样开关进键', base !== cache.key(uri, 'document', 'standard', undefined, true));
  check(
    '二次采样两种取值互不相同',
    cache.key(uri, 'document', 'standard', undefined, true) !== cache.key(uri, 'document', 'standard', undefined, false)
  );
  check('kie schema 仍进键', base !== cache.key(uri, 'document', 'standard', { a: 1 }));
}

// ── auto 档位：按整批解析成一个档位 ────────────────────────────
console.log('auto 档位解析');
{
  check('空批回落到标准档', resolveCallPreset([]) === 'standard');
  check('扫描大页（≥2.2MP）整批升到高保真', resolveCallPreset([{ megapixels: 3 }, { megapixels: 3.4 }]) === 'accurate');
  check('扫描小页留在标准档', resolveCallPreset([{ megapixels: 0.6 }, { megapixels: 0.8 }]) === 'standard');
  check('全批短文本层页降到轻量档', resolveCallPreset([{ textChars: 120 }, { textChars: 200 }]) === 'fast');
  check('短页 + 长页回落标准档', resolveCallPreset([{ textChars: 120 }, { textChars: 900 }]) === 'standard');
  check(
    '过半页需要高保真就整批升档',
    resolveCallPreset([{ megapixels: 3 }, { megapixels: 3 }, { megapixels: 0.4 }]) === 'accurate'
  );
  check(
    '只有少数页难就留在标准档（升档留给单页）',
    resolveCallPreset([{ megapixels: 3 }, { megapixels: 0.4 }, { megapixels: 0.5 }]) === 'standard'
  );
}

// ── 重启闸门：单飞 + 限频 ─────────────────────────────────────
console.log('sidecar 启动闸门');
{
  let now = 0;
  let starts = 0;
  const gate = new StartGate(() => now, 60_000);

  let release!: (v: string) => void;
  const pendingRun = new Promise<string>((res) => (release = res));
  const a = gate.start('standard:1', async () => {
    starts++;
    return pendingRun;
  });
  const b = gate.start('standard:1', async () => {
    starts++;
    return pendingRun;
  });
  check('并发同配置只真正启动一次', starts === 1, starts);
  check('单飞期间 isStarting 为真', gate.isStarting('standard:1'));
  release('srv');
  const [ra, rb] = await Promise.all([a, b]);
  check('两个并发请求都拿到同一个 sidecar', ra.ok && rb.ok && ra.ok === rb.ok && (ra.ok ? ra.value : '') === 'srv');
  check('后到的是共享的那一次', rb.ok && rb.shared === true && ra.ok && ra.shared === false);

  now = 1_000;
  const throttled = await gate.start('standard:1', async () => {
    starts++;
    return 'again';
  });
  check('60 秒内第二次启动被挡', !throttled.ok && throttled.waitMs === 59_000, throttled);
  check('被挡时没有真的启动', starts === 1, starts);

  now = 60_001;
  const allowed = await gate.start('standard:1', async () => {
    starts++;
    return 'again';
  });
  check('冷却结束后可以再启动', allowed.ok && starts === 2);
}

// ── 像素量：读文件头，不拿 base64 长度估 ───────────────────────
console.log('图片像素量');
{
  // 1) PNG：8 字节签名 + IHDR 里的宽高（1600×2200 ≈ 3.5 MP）
  const png = Buffer.alloc(33);
  png.writeUInt32BE(0x89504e47, 0);
  png.write('PNG\r\n', 4, 'ascii');
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(1600, 16);
  png.writeUInt32BE(2200, 20);
  const pngUri = `data:image/png;base64,${png.toString('base64')}`;
  const mp = imageMegapixels(pngUri);
  check('PNG 宽高从 IHDR 读出', mp !== undefined && Math.abs(mp - 3.52) < 0.01, mp);

  // 2) JPEG：APP0 跳过之后是 SOF0（高 2200、宽 1600）
  const jpg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x08, 0x98, 0x06, 0x40, 0x03,
  ]);
  const jpgUri = `data:image/jpeg;base64,${Buffer.concat([jpg, Buffer.alloc(8)]).toString('base64')}`;
  const jmp = imageMegapixels(jpgUri);
  check('JPEG 宽高从 SOF 读出', jmp !== undefined && Math.abs(jmp - 3.52) < 0.01, jmp);

  // 3) 认不出的格式退回字节估算，且不会崩
  const odd = imageMegapixels('data:image/webp;base64,AAAAAAAA');
  check('未知格式退回字节估算而不是 undefined', typeof odd === 'number' && odd > 0, odd);
  check('非 dataURI 返回 undefined', imageMegapixels('file:///x.png') === undefined);
}

// ── 更新包：资产名清洗与摘要校验 ──────────────────────────────
console.log('更新包校验');
{
  check('去掉目录穿越', safeAssetName('..\\..\\Windows\\System32\\evil.exe') === 'evil.exe', safeAssetName('..\\..\\Windows\\System32\\evil.exe'));
  check('去掉正斜杠路径', safeAssetName('a/b/c/setup.exe') === 'setup.exe');
  check('正常安装包名保持不变', safeAssetName('moocr-0.4.0-setup-x64.exe') === 'moocr-0.4.0-setup-x64.exe');
  check('全是点也不给出可执行名', safeAssetName('....') === 'moocr-update.bin', safeAssetName('....'));
  check('残留分隔符一律清掉', !/[\\/]/.test(safeAssetName('x/../../y\\z.exe')), safeAssetName('x/../../y\\z.exe'));

  const hex = 'a'.repeat(64);
  check('digest 一致算通过', verifyDigest(`sha256:${hex}`, hex) === 'ok');
  check('digest 不一致必须报 mismatch', verifyDigest(`sha256:${'b'.repeat(64)}`, hex) === 'mismatch');
  check('没有 digest 是 absent（不等于通过）', verifyDigest(null, hex) === 'absent' && verifyDigest('', hex) === 'absent');
  check('非 sha256 摘要当 absent', verifyDigest('md5:abcd', hex) === 'absent');
  check('只接受 https 直链', isHttpsUrl('https://example.com/a.exe') && !isHttpsUrl('http://example.com/a.exe'));

  // ── 检查更新的四种结果必须分得开 ──────────────────────────
  // 早先所有失败都返回 null，界面把「连不上 GitHub」显示成「已是最新版本」，
  // 用户以为检查过了，其实一次都没查成。
  const rel = (tag: string, assets: { name: string; browser_download_url: string; digest?: string | null }[] = []) => ({
    tag_name: tag,
    html_url: `https://github.com/KevinZjYang/moocr/releases/tag/${tag}`,
    body: 'notes',
    assets,
  });
  const kindOf = (json: Parameters<typeof parseRelease>[0], current: string) => parseRelease(json, current).kind;
  check(
    '有新版本时给出 info',
    kindOf(rel('v9.9.9', [{ name: 'moocr-9.9.9-setup-x64.exe', browser_download_url: 'https://x/a.exe' }]), '0.3.0') ===
      'newer'
  );
  check('同版本算已是最新', kindOf(rel('v0.3.0'), '0.3.0') === 'current');
  check('旧版本也算已是最新', kindOf(rel('v0.2.0'), '0.3.0') === 'current');
  check('没有 tag 是失败而不是已是最新', kindOf(rel(''), '0.3.0') === 'failed');
  const newer = parseRelease(
    rel('v1.2.3', [
      { name: 'notes.txt', browser_download_url: 'https://x/n.txt' },
      { name: 'moocr-1.2.3-setup-x64.exe', browser_download_url: 'https://x/a.exe', digest: 'sha256:aa' },
    ]),
    '0.3.0'
  );
  check(
    '新版本只挑 setup exe',
    newer.kind === 'newer' && newer.info.assetName === 'moocr-1.2.3-setup-x64.exe',
    newer.kind === 'newer' ? newer.info.assetName : newer.kind
  );
  check('新版本带回 digest', newer.kind === 'newer' && newer.info.digest === 'sha256:aa');
  const noAsset = parseRelease(rel('v1.2.3'), '0.3.0');
  check(
    '没有安装包时仍算有新版本（只是 assetUrl 为 null）',
    noAsset.kind === 'newer' && noAsset.info.assetUrl === null,
    noAsset.kind === 'newer' ? noAsset.info.assetUrl : noAsset.kind
  );
}

console.log('更新通道：下载中心优先、GitHub 兜底');
{
  const sha = 'c'.repeat(64);
  const hubJson = (version: string, assets: { filename: string; url: string; sha256?: string; primary?: boolean }[] = []) => ({
    project: 'moocr',
    channel: 'stable',
    version,
    notes: '修好了几处',
    published_at: '2025-12-18T00:00:00Z',
    assets,
  });
  const hubKind = (json: Parameters<typeof parseHubManifest>[0], current: string) =>
    parseHubManifest(json, current).kind;

  check(
    '下载中心有新版本时给出 info',
    hubKind(hubJson('0.5.0', [{ filename: 'moocr-0.5.0-setup-x64.exe', url: 'https://dl.yiun.top/f/1/a.exe' }]), '0.4.1') ===
      'newer'
  );
  check('下载中心同版本算已是最新', hubKind(hubJson('0.4.1'), '0.4.1') === 'current');
  check('下载中心清单没有版本号是失败', hubKind(hubJson(''), '0.4.1') === 'failed');

  const hubNewer = parseHubManifest(
    hubJson('0.5.0', [
      { filename: 'moocr-0.5.0-setup-x64.exe.blockmap', url: 'https://dl.yiun.top/f/2/b.blockmap' },
      { filename: 'moocr-0.5.0-setup-x64.exe', url: 'https://dl.yiun.top/f/3/moocr-0.5.0-setup-x64.exe', sha256: sha, primary: true },
    ]),
    '0.4.1'
  );
  check(
    '下载中心只挑 setup exe',
    hubNewer.kind === 'newer' && hubNewer.info.assetName === 'moocr-0.5.0-setup-x64.exe',
    hubNewer.kind === 'newer' ? hubNewer.info.assetName : hubNewer.kind
  );
  check('下载中心的 sha256 被包成 digest', hubNewer.kind === 'newer' && hubNewer.info.digest === `sha256:${sha}`);
  check('下载中心通道标注来源 hub', hubNewer.kind === 'newer' && hubNewer.info.source === 'hub');
  check(
    '下载中心的 pageUrl 指向渠道地址',
    hubNewer.kind === 'newer' && hubNewer.info.pageUrl === 'https://dl.yiun.top/u/moocr/stable',
    hubNewer.kind === 'newer' ? hubNewer.info.pageUrl : hubNewer.kind
  );
  check('清单里 sha256 不合法时不伪造 digest', (() => {
    const r = parseHubManifest(hubJson('0.5.0', [{ filename: 'moocr-0.5.0-setup-x64.exe', url: 'https://x/a.exe', sha256: 'nope' }]), '0.4.1');
    return r.kind === 'newer' && r.info.digest === null;
  })());
  check('相对 asset url 会补成下载中心的绝对地址', (() => {
    const r = parseHubManifest(hubJson('0.5.0', [{ filename: 'moocr-0.5.0-setup-x64.exe', url: '/f/9/moocr-0.5.0-setup-x64.exe' }]), '0.4.1');
    return r.kind === 'newer' && r.info.assetUrl === 'https://dl.yiun.top/f/9/moocr-0.5.0-setup-x64.exe';
  })());
  check('渠道清单地址是 /u/{project}/{channel}/manifest.json', hubManifestUrl() === 'https://dl.yiun.top/u/moocr/stable/manifest.json');

  // ── 通道选择：hub 成功就不打 GitHub；hub 失败才回退 ────────────────
  const calls: string[] = [];
  const fakeFetch = (routes: Record<string, () => Response>) =>
    (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      const key = Object.keys(routes).find((k) => url.includes(k));
      if (!key) return new Response('{}', { status: 599 });
      return routes[key]();
    }) as unknown as typeof fetch;

  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  calls.length = 0;
  const hubHit = await checkForUpdate('0.4.1', {
    fetchImpl: fakeFetch({
      'dl.yiun.top': () => jsonRes(hubJson('0.5.0', [{ filename: 'moocr-0.5.0-setup-x64.exe', url: 'https://dl.yiun.top/f/3/a.exe', sha256: sha }])),
      'api.github.com': () => jsonRes({ tag_name: 'v9.9.9' }),
    }),
  });
  check('hub 有结论就不再问 GitHub', hubHit.kind === 'newer' && calls.filter((u) => u.includes('api.github.com')).length === 0, calls.join(' '));
  check('hub 结论带 source=hub', hubHit.kind === 'newer' && hubHit.info.source === 'hub');

  calls.length = 0;
  const ghFallback = await checkForUpdate('0.4.1', {
    fetchImpl: fakeFetch({
      'dl.yiun.top': () => jsonRes({ error: '渠道或版本不存在' }, 404),
      'api.github.com': () =>
        jsonRes({ tag_name: 'v0.6.0', html_url: 'https://github.com/x/y', body: 'n', assets: [{ name: 'moocr-0.6.0-setup-x64.exe', browser_download_url: 'https://x/a.exe' }] }),
    }),
  });
  check('hub 没发布时回退 GitHub', ghFallback.kind === 'newer' && ghFallback.info.version === '0.6.0', ghFallback.kind);
  check('回退到 GitHub 时 source=github', ghFallback.kind === 'newer' && ghFallback.info.source === 'github');
  check('hub 404 之后确实问过 GitHub', calls.some((u) => u.includes('api.github.com')));

  const bothFail = await checkForUpdate('0.4.1', {
    fetchImpl: (async () => {
      throw new Error('断网');
    }) as unknown as typeof fetch,
  });
  check('两条通道都失败时是 failed', bothFail.kind === 'failed');
  check(
    '失败原因同时提到下载中心与 GitHub',
    bothFail.kind === 'failed' && bothFail.reason.includes('下载中心') && bothFail.reason.includes('GitHub'),
    bothFail.kind === 'failed' ? bothFail.reason : bothFail.kind
  );

  // 清单不是 JSON（被劫持、被换成登录页）也算下载中心不可用，要继续走 GitHub
  const notJson = await checkForUpdate('0.4.1', {
    fetchImpl: fakeFetch({
      'dl.yiun.top': () => new Response('<html>oops</html>', { status: 200 }),
      'api.github.com': () =>
        jsonRes({ tag_name: 'v0.7.0', html_url: 'https://github.com/x/y', body: 'n', assets: [] }),
    }),
  });
  check('下载中心返回非 JSON 时回退 GitHub', notJson.kind === 'newer' && notJson.info.version === '0.7.0', notJson.kind);

  // GitHub 说仓库还没发布时，下载中心连不上的原因不能被吞掉
  const hubDownGhEmpty = await checkForUpdate('0.4.1', {
    fetchImpl: fakeFetch({
      'dl.yiun.top': () => {
        throw new Error('connect ECONNREFUSED');
      },
      'api.github.com': () => jsonRes({ message: 'Not Found' }, 404),
    }),
  });
  check(
    '下载中心不可达 + GitHub 没发布：两条原因都在',
    hubDownGhEmpty.kind === 'failed' &&
      hubDownGhEmpty.reason.includes('下载中心') &&
      hubDownGhEmpty.reason.includes('还没有发布版本'),
    hubDownGhEmpty.kind === 'failed' ? hubDownGhEmpty.reason : hubDownGhEmpty.kind
  );
}

console.log('更新包流式下载');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moocr-update-stream-'));
  const bytes = Buffer.alloc(512 * 1024, 0x5a);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + 16 * 1024, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
  const progress: number[] = [];
  const result = await downloadUpdate(
    {
      version: '1.0.0',
      assetUrl: 'https://example.test/moocr-1.0.0-setup-x64.exe',
      assetName: 'moocr-1.0.0-setup-x64.exe',
      notes: '',
      pageUrl: 'https://example.test/releases/1.0.0',
      source: 'hub',
    },
    dir,
    (received) => progress.push(received),
    { fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-length': String(bytes.length) } }) }
  );
  check('流式写盘保留完整安装包内容', fs.readFileSync(result.path).equals(bytes));
  check('流式下载摘要与文件内容一致', result.sha256 === crypto.createHash('sha256').update(bytes).digest('hex'));
  check('流式下载进度单调并达到总字节数', progress.at(-1) === bytes.length && progress.every((n, i) => i === 0 || n >= progress[i - 1]));
  await fs.promises.rm(dir, { recursive: true, force: true });

  const failedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moocr-update-failed-'));
  const brokenBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from('partial'));
      controller.error(new Error('network cut'));
    },
  });
  await downloadUpdate(
    {
      version: '1.0.0',
      assetUrl: 'https://example.test/moocr-1.0.0-setup-x64.exe',
      assetName: 'moocr-1.0.0-setup-x64.exe',
      notes: '',
      pageUrl: 'https://example.test/releases/1.0.0',
      source: 'hub',
    },
    failedDir,
    undefined,
    { fetchImpl: async () => new Response(brokenBody, { status: 200 }) }
  ).then(
    () => check('网络中断时拒绝将临时文件视为完整安装包', false),
    () => check('网络中断时拒绝将临时文件视为完整安装包', !fs.existsSync(path.join(failedDir, 'moocr-1.0.0-setup-x64.exe.part')))
  );
  await fs.promises.rm(failedDir, { recursive: true, force: true });
}

// ── 目录清理：跳过会话引用的文件 ──────────────────────────────
console.log('目录清理');
{
  const dir = path.join(os.tmpdir(), 'moocr-caps');
  const mk = (name: string, at: number, size = 10) => ({ file: path.join(dir, name), size, at });
  const oldest = mk('cap-1.png', 1);
  const middle = mk('cap-2.png', 2);
  const newest = mk('cap-3.png', 3);

  check(
    '超条数时删最旧的',
    JSON.stringify(planEvictions([oldest, middle, newest], 1e9, 2).map((e) => e.file)) ===
      JSON.stringify([oldest.file])
  );
  check(
    '会话引用的最旧文件被跳过，改删次旧的',
    JSON.stringify(planEvictions([oldest, middle, newest], 1e9, 2, [oldest.file]).map((e) => e.file)) ===
      JSON.stringify([middle.file])
  );
  check(
    '引用路径大小写 / 分隔符不同也算同一文件',
    planEvictions([oldest], 1e9, 0, [oldest.file.toUpperCase().replace(/\//g, '\\')]).length === 0
  );
  check(
    '全被引用时一条也不删',
    planEvictions([oldest, middle], 1e9, 0, [oldest.file, middle.file]).length === 0
  );
  check(
    '字节上限也生效',
    planEvictions([mk('cap-a.png', 1, 100), mk('cap-b.png', 2, 100)], 150, 99).length === 1
  );
  check('pathKey 归一化分隔符与大小写', pathKey('C:\\a\\B.png') === pathKey('c:/a/b.png'));
}

// ── 静态核对：接线不能回退 ────────────────────────────────────
console.log('接线核对');
{
  check(
    '升档结果按实际档位写缓存（不是请求档位）',
    mainSrc.includes('cache.key(p.uri, req.task, actual') && !mainSrc.includes('cache.write(keys[')
  );
  check('升档回调回报实际档位', /preset:\s*next/.test(mainSrc));
  check('auto 由主进程整批解析', mainSrc.includes("req.preset === 'auto' ? resolveCallPreset("));
  check('启动闸门里 single-flight 判据存在', mainSrc.includes('if (startingServer && startingServer.key === key)'));
  check('自愈重启走限频闸', mainSrc.includes('recoveryGate.start(') && mainSrc.includes('RESTART_MIN_INTERVAL_MS'));
  check('自动检查更新默认关闭（启动时有开关判断）', mainSrc.includes('if (!autoUpdateCheckEnabled()) return;'));
  check('执行安装包前校验 digest', mainSrc.includes('verifyDigest(pendingUpdate.digest'));
  check(
    '执行安装包前要求是本次下载的那个文件',
    mainSrc.includes('不是本次会话下载的安装包') && mainSrc.includes('defaultId: 1')
  );
  check(
    '清理截图时带上会话引用集合',
    mainSrc.includes("limitCaptures(path.join(app.getPath('userData'), 'captures'), CAPTURE_MAX_FILES, CAPTURE_MAX_BYTES, keep)")
  );
  check(
    '多文件导出按 groupId 拆成独立结果',
    mainSrc.includes('const splitBySource = sources.size > 1') && mainSrc.includes('writeOne(file, uniqueName, source.pages)')
  );
  check('多文件导出让用户选择输出目录', mainSrc.includes("properties: ['openDirectory', 'createDirectory']"));
  check(
    '自动化多文件 savePath 保持文件路径语义',
    mainSrc.includes('const outputDir = wantsAbsolute ? path.dirname(target) : target')
  );
  check('CSV 重名检查忽略 Windows 文件名大小写', mainSrc.includes('const prefix = `${name}-表`.toLocaleLowerCase()'));

  const scripts = [
    'm3-export-real.mjs',
    'm3-pdf-check.mjs',
    'm5-export-e2e.mjs',
    'm7-md-assets-check.mjs',
    'm7-merged-smoke.mjs',
  ];
  for (const name of scripts) {
    let src = '';
    try {
      src = fs.readFileSync(path.join(repoRoot, 'scripts', name), 'utf8');
    } catch {
      /* 缺文件由下一条断言报出来 */
    }
    check(
      `${name} 自行开绝对路径导出闸门`,
      src.includes("from './_save-path.mjs'") && src.includes('allowSavePath()') && src.includes('explainSavePathGate')
    );
  }
}

// ── 状态栏占用采样（CPU / GPU / 内存） ────────────────────────
console.log('占用采样');
{
  eq('没有上一次快照时不给占有率', cpuUsage(null, { idle: 10, total: 20 }), null);
  // 一个周期里 total 走了 1000、idle 走了 250 → 忙 75%
  eq('按两次快照的差值算占有率', cpuUsage({ idle: 0, total: 0 }, { idle: 250, total: 1000 }), 75);
  eq('全忙是 100', cpuUsage({ idle: 0, total: 0 }, { idle: 0, total: 1000 }), 100);
  eq('两次差值归零时不给占有率', cpuUsage({ idle: 5, total: 10 }, { idle: 5, total: 10 }), null);
  const tick = cpuTick();
  check('快照有累计时间', tick.total > 0 && tick.idle >= 0, tick);

  eq('内存已用 = 总 - 可用', JSON.stringify(memUsage(1000, 250)), JSON.stringify({ used: 750, total: 1000 }));
  eq('可用大于总时不出现负数', memUsage(1000, 1200).used, 0);

  // 真实表头的形状：每列一个「进程 × 引擎」实例
  const header =
    '"(PDH-CSV 4.0)","\\\\PC\\\\GPU Engine(pid_4_luid_0x00000000_0x000140F8_phys_0_eng_0_engtype_3D)\\\\Utilization Percentage",' +
    '"\\\\PC\\\\GPU Engine(pid_4_luid_0x00000000_0x000140F8_phys_0_eng_9_engtype_)\\\\Utilization Percentage",' +
    '"\\\\PC\\\\GPU Engine(pid_8_luid_0x00000000_0x000140F8_phys_0_eng_1_engtype_3D)\\\\Utilization Percentage",' +
    '"\\\\PC\\\\GPU Engine(pid_8_luid_0x00000000_0x000140F8_phys_0_eng_5_engtype_Compute)\\\\Utilization Percentage"';
  const engines = parseTypeperfHeader(header);
  eq('表头解析出每列的引擎类型', JSON.stringify(engines), JSON.stringify(['3D', '', '3D', 'Compute']));

  const row = parseTypeperfRow('"12/10/2026 17:53:03.197","20.000000","0.000000","30.000000","45.000000"');
  check('数据行解析出数值', !!row && row.length === 4 && row[0] === 20, row);
  eq('时间戳缺失的行被拒', parseTypeperfRow('"oops"'), null);
  eq('非数值的行被拒', parseTypeperfRow('"12/10/2026","abc"'), null);

  // 同一引擎的多个实例相加，再取最忙的那一类
  eq(
    '同引擎实例相加、跨引擎取最忙',
    gpuUtilization(engines, [20, 0, 30, 45]),
    50
  );
  eq('计算队列更忙时报计算队列', gpuUtilization(engines, [10, 0, 10, 90]), 90);
  eq('超过 100 钳到 100', gpuUtilization(['3D', '3D'], [80, 70]), 100);
  eq('计数器给 -1 时按 0 处理', gpuUtilization(engines, [-1, 0, 10, -1]), 10);
  eq('没有关心的引擎时不给数字', gpuUtilization(['', 'Copy'], [50, 60]), null);
  check('采样器能停（不残留定时器）', typeof startPerfSampler === 'function' && mainSrc.includes('perf?.stop()'));

  // 常驻订阅看不到后来才出现的进程：实例列表只在建立订阅时枚举一次。
  // 实测：推理把 Compute 打到 89%，同款的常驻订阅还停在 5%（实例表是 sidecar 启动前抓的）。
  // 所以订阅必须带 -sc 定期结束并重开。
  const perfSrc = read('src/perf.ts');
  check(
    'GPU 订阅限次并重开（新进程的引擎实例才会被枚举到）',
    perfSrc.includes("'-sc'") && perfSrc.includes('setTimeout(subscribe'),
    '缺 -sc 或不再重开，推理跑满 GPU 时状态栏只会显示个位数'
  );
}

// ── 托盘 / 窗口图标 ───────────────────────────────────────────
// 打包产物的 files 里没有 assets/，而打包版 appRoot() 指向 resourcesPath：
// 图标没随包发出去 → windowIcon() 返回 undefined → 托盘拿到空图（任务栏上什么都看不见）。
{
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    build?: { extraResources?: { from: string; to: string }[] };
  };
  const extra = pkg.build?.extraResources ?? [];
  check(
    '打包时把 assets/ 一起发出去（托盘与窗口图标靠它）',
    extra.some((e) => e.from === 'assets' && e.to === 'assets'),
    JSON.stringify(extra)
  );
  for (const name of ['icon.ico', 'icon.png']) {
    check(`assets/${name} 存在`, fs.existsSync(path.join(repoRoot, 'assets', name)));
  }
  check(
    '图标取不到时用内嵌兜底，不让托盘变成空白',
    mainSrc.includes('FALLBACK_ICON_PNG') && mainSrc.includes('img.isEmpty()')
  );
  check('托盘用的是兜底过的图标', mainSrc.includes('new Tray(appIcon())'));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
