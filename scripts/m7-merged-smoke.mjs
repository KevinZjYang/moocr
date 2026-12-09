/**
 * 合并后的联合冒烟：文本层识别 + 导出结构，一条链路走通。
 *   node scripts/m7-merged-smoke.mjs 9276
 *
 * 导出直传绝对 savePath（要断言旁置目录与页锚点），主进程对绝对路径直写有闸门，
 * 见 scripts/_save-path.mjs：UI 必须带 MOOCR_ALLOW_SAVE_PATH=1 启动。
 */
import fs from 'node:fs';
import path from 'node:path';
import { allowSavePath, explainSavePathGate } from './_save-path.mjs';

allowSavePath();

const PORT = process.argv[2] ?? '9276';
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = list.find((t) => t.type === 'page');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r, j) => {
  ws.addEventListener('open', r, { once: true });
  ws.addEventListener('error', () => j(new Error('ws')), { once: true });
});
let seq = 0;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data.toString());
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => pending.delete(id) && reject(new Error(`timeout ${method}`)), 300_000).unref?.();
  });
const js = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval');
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await send('Runtime.enable');
await sleep(400);

const waitFor = async (expr, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await js(expr)) return true;
    await sleep(400);
  }
  return false;
};

let pass = 0;
const fails = [];
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fails.push(name);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

// 1) 拆页：文本层页应该带 文/模 开关
await waitFor(`document.querySelectorAll('.file').length >= 2`, 60_000);
const fileInfo = await js(`(() => {
  const items = [...document.querySelectorAll('.file')];
  return { count: items.length, names: items.map(i => i.querySelector('.name')?.textContent ?? '') };
})()`);
ok('拆成 2 页', fileInfo.count >= 2, JSON.stringify(fileInfo));

const toggles = await js(`[...document.querySelectorAll('.file')].map(f => [...f.querySelectorAll('button')].map(b => b.textContent).join(',')).join(' | ')`);
console.log('       每页按钮:', toggles);

// 2) 识别：文本层路径应该很快
const t0 = Date.now();
const btn = await js(`(() => { const b = document.querySelector('.controls button.primary'); return b && { text: b.textContent, disabled: b.disabled }; })()`);
if (btn && !btn.disabled) await js(`document.querySelector('.controls button.primary').click(), true`);
const done = await waitFor(
  `(() => { const items=[...document.querySelectorAll('.file')]; return items.length>0 && items.every(i=>/\\d+ 字|缓存命中/.test(i.querySelector('.status')?.textContent??'')); })()`,
  300_000
);
const elapsed = Date.now() - t0;
ok('识别完成', done, String(elapsed));
// 首次识别要顺带拉起 llama-server（模型加载约 10 s），所以阈值放宽到 40 s；
// 文本层本身的本地计算在结果区里能看到（毫秒级）
ok('整轮（含冷启动模型服务）不超过 40s', elapsed < 40_000, `${elapsed}ms`);

const statuses = await js(`[...document.querySelectorAll('.file .status')].map(s => s.textContent)`);
console.log('       状态:', JSON.stringify(statuses));

// 3) 结果区是否说明来源
const note = await js(`(() => {
  const el = document.querySelector('.result');
  return el ? (el.textContent ?? '').slice(0, 200) : '';
})()`);
console.log('       结果区开头:', note.slice(0, 120));

// 4) 导出：直接打 IPC，验证结构是否随页带过去
const outDir = path.resolve('out/_m7/merged-smoke');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const mdPath = path.join(outDir, 'smoke.md').replace(/\\/g, '\\\\');
const png = fs.readFileSync('fixtures/synth/table-simple.png').toString('base64');
const res = await js(`window.moocr.export({
  format: 'md',
  pageMode: 'keep',
  defaultName: 'smoke',
  savePath: '${mdPath}',
  pages: [
    { label: 'textlayer-2p.pdf p1', pageNo: 1, markdown: '# 测试标题\\n\\n正文段落。\\n\\n![图 1](data:image/png;base64,${png})' },
    { label: 'textlayer-2p.pdf p2', pageNo: 2, markdown: '第二页正文，句子断在这' },
  ],
})`);
ok('导出成功', res && res.ok, JSON.stringify(res));
if (!res?.ok) throw explainSavePathGate(res, PORT, 'md');
const md = fs.readFileSync(path.join(outDir, 'smoke.md'), 'utf8');
ok('导出物含标题', md.includes('# 测试标题'));
ok('图片落到 assets 目录', fs.existsSync(path.join(outDir, 'smoke.assets')) && md.includes('smoke.assets/img-1.png'), md.slice(0, 160));
ok('页锚点齐全', md.includes('<!-- page 1:') && md.includes('<!-- page 2:'));

console.log(`\n${pass} passed, ${fails.length} failed`);
ws.close();
if (fails.length) process.exit(1);
