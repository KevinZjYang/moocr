/**
 * 端到端走查入口（仅用于自动化验证，不参与产品打包）。
 *
 * 用桩替换 preload 的 `window.moocr`，让渲染进程跑在普通浏览器里：
 * 真实依赖只有 fixtures 里的 PDF 与图片 —— 由 vite 以资源 URL 提供，
 * 于是 pdf.ts 的拆页、文本层抽取、裁剪与整套界面逻辑全部走真实代码。
 */
import pdf2Url from '../../../fixtures/synth/textlayer-2p.pdf?url';
import pdf3Url from '../../../fixtures/synth/layout-3p.pdf?url';
import imgUrl from '../../../fixtures/synth/table-simple.png?url';

type AnyFn = (...args: unknown[]) => unknown;

const FIRST_PDF = 'C:\\fake\\textlayer-2p.pdf';
const IMAGE = 'C:\\fake\\table-simple.png';
const SECOND_PDF = 'C:\\fake\\layout-3p.pdf';

interface Call {
  task: string;
  labels: string[];
}

const state = {
  canceled: false,
  calls: [] as Call[],
  exports: [] as { format: string; labels: string[]; defaultName: string; pageMode: string }[],
  revealed: [] as string[],
  /** 每次 identify 的延迟，用来在走查里制造「识别中」与取消窗口 */
  delayMs: 220,
};

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let argvClaimed = false;

const body = (label: string): string => {
  const lines: string[] = [`# ${label}`, ''];
  for (let i = 1; i <= 24; i++) lines.push(`第 ${i} 段：这是用来把结果栏撑长的正文，${label}。`, '');
  return lines.join('\n');
};

const pageResult = (file: string, markdown: string, extra: Record<string, unknown> = {}) => ({
  file,
  task: 'document',
  markdown,
  summary: {
    chars: markdown.length,
    lines: markdown.split('\n').length,
    nonEmpty: 1,
    headings: 1,
    latexBlocks: 0,
    inlineLatex: 0,
    tables: markdown.includes('<table') ? 1 : 0,
  },
  timings: {
    wallMs: 42,
    promptTokens: 300,
    cachedTokens: null,
    predictedTokens: 40,
    prefillTps: 1200,
    decodeTps: 160,
  },
  attempts: [],
  finishReason: 'stop',
  degenerated: false,
  warnings: [],
  raw: markdown,
  ...extra,
});

const noop = () => () => {};
const readyStatus = { state: 'ready', ready: true, components: [], missing: [], modelsDir: 'models' };

const fetchBytes = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());

const api: Record<string, AnyFn> = {
  capabilities: () =>
    Promise.resolve({
      platform: 'win32',
      hasRuntime: true,
      runtime: readyStatus,
      presets: [
        { id: 'fast', imageMaxTokens: 1024 },
        { id: 'standard', imageMaxTokens: 2560 },
      ],
      tasks: ['document', 'text', 'table', 'formula', 'kie'],
      kieSchema: { 收据: { 金额: 'number' } },
    }),
  // 首屏自动进两份文件（一个两页 PDF + 一张图片）；「打开文件」会再加一个三页 PDF。
  // claim 语义与主进程一致：取一次就清空。
  claimArgv: () => {
    const once = argvClaimed ? [] : [FIRST_PDF, IMAGE];
    argvClaimed = true;
    return Promise.resolve(once);
  },
  openFiles: () => Promise.resolve([SECOND_PDF]),
  pathForFile: () => null,
  readImage: (p: unknown) => Promise.resolve({ ok: true, dataUrl: p === IMAGE ? imgUrl : imgUrl }),
  readPdf: async (p: unknown) => {
    const url = p === SECOND_PDF ? pdf3Url : pdf2Url;
    const buf = await fetchBytes(url);
    return { ok: true, data: buf, name: String(p), bytes: buf.byteLength };
  },
  identify: async (req: unknown) => {
    const r = req as { task: string; targets: { label: string; imageUri?: string }[] };
    state.calls.push({ task: r.task, labels: r.targets.map((t) => t.label) });
    await delay(state.delayMs);
    if (state.canceled) {
      state.canceled = false;
      // 取消：只交回第一页，模拟「已开工的页跑完，剩下的没派出去」
      const first = r.targets.slice(0, 1).map((t) => pageResult(t.label, body(t.label)));
      return { ok: true, results: first, canceled: true };
    }
    const results = r.targets.map((t) =>
      r.task === 'table'
        ? pageResult(t.label, '<table><tr><td>项目</td><td>数量</td></tr><tr><td>笔记本电脑</td><td>2</td></tr></table>')
        : r.task === 'formula'
          ? pageResult(t.label, '\\sum x_i = \\sqrt{n\\pi}')
          : pageResult(t.label, body(t.label))
    );
    return { ok: true, results };
  },
  identifyCancel: () => {
    state.canceled = true;
    return Promise.resolve({ ok: true });
  },
  export: async (req: unknown) => {
    const r = req as { format: string; pages: { label: string }[]; defaultName?: string; pageMode?: string };
    state.exports.push({
      format: r.format,
      labels: r.pages.map((p) => p.label),
      defaultName: r.defaultName ?? '',
      pageMode: r.pageMode ?? '',
    });
    return { ok: true, path: `C:\\out\\${r.defaultName}.${r.format}` };
  },
  reveal: (p: unknown) => {
    state.revealed.push(String(p));
    return Promise.resolve();
  },
  runtimeStatus: () => Promise.resolve(readyStatus),
  runtimeStart: () => Promise.resolve({ ok: true, status: readyStatus }),
  runtimePause: () => Promise.resolve({ ok: true, status: readyStatus }),
  runtimeImport: () => Promise.resolve({ ok: true, canceled: true, status: readyStatus }),
  runtimeReset: () => Promise.resolve({ ok: true, status: readyStatus }),
  openModelsDir: () => Promise.resolve({ ok: true, path: 'models' }),
  serverStatus: () => Promise.resolve({ state: 'idle' }),
  capture: () => Promise.resolve({ ok: false }),
  menuAction: () => Promise.resolve({ ok: true }),
  setChromeTheme: () => Promise.resolve(),
  cacheStats: () => Promise.resolve({ entries: 0, bytes: 0, hits: 0, misses: 0 }),
  cacheClear: () => Promise.resolve({ cleared: 0 }),
  onCapture: noop,
  onNotice: noop,
  onProgress: noop,
  onServerState: noop,
  onMenuOpen: noop,
  onRuntimeState: noop,
  onRuntimeProgress: noop,
  onOpenPaths: noop,
};

// 未列出的方法一律返回 resolved Promise，避免漏掉某个挂载时的调用
const stub = new Proxy(api, {
  get(target, prop: string) {
    if (prop in target) return target[prop];
    return () => Promise.resolve({ ok: true });
  },
});

declare global {
  interface Window {
    __e2e: typeof state;
  }
}

// window.moocr 的类型由 src/vite-env.d.ts 声明成真的 Api；
// stub 是「未列出的方法一律 resolved」的 Proxy，形状与 Api 对不上但行为兼容
window.moocr = stub as unknown as typeof window.moocr;
window.__e2e = state;

await import('../src/main');
