/**
 * 验证主进程的 md 导出会把图片落到旁置目录（不需要点开保存对话框）。
 *   node scripts/m7-md-assets-check.mjs 9274
 *
 * 导出直传绝对 savePath（要断言旁置目录里的文件），主进程对绝对路径直写有闸门，
 * 见 scripts/_save-path.mjs：UI 必须带 MOOCR_ALLOW_SAVE_PATH=1 启动。
 */
import fs from 'node:fs';
import path from 'node:path';
import { allowSavePath, explainSavePathGate } from './_save-path.mjs';

allowSavePath();

const PORT = process.argv[2] ?? '9274';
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
    await sleep(600);
  }
  return false;
};

await waitFor(`document.querySelectorAll('.file').length >= 3`, 60_000);
const btn = await js(`(() => { const b = document.querySelector('.controls button.primary'); return b && { text: b.textContent, disabled: b.disabled }; })()`);
if (btn && !btn.disabled) await js(`document.querySelector('.controls button.primary').click(), true`);
const done = await waitFor(
  `(() => { const items=[...document.querySelectorAll('.file')]; return items.length>=3 && items.every(i=>/\\d+ 字|缓存命中/.test(i.querySelector('.status')?.textContent??'')); })()`,
  300_000
);
console.log('识别完成:', done);

const outDir = path.resolve('out/_m7/md-export');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const target_md = path.join(outDir, 'layout.md').replace(/\\/g, '\\\\');

// 直接从界面状态拿不到 markdown，改用 IPC：沿用组装好的结果需要 pages，
// 所以这里只验证「md 导出会写 assets 目录」这条链路 —— 用一个带图的最小请求。
const res = await js(`window.moocr.export({
  format: 'md',
  pageMode: 'keep',
  defaultName: 'layout',
  savePath: '${target_md}',
  pages: [
    { label: 'layout-3p.pdf p1', markdown: '正文第一段。\\n\\n![Figure 1: x](data:image/png;base64,${Buffer.from(
      fs.readFileSync('fixtures/synth/table-simple.png')
    ).toString('base64')})\\n\\n后续段落。' },
    { label: 'layout-3p.pdf p2', markdown: '第二页正文。' },
  ],
})`);
console.log('导出结果:', JSON.stringify(res));
if (!res?.ok) throw explainSavePathGate(res, PORT, 'md');

const md = fs.readFileSync(path.join(outDir, 'layout.md'), 'utf8');
const assetsDir = path.join(outDir, 'layout.assets');
const files = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
console.log('md 里是否还有 base64:', md.includes('base64'));
console.log('图片引用:', (md.match(/!\[[^\]]*\]\(([^)]+)\)/g) ?? []).join(' | '));
console.log('assets 目录:', files.join(', ') || '（无）');
console.log('md 开头是否以 --- 起:', md.trimStart().startsWith('---'));
ws.close();
