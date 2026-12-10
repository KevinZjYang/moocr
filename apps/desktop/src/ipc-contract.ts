/**
 * 主进程 ↔ 渲染进程的 IPC 契约。
 *
 * 这里只放「能在 node 里直接读」的纯数据：通道名清单与提示载荷的构造/校验。
 * 主进程与 preload 仍写通道字面量（把两边都改成常量会牵动大批与缺口无关的代码），
 * 但 `apps/desktop/test/run.ts` 会拿这份清单逐条核对：
 *
 *   - 主进程 handle 了但清单里没有 → 通道没登记，渲染层不知道它能用；
 *   - preload 调用了但主进程没 handle → 点下去只会 reject；
 *   - 主进程 send 了但 preload 没监听 → 事件静默丢掉；
 *   - 提示载荷不是 `{ kind, text }` → 界面上闪一条空提示（capability-gaps G3）。
 *
 * 这正是 G26 说的「主进程零测试」：G3 那种收发两侧载荷形状不一致的 bug，
 * 靠这一份契约就能在 `npm test` 里挡住。
 */

/** 渲染进程 invoke 的通道：主进程必须每个都有 ipcMain.handle */
export const INVOKE_CHANNELS = [
  'capabilities',
  'open-files',
  'server-status',
  'read-image',
  'read-pdf',
  'identify',
  'identify-cancel',
  'export',
  'reveal',
  'open-models-dir',
  'runtime-open-dir',
  'runtime-status',
  'runtime-start',
  'runtime-pause',
  'runtime-import',
  'runtime-reset',
  'claim-argv',
  'cache-stats',
  'cache-clear',
  'cache-get',
  'cache-put',
  'paste-image',
  'expand-paths',
  'session-load',
  'session-save',
  'session-clear',
  'update-check',
  'update-download',
  'update-apply',
  'capture',
  'chrome-theme',
  'menu-action',
  'overlay-config',
] as const;

/** 渲染进程（含截图覆盖层）发过来、主进程用 ipcMain.on 收的通道 */
export const RECEIVE_CHANNELS = ['overlay-finish', 'overlay-cancel'] as const;

/** 主进程推给渲染进程的事件通道：preload 必须每个都监听到并暴露出去 */
export const PUSH_CHANNELS = [
  'notice',
  'progress',
  'server-state',
  'capture-done',
  'menu-open',
  'open-paths',
  'runtime-progress',
  'runtime-state',
  'update-progress',
  'perf',
] as const;

export const NOTICE_KINDS = ['info', 'warn', 'error'] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** 提示里可以带的动作：只允许打开这两个固定页面，不接受渲染层传入任意 URL */
export const NOTICE_ACTIONS = ['open-project', 'open-releases'] as const;
export type NoticeAction = (typeof NOTICE_ACTIONS)[number];

/** 提示载荷：只有一个形状，收发两侧都认它 */
export interface NoticePayload {
  kind: NoticeKind;
  text: string;
  /** 可选的「去看一眼」按钮：开源项目主页 / 发布页 */
  action?: NoticeAction;
}

/**
 * 所有 `send('notice', …)` 都必须经过这里。
 *
 * 原来五处通知各发各的形状（`{kind,text}` / `{text}` / `{level,message}`），
 * 渲染层只读 `text`，于是最该被看见的那条（预热失败）渲染成空字符串。
 */
export function noticePayload(
  kind: NoticeKind,
  text: string,
  extra?: { action?: NoticeAction }
): NoticePayload {
  return extra?.action ? { kind, text, action: extra.action } : { kind, text };
}

/** 载荷是否合规：渲染层用它兜底，测试用它断言「非法形状必须被拒」 */
export function isNoticePayload(payload: unknown): payload is NoticePayload {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Partial<NoticePayload>;
  if (typeof p.text !== 'string' || p.text.trim() === '') return false;
  if (p.action !== undefined && !(NOTICE_ACTIONS as readonly string[]).includes(p.action)) return false;
  return typeof p.kind === 'string' && (NOTICE_KINDS as readonly string[]).includes(p.kind);
}
