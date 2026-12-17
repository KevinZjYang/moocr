/**
 * 把 moocr 的产物发布到自建下载中心（默认 https://dl.yiun.top）。
 *
 *   npm run hub:release                # 把当前版本安装包发布到 moocr/stable
 *   npm run hub:release -- --dry-run   # 只算大小与 sha256，不发请求
 *   npm run hub:weights                # 把两个权重做成下载条目（VPS 本地备份 + HF 原地址）
 *   npm run hub:verify                 # 只读校验：权重条目、渠道清单、Range、与 GitHub 的版本漂移
 *
 * 凭据只从环境变量读：
 *   HUB_URL       下载中心地址（默认 https://dl.yiun.top）
 *   HUB_TOKEN     写操作必需；release 要 release:write（项目 moocr），weights 要 links:write
 *   GITHUB_TOKEN  可选，仅用于 verify 的版本漂移比对，避开匿名限流
 *
 * 权重条目的 slug 与 runtime-manifest.json 里的 url 是同一组事实：改了这里必须同步改清单，
 * 否则应用内下载会指向一个不存在的条目（verify 会先发现这件事）。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { originOf, slugOf, upstreamState, readAck, isAcknowledged } from './lib/weights-drift.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'packages/runtime/runtime-manifest.json');
const PKG = path.join(ROOT, 'package.json');

const HUB = (process.env.HUB_URL || 'https://dl.yiun.top').replace(/\/+$/, '');

/** Token：环境变量优先，其次仓库根目录的 .hub-token（已在 .gitignore 里） */
function readToken() {
  if (process.env.HUB_TOKEN) return process.env.HUB_TOKEN.trim();
  try {
    return fs.readFileSync(path.join(ROOT, '.hub-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

const TOKEN = readToken();
const PROJECT = 'moocr';
const CHANNEL = 'stable';
const REPO = 'KevinZjYang/moocr';

/** 权重条目的标题；slug 不在这里，它只来自清单里的 url（见 lib/weights-drift.mjs 的 slugOf） */
const TITLES = {
  model: 'Xiaomi-OCR-0 Q4_K_M 权重（moocr）',
  mmproj: 'Xiaomi-OCR-0 视觉编码器 mmproj（moocr）',
};

const argv = process.argv.slice(2);
const command = argv[0] || '';
const dryRun = argv.includes('--dry-run');
const deep = argv.includes('--deep');
const allowDrift = argv.includes('--allow-drift');
const fileArg = (() => {
  const i = argv.indexOf('--file');
  if (i >= 0 && argv[i + 1]) return path.resolve(argv[i + 1]);
  const eq = argv.find((a) => a.startsWith('--file='));
  return eq ? path.resolve(eq.slice('--file='.length)) : null;
})();

/** 本地权重目录：默认 resources/models，可用 --local-dir 或 MOOCR_MODELS_DIR 指到别处 */
const modelsDir = (() => {
  const i = argv.indexOf('--local-dir');
  const raw = i >= 0 && argv[i + 1] ? argv[i + 1] : argv.find((a) => a.startsWith('--local-dir='))?.slice('--local-dir='.length);
  return path.resolve(raw || process.env.MOOCR_MODELS_DIR || path.join(ROOT, 'resources/models'));
})();

const mb = (n) => `${(Number(n) / 1024 / 1024).toFixed(1)} MB`;

function die(msg) {
  console.error(`错误：${msg}`);
  process.exit(1);
}

function authHeaders(extra = {}) {
  if (!TOKEN) die('缺少 HUB_TOKEN：设环境变量，或把 Token 写进仓库根目录的 .hub-token');
  return { authorization: `Bearer ${TOKEN}`, ...extra };
}

async function api(method, url, { body, headers, timeoutMs = 120_000, duplex } = {}) {
  const res = await fetch(url, {
    method,
    headers: authHeaders(headers),
    body,
    duplex,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON 响应：下面按状态码报错 */
  }
  if (!res.ok) {
    const detail = json?.error ?? text.slice(0, 300);
    throw new Error(`${method} ${url} → HTTP ${res.status}：${detail}`);
  }
  return json;
}

/** 公开接口：不带 Token（verify 用它验证真实用户拿到的字节） */
function publicReq(method, url, { headers, timeoutMs = 60_000 } = {}) {
  return fetch(url, { method, headers, signal: AbortSignal.timeout(timeoutMs) });
}

/** 取一段字节（--deep 用：比对下载中心给的字节与本地文件是否一致） */
async function fetchRange(url, start, end) {
  const res = await publicReq('GET', url, { headers: { range: `bytes=${start}-${end}` } });
  if (res.status !== 206) throw new Error(`Range 返回 ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** 从本地文件读一段（越界时返回实际读到的长度） */
async function readLocalSlice(file, start, end) {
  const fh = await fsp.open(file, 'r');
  try {
    const len = Math.max(0, Math.min(end, (await fh.stat()).size - 1) - start + 1);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    return buf;
  } finally {
    await fh.close();
  }
}

const CHUNK = 1024 * 1024;

/**
 * 首块 + 第二块各自比对：第二块是「从 1 MB 处续传」的真实路径，
 * 只有它也对得上，断点续传才算是好的，而不只是服务器回了 206。
 */
async function compareBytes(label, url, localFile) {
  try {
    const chunks = [
      await fetchRange(url, 0, CHUNK - 1),
      await fetchRange(url, CHUNK, 2 * CHUNK - 1),
    ];
    for (const [i, got] of chunks.entries()) {
      const want = await readLocalSlice(localFile, i * CHUNK, (i + 1) * CHUNK - 1);
      if (got.length !== want.length) {
        bad(`${label} 第 ${i + 1} 块长度 ${got.length} ≠ 本地 ${want.length}`);
        return;
      }
      if (!got.equals(want)) {
        bad(`${label} 第 ${i + 1} 块内容与本地文件不一致`);
        return;
      }
    }
    ok(`${label} 前 2 MB 字节与本地文件一致（含从 1 MB 处续传）`);
  } catch (e) {
    bad(`${label} 字节比对失败：${e.message}`);
  }
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest('hex'), size };
}

async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, 'utf8'));
}

// ---------------------------------------------------------------- release

async function release() {
  const pkg = await readJson(PKG);
  const version = String(pkg.version || '').trim();
  if (!version) die('package.json 里没有版本号');

  const installer = fileArg ?? path.join(ROOT, 'release', `moocr-${version}-setup-x64.exe`);
  if (!fs.existsSync(installer)) {
    die(`找不到安装包：${installer}\n先跑 npm run pack，或用 --file 指定路径。`);
  }
  const { sha256, size } = await sha256File(installer);
  const name = path.basename(installer);

  console.log(`版本：${version}`);
  console.log(`安装包：${name}（${mb(size)}，${size} 字节）`);
  console.log(`sha256：${sha256}`);
  console.log(`目标：${HUB}/u/${PROJECT}/${CHANNEL}`);
  if (dryRun) {
    console.log('[dry-run] 未发送任何网络请求（上游权重漂移检查也跳过）。');
    return;
  }

  // 发版闸：权重上游已经不是清单那一份时，新版本装上去就会面对权重下载失败（下载中心还有镜像，
  // 但镜像之外的两个公共源已经给不出校验得过的字节）。只在证据明确（sha256/大小不符）时阻断；
  // 取不到上游信息只警告，不能因为网络抖动卡住发版。已明确认可过的漂移（同一个上游 sha256）不再拦。
  const manifest = await readJson(MANIFEST);
  const drift = await driftReport(manifest.models);
  const ack = await readAck();
  for (const row of drift) {
    const acked = isAcknowledged(ack, row.model, row);
    const tag =
      row.status === 'drift' ? (acked ? 'DRIFT(已认可)' : 'DRIFT') : row.status === 'match' ? 'OK' : '未知';
    console.log(`${tag.padEnd(12)} 权重 ${row.model.id}：${row.detail}`);
  }
  const blocking = drift.filter((r) => r.status === 'drift' && !isAcknowledged(ack, r.model, r));
  if (blocking.length > 0) {
    const lines = blocking.map((r) => `  - ${r.model.id}：${r.detail}`).join('\n');
    if (!allowDrift) {
      die(
        `上游权重已不是清单里的那一份：\n${lines}\n` +
          '先跑 npm run weights:audit 评估要不要换；评估后决定不跟就用 -- --accept 记下这次漂移，\n' +
          '只是这一版先发就加 -- --allow-drift。'
      );
    }
    console.log('已按 --allow-drift 本期放行（下次发版还会再查）。');
  }

  const notesFile = path.join(ROOT, '.github', `release-notes-${version}.md`);
  let notes = '';
  if (fs.existsSync(notesFile)) {
    notes = (await fsp.readFile(notesFile, 'utf8')).slice(0, 20000);
    console.log(`更新说明：${path.relative(ROOT, notesFile)}（${notes.length} 字符）`);
  } else {
    console.log('更新说明：没有找到 .github/release-notes-<version>.md，本次留空');
  }

  const created = await api('POST', `${HUB}/api/v1/projects/${PROJECT}/releases`, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version, notes }),
  });
  const rid = created?.id;
  if (!Number.isInteger(rid)) die(`创建草稿的响应里没有 id：${JSON.stringify(created)}`);
  console.log(`已创建草稿 release id=${rid}`);

  const q = new URLSearchParams({ filename: name, primary: '1', platform: 'windows', arch: 'x64' });
  try {
    const uploaded = await api('PUT', `${HUB}/api/v1/releases/${rid}/assets?${q}`, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        'x-content-sha256': sha256,
      },
      body: fs.createReadStream(installer),
      duplex: 'half',
      timeoutMs: 3_600_000,
    });
    const aid = uploaded?.id;
    if (!Number.isInteger(aid)) die(`上传响应的 id 非法：${JSON.stringify(uploaded)}`);
    if (uploaded.sha256 && uploaded.sha256 !== sha256) {
      die(`服务端算出的 sha256 与本地不一致：${uploaded.sha256}`);
    }
    console.log(`已上传主文件 asset id=${aid}`);

    await api('POST', `${HUB}/api/v1/releases/${rid}/publish`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channels: [CHANNEL], primary_asset_id: aid }),
    });
  } catch (e) {
    // 草稿留在下载中心，管理页里可以删掉或重新发布；这一步不静默清理，免得用户以为发布失败就没有痕迹
    die(`${e.message}\n草稿 release id=${rid} 仍在下载中心，可在管理页删除。`);
  }

  console.log(`\n发布完成：${PROJECT} ${version} → ${CHANNEL}`);
  console.log(`固定地址：${HUB}/u/${PROJECT}/${CHANNEL}`);
  console.log(`版本清单：${HUB}/u/${PROJECT}/${CHANNEL}/manifest.json`);
}

// ---------------------------------------------------------------- weights

/** 上游与清单是否还对得上（判据在 lib/weights-drift.mjs，发版闸与审计共用） */
async function driftReport(models) {
  const rows = [];
  for (const model of models) {
    rows.push({ model, ...(await upstreamState(model)) });
  }
  return rows;
}

/** 把本地权重文件直接传给下载中心（links:write 的 /api/v1/assets） */
async function uploadLocal(model, localPath) {
  const { sha256, size } = await sha256File(localPath);
  if (sha256 !== model.sha256 || size !== model.bytes) {
    die(`${model.file} 与清单不一致（${mb(size)} / ${sha256.slice(0, 16)}…），先跑 npm run runtime:manifest`);
  }
  console.log(`  上传本地文件 ${mb(size)}…`);
  const q = new URLSearchParams({ filename: model.file });
  const asset = await api('PUT', `${HUB}/api/v1/assets?${q}`, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(size),
      'x-content-sha256': sha256,
    },
    body: fs.createReadStream(localPath),
    duplex: 'half',
    timeoutMs: 3 * 60 * 60_000,
  });
  if (!Number.isInteger(asset?.id)) die(`上传响应里没有 id：${JSON.stringify(asset)}`);
  if (String(asset.sha256) !== sha256) die(`服务端算出的 sha256 与本地不一致：${asset.sha256}`);
  return asset;
}

async function ensureLocalAsset(model, slug, links, forceUpload) {
  const reused = links.find((l) => l.slug === slug);
  const known = reused?.sources?.find((s) => s.kind === 'local' && s.sha256 === model.sha256);
  if (known) {
    console.log(`${slug}：本地备份已就绪（asset id=${known.asset_id}，${mb(known.size)}），跳过`);
    return { assetId: known.asset_id, reused };
  }

  const localPath = path.join(modelsDir, model.file);
  const hasLocal = fs.existsSync(localPath);
  const origin = originOf(model);
  const state = forceUpload ? { status: 'drift', detail: '指定了 --upload' } : await upstreamState(model);

  if (state.status === 'drift' && hasLocal) {
    console.log(`${slug}：上游已不是清单那一份（${state.detail}）→ 用本机文件`);
    const asset = await uploadLocal(model, localPath);
    console.log(`${slug}：上传完成 asset id=${asset.id}`);
    return { assetId: asset.id, reused };
  }
  if (state.status === 'drift' && !hasLocal) {
    die(
      `${slug}：上游已不是清单那一份（${state.detail}），本机也没有 ${localPath}\n` +
        '先跑 npm run weights:audit 评估要不要换，或把该文件放到 --local-dir（默认 resources/models）。'
    );
  }

  const unknown = state.status === 'unknown' ? `（判不出是否同一份：${state.detail}）` : '';
  console.log(`${slug}：下载中心从 ${origin} 抓取 ${mb(model.bytes)}…${unknown}`);
  try {
    const asset = await api('POST', `${HUB}/api/v1/import-url`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: origin, filename: model.file, expected_sha256: model.sha256 }),
      timeoutMs: 60 * 60_000,
    });
    if (!Number.isInteger(asset?.id)) die(`${slug}：import-url 响应里没有 id`);
    if (String(asset.sha256) !== model.sha256) die(`${slug}：抓取到的 sha256 与清单不一致：${asset.sha256}`);
    console.log(`${slug}：抓取完成 asset id=${asset.id}`);
    return { assetId: asset.id, reused };
  } catch (e) {
    if (!hasLocal) throw e;
    console.log(`${slug}：抓取失败（${e.message}）→ 退回上传本机文件`);
    const asset = await uploadLocal(model, localPath);
    console.log(`${slug}：上传完成 asset id=${asset.id}`);
    return { assetId: asset.id, reused };
  }
}

async function weights() {
  const manifest = await readJson(MANIFEST);
  const forceUpload = argv.includes('--upload');
  console.log(`下载中心：${HUB}`);

  const plan = () =>
    manifest.models.forEach((m) =>
      console.log(`  ${slugOf(m)} ← ${originOf(m)}（期望 ${mb(m.bytes)}，${m.sha256.slice(0, 16)}…）`)
    );
  if (dryRun) {
    console.log('将建立的下载条目（mirror_first：VPS 本地备份优先，原地址兜底）：');
    plan();
    console.log('[dry-run] 未发送任何网络请求。');
    return;
  }

  const links = await api('GET', `${HUB}/api/v1/links`);

  for (const model of manifest.models) {
    const slug = slugOf(model);
    if (!slug) die(`清单里 ${model.id} 的 url 不是下载中心条目地址：${model.url}`);
    const { assetId, reused } = await ensureLocalAsset(model, slug, links, forceUpload);

    const payload = {
      title: TITLES[model.id] ?? model.label ?? model.file,
      slug,
      mode: 'mirror_first',
      enabled: true,
      filename_override: model.file,
      sources: [
        { kind: 'local', asset_id: assetId },
        // 原地址带期望值与哈希：上游换成别的文件时，下载中心会立刻跳过它，而不是把错字节发出去
        {
          kind: 'url',
          url: originOf(model),
          expected_size: model.bytes,
          expected_sha256: model.sha256,
        },
      ],
    };

    if (reused) {
      await api('PUT', `${HUB}/api/v1/links/${reused.id}`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      console.log(`${slug}：已更新条目 ${HUB}/r/${slug}`);
    } else {
      await api('POST', `${HUB}/api/v1/links`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      console.log(`${slug}：已创建条目 ${HUB}/r/${slug}`);
    }
  }
}

// ---------------------------------------------------------------- verify

let pass = 0;
let fail = 0;
function ok(msg) {
  pass += 1;
  console.log(`PASS  ${msg}`);
}
function bad(msg) {
  fail += 1;
  // FAIL 走 stderr：管道里筛 PASS 时不该把失败一起吞掉
  console.error(`FAIL  ${msg}`);
}

// 与 apps/desktop/src/updater.ts 的 isNewer 同源：脚本跑不了 TS，所以这里留一份
function isNewer(a, b) {
  const parse = (s) =>
    String(s)
      .replace(/^v/i, '')
      .split(/[.\-+]/)
      .map((n) => Number.parseInt(n, 10))
      .filter((n) => Number.isFinite(n));
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] ?? 0;
    const q = y[i] ?? 0;
    if (p !== q) return p > q;
  }
  return false;
}

async function verifyModels(manifest) {
  for (const model of manifest.models) {
    const slug = slugOf(model);
    if (!slug) {
      bad(`${model.id}：清单里的 url 不是下载中心条目地址（${model.url}），后三项检查无法进行`);
      continue;
    }
    const label = String(slug);

    // 1) 条目解析：本地备份与原地址两条来源都必须钉在清单那一份字节上
    try {
      const res = await publicReq('GET', `${HUB}/api/v1/resolve/${slug}`);
      if (!res.ok) {
        bad(`${label} 解析接口返回 HTTP ${res.status}（条目不存在或已禁用？）`);
      } else {
        const info = await res.json();
        const sources = info.sources ?? [];
        // 读侧字段名是 type（写侧是 kind），服务端换了形状这里会明确报出来
        const local = sources.find((s) => s.type === 'local');
        if (!local) bad(`${label} 没有本地备份来源（VPS 上没抓到文件，只剩原地址）`);
        else if (String(local.sha256) !== model.sha256) bad(`${label} 本地备份 sha256 与清单不一致`);
        else if (Number(local.size) !== model.bytes) bad(`${label} 本地备份大小 ${local.size} ≠ ${model.bytes}`);
        else ok(`${label} 本地备份与清单一致（${mb(local.size)}）`);

        const url = sources.find((s) => s.type === 'url');
        if (!url) bad(`${label} 没有原地址来源，本地备份坏了就没有兜底`);
        else if (String(url.sha256 ?? '') !== model.sha256) {
          // 上游随时可能被换成别的量化文件：原地址来源必须带期望值，否则会把错字节发出去
          bad(`${label} 原地址来源没有钉住清单的 sha256（上游换文件会发错字节）`);
        } else if (Number(url.size) !== model.bytes) {
          bad(`${label} 原地址来源的期望大小 ${url.size} ≠ ${model.bytes}`);
        } else {
          ok(`${label} 原地址兜底已钉住清单字节（${url.url}）`);
        }
      }
    } catch (e) {
      bad(`${label} 解析接口失败：${e.message}`);
    }

    // 2) 下载地址：HEAD 必须给出与清单一致的大小（不给就等于没法判断是不是同一份文件）
    try {
      const res = await publicReq('HEAD', `${HUB}/r/${slug}`);
      const len = Number(res.headers.get('content-length') ?? 0);
      if (res.status !== 200) bad(`${label} HEAD /r/${slug} 返回 ${res.status}`);
      else if (!len) bad(`${label} HEAD /r/${slug} 没给 content-length，无法确认字节数`);
      else if (len !== model.bytes) bad(`${label} HEAD 大小 ${len} ≠ ${model.bytes}`);
      else ok(`${label} /r/${slug} 可达（${mb(len)}）`);
    } catch (e) {
      bad(`${label} HEAD /r/${slug} 失败：${e.message}`);
    }

    // 3) 续传：Range 请求必须拿到 206 与恰好一个分片
    try {
      const res = await publicReq('GET', `${HUB}/r/${slug}`, { headers: { range: 'bytes=0-1023' } });
      const buf = Buffer.from(await res.arrayBuffer());
      if (res.status !== 206) bad(`${label} Range 请求返回 ${res.status}（断点续传会失效）`);
      else if (buf.length !== 1024) bad(`${label} Range 返回 ${buf.length} 字节 ≠ 1024`);
      else ok(`${label} Range 断点续传可用（206，1024 字节）`);
    } catch (e) {
      bad(`${label} Range 请求失败：${e.message}`);
    }

    // 4) --deep：真取字节，与本地权重逐字节比对
    if (deep) {
      const localFile = path.join(modelsDir, model.file);
      if (!fs.existsSync(localFile)) console.log(`SKIP  ${label} 本地没有 ${localFile}，跳过字节比对`);
      else await compareBytes(label, `${HUB}/r/${slug}`, localFile);
    }
  }
}

async function verifyRelease() {
  const pkg = await readJson(PKG);
  const version = String(pkg.version);
  let hubVersion = null;

  try {
    const res = await publicReq('GET', `${HUB}/u/${PROJECT}/${CHANNEL}/manifest.json`);
    if (res.status === 404) {
      bad(`渠道清单 /u/${PROJECT}/${CHANNEL}/manifest.json 返回 404（这个渠道还没发布过）`);
      return hubVersion;
    }
    if (!res.ok) {
      bad(`渠道清单返回 HTTP ${res.status}`);
      return hubVersion;
    }
    const json = await res.json();
    hubVersion = String(json.version ?? '');
    if (hubVersion.replace(/^v/i, '') === version) ok(`渠道版本 = package.json（${version}）`);
    else bad(`渠道版本是 ${hubVersion || '(空)'}，package.json 是 ${version}`);

    const setup = (json.assets ?? []).find((a) => /moocr-.*-setup-.*\.exe$/i.test(a.filename ?? ''));
    if (!setup) {
      bad('渠道清单里没有 moocr-*-setup-*.exe（应用内更新会拿不到安装包）');
      return hubVersion;
    }
    ok(`主文件：${setup.filename}（${mb(setup.size)}）`);

    const local = fileArg ?? path.join(ROOT, 'release', `moocr-${version}-setup-x64.exe`);
    if (fs.existsSync(local)) {
      const { sha256 } = await sha256File(local);
      if (sha256 === setup.sha256) ok('主文件 sha256 与本地安装包一致');
      else bad(`主文件 sha256 ${String(setup.sha256).slice(0, 16)}… 与本地 ${sha256.slice(0, 16)}… 不一致`);
    } else {
      console.log(`SKIP  本地没有 ${local}，跳过 sha256 对账（可用 --file 指定）`);
    }

    const assetUrl = String(setup.url ?? '').startsWith('http') ? setup.url : `${HUB}${setup.url}`;
    const head = await publicReq('HEAD', assetUrl);
    const assetLen = Number(head.headers.get('content-length') ?? 0);
    if (head.status !== 200) bad(`安装包资产 HEAD 返回 ${head.status}`);
    else if (!assetLen) bad('安装包资产没给 content-length，无法确认字节数');
    else if (assetLen !== Number(setup.size)) bad(`安装包资产大小 ${assetLen} ≠ 清单 ${setup.size}`);
    else ok(`安装包资产可下载（HEAD 200，${mb(assetLen)}）`);

    const range = await publicReq('GET', assetUrl, { headers: { range: 'bytes=0-1023' } });
    if (range.status !== 206) bad(`安装包 Range 返回 ${range.status}（应用内下载无法续传）`);
    else ok('安装包支持 Range 续传（206）');

    if (deep) {
      if (!fs.existsSync(local)) console.log(`SKIP  本地没有 ${local}，跳过安装包字节比对`);
      else await compareBytes('安装包', assetUrl, local);
    }
  } catch (e) {
    bad(`渠道清单检查失败：${e.message}`);
  }

  // 版本漂移：下载中心落后于 GitHub 时客户端会看不到新版本（S2.3 记录的取舍）
  try {
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'moocr-hub-verify' };
    if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const res = await publicReq('GET', `https://api.github.com/repos/${REPO}/releases/latest`, { headers });
    if (res.ok) {
      const tag = String((await res.json()).tag_name ?? '');
      if (tag && hubVersion && isNewer(tag, hubVersion)) {
        console.log(`WARN  GitHub 已发布 ${tag}，下载中心还停在 ${hubVersion}：跑 npm run hub:release`);
      } else if (tag) {
        ok(`与 GitHub 最新版本一致或更新（GitHub ${tag}）`);
      }
    } else {
      console.log(`SKIP  GitHub 版本漂移比对跳过（HTTP ${res.status}）`);
    }
  } catch (e) {
    console.log(`SKIP  GitHub 版本漂移比对跳过（${e.message}）`);
  }
  return hubVersion;
}

async function verify() {
  const manifest = await readJson(MANIFEST);
  console.log(`下载中心：${HUB}\n`);
  console.log('权重条目：');
  await verifyModels(manifest);
  console.log('\n应用更新：');
  await verifyRelease();
  console.log(`\n合计：${pass} 通过，${fail} 失败`);
  if (fail > 0) process.exit(1);
}

// ---------------------------------------------------------------- entry

switch (command) {
  case 'release':
    await release();
    break;
  case 'weights':
    await weights();
    break;
  case 'verify':
    await verify();
    break;
  default:
    console.log(`用法：
  npm run hub:release [-- --dry-run] [--allow-drift] [--file <安装包路径>]
  npm run hub:weights [-- --upload] [--local-dir <权重目录>]
  npm run hub:verify [-- --deep] [--local-dir <权重目录>] [--file <安装包路径>]

环境变量：HUB_URL（默认 ${HUB}）、HUB_TOKEN（写操作必需）、GITHUB_TOKEN（可选，verify 用）
--allow-drift  上游权重与清单不符时仍然发布（默认阻断）
--upload       跳过「让下载中心自己抓原地址」，直接用本地权重文件上传
--deep         额外取前 2 MB 字节与本地文件逐字节比对（含从 1 MB 处续传）`);
    if (command) process.exit(1);
}
