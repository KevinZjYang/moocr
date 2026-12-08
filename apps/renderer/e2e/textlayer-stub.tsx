/**
 * 端到端测试入口（仅用于自动化验证，不参与产品打包）。
 *
 * 用桩替换 preload 的 `window.api`，让渲染进程在普通浏览器里也能跑起来：
 * 唯一的真实依赖是 fixture PDF —— 它由 vite 以资源 URL 提供，测试里 fetch 成字节，
 * 这样 pdf.ts 的抽取、canvas 裁剪、编排与界面全部走真实代码。
 */
import pdfUrl from '../../../fixtures/synth/textlayer-2p.pdf?url';

type AnyFn = (...args: unknown[]) => unknown;

interface Call {
  task?: string;
  label?: string;
}

const calls: Call[] = [];

const pageResult = (file: string, markdown: string, extra: Record<string, unknown> = {}) => ({
  file,
  task: 'document',
  markdown,
  summary: {
    chars: markdown.length,
    lines: markdown.split('\n').length,
    nonEmpty: 1,
    headings: 0,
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

const api: Record<string, AnyFn> = {
  capabilities: () =>
    Promise.resolve({
      platform: 'win32',
      hasRuntime: true,
      runtime: readyStatus,
      presets: [{ id: 'standard', imageMaxTokens: 2560 }],
      tasks: ['document', 'text', 'table', 'formula', 'kie'],
    }),
  claimArgv: () => Promise.resolve([]),
  openFiles: () => Promise.resolve(['C:\\fake\\textlayer-2p.pdf']),
  pathForFile: () => null,
  readImage: () => Promise.resolve({ ok: false, error: '不需要' }),
  readPdf: async () => {
    const res = await fetch(pdfUrl);
    const buf = new Uint8Array(await res.arrayBuffer());
    return { ok: true, data: buf, name: 'textlayer-2p.pdf', bytes: buf.byteLength };
  },
  runtimeStatus: () => Promise.resolve({ state: 'ready', ready: true, components: [], missing: [], modelsDir: 'models' }),
  runtimeStart: () => Promise.resolve({ ok: true, status: { state: 'ready', ready: true } }),
  runtimePause: () => Promise.resolve({ ok: true, status: { state: 'ready', ready: true } }),
  runtimeImport: () => Promise.resolve({ ok: true, canceled: true, status: { state: 'ready', ready: true } }),
  runtimeReset: () => Promise.resolve({ ok: true, status: { state: 'ready', ready: true } }),
  openModelsDir: () => Promise.resolve({ ok: true, path: 'models' }),
  serverStatus: () => Promise.resolve({ state: 'stopped' }),
  capture: () => Promise.resolve({ ok: false }),
  menuAction: () => Promise.resolve({ ok: true }),
  export: () => Promise.resolve({ ok: true }),
  onCapture: noop,
  onNotice: noop,
  onProgress: noop,
  onServerState: noop,
  onMenuOpen: noop,
  onRuntimeState: noop,
  onRuntimeProgress: noop,
  onOpenPaths: noop,
  identify: async (req: unknown) => {
    const r = req as { task: string; targets: { label: string; imageUri?: string }[] };
    for (const t of r.targets) calls.push({ task: r.task, label: t.label });
    // 局部 OCR 的桩：表格返回 HTML，公式返回 LaTeX；正文任务返回一段「不该被用到」的文本
    const results = r.targets.map((t) =>
      r.task === 'table'
        ? pageResult(t.label, '<table><tr><td>项目</td><td>数量</td><td>金额</td></tr><tr><td>笔记本电脑</td><td>2</td><td>11998.00</td></tr></table>')
        : r.task === 'formula'
          ? pageResult(t.label, '\\sum x_i = \\sqrt{n\\pi}')
          : pageResult(t.label, 'OCR 正文（不应该出现）')
    );
    return { ok: true, results };
  },
};

// 未列出的方法一律返回 resolved Promise，避免漏掉某个挂载时的调用
const stub = new Proxy(api, {
  get(target, prop: string) {
    if (prop in target) return target[prop];
    return () => Promise.resolve({ ok: true });
  },
});

// 渲染进程读的是 window.moocr（preload 注入的名字）
(globalThis as unknown as { window: { moocr: unknown; __e2eCalls: Call[] } }).window.moocr = stub;
(globalThis as unknown as { window: { __e2eCalls: Call[] } }).window.__e2eCalls = calls;

await import('../src/main');
