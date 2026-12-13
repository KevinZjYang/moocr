import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  ComponentId,
  DownloadProgress,
  RuntimeStatus,
} from '../../../packages/runtime/src/index.ts';
import type { PageStructure } from '../../../packages/layout/src/types.ts';
import type { NoticePayload } from './ipc-contract.ts';
import type { PerfSample } from './perf.ts';
import type { UpdateCheck, UpdateInfo } from './updater.ts';

export interface IdentifyTarget {
  label: string;
  path?: string;
  imageUri?: string;
  /** 自动选档（G13）：这一页自己算出来的档位；不传则用整批的 preset */
  preset?: string;
  /** 页面自带文本层的字数（G8）：用来判断输出是不是异常短 */
  pageTextChars?: number;
  /** 页面上汉字的占比（G8）：判断输出是不是丢了整段中文 */
  pageHan?: number;
}

/** 一页的失败原因（G11）：批量里有几页没出来时必须能说出为什么 */
export interface IdentifyFailure {
  label: string;
  error: string;
}

/** 文件夹展开结果（G18）：不支持的条目单独回传，界面才能说「txt 已忽略」 */
export interface ExpandPathsResult {
  files: string[];
  ignored: string[];
  ignoredCount: number;
  truncated: boolean;
}

/** 更新检查结果（G30）；没有新版本时 update 为 null */
export type { UpdateInfo };

export interface UpdateProgress {
  received: number;
  total: number;
}

export interface RuntimeActionResult {
  ok: boolean;
  status: RuntimeStatus;
  error?: string;
  canceled?: boolean;
  imported?: string[];
}

export interface Api {
  capabilities(): Promise<{
    presets: { id: string; imageMaxTokens: number }[];
    tasks: string[];
    kieSchema: Record<string, unknown>;
    hasRuntime: boolean;
    runtime: RuntimeStatus;
  }>;
  openFiles(): Promise<string[]>;
  serverStatus(): Promise<{ running: boolean; preset: string | null; port: number }>;
  readImage(filePath: string): Promise<{ ok: true; dataUrl: string } | { ok: false; error: string }>;
  readPdf(
    filePath: string
  ): Promise<{ ok: true; data: Uint8Array; name: string; bytes: number } | { ok: false; error: string }>;
  pathForFile(file: File): string;
  identify(req: {
    targets: IdentifyTarget[];
    task: string;
    preset: string;
    parallel?: number;
    kieSchema?: Record<string, unknown> | string;
    /** 二次短采样（G12）：默认关闭，开了每页成本多一次前向 */
    secondSample?: boolean;
  }): Promise<
    | { ok: true; results: unknown[]; canceled?: boolean; failures?: IdentifyFailure[] }
    | { ok: false; error: string; canceled?: boolean; code?: 'RUNTIME_MISSING'; missing?: string[] }
  >;
  /** 让当前这批识别不再派新页；已开工的页会跑完并回传 */
  identifyCancel(): Promise<{ ok: boolean }>;
  export(req: {
    format: 'md' | 'html' | 'docx' | 'xlsx' | 'csv';
    pages: {
      label: string;
      markdown: string;
      pageNo?: number;
      structure?: PageStructure;
      groupId?: string;
      sourceName?: string;
    }[];
    defaultName?: string;
    /** keep = 保留原分页；merge（默认）= 跨页续接 */
    pageMode?: 'merge' | 'keep';
    savePath?: string;
  }): Promise<{ ok: true; path: string; paths?: string[] } | { ok: false; error?: string; canceled?: boolean }>;
  reveal(filePath: string): Promise<void>;
  openModelsDir(): Promise<{ ok: boolean; path?: string; error?: string }>;
  runtimeStatus(): Promise<RuntimeStatus>;
  runtimeStart(ids?: ComponentId[]): Promise<RuntimeActionResult>;
  runtimePause(): Promise<RuntimeActionResult>;
  runtimeImport(): Promise<RuntimeActionResult>;
  runtimeReset(kind?: 'models' | 'all'): Promise<RuntimeActionResult>;
  claimArgv(): Promise<string[]>;
  cacheStats(): Promise<{
    entries: number;
    bytes: number;
    hits: number;
    misses: number;
    /** 缓存上限（字节，G29） */
    limitBytes: number;
    /** 截图 / 粘贴目录占用 */
    capturesBytes: number;
    pastesBytes: number;
  }>;
  cacheClear(): Promise<{ cleared: number }>;
  /** 文本层整页结果的读写（G15）：指纹由渲染进程拼，主进程只管落盘 */
  cacheGet(fingerprint: string): Promise<unknown | null>;
  cachePut(fingerprint: string, result: unknown): Promise<{ ok: boolean }>;
  /** 把剪贴板里的位图落成临时文件（G17）；没有图片时返回 ok:false */
  pasteImage(): Promise<{ ok: true; path: string; width: number; height: number } | { ok: false; error: string }>;
  /** 把拖进来的文件夹展开成受支持的文件（G18） */
  expandPaths(paths: string[]): Promise<ExpandPathsResult>;
  sessionLoad(): Promise<unknown | null>;
  sessionSave(snapshot: unknown): Promise<{ ok: boolean; bytes?: number; error?: string }>;
  sessionClear(): Promise<{ ok: boolean }>;
  /** 检查更新的结果分四种：有新版本 / 已是最新 / 仓库还没发布 / 查失败（带原因） */
  updateCheck(): Promise<UpdateCheck & { current: string }>;
  updateDownload(): Promise<{ ok: boolean; path?: string; error?: string }>;
  updateApply(file: string): Promise<{ ok: boolean; error?: string }>;
  capture(): Promise<{ ok: boolean; path?: string; error?: string }>;
  menuAction(action: string): Promise<{ ok: boolean; error?: string }>;
  /** 把主题结果告诉主进程，用来改窗口按钮配色 */
  setChromeTheme(dark: boolean): Promise<void>;
  onCapture(cb: (c: { path: string; width: number; height: number }) => void): () => void;
  /** 提示统一是 { kind, text }：渲染层按 kind 分级显示（G3） */
  onNotice(cb: (n: NoticePayload) => void): () => void;
  onProgress(cb: (p: unknown) => void): () => void;
  onServerState(cb: (s: unknown) => void): () => void;
  onMenuOpen(cb: () => void): () => void;
  onOpenPaths(cb: (paths: string[]) => void): () => void;
  onRuntimeProgress(cb: (p: DownloadProgress) => void): () => void;
  onRuntimeState(cb: (s: RuntimeStatus) => void): () => void;
  /** 状态栏的 CPU / GPU / 内存占用（约 2 秒一次） */
  onPerf(cb: (s: PerfSample) => void): () => void;
  /** 安装包下载进度（G30） */
  onUpdateProgress(cb: (p: UpdateProgress) => void): () => void;
}

