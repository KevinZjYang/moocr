/**
 * 界面侧检查：PDF 拆页 → 识别 → 导出菜单里的「保留原分页」。
 *
 * 走 CDP 驱动已启动的 Electron（和 scripts/flow-check.mjs 同一套办法），
 * 所以要先带调试端口把应用拉起来：
 *
 *   node scripts/start-desktop.mjs --remote-debugging-port=9266 "<绝对路径>/fixtures/synth/layout-3p.pdf"
 *   node scripts/m7-ui-check.mjs 9266
 *
 * 需要模型权重（这一步会真的跑识别）。--click-export 会点下导出项，
 * 之后会弹出系统保存对话框，仅用于人工观察。
 */
const PORT = process.argv[2] ?? '9266';
const clickExport = process.argv.includes('--click-export');
const EXPECT_PAGES = 3;

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
if (!page) {
  console.error('没有找到页面 target，应用起来了吗？');
  process.exit(2);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', () => reject(new Error('ws 连接失败')), { once: true });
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
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval 失败');
  return r.result.value;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
const fails = [];
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fails.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

await send('Runtime.enable');
await send('Page.enable');
await sleep(500);

/** 等某个条件成立 */
async function waitFor(expr, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await js(expr)) return true;
    await sleep(500);
  }
  console.log(`  !    ${label} 超时`);
  return false;
}

console.log('\n[ui] 拆页');
const fileInfo = () =>
  js(`(() => {
    const items = [...document.querySelectorAll('.file')];
    return { count: items.length, names: items.map(i => i.querySelector('.name')?.textContent ?? '') };
  })()`);

await waitFor(`document.querySelectorAll('.file').length >= ${EXPECT_PAGES}`, 60_000, 'PDF 拆页');
const parsed = await fileInfo();
ok(`PDF 拆成 ${EXPECT_PAGES} 页`, parsed.count === EXPECT_PAGES, JSON.stringify(parsed));
ok('页标签带页码', parsed.names.every((n) => /p\d+$/.test(n)), JSON.stringify(parsed.names));

console.log('\n[ui] 识别');
const primary = await js(`(() => {
  const b = document.querySelector('.controls button.primary');
  return b ? { text: b.textContent, disabled: b.disabled } : null;
})()`);
// 重跑时上一次的识别结果还在，按钮会变成「已是最新」，这也算通过
const alreadyDone = primary?.text === '已是最新';
ok('识别按钮可用或已是最新', !!primary && (!primary.disabled || alreadyDone), JSON.stringify(primary));
if (!alreadyDone) {
  await js(`document.querySelector('.controls button.primary')?.click(), true`);
}
const doneExpr = `(() => {
  const items = [...document.querySelectorAll('.file')];
  return items.length > 0 && items.every(i => /\\d+ 字|缓存命中/.test(i.querySelector('.status')?.textContent ?? ''));
})()`;
const recognized = await waitFor(doneExpr, 240_000, '识别');
ok('三页都识别完成', recognized, JSON.stringify(await fileInfo()));

const statuses = await js(`[...document.querySelectorAll('.file .status')].map(s => s.textContent)`);
console.log(`       状态：${JSON.stringify(statuses)}`);

console.log('\n[ui] 导出菜单');
// 幂等：菜单已经开着就别再点（再点会关掉）
const menuOpen = await js(`!!document.querySelector('.dropdown .menu')`);
if (!menuOpen) {
  await js(`(() => {
    const btn = [...document.querySelectorAll('.controls button')].find(b => b.textContent.includes('导出'));
    btn?.click();
    return true;
  })()`);
  await sleep(300);
}

const menu = await js(`(() => {
  const box = document.querySelector('.dropdown .menu');
  if (!box) return null;
  return {
    items: [...box.querySelectorAll('button')].map(b => b.textContent),
    checkLabel: box.querySelector('.menu-check')?.textContent?.trim() ?? '',
    checked: box.querySelector('.menu-check input')?.checked ?? null,
  };
})()`);
ok('导出菜单打开', !!menu, JSON.stringify(menu));
ok(
  '菜单里有 Markdown / HTML / Word 三项',
  ['Markdown', 'HTML', 'Word'].every((t) => (menu?.items ?? []).some((i) => i.includes(t))),
  JSON.stringify(menu?.items)
);
ok('有「保留原分页」勾选项', (menu?.checkLabel ?? '').includes('保留原分页'), menu?.checkLabel);
ok('有勾选状态可读', menu?.checked === true || menu?.checked === false, String(menu?.checked));

if (menu?.checked !== true) {
  await js(`(() => {
    const box = document.querySelector('.dropdown .menu');
    box?.querySelector('.menu-check input')?.click();
    return true;
  })()`);
  await sleep(200);
}
const afterToggle = await js(
  `document.querySelector('.dropdown .menu .menu-check input')?.checked ?? null`
);
ok('可以勾上', afterToggle === true, String(afterToggle));

if (clickExport) {
  console.log('\n[ui] 点导出（会弹系统保存对话框）');
  await js(`(() => {
    const box = document.querySelector('.dropdown .menu');
    const btn = [...(box?.querySelectorAll('button') ?? [])].find(b => b.textContent.includes('Word'));
    btn?.click();
    return true;
  })()`);
  await sleep(1500);
  console.log('       已点击，保存对话框应由系统弹出');
}

console.log(`\n${pass} passed, ${fails.length} failed`);
ws.close();
if (fails.length) {
  for (const f of fails) console.log(`  FAIL ${f}`);
  process.exit(1);
}
