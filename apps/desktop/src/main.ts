import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeTheme,
  shell,
  Tray,
  nativeImage,
} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { runBatch, runPage, type PageRequest, type PageResult, type TaskKind } from '../../../packages/core/src/pipeline.ts';
import { KIE_SCHEMA } from '../../../packages/core/src/prompts.ts';
import { withBatchBaseline } from '../../../packages/core/src/risk.ts';
import { bucketByPreset, isPreset, nextPreset, PRESET_ORDER } from '../../../packages/core/src/preset.ts';
import { bucketByWeight, concurrencyFor, pageWeight } from '../../../packages/core/src/concurrency.ts';
import { captureRegion, cancelCapture, isCapturing, overlayConfig, overlayFinish } from './capture.ts';
import { ResultCache } from './result-cache.ts';
import {
  isServerCrashed,
  startServer,
  stopServer,
  reclaimStaleSidecar,
  imageDataUri,
  RuntimeMissingError,
  type RunningServer,
} from '../../../packages/inference/src/server.ts';
import { RuntimeService, appRoot } from './runtime-service.ts';
import { noticePayload } from './ipc-contract.ts';
import type { ComponentId, RuntimeStatus } from '../../../packages/runtime/src/index.ts';
import {
  toMarkdown,
  toHtmlDocument,
  toDocxBuffer,
  toXlsxBuffer,
  toCsvFiles,
  splitMarkdownAssets,
} from '../../../packages/exporters/src/index.ts';
import type { PageStructure } from '../../../packages/layout/src/types.ts';
import { clearSession, readSession, writeSession, type SessionSnapshot } from './session-store.ts';
import { limitCaptures, limitPastes, pruneCacheDir } from './housekeeping.ts';
import { checkForUpdate, downloadUpdate, type UpdateInfo } from './updater.ts';

const PRESETS: Record<string, number> = {
  fast: 1024,
  standard: 2560,
  accurate: 6144,
  extreme: 12288,
};

const PRESET_LABELS: Record<string, string> = {
  fast: '轻量',
  standard: '标准',
  accurate: '高保真',
  extreme: '极密排',
};

const TASKS: TaskKind[] = ['document', 'text', 'table', 'formula', 'kie'];
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff']);
const MAX_PDF_BYTES = 200 * 1024 * 1024;
const PORT = 8090;
/** 截图目录上限：长期使用无界增长会吃掉几十 GB（G29） */
const CAPTURE_MAX_FILES = 200;
const CAPTURE_MAX_BYTES = 512 * 1024 * 1024;
/** 结果缓存上限，超过后按最后访问时间淘汰 */
const CACHE_MAX_BYTES = 256 * 1024 * 1024;

// dev 运行时 Electron 默认把 userData 放在 .../Electron 下，和装机版分开；
// 统一成 moocr，缓存与 pid 记录才不会因启动方式不同而各自为政。
app.setName('moocr');
// Windows 任务栏靠 AppUserModelId 认应用：dev 与装机版用同一个 id，
// 任务栏图标/固定项才不会分裂成两个（与 package.json 的 build.appId 一致）
if (process.platform === 'win32') app.setAppUserModelId('app.moocr.desktop');

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let server: RunningServer | null = null;
let activePreset: string | null = null;
let activeParallel = 0;
/** 命令行带来的文件，等渲染进程挂载完主动来取（早发会丢） */
let pendingArgv: string[] = [];
let capturing = false;
let cache: ResultCache | null = null;
let runtimeService: RuntimeService | null = null;
/** 当前这批识别是否已被用户取消（只影响「还要不要派下一页」） */
let identifyCanceled = false;
/**
 * 这一批只有一页时才允许升档重试（G9）。
 * 一批页里每页都升一次档 = 每页重启一次 sidecar，比不升更慢。
 */
let escalateEligible = false;
/** 待确认的更新（托盘菜单与「检查更新」共用） */
let pendingUpdate: UpdateInfo | null = null;