const api: Api = {
  capabilities: () => ipcRenderer.invoke('capabilities'),
  openFiles: () => ipcRenderer.invoke('open-files'),
  serverStatus: () => ipcRenderer.invoke('server-status'),
  readImage: (filePath) => ipcRenderer.invoke('read-image', filePath),
  readPdf: (filePath) => ipcRenderer.invoke('read-pdf', filePath),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  identify: (req) => ipcRenderer.invoke('identify', req),
  identifyCancel: () => ipcRenderer.invoke('identify-cancel'),
  export: (req) => ipcRenderer.invoke('export', req),
  reveal: (filePath) => ipcRenderer.invoke('reveal', filePath),
  openModelsDir: () => ipcRenderer.invoke('open-models-dir'),
  runtimeStatus: () => ipcRenderer.invoke('runtime-status'),
  runtimeStart: (ids) => ipcRenderer.invoke('runtime-start', ids),
  runtimePause: () => ipcRenderer.invoke('runtime-pause'),
  runtimeImport: () => ipcRenderer.invoke('runtime-import'),
  runtimeReset: (kind) => ipcRenderer.invoke('runtime-reset', kind),
  claimArgv: () => ipcRenderer.invoke('claim-argv'),
  cacheStats: () => ipcRenderer.invoke('cache-stats'),
  cacheClear: () => ipcRenderer.invoke('cache-clear'),
  cacheGet: (fingerprint) => ipcRenderer.invoke('cache-get', fingerprint),
  cachePut: (fingerprint, result) => ipcRenderer.invoke('cache-put', { fingerprint, result }),
  pasteImage: () => ipcRenderer.invoke('paste-image'),
  expandPaths: (paths) => ipcRenderer.invoke('expand-paths', paths),
  sessionLoad: () => ipcRenderer.invoke('session-load'),
  sessionSave: (snapshot) => ipcRenderer.invoke('session-save', snapshot),
  sessionClear: () => ipcRenderer.invoke('session-clear'),
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateDownload: () => ipcRenderer.invoke('update-download'),
  updateApply: (file) => ipcRenderer.invoke('update-apply', file),
  capture: () => ipcRenderer.invoke('capture'),
  menuAction: (action) => ipcRenderer.invoke('menu-action', action),
  setChromeTheme: (dark) => ipcRenderer.invoke('chrome-theme', dark),
  onCapture: (cb) => {
    const h = (_e: unknown, c: { path: string; width: number; height: number }) => cb(c);
    ipcRenderer.on('capture-done', h);
    return () => ipcRenderer.off('capture-done', h);
  },
  onNotice: (cb) => {
    const h = (_e: unknown, n: NoticePayload) => cb(n);
    ipcRenderer.on('notice', h);
    return () => ipcRenderer.off('notice', h);
  },
  onProgress: (cb) => {
    const h = (_e: unknown, p: unknown) => cb(p);
    ipcRenderer.on('progress', h);
    return () => ipcRenderer.off('progress', h);
  },
  onServerState: (cb) => {
    const h = (_e: unknown, s: unknown) => cb(s);
    ipcRenderer.on('server-state', h);
    return () => ipcRenderer.off('server-state', h);
  },
  onMenuOpen: (cb) => {
    const h = () => cb();
    ipcRenderer.on('menu-open', h);
    return () => ipcRenderer.off('menu-open', h);
  },
  onOpenPaths: (cb) => {
    const h = (_e: unknown, paths: string[]) => cb(paths);
    ipcRenderer.on('open-paths', h);
    return () => ipcRenderer.off('open-paths', h);
  },
  onRuntimeProgress: (cb) => {
    const h = (_e: unknown, p: DownloadProgress) => cb(p);
    ipcRenderer.on('runtime-progress', h);
    return () => ipcRenderer.off('runtime-progress', h);
  },
  onRuntimeState: (cb) => {
    const h = (_e: unknown, s: RuntimeStatus) => cb(s);
    ipcRenderer.on('runtime-state', h);
    return () => ipcRenderer.off('runtime-state', h);
  },
  onPerf: (cb) => {
    const h = (_e: unknown, s: PerfSample) => cb(s);
    ipcRenderer.on('perf', h);
    return () => ipcRenderer.off('perf', h);
  },
  onUpdateProgress: (cb) => {
    const h = (_e: unknown, p: UpdateProgress) => cb(p);
    ipcRenderer.on('update-progress', h);
    return () => ipcRenderer.off('update-progress', h);
  },
};

contextBridge.exposeInMainWorld('moocr', api);
