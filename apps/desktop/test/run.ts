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
import { fileURLToPath } from 'node:url';
import {
  INVOKE_CHANNELS,
  RECEIVE_CHANNELS,
  PUSH_CHANNELS,
  NOTICE_KINDS,
  isNoticePayload,
  noticePayload,
} from '../src/ipc-contract.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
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

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