function appendRuntimeLog(line: string): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'runtime.log'), `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 日志失败不该影响下载 */
  }
}

/**
 * 运行时是惰性单例：app.getPath('userData') 在 ready 之前不可靠，
 * 且首屏 capabilities 会触发一次解析，之后复用。
 */
function runtime(): RuntimeService {
  if (!runtimeService) {
    runtimeService = new RuntimeService({
      onProgress: (p) => send('runtime-progress', p),
      onStatus: (s) => send('runtime-state', s),
      log: appendRuntimeLog,
    });
  }
  return runtimeService;
}

function resultCache(): ResultCache {
  if (!cache) {
    cache = new ResultCache(path.join(app.getPath('userData'), 'result-cache'), runtime().cacheKey());
  }
  return cache;
}

/** 会话文件：列表 + 结果 + 选中，重启后原样恢复（G20） */
function sessionFile(): string {
  return path.join(app.getPath('userData'), 'session.json');
}

/** 窗口位置/大小与偏好（开机自启）落在这里 */
function prefsFile(): string {
  return path.join(app.getPath('userData'), 'prefs.json');
}

interface Prefs {
  bounds?: { x?: number; y?: number; width: number; height: number; maximized?: boolean };
  openAtLogin?: boolean;
  /** 上次检查更新的时间，避免每次启动都打一次 GitHub API */
  lastUpdateCheck?: string;
}

function readPrefs(): Prefs {
  try {
    return JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) as Prefs;
  } catch {
    return {};
  }
}

function writePrefs(patch: Partial<Prefs>): void {
  try {
    fs.mkdirSync(path.dirname(prefsFile()), { recursive: true });
    fs.writeFileSync(prefsFile(), JSON.stringify({ ...readPrefs(), ...patch }, null, 2), 'utf8');
  } catch {
    /* 偏好写不进去不影响使用 */
  }
}

/** 渲染进程需要的运行时信息：不含绝对路径以外的敏感东西，直接全量给 */
function runtimeStatus(): RuntimeStatus {
  return runtime().status();
}

/** sidecar 被 OOM/驱动重置干掉时，HTTP 层表现为这些错误 */
function isConnectionLoss(msg: string): boolean {
  return /ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|fetch failed|other side closed/i.test(msg);
}

/**
 * 单页请求超时（消息来自 packages/inference/src/server.ts 的 `请求超时 Nms`）。
 *
 * 与连接断开不是一回事：sidecar 还活着，只是这一页（大图、密集公式、首次着色器编译）
 * 在时限内没跑完。原来超时不在自愈判据里，于是跑得最久的那一页反而被直接记成失败，
 * 而同一页若是 sidecar 挂了却会自动重跑（capability-gaps G10）。
 */
function isTimeout(msg: string): boolean {
  return /请求超时|超时|timeout|timed out|ETIMEDOUT|AbortError/i.test(msg);
}

/**
 * 单页识别 + 自愈（每类只重试一次）。
 *
 * 三条分支的代价不一样：超时只需放宽时限重跑；连接断开要重启 sidecar；
 * 退化（G9）要升一档，也就是重启 sidecar —— 所以升档只在单页重试时允许。
 */
async function runPageResilient(req: PageRequest): Promise<PageResult> {
  const opts = escalateEligible ? { escalate: (r: PageRequest) => escalateOnce(r) } : {};
  try {
    return tagPreset(await runPage(req, opts));
  } catch (e) {
    const msg = (e as Error).message ?? '';
    if (isTimeout(msg)) return retryAfterTimeout(req, msg);
    if (!isConnectionLoss(msg)) throw e;
    const preset = activePreset ?? 'standard';
    const par = Math.max(1, activeParallel);
    send('server-state', { state: 'restarting', preset });
    if (server) {
      await stopServer(server).catch(() => {});
      server = null;
      activeParallel = 0;
    }
    await ensureServer(preset, par);
    send('notice', noticePayload('warn', '推理服务中断，已重启并重试该页'));
    return tagPreset(await runPage(req, escalateEligible ? { escalate: (r) => escalateOnce(r) } : {}));
  }
}

/**
 * 在结果上记下这一页**实际**用的档位（G9/G13）。
 *
 * 升档会换掉 `activePreset`（`ensureServer` 之后），而管线不知道自己在哪个档上跑。
 * 不记的话，自动升档过的页在界面上仍标「档位 standard」，用户看不出这页被重跑过。
 */
function tagPreset(res: PageResult): PageResult {
  return res.preset ? res : { ...res, preset: activePreset ?? undefined };
}

/**
 * 升一档重跑（G9）。
 *
 * 退化之后管线已经知道这页难，却只写一句「可改用高保真档重跑」，让用户自己
 * 找那一页、记档位名、点行内 ↻。这里替用户做完：换档（代价是重启一次 sidecar）、
 * 用新档重跑同一页。已经是最高档就返回 null，不去做无意义的重启。
 */
async function escalateOnce(req: PageRequest): Promise<{ req: PageRequest; note: string } | null> {
  const from = activePreset ?? 'standard';
  const next = nextPreset(from);
  if (!next) return null;
  const slots = Math.max(1, activeParallel || 1);
  send('notice', noticePayload('warn', `这一页输出有重复，已自动升到「${PRESET_LABELS[next]}」档重跑`));
  const srv = await ensureServer(next, slots);
  return {
    req: { ...req, baseUrl: srv.baseUrl },
    note: `已自动升到「${PRESET_LABELS[next]}」档（${next}）重跑这一页`,
  };
}

/**
 * 超时自愈：时限放宽一倍，重跑这一次。
 *
 * 不重启 sidecar —— 超时说明它还在算，重启只会把已经算掉的那十几分钟一起丢掉；
 * 放宽后仍失败就把错误抛出去，由调用方记成这一页失败（不再无限重试）。
 * 放宽的倍数与原因写进 warnings，结果区能看到这一页是怎么跑出来的。
 */
async function retryAfterTimeout(req: PageRequest, cause: string): Promise<PageResult> {
  const base = req.timeoutMs && req.timeoutMs > 0 ? req.timeoutMs : 900_000;
  const budget = Math.min(base * 2, 3_600_000);
  send('notice', noticePayload('warn', `有一页识别超时（${cause}），已把时限放宽到 ${Math.round(budget / 1000)} 秒重试`));
  try {
    const res = await runPage({ ...req, timeoutMs: budget });
    return {
      ...res,
      warnings: [...res.warnings, `首次在 ${Math.round(base / 1000)} 秒内没跑完，放宽时限后重试成功`],
    };
  } catch (e) {
    // 第二次仍失败：把「已经重试过」写进错误里，否则用户只看到一条超时，
    // 会以为管线直接放弃了这一页
    throw new Error(`${(e as Error).message}（已放宽到 ${Math.round(budget / 1000)} 秒重试一次，仍未完成）`);
  }
}

const CAPTURE_HOTKEY = 'CommandOrControl+Shift+O';

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 走一遍区域截图并把结果落盘。
 *
 * 先把主窗藏起来再截，否则自己会被截进去；隐藏到真正从合成器消失有几十毫秒延迟，
 * 160ms 是这个窗口下的实测安全值（再短会偶尔截到残留的窗口阴影）。
 */
async function runCapture(): Promise<{ ok: boolean; path?: string; error?: string }> {
  if (capturing || isCapturing()) return { ok: false, error: '正在截图中' };
  capturing = true;

  const restore = win && !win.isDestroyed() && win.isVisible();
  try {
    if (restore && win) win.hide();
    await delay(160);

    const shot = await captureRegion();
    if (!shot) return { ok: false, error: '已取消' };

    const dir = path.join(app.getPath('userData'), 'captures');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `cap-${Date.now()}.png`);
    fs.writeFileSync(file, shot.png);

    send('capture-done', { path: file, width: shot.pixelWidth, height: shot.pixelHeight });
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  } finally {
    capturing = false;
    if (restore && win && !win.isDestroyed()) {
      win.show();
      win.focus();
    }
  }
}

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** sidecar pid 记录的落点：装机后安装目录只读，统一放用户数据目录 */
function stateDirFor(): string {
  const dir = path.join(app.getPath('userData'), 'state');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ctxFor(preset: string): { imageMaxTokens: number; ctxPerSlot: number } {
  const imageMaxTokens = PRESETS[preset] ?? PRESETS.standard;
  // 单页最坏实测 10745 token，12288 是硬下限（docs/M1.md §3）
  return { imageMaxTokens, ctxPerSlot: Math.max(12288, imageMaxTokens + 4096 + 512) };
}

async function ensureServer(preset: string, parallel = 1): Promise<RunningServer> {
  if (server && isServerCrashed(server)) {
    // sidecar 自己死了（OOM、被任务管理器结束）。原来要等下一次请求报连接错才发现，
    // 那一页必然白跑一次；现在派活之前就认出来（capability-gaps G28）。
    send('notice', noticePayload('warn', '推理服务已退出，正在重启'));
    await stopServer(server).catch(() => {});
    server = null;
    activePreset = null;
    activeParallel = 0;
  }
  if (server && activePreset === preset && activeParallel === parallel) return server;

  if (server) {
    send('server-state', { state: 'restarting', preset });
    await stopServer(server);
    server = null;
    activePreset = null;
    activeParallel = 0;
  }

  const root = appRoot();
  // 上次被强杀会留下 sidecar 与 pid 记录：属于我们的就清掉重来，
  // 不是我们的（无记录/pid 不符）就报错，绝不静默复用错配置
  const stateDir = stateDirFor();
  const reclaim = await reclaimStaleSidecar(root, PORT, stateDir);
  if (reclaim === 'foreign') {
    throw new Error(`端口 ${PORT} 上有别的服务在监听且不归 moocr 管理。请先关掉它。`);
  }

  const { imageMaxTokens, ctxPerSlot } = ctxFor(preset);
  send('server-state', { state: 'starting', preset, imageMaxTokens });

  server = await startServer(root, {
    port: PORT,
    imageMaxTokens,
    ctxPerSlot,
    parallel,
    stateDir,
    assets: runtime().paths(),
    onLog: (m) => send('server-state', { state: 'starting', preset, message: m }),
  });
  activePreset = preset;
  activeParallel = parallel;
  send('server-state', { state: 'ready', preset, imageMaxTokens });
  return server;
}

/** 命令行传入的图片（支持「用 moocr 打开」或 dev 快捷验证） */
function argvFiles(): string[] {
  const out: string[] = [];
  for (const a of process.argv.slice(1)) {
    if (!path.isAbsolute(a)) continue;
    const ext = path.extname(a).toLowerCase();
    if (!IMAGE_EXT.has(ext) && ext !== '.pdf') continue;
    try {
      if (fs.statSync(a).isFile()) out.push(a);
    } catch {
      /* 忽略不存在的参数 */
    }
  }
  return out;
}

/**
 * 窗口图标。
 *
 * 打包版由 electron-builder 把 assets/icon.ico 写进 exe，窗口跟着 exe 走；
 * 开发模式是裸 electron.exe，不显式给图标就会一直顶着 Electron 的默认图标。
 */
function windowIcon(): string | undefined {
  return ['icon.ico', 'icon.png']
    .map((name) => path.join(appRoot(), 'assets', name))
    .find((p) => fs.existsSync(p));
}

/** 关窗是否真的要退出（托盘常驻时，关窗只是隐藏） */
let quitting = false;

function toggleWindow(): void {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (win.isVisible() && win.isFocused()) win.hide();
  else {
    win.show();
    win.focus();
  }
}

function createWindow(): void {
  const icon = windowIcon();
  // 记住上次的窗口位置与大小（G30）：每次启动都要重拖一遍是最烦人的小事
  const saved = readPrefs().bounds;
  win = new BrowserWindow({
    ...(icon ? { icon } : {}),
    ...(saved ? { width: saved.width, height: saved.height } : { width: 1440, height: 940 }),
    ...(saved && typeof saved.x === 'number' && typeof saved.y === 'number' ? { x: saved.x, y: saved.y } : {}),
    minWidth: 1080,
    minHeight: 720,
    // 首帧之前窗口就是底色，按系统深浅色给，避免闪一下反色
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f1115' : '#ffffff',
    title: '墨客 moocr',
    // 菜单与标题栏合并成页面顶部的自绘一行，系统标题栏只保留右上角窗口按钮
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0f1115', symbolColor: '#c9d1d9', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  // 原生菜单已移除，加速键改由这里接管。放在 before-input-event 里，
  // 好处是输入框聚焦时也能用，且不会被页面自己的 keydown 抢掉。
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !win) return;
    const mod = input.control || input.meta;
    const key = input.key.toLowerCase();
    const act = (fn: () => void) => {
      event.preventDefault();
      fn();
    };

    if (mod && !input.shift && !input.alt && key === 'o') return act(() => win!.webContents.send('menu-open'));
    if (mod && key === 'r') return act(() => win!.webContents.reload());
    if (mod && input.shift && key === 'i') return act(() => win!.webContents.toggleDevTools());
    if (!mod && key === 'f12') return act(() => win!.webContents.toggleDevTools());
    if (!mod && key === 'f11') return act(() => win!.setFullScreen(!win!.isFullScreen()));
    if (mod && (key === '=' || key === '+')) return act(() => win!.webContents.setZoomLevel(Math.min(win!.webContents.getZoomLevel() + 0.5, 5)));
    if (mod && key === '-') return act(() => win!.webContents.setZoomLevel(Math.max(win!.webContents.getZoomLevel() - 0.5, -3)));
    if (mod && key === '0') return act(() => win!.webContents.setZoomLevel(0));
  });

  // 命令行带来的文件先存着，等渲染进程挂载后自己来取（详见 claim-argv）
  const pending = argvFiles();
  if (pending.length > 0) pendingArgv = pending;

  if (process.env.MOOCR_DEV === '1') {
    void win.loadURL('http://127.0.0.1:5183/');
  } else {
    void win.loadFile(path.join(__dirname, '../../../dist/renderer/index.html'));
  }

  if (saved?.maximized) win.maximize();

  win.on('close', (event) => {
    if (win && !quitting) {
      const b = win.getNormalBounds();
      writePrefs({ bounds: { ...b, maximized: win.isMaximized() } });
      // 托盘常驻：关窗只收起来，识别状态与列表都还在（G30）
      if (tray) {
        event.preventDefault();
        win.hide();
        return;
      }
    }
    if (win) {
      const b = win.getNormalBounds();
      writePrefs({ bounds: { ...b, maximized: win.isMaximized() } });
    }
  });

  win.on('closed', () => {
    win = null;
  });
}

function autoStartEnabled(): boolean {
  try {
    return app.getLoginItemSettings().openAtLogin;
  } catch {
    return readPrefs().openAtLogin ?? false;
  }
}

function setAutoStart(on: boolean): void {
  try {
    app.setLoginItemSettings({ openAtLogin: on, openAsHidden: true });
  } catch {
    /* 某些精简系统不支持，记在偏好里下次再试 */
  }
  writePrefs({ openAtLogin: on });
  refreshTray();
}

/** 托盘常驻：关掉窗口也能从托盘叫回来、直接截屏、检查更新（G30） */
function refreshTray(): void {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: win?.isVisible() ? '隐藏主窗口' : '显示主窗口', click: () => toggleWindow() },
      { type: 'separator' },
      { label: `截屏（${CAPTURE_HOTKEY}）`, click: () => void runCapture() },
      {
        label: '打开文件…',
        click: () => {
          if (!win || win.isDestroyed()) createWindow();
          win?.show();
          win?.focus();
          win?.webContents.send('menu-open');
        },
      },
      { type: 'separator' },
      {
        label: pendingUpdate ? `有新版本 ${pendingUpdate.version}，可在应用内更新` : '检查更新',
        click: () => void checkUpdateInteractive(),
      },
      { label: '开机自启', type: 'checkbox', checked: autoStartEnabled(), click: () => setAutoStart(!autoStartEnabled()) },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ])
  );
}

function createTray(): void {
  if (tray) return;
  const icon = windowIcon();
  tray = new Tray(icon ? nativeImage.createFromPath(icon) : nativeImage.createEmpty());
  tray.setToolTip('墨客 moocr');
  tray.on('click', () => toggleWindow());
  refreshTray();
}

/** 检查更新：有新版就提示并提供下载（托盘与菜单共用一条路径） */
async function checkUpdateInteractive(): Promise<{ ok: boolean; update?: UpdateInfo | null; error?: string }> {
  const info = await checkForUpdate(app.getVersion());
  pendingUpdate = info;
  refreshTray();
  if (info) {
    send(
      'notice',
      noticePayload(
        'info',
        `发现新版本 ${info.version}（当前 ${app.getVersion()}）。可在「帮助 → 检查更新」里下载安装包。`
      )
    );
    if (tray) tray.displayBalloon?.({ title: '墨客有新版本', content: `${info.version} 可以更新了` });
  } else {
    send('notice', noticePayload('info', `已是最新版本（${app.getVersion()}）`));
  }
  return { ok: true, update: info };
}

function buildMenu(): Electron.Menu {
  const template: Electron.MenuItemConstructorOptions[] = [
    { role: 'appMenu' },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '视图', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { role: 'togglefullscreen' }] },
  ];
  return Menu.buildFromTemplate(template);
}

// ---------------------------------------------------------------- IPC

ipcMain.handle('capabilities', () => {
  const status = runtimeStatus();
  return {
    presets: [
      ...Object.keys(PRESETS).map((id) => ({ id, imageMaxTokens: PRESETS[id] })),
      // 自动选档（G13）：每页按自身特征算档位，整批解析为「按档位分桶」后顺序跑
      { id: 'auto', imageMaxTokens: 0 },
    ],
    tasks: TASKS,
    kieSchema: KIE_SCHEMA,
    hasRuntime: status.ready,
    runtime: status,
  };
});

ipcMain.handle('open-files', async () => {
  const res = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '图片和 PDF', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff', 'pdf'] },
      { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff'] },
      { name: 'PDF', extensions: ['pdf'] },
    ],
  });
  return res.canceled ? [] : res.filePaths;
});

ipcMain.handle('server-status', () => ({
  running: server !== null,
  preset: activePreset,
  port: PORT,
}));

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

/** 渲染进程加载本地图片：dev 下是 http:// 页面，file:// 会被拦，所以走 dataURL */
ipcMain.handle('read-image', async (_e, filePath: string) => {
  if (!IMAGE_EXT.has(path.extname(filePath).toLowerCase())) {
    return { ok: false, error: '不是图片文件' };
  }
  const st = fs.statSync(filePath);
  if (st.size > 40 * 1024 * 1024) return { ok: false, error: '图片超过 40 MB' };
  const buf = await fs.promises.readFile(filePath);
  const mime = MIME[path.extname(filePath).toLowerCase()] ?? 'image/png';
  return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
});

/** PDF 原始字节交给渲染进程用 pdfjs 渲染（主进程没有 canvas）。 */
ipcMain.handle('read-pdf', async (_e, filePath: string) => {
  if (path.extname(filePath).toLowerCase() !== '.pdf') return { ok: false, error: '不是 PDF 文件' };
  const st = fs.statSync(filePath);
  if (st.size > MAX_PDF_BYTES) return { ok: false, error: 'PDF 超过 200 MB' };
  const buf = await fs.promises.readFile(filePath);
  return { ok: true, data: new Uint8Array(buf), name: path.basename(filePath), bytes: buf.byteLength };
});

interface IdentifyTarget {
  label: string;
  /** 图片走路径 */
  path?: string;
  /** PDF 页等由渲染进程提供位图 */
  imageUri?: string;
  /**
   * 这一页自己的档位（G13 自动选档）。
   * 缺省用请求上的 preset；一批里可以混档，主进程按档分桶、每桶重启一次。
   */
  preset?: string;
  /** 这一页的文本层字数 / 汉字集合，供页级风险分用（G8） */
  pageTextChars?: number;
  pageHan?: string;
}

/** 单页失败原因：G11 —— 部分失败时也要能看出是哪一页、为什么 */
interface PageFailure {
  label: string;
  error: string;
}

ipcMain.handle(
  'identify',
  async (
    _e,
    req: {
      targets: IdentifyTarget[];
      task: TaskKind;
      /** 档位；'auto' 表示每页由渲染进程按页面特征算好放在 target.preset 上 */
      preset: string;
      /** 并发槽位；0/省略 = 自动（按页复杂度分桶） */
      parallel?: number;
      kieSchema?: Record<string, unknown> | string;
      /** 二次短采样（G12），默认关闭 */
      secondSample?: boolean;
    }
  ): Promise<
    | { ok: true; results: PageResult[]; canceled?: boolean; failures?: PageFailure[] }
    | { ok: false; error: string; canceled?: boolean; code?: 'RUNTIME_MISSING'; missing?: string[] }
  > => {
    identifyCanceled = false;
    escalateEligible = false;
    let canceledSlots = false;
    try {
      const targets = (req.targets ?? []).filter((t) => {
        if (t.imageUri) return true;
        if (!t.path) return false;
        if (!IMAGE_EXT.has(path.extname(t.path).toLowerCase())) return false;
        return fs.existsSync(t.path);
      });
      if (targets.length === 0) return { ok: false, error: '没有可识别的目标' };
      if (!TASKS.includes(req.task)) return { ok: false, error: `未知任务: ${req.task}` };
      if (req.preset !== 'auto' && !(req.preset in PRESETS)) return { ok: false, error: `未知预设: ${req.preset}` };

      // auto = 槽位按上限开，实际并发由分桶决定（G16）：重页吃满槽位，短页固定 1 路
      const par = req.parallel ?? 0;
      const auto = par <= 0;
      const slots = auto ? 4 : Math.max(1, Math.min(par, 4));

      // 先按内容寻址查缓存：命中的页直接出结果，既省 GPU 也天然支持「跑到一半崩了再续」
      const cache = resultCache();
      const results: (PageResult | null)[] = new Array(targets.length).fill(null);
      const keys: string[] = new Array(targets.length).fill('');
      const presets: string[] = new Array(targets.length).fill('');
      const pending: { index: number; preset: string; req: PageRequest; feature: { textChars?: number; megapixels?: number } }[] = [];

      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        const uri = t.imageUri ?? (t.path ? await imageDataUri(t.path) : undefined);
        if (!uri) continue;

        // 逐页档位：target 带来的优先，其次请求级，最后兜底标准档
        const preset = isPreset(t.preset ?? '') ? (t.preset as string) : isPreset(req.preset) ? req.preset : 'standard';
        presets[i] = preset;

        const key = cache.key(uri, req.task, preset, req.kieSchema);
        keys[i] = key;
        const hit = cache.read(key);
        if (hit) {
          // 缓存里存的是当次识别的 label，复用时要换成本次请求的 label，
          // 否则界面按 label 回填会对不上，表现为「点了识别但一直转圈」。
          results[i] = { ...hit, file: t.label || hit.file, cached: true, preset };
          send('progress', { index: i, total: targets.length, file: t.label, phase: 'done', ok: true, cached: true });
          continue;
        }
        pending.push({
          index: i,
          preset,
          feature: {
            textChars: t.pageTextChars,
            // 位图 base64 长度 ≈ 字节数 × 4/3；粗略换算成「像素量级」只用于分桶
            megapixels: t.imageUri ? estimateMegapixels(t.imageUri) : undefined,
          },
          req: {
            file: t.label || t.path || `page-${i}`,
            baseUrl: '',
            task: req.task,
            imageUri: uri,
            kieSchema: req.kieSchema,
            timeoutMs: 900_000,
            secondSample: req.secondSample === true,
            pageTextChars: t.pageTextChars,
            pageHan: t.pageHan,
          },
        });
      }

      const failures: PageFailure[] = [];
      if (pending.length > 0) {
        // 单页才会升档（G9）：一批里每页都重启一次 sidecar 比不升更慢
        escalateEligible = pending.length === 1;

        /** 一页的结果落到哪个槽 */
        const assign = (p: (typeof pending)[number], r: PageResult | { file: string; error: string } | undefined) => {
          if (!r) {
            canceledSlots = true;
            return;
          }
          if ('error' in r) {
            failures.push({ label: targets[p.index].label, error: r.error });
            return;
          }
          // 升档跑出来的页已自带实际档位，别用桶里的档位覆盖掉（G9）
          results[p.index] = { ...r, preset: r.preset ?? p.preset };
          if (keys[p.index]) cache.write(keys[p.index], results[p.index]!);
        };

        // 按档位分桶：一批最多重启一次 sidecar（G13 的最小形态）
        for (const bucket of bucketByPreset(pending, (p) => p.preset)) {
          const srv = await ensureServer(bucket.preset, slots);
          for (const p of bucket.items) p.req.baseUrl = srv.baseUrl;

          // 再按页复杂度分桶（G16）：长页先开跑，短页只喂 1 路，避免大页互相拖慢
          const byWeight = auto
            ? bucketByWeight(bucket.items, (p) => pageWeight(p.feature))
            : { light: bucket.items, heavy: [] as typeof bucket.items };
          const runs: { items: typeof bucket.items; concurrency: number }[] = auto
            ? [
                { items: byWeight.heavy, concurrency: concurrencyFor('heavy', slots) },
                { items: byWeight.light, concurrency: concurrencyFor('light', slots) },
              ]
            : [{ items: bucket.items, concurrency: slots }];

          for (const run of runs) {
            if (run.items.length === 0) continue;
            const out = await runBatch(
              run.items.map((p) => p.req),
              run.concurrency,
              (r, k) => {
                const idx = run.items[k].index;
                send('progress', {
                  index: idx,
                  total: targets.length,
                  file: targets[idx].label,
                  phase: 'done',
                  ok: !('error' in r),
                });
              },
              runPageResilient,
              () => identifyCanceled
            );
            out.forEach((r, k) => assign(run.items[k], r));
          }
        }
      }

      const done = results.filter((r): r is PageResult => r !== null);
      if (done.length === 0) {
        if (canceledSlots && failures.length === 0) return { ok: false, canceled: true, error: '已取消' };
        // G11：全部失败时把逐页原因带上，而不是一句「全部失败」
        return {
          ok: false,
          error: failures.length ? failures.map((f) => `${baseNameOf(f.label)}: ${f.error}`).join('; ') : '全部失败',
        };
      }
      // 批内相对信号（G8）：「比同批其它页短很多」只有一起看才知道
      const withRisk = withBatchBaseline(done);
      const merged = results.map((r) => (r ? withRisk.find((x) => x.file === r.file) ?? r : null));
      const out = merged.filter((r): r is PageResult => r !== null);
      return canceledSlots
        ? { ok: true, results: out, canceled: true, failures }
        : { ok: true, results: out, failures };
    } catch (e) {
      if (e instanceof RuntimeMissingError) {
        return { ok: false, code: e.code, missing: e.missing, error: e.message };
      }
      return { ok: false, error: (e as Error).message };
    } finally {
      escalateEligible = false;
    }
  }
);

/** 位图 dataURI → 粗估像素量（百万像素），只用于分桶，不追求准确 */
function estimateMegapixels(uri: string): number | undefined {
  const comma = uri.indexOf(',');
  if (comma < 0) return undefined;
  const bytes = Math.floor(((uri.length - comma - 1) * 3) / 4);
  // JPEG 按 0.6 字节/像素、PNG 按 2.2 字节/像素粗估
  const perPixel = uri.startsWith('data:image/png') ? 2.2 : 0.6;
  return bytes / perPixel / 1_000_000;
}

function baseNameOf(label: string): string {
  const parts = label.split(/[\\/]/);
  return parts[parts.length - 1] ?? label;
}

ipcMain.handle('identify-cancel', () => {
  identifyCanceled = true;
  return { ok: true };
});

ipcMain.handle(
  'export',
  async (
    _e,
    req: {
      format: 'md' | 'html' | 'docx' | 'xlsx' | 'csv';
      pages: { label: string; markdown: string; pageNo?: number; structure?: PageStructure }[];
      defaultName?: string;
      /** keep = 保留原分页（每页另起一页）；默认 merge = 跨页续接 */
      pageMode?: 'merge' | 'keep';
      /**
       * 跳过保存对话框直写这个路径。
       *
       * 仅自动化测试启用（capability-gaps G27）：原来注释写「仅自动化测试用」，
       * 但生产代码照样可达 —— 渲染进程一旦被注入就能往任意绝对路径写文件。
       * 现在要求「非打包构建 + 显式开环境变量」，打包版一律拒绝并给出可读错误。
       */
      savePath?: string;
    }
  ): Promise<{ ok: true; path: string; paths?: string[] } | { ok: false; error?: string; canceled?: boolean }> => {
    try {
      const pages = (req.pages ?? []).filter((p) => p && typeof p.markdown === 'string');
      if (pages.length === 0) return { ok: false, error: '没有可导出的内容' };
      const base = (req.defaultName ?? 'moocr').replace(/[\\/:*?"<>|]/g, '_');
      // HTML 的 <title> 用文件名；DOCX 不带题头（正文自己的标题已经是 H1，再加一行文件名是噪声）
      const opts = { pageMode: req.pageMode ?? 'merge' };
      const ext = req.format;

      const wantsAbsolute = typeof req.savePath === 'string' && path.isAbsolute(req.savePath);
      const allowAbsolute = !app.isPackaged && process.env.MOOCR_ALLOW_SAVE_PATH === '1';
      if (wantsAbsolute && !allowAbsolute) {
        return {
          ok: false,
          error: '不接受绝对路径直写：该入口只在自动化测试里启用（需非打包构建并设置 MOOCR_ALLOW_SAVE_PATH=1）',
        };
      }

      let target = '';
      if (wantsAbsolute) {
        target = req.savePath as string;
      } else {
        const filters =
          req.format === 'md'
            ? [{ name: 'Markdown', extensions: ['md'] }]
            : req.format === 'html'
              ? [{ name: 'HTML', extensions: ['html'] }]
              : req.format === 'docx'
                ? [{ name: 'Word 文档', extensions: ['docx'] }]
                : req.format === 'xlsx'
                  ? [{ name: 'Excel 工作簿', extensions: ['xlsx'] }]
                  : [{ name: 'CSV 表格', extensions: ['csv'] }];
        const res = await dialog.showSaveDialog({ defaultPath: `${base}.${ext}`, filters });
        if (res.canceled || !res.filePath) return { ok: false, canceled: true };
        target = res.filePath;
      }

      if (req.format === 'md') {
        // 图片旁置：md 里只留相对路径，不然一本带图的规范光 base64 就几百 KB
        const stem = path.basename(target, path.extname(target));
        const { markdown, assets } = splitMarkdownAssets(toMarkdown(pages, opts), `${stem}.assets`);
        if (assets.length > 0) {
          const dir = path.join(path.dirname(target), `${stem}.assets`);
          await fs.promises.mkdir(dir, { recursive: true });
          for (const a of assets) {
            await fs.promises.writeFile(path.join(path.dirname(target), a.path), a.data);
          }
        }
        await fs.promises.writeFile(target, markdown, 'utf8');
      } else if (req.format === 'html') {
        await fs.promises.writeFile(target, toHtmlDocument(pages, { ...opts, title: base }), 'utf8');
      } else if (req.format === 'xlsx') {
        await fs.promises.writeFile(target, toXlsxBuffer(pages, opts));
      } else if (req.format === 'csv') {
        // 多张表拆成多个文件：CSV 一个文件只能装一张表
        const stem = path.basename(target, path.extname(target));
        const dir = path.dirname(target);
        const files = toCsvFiles(pages, stem, opts);
        if (files.length === 0) return { ok: false, error: '结果里没有可导出的表格' };
        for (const f of files) await fs.promises.writeFile(path.join(dir, f.path), f.data, 'utf8');
        const paths = files.map((f) => path.join(dir, f.path));
        return { ok: true, path: paths[0], ...(paths.length > 1 ? { paths } : {}) };
      } else {
        const buf = await toDocxBuffer(pages, opts);
        await fs.promises.writeFile(target, buf);
      }
      return { ok: true, path: target };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
);

ipcMain.handle('claim-argv', () => {
  const p = pendingArgv;
  pendingArgv = [];
  return p;
});

ipcMain.handle('cache-stats', () => {
  const s = resultCache().stats();
  return {
    ...s,
    /** 缓存上限（字节）；界面显示「12.3 MB / 256 MB」 */
    limitBytes: CACHE_MAX_BYTES,
    /** 截图与粘贴目录占用，长期使用会无界增长（G29） */
    capturesBytes: dirBytes(path.join(app.getPath('userData'), 'captures')),
    pastesBytes: dirBytes(path.join(app.getPath('userData'), 'pastes')),
  };
});
ipcMain.handle('cache-clear', () => {
  const n = resultCache().clear();
  send('notice', noticePayload('info', `已清空 ${n} 条识别缓存`));
  return { cleared: n };
});

function dirBytes(dir: string): number {
  try {
    return fs.readdirSync(dir).reduce((n, f) => {
      try {
        return n + fs.statSync(path.join(dir, f)).size;
      } catch {
        return n;
      }
    }, 0);
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------- 剪贴板 / 文件夹 / 会话

/**
 * 剪贴板图片（G17）。
 *
 * 原来粘贴只调 `wc.paste()`，那是给输入框用的；从别的窗口复制一张图，应用里粘不进来，
 * 只能走全局热键重新框选。这里把剪贴板里的位图落成临时文件，走与拖入相同的路径。
 */
ipcMain.handle('paste-image', async () => {
  try {
    const img = clipboard.readImage();
    if (img.isEmpty()) return { ok: false, error: '剪贴板里没有图片' };
    const dir = path.join(app.getPath('userData'), 'pastes');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `paste-${Date.now()}.png`);
    fs.writeFileSync(file, img.toPNG());
    limitPastes(dir, CAPTURE_MAX_FILES, CAPTURE_MAX_BYTES);
    const size = img.getSize();
    return { ok: true, path: file, width: size.width, height: size.height };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

/**
 * 把拖进来的路径展开成受支持的文件（G18）。
 *
 * 原来拖一个装了 50 张扫描件的文件夹进来，只得到一条「不是图片文件」的错误条目。
 * 这里递归列目录，并把不支持的条目单独回传，界面据此说明「xxx.txt 已忽略」，
 * 而不是静默丢弃或整条报错。
 */
ipcMain.handle('expand-paths', async (_e, paths: string[]) => {
  const files: string[] = [];
  const ignored: string[] = [];
  const MAX_FILES = 2000;
  const MAX_DEPTH = 5;
  let truncated = false;

  const walk = (p: string, depth: number): void => {
    if (files.length >= MAX_FILES) {
      truncated = true;
      return;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      ignored.push(path.basename(p));
      return;
    }
    if (st.isDirectory()) {
      if (depth >= MAX_DEPTH) {
        ignored.push(`${path.basename(p)}/（层级过深）`);
        return;
      }
      let names: string[];
      try {
        names = fs.readdirSync(p).sort();
      } catch {
        ignored.push(`${path.basename(p)}/（读不到）`);
        return;
      }
      for (const n of names) walk(path.join(p, n), depth + 1);
      return;
    }
    const ext = path.extname(p).toLowerCase();
    if (IMAGE_EXT.has(ext) || ext === '.pdf') files.push(p);
    else ignored.push(path.basename(p));
  };

  for (const p of paths ?? []) walk(p, 0);
  return { files, ignored: ignored.slice(0, 12), ignoredCount: ignored.length, truncated };
});

ipcMain.handle('session-load', () => readSession(sessionFile()));

ipcMain.handle('session-save', (_e, snap: SessionSnapshot) => {
  const r = writeSession(sessionFile(), snap);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, bytes: r.bytes };
});

ipcMain.handle('session-clear', () => {
  clearSession(sessionFile());
  return { ok: true };
});

/**
 * 文本层页的整页结果缓存（G15）。
 *
 * 文本层路径在渲染进程里组装，主进程插不上手，所以只提供「按指纹读写」两个口：
 * 指纹由渲染进程按「页文本层 + 各裁片结果 + 版本」拼出来，主进程负责落盘。
 * 不这么做的话，有文本层的 PDF 重跑一次要重新组装与解析（毫秒级变几百毫秒）。
 */
ipcMain.handle('cache-get', (_e, fingerprint: string) => {
  if (typeof fingerprint !== 'string' || !fingerprint) return null;
  return resultCache().read(resultCache().key(`textlayer:${fingerprint}`, 'textlayer', 'textlayer'));
});

ipcMain.handle('cache-put', (_e, payload: { fingerprint: string; result: PageResult }) => {
  if (!payload || typeof payload.fingerprint !== 'string' || !payload.result) return { ok: false };
  const cache = resultCache();
  cache.write(cache.key(`textlayer:${payload.fingerprint}`, 'textlayer', 'textlayer'), payload.result);
  return { ok: true };
});

// ---------------------------------------------------------------- 更新

ipcMain.handle('update-check', async () => {
  const info = await checkForUpdate(app.getVersion());
  pendingUpdate = info;
  writePrefs({ lastUpdateCheck: new Date().toISOString() });
  return { ok: true, current: app.getVersion(), update: info };
});

ipcMain.handle('update-download', async () => {
  if (!pendingUpdate) return { ok: false, error: '没有可下载的更新，请先检查更新' };
  try {
    const file = await downloadUpdate(pendingUpdate, path.join(app.getPath('userData'), 'updates'), (received, total) =>
      send('update-progress', { received, total })
    );
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle('update-apply', async (_e, file: string) => {
  // 只运行我们自己下载到 updates 目录里的安装包
  const dir = path.join(app.getPath('userData'), 'updates');
  const resolved = path.resolve(file);
  if (!resolved.startsWith(path.resolve(dir) + path.sep)) return { ok: false, error: '安装包不在更新目录里' };
  const err = await shell.openPath(resolved);
  return err ? { ok: false, error: err } : { ok: true };
});

ipcMain.handle('reveal', (_e, filePath: string) => {
  shell.showItemInFolder(filePath);
});

// 模型缺失时给用户一个能落地的地方，而不是只说"缺文件"
ipcMain.handle('runtime-open-dir', async () => {
  try {
    const dir = runtime().modelsDir();
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true, path: dir };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle('open-models-dir', async () => {
  try {
    const dir = runtime().modelsDir();
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true, path: dir };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle('runtime-status', () => runtime().refresh());

/** 下完立刻预热 sidecar：用户点「开始识别」时模型已经在显存里 */
async function warmServer(): Promise<void> {
  try {
    await ensureServer(activePreset ?? 'standard', activeParallel || 1);
  } catch (e) {
    // 这一刻起每一步识别都会失败，必须说清楚「怎么补救」而不是只报错
    send(
      'notice',
      noticePayload(
        'error',
        `推理服务预热失败：${(e as Error).message}。请打开「运行时」重新下载或导入权重，再重试识别。`
      )
    );
  }
}

ipcMain.handle('runtime-start', async (_e, ids?: ComponentId[]) => {
  try {
    const status = await runtime().start(ids);
    if (status.ready) void warmServer();
    return { ok: true, status };
  } catch (e) {
    return { ok: false, status: runtime().status(), error: (e as Error).message };
  }
});

ipcMain.handle('runtime-pause', () => {
  runtime().pause();
  return { ok: true, status: runtime().status() };
});

ipcMain.handle('runtime-import', async () => {
  const res = await dialog.showOpenDialog({
    title: '选择已下载的模型文件',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'GGUF 模型', extensions: ['gguf'] }],
  });
  if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true };
  const r = await runtime().importFiles(res.filePaths);
  return { ok: r.ok, status: r.status, error: r.error, imported: r.imported };
});

ipcMain.handle('runtime-reset', async (_e, kind: 'models' | 'all' = 'models') => {
  // 正在推理时删权重会把 sidecar 弄成半死状态，先停
  if (server) {
    await stopServer(server);
    server = null;
    activePreset = null;
    activeParallel = 0;
    send('server-state', { state: 'idle' });
  }
  const status = await runtime().reset(kind);
  return { ok: true, status };
});

// 窗口按钮是系统画的，CSS 管不到，主题变了要单独告诉它
ipcMain.handle('chrome-theme', (_e, dark: boolean) => {
  if (!win || win.isDestroyed()) return;
  const bg = dark ? '#0f1115' : '#ffffff';
  win.setTitleBarOverlay({ color: bg, symbolColor: dark ? '#c9d1d9' : '#414a59', height: 40 });
  win.setBackgroundColor(bg);
});

/**
 * 自绘菜单里不涉及界面状态的命令。打开文件、导出这类需要渲染进程状态的，
 * 由渲染进程自己处理，不走这里。
 */
ipcMain.handle('menu-action', async (_e, action: string) => {
  const w = win;
  if (!w || w.isDestroyed()) return { ok: false, error: '窗口已关闭' };
  const wc = w.webContents;

  switch (action) {
    case 'edit-undo':
      wc.undo();
      break;
    case 'edit-redo':
      wc.redo();
      break;
    case 'edit-cut':
      wc.cut();
      break;
    case 'edit-copy':
      wc.copy();
      break;
    case 'edit-paste':
      wc.paste();
      break;
    case 'edit-selectall':
      wc.selectAll();
      break;
    case 'reload':
      wc.reload();
      break;
    case 'devtools':
      wc.toggleDevTools();
      break;
    case 'zoom-in':
      wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 5));
      break;
    case 'zoom-out':
      wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -3));
      break;
    case 'zoom-reset':
      wc.setZoomLevel(0);
      break;
    case 'fullscreen':
      w.setFullScreen(!w.isFullScreen());
      break;
    case 'clear-cache': {
      const n = resultCache().clear();
      send('notice', noticePayload('info', `已清空 ${n} 条识别缓存`));
      break;
    }
    case 'check-update':
      await checkUpdateInteractive();
      break;
    case 'toggle-autostart':
      setAutoStart(!autoStartEnabled());
      break;
    case 'quit':
      quitting = true;
      app.quit();
      break;
    case 'about': {
      await dialog.showMessageBox(w, {
        type: 'info',
        title: '关于墨客',
        message: '墨客 moocr',
        detail: [
          `版本 ${app.getVersion()}`,
          '模型 Xiaomi-OCR-0（0.87B，Apache-2.0）',
          '推理 llama.cpp Vulkan 后端，全程本地运行',
          '',
          `Electron ${process.versions.electron} · Node ${process.versions.node}`,
        ].join('\n'),
        buttons: ['好'],
      });
      break;
    }
    default:
      return { ok: false, error: `未知动作 ${action}` };
  }
  return { ok: true };
});

// ---------------------------------------------------------------- 截图

ipcMain.handle('capture', () => runCapture());

ipcMain.handle('overlay-config', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  return w ? overlayConfig(w) : null;
});

ipcMain.on('overlay-finish', (e, rect: { x: number; y: number; width: number; height: number }) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w) overlayFinish(w, rect);
});

ipcMain.on('overlay-cancel', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w) cancelCapture();
});

// ---------------------------------------------------------------- 生命周期

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    // 第二次启动带文件：此时渲染进程已就绪，直接推过去
    const files = argv.filter((a) => {
      const ext = path.extname(a).toLowerCase();
      return IMAGE_EXT.has(ext) || ext === '.pdf';
    });
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
      if (files.length > 0) send('open-paths', files);
    } else {
      pendingArgv = files;
    }
  });

  void app.whenReady().then(() => {
    // 菜单已经画在页面顶部，系统菜单栏留空；macOS 仍需要它才能 Cmd+Q / Cmd+H
    Menu.setApplicationMenu(process.platform === 'darwin' ? buildMenu() : null);
    createWindow();
    createTray();
    // 全局热键：主窗不在前台也要能截
    if (!globalShortcut.register(CAPTURE_HOTKEY, () => void runCapture())) {
      send('notice', noticePayload('warn', `热键 ${CAPTURE_HOTKEY} 注册失败（可能被别的程序占用）`));
    }

    // 开机自启：把上次的选择重新落到系统里（重装/换用户后系统会丢）
    const prefs = readPrefs();
    if (prefs.openAtLogin) {
      try {
        app.setLoginItemSettings({ openAtLogin: true, openAsHidden: true });
      } catch {
        /* 忽略 */
      }
    }

    // 启动时做一次容量治理：截图与缓存都不会自己变少（G29）
    void (async () => {
      try {
        limitCaptures(path.join(app.getPath('userData'), 'captures'), CAPTURE_MAX_FILES, CAPTURE_MAX_BYTES);
        limitPastes(path.join(app.getPath('userData'), 'pastes'), CAPTURE_MAX_FILES, CAPTURE_MAX_BYTES);
        pruneCacheDir(path.join(app.getPath('userData'), 'result-cache'), CACHE_MAX_BYTES);
      } catch {
        /* 治理失败不影响启动 */
      }
      // 24 小时内查过一次就不再打接口
      const last = readPrefs().lastUpdateCheck;
      const recent = last ? Date.now() - Date.parse(last) < 24 * 3600_000 : false;
      if (!recent) {
        const info = await checkForUpdate(app.getVersion()).catch(() => null);
        pendingUpdate = info;
        refreshTray();
        if (info) {
          send(
            'notice',
            noticePayload('info', `发现新版本 ${info.version}（当前 ${app.getVersion()}），可在托盘菜单或「帮助 → 检查更新」里更新。`)
          );
        }
      }
    })();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else win?.show();
    });
  });

  app.on('window-all-closed', () => {
    // 托盘常驻时不退出：关窗只是收起来，用户从托盘叫回来
    if (tray) return;
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    quitting = true;
    globalShortcut.unregisterAll();
    tray?.destroy();
    tray = null;
    if (server) {
      const s = server;
      server = null;
      void stopServer(s);
    }
  });
}
