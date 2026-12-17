/**
 * 权重上游漂移审计：上游换了文件之后，「要不要跟着换」不能靠猜。
 *
 *   npm run weights:audit                  # 只查：上游还是不是清单里那一份（零下载）
 *   npm run weights:audit -- --evaluate    # 下载候选，跑同一套基准跟当前权重对比，出结论
 *   npm run weights:audit -- --apply       # 结论允许时切换：换本地文件 + 改清单 + 建新条目上传
 *   npm run weights:audit -- --accept      # 决定不跟这次漂移：记进 upstream-ack.json，发版闸不再拦
 *
 * 为什么需要它：Hugging Face 上这类量化文件会被上传者原地替换（Q4_K_M 已被换过一次），
 * 两个公共镜像会一起变，而客户端只认清单里的 sha256。于是「上游变了」既会让老用户
 * 下载失败，也可能是上游修好了模型 —— 两种情况的处置完全相反，所以必须先测再决定。
 *
 * 判据（与 m0-bench 的 --quick 用例一一对应）：
 *  - 失败用例变多、结构检查（OTSL token / JSON / bbox）掉线 → 明显变差
 *  - 参照准确率均值下降超过 2 个百分点 → 变差
 *  - 整页耗时增加超过 25%、或重复退化出现 → 变差
 *  - 准确率提升超过 2 个百分点且没变慢 → 更好
 * 其余情况算「可比」。这些阈值是工程判断，不是统计显著性检验：样本只有 13 个用例。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  originOf,
  slugOf,
  upstreamState,
  ackPath,
  readAck,
  isAcknowledged,
} from './lib/weights-drift.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'packages/runtime/runtime-manifest.json');
const BENCH_JSON = path.join(ROOT, 'docs', 'capability-raw.json');

const argv = process.argv.slice(2);
const evaluate = argv.includes('--evaluate') || argv.includes('--apply');
const apply = argv.includes('--apply');
const accept = argv.includes('--accept');
const force = argv.includes('--force');
/** 对比同一个基准下的多个候选时，不必每次都重跑对照 */
const reuseBaseline = argv.includes('--reuse-baseline');

/** 取 `--name value` 或 `--name=value` 的值 */
function argValue(name) {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? '') : '';
}

const modelsDir = path.resolve(
  argValue('--local-dir') || process.env.MOOCR_MODELS_DIR || path.join(ROOT, 'resources/models')
);
// 大文件（候选、旧权重备份）留在模型目录；评估留痕（结论、日志、基准结果）放仓库内，
// 免得「证据在哪」取决于这次 --local-dir 指到哪，--accept 找不到刚跑过的记录。
const workDir = path.join(modelsDir, '.upstream');
const auditDir = path.join(ROOT, '.weights-audit');
// 8090 是桌面应用自己的 sidecar 端口（apps/desktop/src/main.ts），拿它做基准会连到应用上
const port = Number(argValue('--port') || 8099);

const mb = (n) => `${(Number(n) / 1024 / 1024).toFixed(1)} MB`;
const cerr = (m) => console.error(m);

function die(msg) {
  cerr(`错误：${msg}`);
  process.exit(1);
}

async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, 'utf8'));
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

/** 清单里写的文件名只当文件名用：不让清单内容决定写到哪儿 */
function safeName(file) {
  const base = path.basename(String(file ?? ''));
  return base && base !== '.' && base !== '..' ? base : '';
}

// ---------------------------------------------------------------- 下载候选

