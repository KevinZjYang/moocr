/**
 * 只看一件事：公式在结果区里有没有渲染成 MathML。
 * node scripts/m7-math-preview-check.mjs 9272
 */
import fs from 'node:fs';

const PORT = process.argv[2] ?? '9272';
const OUT = process.argv[3] ?? 'out/_m7/math-preview.png';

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
    setTimeout(() => pending.delete(id) && reject(new Error(`timeout ${method}`)), 180_000).unref?.();
  });
const js = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval');
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Runtime.enable');
await send('Page.enable');
await sleep(500);

// 等文件进来 → 识别 → 等结果
const waitFor = async (expr, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await js(expr)) return true;
    await sleep(600);
  }
  return false;
};

await waitFor(`document.querySelectorAll('.file').length > 0`, 60_000);
const btn = await js(`(() => { const b = document.querySelector('.controls button.primary'); return b && { text: b.textContent, disabled: b.disabled }; })()`);
if (btn && !btn.disabled) await js(`document.querySelector('.controls button.primary').click(), true`);
const done = await waitFor(
  `(() => { const s = document.querySelector('.file .status')?.textContent ?? ''; return /\\d+ 字|缓存命中/.test(s); })()`,
  300_000
);
console.log('识别完成:', done, '按钮:', JSON.stringify(btn));

const stats = await js(`(() => {
  const root = document.querySelector('.result');
  if (!root) return { error: 'no .result' };
  return {
    displayMath: root.querySelectorAll('.math-block.math-rendered math').length,
    inlineMath: root.querySelectorAll('.math-inline.math-rendered math').length,
    rawMathBlocks: root.querySelectorAll('pre.math-block').length,
    rawInline: root.querySelectorAll('.math-inline:not(.math-rendered)').length,
    merror: root.querySelectorAll('merror').length,
    sample: [...root.querySelectorAll('math')].slice(0, 2).map((m) => m.outerHTML.slice(0, 120)),
  };
})()`);
console.log('统计:', JSON.stringify(stats, null, 2));

// 截结果区
const box = await js(`(() => {
  const el = document.querySelector('.result');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
})()`);
if (box) {
  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { ...box, scale: 1 },
  });
  fs.mkdirSync('out/_m7', { recursive: true });
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log('截图:', OUT);
}
ws.close();