async function fetchCandidate(model, upstreamSha) {
  const name = safeName(model.file);
  if (!name) die(`${model.id} 的 file 字段不是合法文件名：${model.file}`);
  // 没有权威 sha 时无法判断复用桶里那份文件还是不是这次的候选，宁可重下一次也不要拿旧字节去评估
  const dir = path.join(workDir, `${model.id}-${upstreamSha ? upstreamSha.slice(0, 12) : `nosha-${Date.now()}`}`);
  const dest = path.join(dir, name);
  if (fs.existsSync(dest) && upstreamSha) {
    const got = await sha256File(dest);
    if (got.sha256 === upstreamSha) {
      console.log(`  复用已下载的候选：${path.relative(ROOT, dest)}（${mb(got.size)}）`);
      return { path: dest, ...got };
    }
    await fsp.rm(dest, { force: true });
  }
  await fsp.mkdir(dir, { recursive: true });
  const origin = originOf(model);
  console.log(`  下载候选 ${origin}`);
  const res = await fetch(origin, { headers: { 'accept-encoding': 'identity' } });
  if (!res.ok || !res.body) die(`下载候选失败：HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length') ?? 0);
  const tmp = `${dest}.part`;
  const hash = crypto.createHash('sha256');
  let got = 0;
  let lastTick = 0;
  const out = fs.createWriteStream(tmp);
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      got += value.length;
      if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r));
      if (Date.now() - lastTick > 5000) {
        lastTick = Date.now();
        process.stdout.write(`\r  已下载 ${mb(got)}${total ? ` / ${mb(total)}` : ''}   `);
      }
    }
    await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
  } catch (e) {
    out.destroy();
    await fsp.rm(tmp, { force: true }).catch(() => {});
    die(`下载候选中断：${e.message}`);
  }
  process.stdout.write('\r');
  const sha = hash.digest('hex');
  // 只有上游给了权威 sha 时才严格比对；没给（HEAD 只比到大小）时以下载算出来的为准
  if (upstreamSha && sha !== upstreamSha) {
    await fsp.rm(tmp, { force: true });
    die(`候选文件 sha256 是 ${sha.slice(0, 16)}…，HF API 说是 ${upstreamSha.slice(0, 16)}…：上游在下载期间又变了？`);
  }
  await fsp.rename(tmp, dest);
  console.log(`  候选已就绪：${path.relative(ROOT, dest)}（${mb(got)}）`);
  return { path: dest, sha256: sha, size: got };
}

// ---------------------------------------------------------------- 跑基准

function serverExe() {
  const name = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  // 允许指定别的运行时：对比权重时要固定同一个运行时，对比运行时时又要固定同一份权重
  const custom = argValue('--llama-bin');
  const local = custom ? path.resolve(custom) : path.join(ROOT, 'resources/llama/bin', name);
  if (fs.existsSync(local)) return local;
  die(`找不到 ${local}；先跑 npm run fetch 或者用 npm start 跑过一次（也可以 --llama-bin 指定）。`);
}

function portInUse(p) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: p });
    sock.setTimeout(800);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => resolve(false));
  });
}

async function waitHealthy(base, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch {
      /* 还没起 */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit', ...opts });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/**
 * 用指定权重起一个 llama-server，跑 m0-bench --quick，把聚合结果另存一份。
 * 先把上一次的 capability-raw.json 删掉：bench 崩了却读到上一轮的结论，会把「没测成」当成「测过了」。
 * 它受版本控制（是仓库里的基准记录），所以删之前先备份，失败时放回去。
 */
async function bench(modelId, label, modelPath, mmprojPath, reuse = false) {
  const savedJson = path.join(auditDir, `bench-${modelId}-${label}.json`);
  if (reuse && fs.existsSync(savedJson)) {
    console.log(`[${modelId}/${label}] 复用上次的结果 ${path.relative(ROOT, savedJson)}`);
    return { ok: true, agg: await readJson(savedJson) };
  }

  if (await portInUse(port)) {
    die(`端口 ${port} 已被占用（可能是桌面应用自己的 sidecar）。用 --port 换一个空闲端口再跑。`);
  }
  const base = `http://127.0.0.1:${port}`;
  const logFile = path.join(auditDir, `server-${modelId}-${label}.log`);
  await fsp.mkdir(path.dirname(logFile), { recursive: true });
  const log = fs.openSync(logFile, 'w');
  console.log(`\n[${modelId}/${label}] 启动 llama-server（${path.basename(modelPath)}）…`);
  const child = spawn(
    serverExe(),
    [
      '-m', modelPath,
      '--mmproj', mmprojPath,
      '-ngl', '99',
      '-dev', 'Vulkan0',
      '-c', '16384',
      '-np', '1',
      '-t', '4',
      '--host', '127.0.0.1',
      '--port', String(port),
    ],
    { cwd: ROOT, stdio: ['ignore', log, log] }
  );

  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill();
    for (let i = 0; i < 50 && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
    if (child.exitCode === null) child.kill('SIGKILL');
    try {
      fs.closeSync(log);
    } catch {
      /* 已关 */
    }
  };

  // 备份受版本控制的基准记录：跑失败时把它放回去，别让工作区留下一个被删的跟踪文件
  const backup = path.join(auditDir, '.capability-raw.bak');
  const hadBench = fs.existsSync(BENCH_JSON);
  if (hadBench) await fsp.copyFile(BENCH_JSON, backup);
  const restore = async () => {
    if (hadBench) await fsp.copyFile(backup, BENCH_JSON).catch(() => {});
  };

  try {
    if (!(await waitHealthy(base, 300_000))) {
      await stop();
      // 加载失败与「起得慢」要分开说：这里多半是 llama.cpp 不认识这份权重
      const tail = await fsp.readFile(logFile, 'utf8').catch(() => '');
      const errLines = tail.split(/\r?\n/).filter((l) => l.includes(' E ') && l.trim());
      // llama.cpp 收尾时会再打一句笼统的错误，真正有用的是前面那句「哪个张量/为什么」
      const best =
        errLines.find((l) => /error loading model|check_tensor_dims|failed to load model/.test(l)) ??
        errLines.pop() ??
        '(日志里没有错误行)';
      return {
        ok: false,
        kind: 'load',
        reason: best.replace(/^.*? E [^:]*:\s*/, '').trim() || best.trim(),
        log: logFile,
      };
    }

    console.log(`[${modelId}/${label}] 模型就绪，开始跑 m0-bench --quick（13 个用例）…`);
    await fsp.rm(BENCH_JSON, { force: true });
    const code = await run(process.execPath, [path.join(ROOT, 'scripts/m0-bench.mjs'), '--quick'], {
      cwd: ROOT,
      env: { ...process.env, MOOCR_SERVER: base },
    });
    if (code !== 0 || !fs.existsSync(BENCH_JSON)) {
      await restore();
      return {
        ok: false,
        kind: 'bench',
        reason: code !== 0 ? `m0-bench 退出码 ${code}` : 'm0-bench 没写出结果文件',
        log: logFile,
      };
    }
    const agg = await readJson(BENCH_JSON);
    await fsp.writeFile(savedJson, `${JSON.stringify(agg, null, 2)}\n`, 'utf8');
    console.log(`[${modelId}/${label}] 结果已存 ${path.relative(ROOT, savedJson)}`);
    return { ok: true, agg };
  } finally {
    await stop();
  }
}

// ---------------------------------------------------------------- 对比

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(1)}%`);

function structuralOk(rec) {
  if (!rec.ok) return false;
  if (rec.expect_tokens && Object.values(rec.expect_tokens).some((v) => !v)) return false;
  if (rec.json_valid === false) return false;
  if (rec.bbox && rec.bbox.ok === false) return false;
  return true;
}

function summarize(agg) {
  const cases = agg.results ?? [];
  const accs = cases.map((r) => r.ref_accuracy).filter((x) => typeof x === 'number');
  const page = agg.page_cases ?? [];
  return {
    cases: cases.length,
    failed: agg.failed ?? cases.filter((r) => !r.ok).length,
    structural_fail: cases.filter((r) => !structuralOk(r) && r.ok).map((r) => r.id),
    accuracy: mean(accs),
    accuracy_n: accs.length,
    page_seconds: mean(page.map((p) => p.seconds)),
    decode_tps: mean(page.map((p) => p.decode_tps).filter((x) => typeof x === 'number')),
    repeat_max: agg.repetition?.max_ratio ?? null,
    repeat_hits: agg.repetition?.hits ?? [],
    truncated: cases.filter((r) => r.finish_reason === 'length').map((r) => r.id),
  };
}

function compare(base, cand) {
  const b = summarize(base);
  const c = summarize(cand);
  const reasons = [];
  let verdict = 'comparable';

  if (c.failed > b.failed) {
    verdict = 'worse';
    reasons.push(`失败用例从 ${b.failed} 增加到 ${c.failed}`);
  }
  if (c.structural_fail.length > 0 && b.structural_fail.length === 0) {
    verdict = 'worse';
    reasons.push(`结构检查失守：${c.structural_fail.join('、')}`);
  }
  if (b.accuracy != null && c.accuracy != null) {
    const delta = c.accuracy - b.accuracy;
    if (delta < -0.02) {
      verdict = 'worse';
      reasons.push(`参照准确率 ${pct(b.accuracy)} → ${pct(c.accuracy)}（${(delta * 100).toFixed(1)}pp）`);
    } else if (delta > 0.02 && verdict !== 'worse') {
      verdict = 'better';
      reasons.push(`参照准确率 ${pct(b.accuracy)} → ${pct(c.accuracy)}（+${(delta * 100).toFixed(1)}pp）`);
    }
  }
  if (b.page_seconds && c.page_seconds && c.page_seconds > b.page_seconds * 1.25) {
    verdict = 'worse';
    reasons.push(`整页平均耗时 ${b.page_seconds.toFixed(2)}s → ${c.page_seconds.toFixed(2)}s`);
  }
  if ((b.repeat_max ?? 0) <= 0.05 && (c.repeat_max ?? 0) > 0.05) {
    verdict = 'worse';
    reasons.push(`出现重复退化（${c.repeat_hits.join('、') || 'ratio'}）`);
  }
  if (c.truncated.length > b.truncated.length) {
    verdict = 'worse';
    reasons.push(`被 max_tokens 截断的用例变多：${c.truncated.join('、')}`);
  }
  return { base: b, cand: c, verdict, reasons };
}

function printComparison(row) {
  const { base: b, cand: c, verdict, reasons } = row;
  console.log('\n指标                 当前权重        候选权重');
  console.log(`失败用例             ${String(b.failed).padEnd(15)}${c.failed}`);
  console.log(`结构检查失守         ${String(b.structural_fail.length).padEnd(15)}${c.structural_fail.length}`);
  console.log(`参照准确率均值       ${pct(b.accuracy).padEnd(15)}${pct(c.accuracy)}`);
  console.log(`整页平均耗时         ${(b.page_seconds?.toFixed(2) ?? '—').padEnd(15)}${c.page_seconds?.toFixed(2) ?? '—'}`);
  console.log(`decode tok/s         ${(b.decode_tps?.toFixed(1) ?? '—').padEnd(15)}${c.decode_tps?.toFixed(1) ?? '—'}`);
  console.log(`最大重复率           ${String(b.repeat_max ?? '—').padEnd(15)}${c.repeat_max ?? '—'}`);
  console.log(`\n结论：${verdict === 'worse' ? '不建议换（候选更差）' : verdict === 'better' ? '候选更好' : '两者可比'}`);
  for (const r of reasons) console.log(`  · ${r}`);
}

// ---------------------------------------------------------------- 评估留痕

/** 评估结论按模型+上游 sha 留痕：`--accept` 只认这个证据，避免「没测过就静音」 */
function verdictMarkerPath(modelId) {
  return path.join(auditDir, `candidate-verdict-${modelId}.json`);
}

async function writeVerdictMarker(model, state, extra) {
  await fsp.mkdir(auditDir, { recursive: true });
  const data = {
    modelId: model.id,
    upstreamSha256: state.upstreamSha ?? null,
    at: new Date().toISOString(),
    ...extra,
  };
  await fsp.writeFile(verdictMarkerPath(model.id), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return data;
}

async function readVerdictMarker(modelId) {
  try {
    return JSON.parse(await fsp.readFile(verdictMarkerPath(modelId), 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 切换 / 认可

async function applySwitch(manifest, model, candidate, row) {
  if (!force && row.verdict === 'worse') {
    die('评估结论是候选更差，不切。确实要切加 --force。');
  }
  const name = safeName(model.file);
  const oldSlug = slugOf(model);
  const localPath = path.join(modelsDir, name);
  const backupDir = path.join(workDir, `old-${model.sha256.slice(0, 12)}`);
  if (fs.existsSync(localPath)) {
    await fsp.mkdir(backupDir, { recursive: true });
    await fsp.copyFile(localPath, path.join(backupDir, name));
    console.log(`旧权重已备份到 ${path.relative(ROOT, backupDir)}`);
  }
  await fsp.copyFile(candidate.path, localPath);
  console.log(`已安装新权重到 ${localPath}`);

  const version = Number(/-v(\d+)$/.exec(oldSlug)?.[1] ?? 1) + 1;
  const nextSlug = `${oldSlug.replace(/-v\d+$/, '')}-v${version}`;
  const hubBase = String(model.url).replace(/\/r\/[^/]*$/, '');
  const entry = manifest.models.find((m) => m.id === model.id);
  entry.bytes = candidate.size;
  entry.sha256 = candidate.sha256;
  entry.url = `${hubBase}/r/${nextSlug}`;
  manifest.totalBytes = manifest.models.reduce((n, m) => n + m.bytes, 0);
  await fsp.writeFile(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    `清单已更新：${name} → ${mb(candidate.size)}，${candidate.sha256.slice(0, 16)}…，条目 ${oldSlug} → ${nextSlug}`
  );

  // 旧条目保留旧字节：仍钉着旧哈希的老版本客户端还能从下载中心拿到它
  console.log(`\n把新条目推到下载中心（旧条目 ${oldSlug} 不动）：`);
  const code = await run(
    process.execPath,
    [path.join(ROOT, 'scripts/hub.mjs'), 'weights', '--local-dir', modelsDir],
    { cwd: ROOT }
  );
  if (code !== 0) {
    die(
      'hub:weights 失败：清单已经改了，下载中心还没同步。\n' +
        `修好后重跑：npm run hub:weights -- --local-dir ${modelsDir}\n` +
        '在此之前新版本装上去会指向一个不存在的条目。'
    );
  }

  console.log(`
下一步（清单变了就必须发新版本，否则客户端还钉着旧哈希）：
  1. 提 package.json 版本号
  2. npm run pack
  3. npm run hub:release       # 上游这时对得上了，漂移闸会放行
  4. npm run hub:verify -- --deep --local-dir ${modelsDir}`);
}

/** 决定不跟这次漂移：按上游 sha256 记档，发版闸之后不再为同一份文件拦人 */
async function acceptDrift(rows, note) {
  const ack = await readAck();
  let recorded = 0;
  for (const { model, state } of rows) {
    if (state.status !== 'drift' || !state.upstreamSha) {
      console.log(`${model.id}：没有可认可的漂移（${state.detail}）`);
      continue;
    }
    // 认可的是「已经评估过」的结论。没有这次上游文件的评估留痕就不许静音 ——
    // 否则「懒得分折」和「评估后决定不跟」在闸门眼里长得一模一样。
    const marker = await readVerdictMarker(model.id);
    const evidence =
      marker &&
      marker.upstreamSha256 &&
      String(marker.upstreamSha256).toLowerCase() === String(state.upstreamSha).toLowerCase();
    if (!evidence) {
      cerr(
        `${model.id}：没有这次上游文件（${state.upstreamSha.slice(0, 12)}…）的评估记录，不能直接认可。\n` +
          '  先跑 npm run weights:audit -- --evaluate（下载候选并对比），再回来 --accept。'
      );
      continue;
    }
    ack[model.id] = {
      upstreamSha256: state.upstreamSha,
      upstreamBytes: state.upstreamBytes ?? null,
      acceptedAt: new Date().toISOString(),
      evaluatedAs: marker.verdict,
      note: note || `${marker.verdict === 'unloadable' ? '候选在当前运行时加载失败' : `评估结论 ${marker.verdict}`}，决定不跟随`,
    };
    recorded += 1;
    console.log(
      `已认可 ${model.id} 的漂移：上游 ${state.upstreamSha.slice(0, 16)}…（评估结论 ${marker.verdict}）`
    );
  }
  if (recorded === 0) {
    cerr('\n没有记下任何东西。');
    process.exitCode = 1;
    return;
  }
  await fsp.mkdir(path.dirname(ackPath()), { recursive: true });
  await fsp.writeFile(ackPath(), `${JSON.stringify(ack, null, 2)}\n`, 'utf8');
  console.log(`\n记档：${path.relative(ROOT, ackPath())}（提交它，发版闸才会认）`);
}

// ---------------------------------------------------------------- 主流程

async function main() {
  if (accept && (evaluate || apply)) {
    die('--accept 不能与 --evaluate/--apply 同时用：它认可的是已经跑过的评估结论。');
  }
  const manifest = await readJson(MANIFEST);
  console.log(`权重目录：${modelsDir}`);
  console.log(`清单：${path.relative(ROOT, MANIFEST)}\n`);

  const rows = [];
  for (const model of manifest.models) {
    const state = await upstreamState(model);
    const tag = state.status === 'match' ? 'OK' : state.status === 'drift' ? 'DRIFT' : '未知';
    console.log(`${tag.padEnd(6)} ${model.id}（${model.file}）：${state.detail}`);
    rows.push({ model, state });
  }

  const drifted = rows.filter((r) => r.state.status === 'drift');
  if (accept) {
    await acceptDrift(drifted, argValue('--note'));
    return;
  }
  if (drifted.length === 0) {
    console.log('\n上游与清单一致（或无法判定），没有要审计的东西。');
    return;
  }
  if (!evaluate) {
    const ack = await readAck();
    const unacked = drifted.filter((r) => !isAcknowledged(ack, r.model, r.state));
    console.log(
      `\n有 ${drifted.length} 个模型的上游已不是清单里那一份` +
        `${unacked.length === 0 ? '（都已认可）' : `，其中 ${unacked.length} 个还没认可`}。下一步：\n` +
        '  npm run weights:audit -- --evaluate   # 下载候选并与当前权重跑同一套基准\n' +
        '  npm run weights:audit -- --apply      # 结论允许时切换并同步下载中心\n' +
        '  npm run weights:audit -- --accept     # 评估后决定不跟，记档让发版闸不再拦'
    );
    return;
  }

  const modelEntry = manifest.models.find((m) => m.id === 'model');
  const mmprojEntry = manifest.models.find((m) => m.id === 'mmproj');
  const mmprojPath = path.join(modelsDir, safeName(mmprojEntry.file));
  if (!fs.existsSync(mmprojPath)) {
    die(`缺少 mmproj：${mmprojPath}\n候选模型必须配现有的 mmproj 才能跑起来（--local-dir 指到有 <file> 的目录）。`);
  }
  const currentModelPath = path.join(modelsDir, safeName(modelEntry.file));
  if (!fs.existsSync(currentModelPath)) {
    die(`缺少当前权重 ${currentModelPath}：没有对照就没法比较，先 npm run fetch 或把文件放回来。`);
  }

  for (const { model, state } of drifted) {
    console.log(`\n=== ${model.id}：${model.file} ===`);
    const candidate = await fetchCandidate(model, state.upstreamSha);

    // 漂移的是谁，就换谁的位：mmproj 变了要拿它去配同一个主模型，否则测的是另一个组合
    const isMmproj = model.id === 'mmproj';
    const baseModelPath = currentModelPath;
    const baseMmprojPath = mmprojPath;
    const candModelPath = isMmproj ? currentModelPath : candidate.path;
    const candMmprojPath = isMmproj ? candidate.path : mmprojPath;
    console.log(
      `  配对：当前 = ${path.basename(baseModelPath)} + ${path.basename(baseMmprojPath)}；` +
        `候选 = ${path.basename(candModelPath)} + ${path.basename(candMmprojPath)}`
    );

    const baseline = await bench(model.id, 'baseline', baseModelPath, baseMmprojPath, reuseBaseline);
    if (!baseline.ok) {
      die(`当前权重都跑不出结果（${baseline.reason}），环境有问题，不是候选的问题。日志：${baseline.log}`);
    }

    const cand = await bench(model.id, 'candidate', candModelPath, candMmprojPath);
    if (!cand.ok) {
      if (cand.kind === 'bench') {
        // 测量本身出了问题：这不是对候选的判断，不能写成「不可换」
        die(
          `候选的基准没跑成（${cand.reason}）。日志：${path.relative(ROOT, cand.log)}\n` +
            '这是测量事故，不代表候选好坏；修好环境（或换 --port）后重跑。'
        );
      }
      // 这是「压根加载不了」，不是「跑得慢」：换权重的前提是先有能读它的运行时
      await writeVerdictMarker(model, state, { verdict: 'unloadable', reason: cand.reason });
      console.log(`
结论：不可换 —— 候选权重在当前 llama.cpp 运行时上加载失败。
  原因：${cand.reason}
  日志：${path.relative(ROOT, cand.log)}

这通常意味着新文件是按更新的转换格式导出的（张量集合变了）。要跟进它必须先升级
llama.cpp 运行时并重跑全套基准；在那之前保持钉住当前权重，下载中心也不受影响。
（若决定不跟，跑 npm run weights:audit -- --accept 记档，发版闸就不再为它拦人。）`);
      continue;
    }

    const row = compare(baseline.agg, cand.agg);
    printComparison(row);
    await writeVerdictMarker(model, state, {
      verdict: row.verdict,
      reason: row.reasons.join('；') || '各项指标无可判定的差异',
    });

    if (apply) await applySwitch(manifest, model, candidate, row);
  }

  if (drifted.length > 1) {
    console.log(`\n共审计 ${drifted.length} 个模型；逐个看过上面的结论再决定是否 --apply。`);
  }
}

await main().catch((e) => {
  cerr(`错误：${e?.message ?? e}`);
  process.exit(1);
});
