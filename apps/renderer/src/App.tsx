import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// React 19 把 JSX 命名空间挪进了 react 模块，全局 JSX 不再存在（G25）
import type { JSX } from 'react';
import type { PerfSample } from '../../desktop/src/perf.ts';
import { FileTree } from './FileTree';
import { MenuBar, type ThemeMode } from './MenuBar';
import { PreviewStack, ResultStack } from './PageStack';
import { openPdf, type OpenedPdf, type PdfCrop, type PdfDocumentInfo, type PdfPageImage } from './pdf';
import type { PageText } from '../../../packages/textlayer/src/index.ts';
import type { RuntimeProgressView, RuntimeStatusView } from './RuntimePanel';
import { RuntimePanel } from './RuntimePanel';
import { runTextLayerPage, textLayerFingerprint, type CropResponse } from './textlayer-run';
import { applyTheme, readTheme, saveTheme } from './theme';
import { useScrollSync } from './useScrollSync';
import {
  baseName,
  bitmapRetry,
  exportName,
  exportPages,
  exportRangeNote,
  flattenAll,
  flattenVisible,
  forgetResident,
  isPdf,
  jumpTarget,
  labelIndex,
  liveResident,
  matchPages,
  moveActive,
  pageFeature,
  pageHanChars,
  pageKey,
  restoredStatus,
  pageLabel,
  pickEviction,
  planScope,
  revisePage,
  revertPage,
  selectGroup,
  selectRange,
  toggleSelection,
  touchResident,
  usesTextLayer,
  visibleHits,
  type FileGroup,
  type PageItem,
  type PageResult,
  type Scope,
} from './session';
import { autoPreset, autoPresetForBatch, PRESET_ORDER } from '../../../packages/core/src/preset.ts';
import { cropDataUrl, imageSize } from './crop';
import './runtime-panel.css';

type ServerState = { state: string; preset?: string; message?: string; imageMaxTokens?: number };
/** 提示分级：主进程统一发 { kind, text }，渲染层按 kind 走不同底色（capability-gaps G3） */
type NoticeKind = 'info' | 'warn' | 'error';
type Notice = { kind?: NoticeKind; text: string; path?: string; action?: 'open-project' | 'open-releases' };

const TASK_LABELS: Record<string, string> = {
  document: '整页文档',
  text: '纯文本',
  table: '表格',
  formula: '公式',
  kie: '关键信息',
};

const PRESET_HINTS: Record<string, string> = {
  auto: '按页自动',
  fast: '轻页 1024',
  standard: '默认 2560',
  accurate: '手写/小字 6144',
  extreme: '密排 12288',
};

const api = (window as unknown as { moocr: Record<string, any> }).moocr;

/** 字节 → 人能读的 MB 数（G29 的缓存占用显示） */
function mb(bytes: number | undefined): string {
  const m = (bytes ?? 0) / 1024 / 1024;
  if (m <= 0) return '0 MB';
  return m >= 10 ? `${Math.round(m)} MB` : `${m.toFixed(1)} MB`;
}

/** 字节 → GB（内存占用；MB 在这个量级上没有可读性） */
function gb(bytes: number | undefined): string {
  return `${((bytes ?? 0) / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** 占用接近顶格才提醒：OCR 期间 CPU/GPU 打满本来就是正常的，不该天天见黄 */
function perfTone(pct: number | null): string {
  return pct !== null && pct >= 90 ? 'hot' : '';
}

/**
 * 会话快照的形状（G20）。
 *
 * 与主进程 `session-store.ts` 的 `SessionSnapshot` 同构，但这里不 import 它：
 * 那个模块带 `node:fs`，被渲染层 import 会把 node 内置塞进前端包。
 * 结构漂移由主进程侧的 `isSnapshot` 兜住（版本号对不上就当没有会话）。
 */
interface SessionSnapshotLike {
  version: number;
  savedAt: string;
  selected: string[];
  activeKey: string | null;
  resultsDropped?: boolean;
  groups: {
    id: string;
    path: string;
    name: string;
    kind: 'image' | 'pdf';
    collapsed: boolean;
    totalPages?: number;
    truncated?: boolean;
    pages: {
      pageNo?: number;
      name: string;
      status: string;
      error?: string;
      /** 旧快照里是 `forceOcr`；新快照记 `pageMode`，导入时统一折算 */
      forceOcr?: boolean;
      pageMode?: 'text' | 'ocr';
      result?: unknown;
      resultTask?: string;
      resultPreset?: string;
    }[];
  }[];
}

/** 位图取不到时的终态说明：说清怎么补救，别只说「失败」 */
const BITMAP_FAILED = '这一页的位图渲不出来（PDF 可能已被移动或损坏）：重新打开这个文件后再试';

/** 键盘导航只认这些键；输入框聚焦时一律让路 */
const NAV_KEYS: Record<string, 'prev' | 'next' | 'first' | 'last'> = {
  ArrowUp: 'prev',
  k: 'prev',
  ArrowDown: 'next',
  j: 'next',
  PageUp: 'prev',
  PageDown: 'next',
  Home: 'first',
  End: 'last',
};

export default function App(): JSX.Element {
  const [groups, setGroups] = useState<FileGroup[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [task, setTask] = useState('document');
  const [preset, setPreset] = useState('standard');
  const [parallel, setParallel] = useState(1);
  const [busy, setBusy] = useState(false);
  const [batch, setBatch] = useState<{ keys: string[]; done: Set<string> } | null>(null);
  const [server, setServer] = useState<ServerState>({ state: 'idle' });
  const [caps, setCaps] = useState<{
    presets: { id: string; imageMaxTokens: number }[];
    tasks: string[];
    kieSchema: Record<string, unknown>;
    hasRuntime: boolean;
    runtime?: RuntimeStatusView;
  } | null>(null);
  const [runtime, setRuntime] = useState<RuntimeStatusView | null>(null);
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  const [runtimeStarting, setRuntimeStarting] = useState(false);
  const [rtProgress, setRtProgress] = useState<RuntimeProgressView | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [schemaText, setSchemaText] = useState('');
  const [showSchema, setShowSchema] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportScope, setExportScope] = useState<Scope>('all');
  /** 导出时是否保留原分页；默认不勾 = 跨页续接 */
  const [keepPages, setKeepPages] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>(readTheme);
  /** 结果区关键词（G21） */
  const [search, setSearch] = useState('');
  /** 「跳到第 N 页」输入（G21） */
  const [jumpNo, setJumpNo] = useState('');
  /** 加密 PDF 的密码询问（G19）：非空时界面弹输入条 */
  const [passwordAsk, setPasswordAsk] = useState<{ name: string; wrong: boolean } | null>(null);
  const [passwordText, setPasswordText] = useState('');
  /** 二次短采样开关（G12）：默认关闭，开了每页成本多一次前向 */
  const [secondSample, setSecondSample] = useState(false);
  /** 缓存占用（G29）：界面要能看见「用了多少 / 上限多少」 */
  const [cacheInfo, setCacheInfo] = useState<{
    entries: number;
    bytes: number;
    hits: number;
    misses: number;
    limitBytes: number;
    capturesBytes: number;
    pastesBytes: number;
  } | null>(null);
  /** 框选识别模式（G14）：值为要识别的类型，null = 关 */
  const [regionTask, setRegionTask] = useState<'table' | 'formula' | null>(null);
  /** 整机占用（状态栏）：主进程约 2 秒推一次；读不到 GPU 时 gpu 为 null */
  const [perf, setPerf] = useState<PerfSample | null>(null);
  /**
   * 文本层快速模式（默认关）。关 = 每页整页 OCR；开 = 过门的页本地组装正文、
   * 只把表格公式送模型。默认关的理由见 docs/compose/spec/textlayer-first.md S2.11：
   * 文本层「字全错但看着正常」检测不出来，只能让用户显式选择。
   */
  const [textLayerMode, setTextLayerMode] = useState(false);
  /** 会话里有结果因为体积超限被丢掉（G20）：提示用户需要重跑 */
  const [sessionNote, setSessionNote] = useState<string | null>(null);

  const groupsRef = useRef<FileGroup[]>([]);
  /** 已打开的 PDF 文档：位图按需渲染要靠它（G24） */
  const pdfDocs = useRef<Map<string, OpenedPdf>>(new Map());
  /** 当前驻留在内存里的位图 key（越靠前越旧） */
  const resident = useRef<string[]>([]);
  /** 每页位图渲染失败过几次：不记次数的话失败一次就会自激成死循环 */
  const bitmapTries = useRef<Map<string, number>>(new Map());
  /** 本次打开 PDF 是否被用户取消 */
  const cancelLoad = useRef(false);
  /** 密码询问的 resolver：renderPdf 在等这个 Promise（G19） */
  const passwordResolver = useRef<((v: string | null) => void) | null>(null);
  /**
   * 已在列表里的文件 id（同步维护）。
   * 不能只靠 groupsRef：它要等 React 提交才更新，连着两步打开同一个文件
   * （双击 Ctrl+O、或一边解析一边再拖进来）就会重复入列，React 立刻报 key 重复。
   */
  const knownIds = useRef<Set<string>>(new Set());
  /** 新入列的文件想让它成为当前页；等 DOM 提交后再定位 */
  const pendingFocus = useRef<string | null>(null);
  /** 新 PDF 的第一页还没渲出来：等第一页渲完再定位 */
  const pendingFirstPage = useRef(false);
  /** Shift 连选的锚点 */
  const anchor = useRef<string | null>(null);
  /** 本批识别是否已被用户取消 */
  const cancelRef = useRef(false);
  const labelMap = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    groupsRef.current = groups;
    labelMap.current = labelIndex(groups);
    knownIds.current = new Set(groups.map((g) => g.id));
  }, [groups]);

  useEffect(() => {
    applyTheme(theme);
    saveTheme(theme);
  }, [theme]);

  // 跟随系统时，系统换主题要重算一次（窗口按钮颜色得手动同步）
  useEffect(() => {
    if (theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const on = () => applyTheme('system');
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [theme]);

  // ── 状态补丁 ────────────────────────────────────────────────
  const patchGroup = useCallback((id: string, patch: Partial<FileGroup>) => {
    setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, ...patch } : g)));
  }, []);

  const patchPage = useCallback((key: string, patch: Partial<PageItem>) => {
    setGroups((prev) =>
      prev.map((g) =>
        g.pages.some((p) => p.key === key)
          ? { ...g, pages: g.pages.map((p) => (p.key === key ? { ...p, ...patch } : p)) }
          : g
      )
    );
  }, []);

  const markBatchDone = useCallback((keys: string[]) => {
    setBatch((b) => {
      if (!b) return b;
      const next = new Set(b.done);
      for (const k of keys) if (b.keys.includes(k)) next.add(k);
      return { ...b, done: next };
    });
  }, []);

  /**
   * 放掉一个文件占着的 PDF 文档与位图记账。
   *
   * PDFDocumentProxy 抓着整份原始字节，不 close 就是每开过一份 PDF 常驻一份；
   * 驻留表里留下幽灵 key 还会让淘汰算错，真正该释放的页永远淘汰不掉。
   */
  const releaseGroup = useCallback((id: string) => {
    const doc = pdfDocs.current.get(id);
    if (doc) {
      pdfDocs.current.delete(id);
      void doc.close().catch(() => {});
    }
    const bdoc = bitmapDocs.current.get(id);
    if (bdoc) {
      bitmapDocs.current.delete(id);
      void bdoc.close().catch(() => {});
    }
    const tdoc = textDocs.current.get(id);
    if (tdoc) {
      textDocs.current.delete(id);
      void tdoc.close().catch(() => {});
    }
    bitmapDocsPending.current.delete(id);
    // 补抽还没落地就删组：pending 里那份打开完成后会写进 textDocs，没人再 close
    textDocsPending.current.delete(id);
    resident.current = forgetResident(resident.current, id);
    for (const key of [...bitmapTries.current.keys()]) {
      if (key.startsWith(`${id}#`)) bitmapTries.current.delete(key);
    }
  }, []);

  /**
   * 取消正在进行的 PDF 解析/渲染。
   *
   * openPdf 逐页渲染，每页开始前问一次 shouldCancel：置位后当前页渲完就停，
   * 已渲好的页留在列表里可用（这不是失败，组不标 error）。
   */
  const cancelPdfLoad = useCallback(() => {
    cancelLoad.current = true;
    setNotice({ kind: 'info', text: '正在取消：当前这一页渲完就停，已渲染的页保留' });
  }, []);

  // ── 打开文件 ────────────────────────────────────────────────

  /** 内存里最多留多少页位图（G24）：再多的页滚到跟前再渲 */
  const MAX_RESIDENT = 40;
  /** 打开时先渲好前几页的位图，首屏立刻能看 */
  const BUDGET_BITMAP_PAGES = 6;

  /** 问一次密码（G19）：Promise 由界面上的输入条 resolve */
  const askPassword = useCallback(
    (name: string, wrong: boolean) =>
      new Promise<string | null>((resolve) => {
        passwordResolver.current = resolve;
        setPasswordText('');
        setPasswordAsk({ name, wrong });
      }),
    []
  );

  const answerPassword = useCallback((value: string | null) => {
    const resolve = passwordResolver.current;
    passwordResolver.current = null;
    setPasswordAsk(null);
    setPasswordText('');
    resolve?.(value);
  }, []);

  /** 一页 PDF 渲好了：入列，位图在预算内就留着，否则标记为按需渲染 */
  const pushPage = useCallback((groupId: string, pg: PdfPageImage) => {
    const item: PageItem = {
      key: pageKey(groupId, pg.pageNo),
      label: pageLabel(groupId, pg.pageNo),
      name: `p${pg.pageNo}`,
      path: groupId,
      pageNo: pg.pageNo,
      ...(pg.dataUrl ? { dataUrl: pg.dataUrl } : {}),
      width: pg.width,
      height: pg.height,
      structure: pg.structure,
      textLayer: pg.textLayer,
      crops: pg.crops,
      status: 'idle',
      ...(pg.dataUrl ? {} : { needsBitmap: true }),
    };
    if (pg.dataUrl) {
      resident.current = touchResident(resident.current, item.key);
    }
    setGroups((prev) =>
      prev.map((x) => (x.id === groupId ? { ...x, pages: [...x.pages, item], loading: { done: x.pages.length + 1, total: x.loading?.total ?? null } } : x))
    );
    return item;
  }, []);

  const addPaths = useCallback(
    async (paths: string[]) => {
      if (!paths.length) return;

      // 文件夹展开（G18）：拖一个装了 50 张扫描件的文件夹进来，原来只得到一条「不是图片文件」
      const expanded = await api.expandPaths(paths);
      const files: string[] = expanded?.files?.length ? expanded.files : paths;
      if (expanded?.ignoredCount) {
        const names = (expanded.ignored ?? []).slice(0, 4).join('、');
        setNotice({
          kind: 'info',
          text: `已忽略 ${expanded.ignoredCount} 个不支持的文件${names ? `（${names}${expanded.ignoredCount > 4 ? ' 等' : ''}）` : ''}${
            expanded.truncated ? '；单次最多展开 2000 个文件' : ''
          }`,
        });
      }
      if (!files.length) return;

      const dup = files.filter((p) => knownIds.current.has(p));
      const fresh = files.filter((p) => !knownIds.current.has(p));
      if (dup.length > 0) setNotice({ kind: 'info', text: `${dup.slice(0, 3).map(baseName).join('、')} 已在列表中` });
      if (fresh.length === 0) return;
      for (const p of fresh) knownIds.current.add(p);

      const images = fresh.filter((p) => !isPdf(p));
      const pdfs = fresh.filter(isPdf);

      const imageGroups: FileGroup[] = images.map((p) => ({
        id: p,
        path: p,
        name: baseName(p),
        kind: 'image',
        collapsed: false,
        loading: null,
        pages: [{ key: pageKey(p), label: pageLabel(p), name: baseName(p), path: p, status: 'idle' }],
      }));
      const pdfGroups: FileGroup[] = pdfs.map((p) => ({
        id: p,
        path: p,
        name: baseName(p),
        kind: 'pdf',
        collapsed: false,
        loading: { done: 0, total: null },
        pages: [],
      }));

      // 追加到末尾（保留先后关系），随后把视野挪到新文件
      setGroups((prev) => [...prev, ...imageGroups, ...pdfGroups]);
      pendingFocus.current = imageGroups[0]?.pages[0].key ?? null;
      pendingFirstPage.current = imageGroups.length === 0 && pdfGroups.length > 0;

      for (const g of imageGroups) {
        const r = await api.readImage(g.path);
        if (r.ok) {
          const size = await imageSize(r.dataUrl);
          patchPage(g.pages[0].key, { dataUrl: r.dataUrl, width: size.width, height: size.height });
        } else {
          patchPage(g.pages[0].key, { status: 'error', error: r.error });
        }
      }

      // 取消是「这一批都别再打开了」：点一次取消不该还要等完后面每个文件
      cancelLoad.current = false;
      /** 取消时还没渲出任何一页的 PDF：整组收回，留着只是一个永远 0 页的空壳 */
      const skipped: string[] = [];

      for (const g of pdfGroups) {
        if (cancelLoad.current) {
          skipped.push(g.id);
          continue;
        }
        setLoading(`解析 PDF：${g.name}`);
        /** 文档总页数/是否截断：openPdf 拿到 document 后立刻回调（G2） */
        const info: { value: PdfDocumentInfo | null } = { value: null };
        /** 只让第一个 PDF 的第一页抢焦点：后面的 PDF 不该把视野拽走 */
        let firstTaken = false;
        try {
          const r = await api.readPdf(g.path);
          if (!r.ok) {
            patchGroup(g.id, { error: r.error, loading: null });
            setNotice({ kind: 'error', text: `${g.name}：${r.error}` });
            continue;
          }
          // 位图按需渲染（G24）：打开阶段只给前几页留位图，其余只抽文本层与结构。
          // 文本层照旧每页都抽：导出要用的标题层级/图片配对来自它（structure），
          // 与「正文字信不信任文本层」是两件事 —— 后者由 textLayerMode 决定。
          const doc = await openPdf(r.data, {
            maxEdge: 1600,
            keepBitmap: (n) => n <= BUDGET_BITMAP_PAGES,
            shouldCancel: () => cancelLoad.current,
            getPassword: (_attempt, wrong) => askPassword(g.name, wrong),
            onDocumentInfo: (i) => {
              info.value = i;
            },
          });
          pdfDocs.current.set(g.id, doc);
          patchGroup(g.id, { loading: { done: 0, total: doc.renderedPages } });

          /** 已经入列的页数：取消时据此判断要不要把这个文件收回 */
          let rendered = 0;
          for (let n = 1; n <= doc.renderedPages; n++) {
            if (cancelLoad.current) break;
            setLoading(`渲染 ${g.name} 第 ${n}/${doc.renderedPages} 页`);
            const pg = await doc.renderPage(n);
            if (!pg) break;
            const item = pushPage(g.id, pg);
            rendered++;
            if (pendingFirstPage.current && !firstTaken) {
              firstTaken = true;
              pendingFirstPage.current = false;
              pendingFocus.current = item.key;
            }
          }

          const canceled = cancelLoad.current;
          const done = info.value?.renderedPages ?? doc.renderedPages;
          patchGroup(g.id, {
            loading: null,
            totalPages: info.value?.totalPages ?? doc.totalPages,
            truncated: info.value?.truncated ?? doc.truncated,
          });
          if (canceled && rendered === 0) {
            skipped.push(g.id);
          } else if (canceled) {
            // 取消不是失败：已渲好的页照常可用，进度条撤掉，组不标 error（G24）
            setNotice({
              kind: 'info',
              text: `已取消渲染 ${g.name}：只载入了前 ${done} 页中的已渲部分，已渲染的页保留可用`,
            });
          } else if (info.value?.truncated) {
            // 截断必须说出来：用户以为导全了，拿去交稿才发现少了三分之一（G2）
            setNotice({
              kind: 'warn',
              text: `${g.name} 共 ${info.value.totalPages} 页，单次最多载入 ${info.value.renderedPages} 页，已只载入前 ${info.value.renderedPages} 页；导出的结果同样不含后面的页。`,
            });
          }
        } catch (e) {
          const msg = (e as Error).message ?? '';
          patchGroup(g.id, { error: msg, loading: null });
          // 加密文档取消输入密码不是「渲染失败」（G19）
          if (/password|密码/i.test(msg)) {
            setNotice({ kind: 'info', text: `${g.name}：未输入密码，已跳过这个文件` });
          } else {
            setNotice({ kind: 'error', text: `PDF 渲染失败：${msg}` });
          }
        } finally {
          setLoading(null);
        }
      }

      if (skipped.length > 0) {
        for (const id of skipped) releaseGroup(id);
        setGroups((prev) => prev.filter((x) => !skipped.includes(x.id)));
        setNotice({
          kind: 'info',
          text: skipped.length === 1 ? '已取消打开这个 PDF' : `已取消打开 ${skipped.length} 个 PDF`,
        });
      }
      // 取消只对「这一轮打开」有效。不复位的话，之后所有按需渲染（滚到某页、
      // 识别前补位图）都会被 renderPage 当成「正在取消」而返回空，整本被标成失败。
      cancelLoad.current = false;
    },
    [askPassword, patchGroup, patchPage, pushPage, releaseGroup, textLayerMode]
  );

  /**
   * 位图按需渲染（G24）。
   *
   * 中栏滚到哪一页，就把那一页的位图从已打开的 PDF 里渲出来；超过驻留上限时
   * 淘汰离当前页最远的那些。这样 200 页 PDF 常驻内存不随页数线性增长。
   *
   * 返回这一页可用的位图，拿不到就是 null。识别前也要走这里 —— 会话恢复后的
   * PDF 页只有 needsBitmap 标记（位图不落盘），不补渲就发出去，主进程会当作
   * 没有图片而把这一页过滤掉，用户看到的是「没有返回结果」。
   */
  /**
   * 按需渲染专用的文档句柄。
   *
   * 不能复用打开阶段那个：pdf.js 在同一页上「先抽文本层（getOperatorList）再
   * render」，render 的 promise 会一直不 resolve（浏览器构建里 intent state 互相
   * 等待，pdf.ts 里 renderOne 上方那条注释说的就是这个）。而按需渲染要渲的，恰恰
   * 都是打开阶段已经抽过文本层的页 —— 复用必然挂死，表现是「既不报错也不出图」。
   *
   * 所以这里另开一份只渲图的文档（不抽文本层、不留结构），页代理是全新的。
   */
  const bitmapDocs = useRef<Map<string, OpenedPdf>>(new Map());
  const bitmapDocsPending = useRef<Map<string, Promise<OpenedPdf | null>>>(new Map());
  /**
   * 只为「按需抽文本层」而开的文档句柄。
   *
   * 会话恢复出来的页没有 textLayer / crops（快照不存这么大一坨），这些页要切「文」
   * 或按「文本层」模式重跑时，才需要现抽一份 —— 为此开一份带 textLayer 的文档，
   * 按页抽、抽完写回页面。
   */
  const textDocs = useRef<Map<string, OpenedPdf>>(new Map());

  const ensureBitmapDoc = useCallback(
    async (group: FileGroup): Promise<OpenedPdf | null> => {
      const existing = bitmapDocs.current.get(group.id);
      if (existing) return existing;
      const inflight = bitmapDocsPending.current.get(group.id);
      if (inflight) return inflight;
      const p = (async () => {
        const r = await api.readPdf(group.path);
        if (!r.ok) return null;
        const doc = await openPdf(r.data, {
          maxEdge: 1600,
          keepBitmap: () => true,
          textLayer: false,
          structure: false,
          getPassword: (_attempt, wrong) => askPassword(group.name, wrong),
        });
        bitmapDocs.current.set(group.id, doc);
        return doc;
      })()
        .catch(() => null)
        .finally(() => bitmapDocsPending.current.delete(group.id));
      bitmapDocsPending.current.set(group.id, p);
      return p;
    },
    [askPassword]
  );

  const textDocsPending = useRef<Map<string, Promise<OpenedPdf | null>>>(new Map());
  /**
   * 按需抽一页的文本层（含表格/公式裁片）。
   *
   * 只在「用户要用文本层、但打开文件时没抽」时走到。抽到就写回这一页，
   * 之后再切「文」/重跑都不用再抽。抽不到返回 null，调用方按没有文本层处理（走 OCR）。
   *
   * 这里不需要整页 JPEG：裁片是直接从 canvas 上裁的，`keepBitmap:false` 只是不把
   * 位图留在内存里。连点两页「文」也只会开一份文档（pending 表合并并发）。
   */
  const ensureTextLayerData = useCallback(
    async (group: FileGroup, pageNo: number): Promise<{ pageText: PageText; crops: PdfCrop[] } | null> => {
      let doc = textDocs.current.get(group.id);
      if (!doc) {
        let pending = textDocsPending.current.get(group.id);
        if (!pending) {
          pending = (async () => {
            const r = await api.readPdf(group.path);
            if (!r.ok) return null;
            const opened = await openPdf(r.data, {
              maxEdge: 1600,
              keepBitmap: () => false,
              textLayer: true,
              structure: false,
              getPassword: (_attempt, wrong) => askPassword(group.name, wrong),
            });
            // 打开期间这个文件被移出列表了：直接关掉，别把它挂进 ref 等一个永不发生的释放
            if (!groupsRef.current.some((g) => g.id === group.id)) {
              void opened.close().catch(() => {});
              return null;
            }
            textDocs.current.set(group.id, opened);
            return opened;
          })()
            .catch(() => null)
            .finally(() => textDocsPending.current.delete(group.id));
          textDocsPending.current.set(group.id, pending);
        }
        doc = (await pending) ?? undefined;
        if (!doc) return null;
      }
      const pg = await doc.renderPage(pageNo);
      if (!pg?.textLayer) return null;
      return { pageText: pg.textLayer, crops: pg.crops };
    },
    [askPassword]
  );

  const ensureBitmap = useCallback(
    async (key: string, force = false): Promise<string | null> => {
      const group = groupsRef.current.find((g) => g.pages.some((p) => p.key === key));
      const page = group?.pages.find((p) => p.key === key);
      if (!group || !page || !page.pageNo) return null;
      if (!force) {
        if (page.dataUrl) return page.dataUrl;
        // 已放弃的页不再自动重试：这里返回 null 而不是改状态，改动状态会再触发本函数
        if (!page.needsBitmap) return null;
      }
      const doc = await ensureBitmapDoc(group);
      if (!doc) return null;
      if (force) bitmapTries.current.delete(key);
      // 先清标记再渲：避免滚动抖动时同一页反复进这条路径
      patchPage(key, { needsBitmap: false });
      const pg = await doc.renderPage(page.pageNo);
      if (!pg?.dataUrl) {
        const { tries, retry } = bitmapRetry(bitmapTries.current.get(key) ?? 0);
        if (retry) {
          bitmapTries.current.set(key, tries);
          // 还要再试：标记放回去让滚动再触发一次，次数由 bitmapTries 兜住
          patchPage(key, { needsBitmap: true });
        } else {
          bitmapTries.current.delete(key);
          // 到上限：置终态，并且绝不把标记写回去 —— 写回去会让依赖 groups 的 effect 自激
          patchPage(
            key,
            page.result ? { needsBitmap: false } : { needsBitmap: false, status: 'error', error: BITMAP_FAILED }
          );
        }
        return null;
      }
      bitmapTries.current.delete(key);

      const live = liveResident(groupsRef.current, touchResident(resident.current, key));
      const evict = pickEviction(groupsRef.current, activeKey, new Set([key]), MAX_RESIDENT, live);
      resident.current = live.filter((k) => !evict.includes(k));
      for (const k of evict) patchPage(k, { dataUrl: undefined, needsBitmap: true });
      patchPage(key, { dataUrl: pg.dataUrl, needsBitmap: false });
      return pg.dataUrl;
    },
    [activeKey, patchPage]
  );

  /**
   * 当前页换了就把它的位图渲出来，并预取前后各一页。
   *
   * 只渲「当前 + 相邻」而不是「可见的所有页」：中栏一屏可能露三四页，
   * 挨个渲会在快速滚动时排一长串队，反而比不渲更卡。
   */
  useEffect(() => {
    if (!activeKey) return;
    const order = flattenVisible(groupsRef.current);
    const i = order.findIndex((p) => p.key === activeKey);
    if (i < 0) return;
    void ensureBitmap(activeKey);
    for (const j of [i + 1, i - 1]) {
      const p = order[j];
      if (p?.needsBitmap) void ensureBitmap(p.key);
    }
  }, [activeKey, groups, ensureBitmap]);

  // 主进程缓存了命令行文件，挂载完主动取一次（不取就丢了）
  useEffect(() => {
    void api.claimArgv().then((paths: string[]) => {
      if (paths.length > 0) void addPaths(paths);
    });
  }, [addPaths]);

  // 命令行参数 / 「用 moocr 打开」传来的路径
  useEffect(() => api.onOpenPaths((paths: string[]) => void addPaths(paths)), [addPaths]);

  // ── 剪贴板粘贴（G17）────────────────────────────────────────
  // 从别的窗口复制一张图，应用里 Ctrl+V 直接进列表，走与拖入同一条路径，
  // 所以「结果与把同一张图拖进来等价」是结构上成立的，不是巧合。
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = Array.from(e.clipboardData?.items ?? []);
      // 只有剪贴板里真的有位图才接管：纯文本粘贴要留给 KIE 文本框这类输入框
      if (!items.some((i) => i.kind === 'file')) return;
      e.preventDefault();
      void (async () => {
        const r = await api.pasteImage();
        if (!r.ok) {
          setNotice({ kind: 'warn', text: `粘贴失败：${r.error}` });
          return;
        }
        await addPaths([r.path]);
      })();
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addPaths]);

  // ── 会话（G20）──────────────────────────────────────────────
  /** 恢复完成前不许写盘，否则空列表会把上一份会话覆盖掉 */
  const sessionReady = useRef(false);

  useEffect(() => {
    void (async () => {
      const snap = (await api.sessionLoad()) as SessionSnapshotLike | null;
      if (snap && Array.isArray(snap.groups) && snap.groups.length > 0) {
        const restored: FileGroup[] = snap.groups.map((g) => ({
          id: g.id,
          path: g.path,
          name: g.name,
          kind: g.kind,
          collapsed: !!g.collapsed,
          loading: null,
          ...(g.totalPages ? { totalPages: g.totalPages } : {}),
          ...(g.truncated ? { truncated: true } : {}),
          pages: g.pages.map((p) => {
            // 上一轮的失败状态不继承：它可能是当次取消、模型还没就绪、或文件临时读不到。
            // 真有毛病，这一轮按需渲染/识别时会自己再报出来；继承过来只会让人以为永远坏了。
            const status = restoredStatus(p.status);
            return {
              key: pageKey(g.id, p.pageNo),
              label: pageLabel(g.path, p.pageNo),
              name: p.name,
              path: g.path,
              ...(p.pageNo ? { pageNo: p.pageNo } : {}),
              status,
              ...(status !== 'idle' && p.error ? { error: p.error } : {}),
              ...(p.pageMode ? { pageMode: p.pageMode } : p.forceOcr ? { pageMode: 'ocr' as const } : {}),
              ...(p.result ? { result: p.result as PageResult } : {}),
              ...(p.resultTask ? { resultTask: p.resultTask } : {}),
              ...(p.resultPreset ? { resultPreset: p.resultPreset } : {}),
              // 位图不落盘：PDF 页滚到跟前再向已打开的文档要（G24），
              // 图片下面按路径重读。所以这里既不用重新打开文件，也不用等一轮渲染。
              ...(g.kind === 'pdf' ? { needsBitmap: true } : {}),
            };
          }),
        }));

        knownIds.current = new Set(restored.map((g) => g.id));
        setGroups(restored);
        setSelected(new Set(snap.selected ?? []));
        setActiveKey(snap.activeKey ?? restored[0]?.pages[0]?.key ?? null);
        if (snap.resultsDropped) {
          setSessionNote('上次的会话太大，识别结果没有保存下来；列表还在，点「识别」重跑即可（有缓存的话是毫秒级）。');
        }

        // 图片页的位图要重读；PDF 页只需把文档重新打开，位图等滚到跟前再渲
        for (const g of restored) {
          if (g.kind !== 'pdf') {
            for (const p of g.pages) {
              const r = await api.readImage(g.path);
              if (r.ok) {
                const size = await imageSize(r.dataUrl);
                patchPage(p.key, { dataUrl: r.dataUrl, width: size.width, height: size.height });
              }
            }
            continue;
          }
          try {
            const r = await api.readPdf(g.path);
            if (!r.ok) continue;
            const doc = await openPdf(r.data, {
              maxEdge: 1600,
              keepBitmap: () => false,
              shouldCancel: () => cancelLoad.current,
              getPassword: (_attempt, wrong) => askPassword(g.name, wrong),
            });
            pdfDocs.current.set(g.id, doc);
            patchGroup(g.id, { loading: null });
          } catch {
            // 文件被移走/改名：组还在，重新识别会给出具体原因，不必在这里打断恢复
          }
        }
      }
      sessionReady.current = true;
    })();
  }, [askPassword, patchGroup, patchPage]);

  // 改动后 800ms 落盘：连续点选/翻页不会每一下都写一次盘
  useEffect(() => {
    if (!sessionReady.current) return;
    const t = setTimeout(() => {
      void api.sessionSave({
        version: 1,
        savedAt: new Date().toISOString(),
        selected: [...selected],
        activeKey,
        groups: groups.map((g) => ({
          id: g.id,
          path: g.path,
          name: g.name,
          kind: g.kind,
          collapsed: g.collapsed,
          ...(g.totalPages ? { totalPages: g.totalPages } : {}),
          ...(g.truncated ? { truncated: true } : {}),
          pages: g.pages.map((p) => ({
            ...(p.pageNo ? { pageNo: p.pageNo } : {}),
            name: p.name,
            status: p.status,
            ...(p.error ? { error: p.error } : {}),
            ...(p.pageMode ? { pageMode: p.pageMode } : {}),
            ...(p.result ? { result: p.result } : {}),
            ...(p.resultTask ? { resultTask: p.resultTask } : {}),
            ...(p.resultPreset ? { resultPreset: p.resultPreset } : {}),
          })),
        })),
      } as SessionSnapshotLike);
    }, 800);
    return () => clearTimeout(t);
  }, [groups, selected, activeKey]);

  /** 缓存占用（G29）：进界面看一次，清完再看一次 */
  const refreshCacheInfo = useCallback(async () => {
    const s = await api.cacheStats();
    if (s) setCacheInfo(s);
  }, []);

  useEffect(() => {
    void refreshCacheInfo();
  }, [refreshCacheInfo]);

  const pickFiles = useCallback(async () => {
    const paths = await api.openFiles();
    await addPaths(paths);
  }, [addPaths]);

  useEffect(() => {
    void (async () => {
      const c = await api.capabilities();
      setCaps(c);
      if (c?.kieSchema) setSchemaText(JSON.stringify(c.kieSchema, null, 2));
      if (c?.runtime) setRuntime(c.runtime);
      // 首次启动缺资产：直接进入向导，而不是让用户看一行报错自己猜
      if (c && !c.hasRuntime) setRuntimeOpen(true);
    })();
    const offA = api.onServerState((s: ServerState) => setServer(s));
    const offB = api.onProgress((p: { index: number; total: number; file: string; phase: string }) => {
      if (p.phase !== 'done') return;
      const key = labelMap.current.get(p.file);
      if (key) markBatchDone([key]);
    });
    const offC = api.onMenuOpen(() => void pickFiles());
    const offD = api.onRuntimeState((s: RuntimeStatusView) => setRuntime(s));
    const offE = api.onRuntimeProgress((p: RuntimeProgressView) => {
      setRtProgress(p);
      if (p.phase === 'done' || p.phase === 'error' || p.phase === 'paused') setRuntimeStarting(false);
    });
    // 安装包下载进度（G30）：几百 MB 的包不给进度，用户只会以为卡死了
    const offF = api.onUpdateProgress((p: { received: number; total: number }) => {
      const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
      setNotice({
        kind: 'info',
        text: `正在下载更新 ${mb(p.received)} MB${p.total ? ` / ${mb(p.total)} MB` : ''}…`,
      });
    });
    const offG = api.onPerf((s: PerfSample) => setPerf(s));
    return () => {
      offA();
      offB();
      offC();
      offD();
      offE();
      offF();
      offG();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      const paths: string[] = [];
      for (const f of Array.from(e.dataTransfer.files)) {
        const p = api.pathForFile?.(f);
        if (p) paths.push(p);
      }
      if (paths.length === 0) {
        setNotice({ kind: 'warn', text: '拖拽拿不到文件路径，请用「打开文件」按钮' });
        return;
      }
      await addPaths(paths);
    },
    [addPaths]
  );

  // ── 滚动联动 ────────────────────────────────────────────────
  const sync = useScrollSync(activeKey, setActiveKey);

  // 新入列的页落到 DOM 后再定位
  useEffect(() => {
    const key = pendingFocus.current;
    if (!key) return;
    if (!flattenAll(groups).some((p) => p.key === key)) return;
    pendingFocus.current = null;
    setActiveKey(key);
    sync.focus(key);
  }, [groups, sync]);

  // ── 选中 ────────────────────────────────────────────────────
  const order = useMemo(() => flattenVisible(groups), [groups]);

  const toggleSelect = useCallback(
    (key: string, shift: boolean) => {
      // 锚点必须在 updater 外面取：React 可能推迟执行 updater，
      // 那时 anchor 已经被下一行改成当前页了，Shift 范围会退化成只选一张。
      const from = anchor.current;
      anchor.current = key;
      setSelected((prev) => (shift && from ? selectRange(prev, order, from, key) : toggleSelection(prev, key)));
      setActiveKey(key);
    },
    [order]
  );

  const selectAll = useCallback(
    (on: boolean) => {
      setSelected(on ? new Set(order.map((p) => p.key)) : new Set());
    },
    [order]
  );

  const activate = useCallback((key: string) => {
    setActiveKey(key);
    anchor.current = key;
  }, []);

  const activateAndFocus = useCallback(
    (key: string) => {
      activate(key);
      sync.focus(key);
    },
    [activate, sync]
  );

  /** 在中栏/右栏里点某一页：只把「另一栏」对齐过去，不把被点的这一栏顶到页首 */
  const activateIn = useCallback(
    (key: string, col: 'preview' | 'result') => {
      activate(key);
      sync.focus(key, col);
    },
    [activate, sync]
  );

  // ── 键盘导航 ────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        if (order.length === 0) return;
        e.preventDefault();
        setSelected(new Set(order.map((p) => p.key)));
        return;
      }
      if (e.key === 'Escape') {
        // 正在解析 PDF 时 Esc 先当「取消打开」：渲染 200 页的文档不等人的时候最容易被想起
        if (loading) {
          e.preventDefault();
          cancelPdfLoad();
          return;
        }
        if (selected.size === 0) return;
        e.preventDefault();
        setSelected(new Set());
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const action = NAV_KEYS[e.key];
      if (!action) return;
      const next = moveActive(order, activeKey, action);
      if (!next) return;
      e.preventDefault();
      activateAndFocus(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [order, activeKey, selected, activateAndFocus, loading, cancelPdfLoad]);

  // ── 识别 ────────────────────────────────────────────────────
  const run = useCallback(
    async (only?: PageItem[], opts?: { force?: boolean }) => {
      const force = opts?.force === true;
      if (busy) return;
      if (runtime && !runtime.ready) {
        setRuntimeOpen(true);
        setNotice({ kind: 'warn', text: '先把运行时资产下载完，才能开始识别。' });
        return;
      }

      const targets = (
        only ?? planScope(groups, selected, selected.size > 0 ? 'selection' : 'all', task, preset).targets
      ).filter((p) => p.status !== 'running' && p.status !== 'loading');
      if (targets.length === 0) {
        setNotice({ kind: 'info', text: '没有需要识别的页' });
        return;
      }

      let kieSchema: string | undefined;
      if (task === 'kie' && schemaText.trim()) {
        try {
          JSON.parse(schemaText);
          kieSchema = schemaText;
        } catch {
          setNotice({ kind: 'error', text: 'KIE schema 不是合法 JSON' });
          setShowSchema(true);
          return;
        }
      }

      /** 取消时要把没跑到的页还原成原样，否则会卡在「识别中」 */
      const before = new Map(targets.map((t) => [t.key, { status: t.status, error: t.error, result: t.result }]));
      const targetKeys = new Set(targets.map((t) => t.key));
      const cancelNotice = (settled: number) =>
        setNotice({ kind: 'info', text: `已取消：本批 ${targets.length} 页里完成了 ${settled} 页，剩余 ${targets.length - settled} 页未识别` });

      cancelRef.current = false;
      setBusy(true);
      setNotice(null);
      setBatch({ keys: targets.map((t) => t.key), done: new Set() });
      setGroups((prev) =>
        prev.map((g) => ({
          ...g,
          pages: g.pages.map((p) => (targetKeys.has(p.key) ? { ...p, status: 'running' as const, error: undefined } : p)),
        }))
      );

      const restore = (keys: string[]) => {
        setGroups((prev) =>
          prev.map((g) => ({
            ...g,
            pages: g.pages.map((p) => {
              const b = before.get(p.key);
              return b && keys.includes(p.key) ? { ...p, status: b.status, error: b.error, result: b.result } : p;
            }),
          }))
        );
      };

      try {
        const settled = new Set<string>();
        const fallbackReasons = new Map<string, string>();
        // 一次识别只用一个档位：换档要重启 sidecar，逐页换档就是逐页重启，
        // 一批混合页会比不换更慢。auto 因此对整批算一次，这一批内所有请求都带它。
        const runPreset = preset === 'auto' ? autoPresetForBatch(targets.map(pageFeature)) : preset;
        const resultPresetTag = preset === 'auto' ? runPreset : preset;

        if (task === 'document') {
          for (const t of targets) {
            if (cancelRef.current) break;
            // 走不走文本层由「全局开关 + 单页覆盖」决定，默认一律 OCR
            if (!usesTextLayer(t, textLayerMode)) continue;
            let pageText = t.textLayer;
            let crops = t.crops;
            if (!pageText || !crops) {
              // 会话恢复出来的页没有文本层数据（快照不存这么大一坨），这里补抽一次；
              // 抽不到就退回 OCR。图片页本来就没有文本层，不算「回退」，不挂标记。
              if (t.pageNo === undefined) continue;
              const group = groupsRef.current.find((g) => g.pages.some((p) => p.key === t.key));
              const got = group ? await ensureTextLayerData(group, t.pageNo) : null;
              if (!got) {
                fallbackReasons.set(t.key, '这页没有可用的 PDF 文本层（扫描件，或文字是图片）');
                continue;
              }
              pageText = got.pageText;
              crops = got.crops;
              patchPage(t.key, { textLayer: pageText, crops });
            }
            // 裁片也用整批那一个档位：逐页换档 = 逐页重启 sidecar
            const cropPreset = runPreset;
            // 文本层整页结果也进缓存（G15）：重跑同一页时连组装与解析都省掉。
            // 但「重跑」要真的重算，所以 force 时跳过这一层缓存 —— 否则用户点重跑
            // 拿到的是上次那份一模一样的结果，界面上什么都不会变。
            const fingerprint = await textLayerFingerprint({ pageText, crops, preset: cropPreset });
            const hit = force ? null : ((await api.cacheGet(fingerprint)) as PageResult | null);
            if (hit?.markdown) {
              settled.add(t.key);
              patchPage(t.key, {
                result: { ...hit, cached: true },
                status: 'done',
                resultTask: task,
                resultPreset: preset === 'auto' ? 'textlayer' : preset,
                textLayerFallback: undefined,
                error: undefined,
              });
              markBatchDone([t.key]);
              continue;
            }
            const outcome = await runTextLayerPage({
              label: t.label,
              pageText,
              crops,
              preset: cropPreset,
              parallel,
              identify: (req) => api.identify(req) as Promise<CropResponse>,
            });
            if ('result' in outcome) {
              settled.add(t.key);
              void api.cachePut(fingerprint, outcome.result);
              patchPage(t.key, {
                result: outcome.result as PageResult,
                status: 'done',
                resultTask: task,
                resultPreset: preset === 'auto' ? 'textlayer' : preset,
                textLayerFallback: undefined,
                error: undefined,
              });
              markBatchDone([t.key]);
            } else {
              fallbackReasons.set(t.key, outcome.fallback);
            }
          }
        }

        if (cancelRef.current) {
          restore(targets.map((t) => t.key).filter((k) => !settled.has(k)));
          cancelNotice(settled.size);
          return;
        }

        const ocrTargets = targets.filter((t) => !settled.has(t.key));
        if (ocrTargets.length === 0) {
          // 全部页都走文本层走完了：这条路上一次模型都没调，如果什么都不说，
          // 用户看到的就是「点了重跑，什么都没发生」。
          setNotice({
            kind: 'info',
            text: force
              ? `已重跑 ${settled.size} 页：这几页有 PDF 文本层，正文直接组装，没调用模型`
              : `${settled.size} 页命中了文本层缓存，没有重新计算；要真重算请点「重跑」`,
          });
          return;
        }

        // 先把位图补齐：会话恢复出来的 PDF 页只有 needsBitmap 标记，位图不落盘。
        // 这时直接把 undefined 当 imageUri 发出去，主进程认不出这是张图，整页变「没有返回结果」。
        const imageByKey = new Map<string, string>();
        const noBitmap: string[] = [];
        for (const t of ocrTargets) {
          if (t.dataUrl) {
            imageByKey.set(t.key, t.dataUrl);
            continue;
          }
          // 图片页不需要位图：主进程按 path 自己读盘
          if (!t.pageNo) continue;
          const url = await ensureBitmap(t.key, true);
          if (url) imageByKey.set(t.key, url);
          else noBitmap.push(t.key);
        }
        if (noBitmap.length > 0) {
          const dead = new Set(noBitmap);
          setGroups((prev) =>
            prev.map((g) => ({
              ...g,
              pages: g.pages.map((p) => {
                if (!dead.has(p.key)) return p;
                // 有结果的页位图只影响预览：还原成有结果的样子，别把好结果标成失败
                if (p.result) return { ...p, status: 'done' as const };
                return { ...p, status: 'error' as const, error: BITMAP_FAILED };
              }),
            }))
          );
          setNotice({
            kind: 'warn',
            text: `${noBitmap.length} 页的位图渲不出来，已跳过：重新打开这个 PDF 再试`,
          });
        }
        const sent = ocrTargets.filter((t) => !noBitmap.includes(t.key));
        if (sent.length === 0) return;

        const ocrKeys = new Set(sent.map((t) => t.key));
        const res = await api.identify({
          // 自动选档（G13）已经按整批算好一个档位，这里直接带上
          targets: sent.map((t) => {
            const f = pageFeature(t);
            return {
              label: t.label,
              path: t.pageNo ? undefined : t.path,
              imageUri: imageByKey.get(t.key),
              preset: runPreset,
              ...(f.textChars > 0 ? { pageTextChars: f.textChars, pageHan: pageHanChars(t) } : {}),
            };
          }),
          task,
          preset,
          parallel,
          kieSchema,
          secondSample,
          // 重跑 = 再算一遍：不查结果缓存，但仍把新结果写回去
          ...(force ? { noCache: true } : {}),
        });

        if (!res.ok) {
          if (res.code === 'RUNTIME_MISSING') {
            setRuntimeOpen(true);
            void api.runtimeStatus().then((s: RuntimeStatusView) => setRuntime(s));
          }
          if (res.canceled) {
            restore([...ocrKeys]);
            cancelNotice(settled.size + 0);
            return;
          }
          setNotice({ kind: 'error', text: res.error });
          setGroups((prev) =>
            prev.map((g) => ({
              ...g,
              pages: g.pages.map((p) => (ocrKeys.has(p.key) ? { ...p, status: 'error' as const, error: res.error } : p)),
            }))
          );
          return;
        }

        const byLabel = new Map<string, PageResult>();
        for (const r of res.results as PageResult[]) byLabel.set(r.file, r);
        // 逐页失败原因（G11）：只显示「未识别」等于让用户自己猜是超时、拒绝还是缺权重
        const failureByLabel = new Map<string, string>(
          ((res.failures ?? []) as { label: string; error: string }[]).map((f) => [f.label, f.error])
        );

        const patched = new Map<string, PageResult>();
        for (const t of sent) {
          const r = byLabel.get(t.label);
          if (!r) continue;
          const reason = fallbackReasons.get(t.key);
          patched.set(t.key, reason ? { ...r, warnings: [...r.warnings, `本页回退整页 OCR：${reason}`] } : r);
        }

        // 没有结果的页不能留在 running：run() 会过滤 running，用户再也重试不了。
        // 但用户取消时它们不是「失败」，要还原成跑之前的样子（原来的结果也在）。
        const missing = new Set([...ocrKeys].filter((k) => !patched.has(k)));
        const failed = res.canceled ? new Set<string>() : missing;
        setGroups((prev) =>
          prev.map((g) => ({
            ...g,
            pages: g.pages.map((p) => {
              if (!ocrKeys.has(p.key)) return p;
              const r = patched.get(p.key);
              if (r) {
                return {
                  ...p,
                  result: r,
                  status: 'done' as const,
                  resultTask: task,
                  // 升档重试过的页实际用的是更高档：记实际档位，否则界面会一直标「需重跑」
                  resultPreset: r.preset ?? preset,
                  // 文本层不可用而转整页识别的页：左栏要标出来，用户才知道这页为什么没走文本层
                  textLayerFallback: fallbackReasons.get(p.key),
                  error: undefined,
                };
              }
              const reason = failureByLabel.get(p.label);
              return failed.has(p.key)
                ? { ...p, status: 'error' as const, error: reason ?? '这一页没有返回结果，可以重试' }
                : p;
            }),
          }))
        );
        if (missing.size > 0) restore([...missing]);
        markBatchDone([...patched.keys()]);

        if (res.canceled) cancelNotice(settled.size + patched.size);
      } catch (err) {
        const msg = (err as Error).message;
        setNotice({ kind: 'error', text: msg });
        setGroups((prev) =>
          prev.map((g) => ({
            ...g,
            pages: g.pages.map((p) =>
              targetKeys.has(p.key) && p.status === 'running' ? { ...p, status: 'error' as const, error: msg } : p
            ),
          }))
        );
      } finally {
        cancelRef.current = false;
        // 任何路径都要解除 busy，否则一次异常会让「识别」按钮永久失效。
        setBusy(false);
        setBatch(null);
        // 同一条路径上还要收尾「仍停在 running 的页」：文本层这一路先批量标成
        // running，再按结果改回 done/error；一旦中途 return（没位图、没目标、
        // 走完了但没落状态），这些页会永远停在 running —— 而 run() 会过滤掉
        // running 的页，于是「重跑」变成点了什么都不发生，且没有任何提示。
        setGroups((prev) =>
          prev.map((g) => ({
            ...g,
            pages: g.pages.map((p) => {
              if (!targetKeys.has(p.key) || p.status !== 'running') return p;
              const b = before.get(p.key);
              return { ...p, status: b?.status ?? 'idle', error: b?.error, result: b?.result };
            }),
          }))
        );
      }
    },
    // secondSample / textLayerMode 必须在这里：漏了的话勾上开关后点识别，
    // 用的还是上一次的闭包值 —— 表现为「开关点了没反应」
    [
      busy,
      groups,
      selected,
      task,
      preset,
      parallel,
      schemaText,
      runtime,
      patchPage,
      markBatchDone,
      secondSample,
      textLayerMode,
      ensureBitmap,
      ensureTextLayerData,
    ]
  );

  const cancel = useCallback(() => {
    cancelRef.current = true;
    setNotice({ kind: 'info', text: '正在取消…已开工的页会跑完' });
    void api.identifyCancel();
  }, []);

  /** 批量在跑时任何「再跑一页」的入口都要有回应，而不是静默失效 */
  const runOrWarn = useCallback(
    (pages: PageItem[]) => {
      if (busy) {
        setNotice({ kind: 'warn', text: '正在识别中，先点主按钮「取消」再单独重跑这一页' });
        return;
      }
      // 行内 ↻ 与组头「↻」都是重跑：忽略缓存，真的要再算一遍
      void run(pages, { force: true });
    },
    [busy, run]
  );

  // 截图完成：加入列表并立刻识别这一张
  useEffect(() => {
    const off = api.onCapture((c: { path: string }) => {
      void (async () => {
        const name = `截图 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
        const item: PageItem = { key: pageKey(c.path), label: pageLabel(c.path), name, path: c.path, status: 'idle' };
        const r = await api.readImage(c.path);
        const ready: PageItem = r.ok ? { ...item, dataUrl: r.dataUrl } : item;
        knownIds.current.add(c.path);
        setGroups((prev) => [
          ...prev,
          { id: c.path, path: c.path, name, kind: 'image', collapsed: false, loading: null, pages: [ready] },
        ]);
        pendingFocus.current = item.key;
        if (ready.dataUrl) await run([ready]);
        else setNotice({ kind: 'warn', text: `${name}：读取失败，可直接点识别重试` });
      })();
    });
    return off;
  }, [run]);

  // 主进程的提示一律走 { kind, text }；缺 text 的载荷在这里挡掉，
  // 否则界面上只会闪一条空白的黄条（G3 的原始形态）
  useEffect(() => {
    const off = api.onNotice((n: { kind?: NoticeKind; text?: string; action?: 'open-project' | 'open-releases' }) => {
      if (!n || !n.text) {
        console.warn('notice 载荷缺少 text', n);
        return;
      }
      setNotice({ kind: n.kind ?? 'warn', text: n.text, action: n.action });
    });
    return off;
  }, []);

  // 清空是不可逆的破坏性操作，确认条留 3 秒，避免用户分心时一误点就清掉
  useEffect(() => {
    if (!confirmClear) return;
    const t = setTimeout(() => setConfirmClear(false), 3000);
    return () => clearTimeout(t);
  }, [confirmClear]);

  // ── 移除 / 清空 ─────────────────────────────────────────────
  const removePage = useCallback(
    (key: string) => {
      const flat = flattenAll(groupsRef.current);
      const idx = flat.findIndex((p) => p.key === key);
      const neighbor = flat[idx + 1]?.key ?? flat[idx - 1]?.key ?? null;
      const owner = groupsRef.current.find((g) => g.pages.some((p) => p.key === key));
      // 删掉的是这一组的最后一页，组本身也会被过滤掉：文档句柄跟着一起放掉
      const dropsGroup = !!owner && owner.pages.length === 1 && owner.loading === null && owner.error === undefined;
      setGroups((prev) =>
        prev
          .map((g) => (g.pages.some((p) => p.key === key) ? { ...g, pages: g.pages.filter((p) => p.key !== key) } : g))
          // 整组被删空且没在渲染：连组一起走，避免留下一个空壳
          .filter((g) => g.pages.length > 0 || g.loading !== null || g.error !== undefined)
      );
      resident.current = resident.current.filter((k) => k !== key);
      bitmapTries.current.delete(key);
      if (dropsGroup && owner) releaseGroup(owner.id);
      setSelected((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      if (activeKey === key) setActiveKey(neighbor);
    },
    [activeKey, releaseGroup]
  );

  const removeGroup = useCallback(
    (id: string) => {
      const flat = flattenAll(groupsRef.current);
      const own = new Set(groupsRef.current.find((g) => g.id === id)?.pages.map((p) => p.key) ?? []);
      // 邻居要在「去掉这一组之后」的顺序里取：直接 flat[idx+1] 会拿到本组下一页，
      // 而它马上就被删掉了，activeKey 会指向一个不存在的页
      const rest = flat.filter((p) => !own.has(p.key));
      const idx = flat.findIndex((p) => own.has(p.key));
      const neighbor = rest[idx]?.key ?? rest[idx - 1]?.key ?? null;
      knownIds.current.delete(id);
      releaseGroup(id);
      setGroups((prev) => prev.filter((g) => g.id !== id));
      setSelected((prev) => {
        const next = new Set(prev);
        for (const k of prev) if (k.startsWith(`${id}#`)) next.delete(k);
        return next;
      });
      if (activeKey?.startsWith(`${id}#`)) setActiveKey(neighbor);
    },
    [activeKey, releaseGroup]
  );

  const clearAll = useCallback(() => {
    setConfirmClear(false);
    knownIds.current.clear();
    for (const id of [...pdfDocs.current.keys()]) releaseGroup(id);
    resident.current = [];
    bitmapTries.current.clear();
    setGroups([]);
    setSelected(new Set());
    setActiveKey(null);
    setBatch(null);
    setNotice(null);
    setSessionNote(null);
    // 会话文件一起清掉：否则下次启动「清空」过的列表会自己回来（G20）
    void api.sessionClear();
  }, [releaseGroup]);

  const toggleCollapse = useCallback((id: string) => {
    setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, collapsed: !g.collapsed } : g)));
  }, []);

  /**
   * 单页切换来源（`文` ↔ `模`）。
   *
   * 默认是整页 OCR（全局「文本层」开关关着），所以在这里点「文」= 这一页改走文本层，
   * 需要用文本层数据；打开文件时没抽的话现在就抽一次，抽不到就别改。
   */
  const togglePageMode = useCallback(
    (page: PageItem) => {
      if (busy) {
        setNotice({ kind: 'warn', text: '正在识别中，先点主按钮「取消」再切换这一页的来源' });
        return;
      }
      const wantsText = !usesTextLayer(page, textLayerMode);
      const next = wantsText ? 'text' : 'ocr';
      const apply = (patch: Partial<PageItem>) => {
        patchPage(page.key, { pageMode: next, ...patch });
        // 只切标记不重跑的话，用户会以为按钮没反应：直接按新选择跑这一页
        void run([{ ...page, pageMode: next, status: 'idle', ...patch }]);
      };
      if (!wantsText || (page.textLayer && page.crops)) {
        apply({});
        return;
      }
      void (async () => {
        const group = groupsRef.current.find((g) => g.pages.some((p) => p.key === page.key));
        const got = group && page.pageNo ? await ensureTextLayerData(group, page.pageNo) : null;
        if (!got) {
          setNotice({ kind: 'info', text: '这页没有可用的 PDF 文本层（扫描件或文字是图），只能走模型识别' });
          return;
        }
        apply({ textLayer: got.pageText, crops: got.crops });
      })();
    },
    [busy, ensureTextLayerData, patchPage, run, textLayerMode]
  );

  // ── 框选识别（G14）─────────────────────────────────────────
  /**
   * 只把框里那块送给模型。
   *
   * 扫描件整页进模型要几千 token，页面其它内容还会干扰表格输出；框一块之后
   * token 降一个量级（验收口径就是这条）。结果挂在 `regionResult` 上而不是
   * 覆盖整页结果 —— 它回答的是「这块是什么」，与「这页是什么」两件事。
   */
  const runRegion = useCallback(
    async (page: PageItem, rect: { x: number; y: number; width: number; height: number }) => {
      const kind = regionTask ?? 'table';
      if (!page.dataUrl) {
        setNotice({ kind: 'info', text: '这一页的位图还没渲出来，等它出来再框选' });
        return;
      }
      const crop = await cropDataUrl(page.dataUrl, rect);
      if (!crop) {
        setNotice({ kind: 'info', text: '框太小了（不到 16 像素），重新拉一个' });
        return;
      }
      const label = `${page.label} · 框选`;
      const res = await api.identify({
        targets: [
          { label, imageUri: crop, ...(preset === 'auto' ? { preset: autoPreset(pageFeature(page)) } : {}) },
        ],
        task: kind,
        preset,
        parallel: 1,
      });
      if (!res.ok) {
        setNotice({ kind: 'error', text: `框选识别失败：${res.error}` });
        return;
      }
      const r = (res.results as PageResult[])[0];
      if (!r) {
        setNotice({ kind: 'warn', text: '框选识别没有返回结果，可以重拉一次' });
        return;
      }
      patchPage(page.key, {
        regionResult: { rect, task: kind, markdown: r.markdown, promptTokens: r.timings.promptTokens },
      });
      setNotice({
        kind: 'info',
        text: `框选识别完成：输入 ${r.timings.promptTokens ?? '?'} tok（整页进模型通常是几千）`,
      });
    },
    [regionTask, preset, patchPage]
  );

  // ── 手工修订（G22）─────────────────────────────────────────
  /** 改的是这一页的 markdown；模型原文留在 result.base，供「还原」回滚 */
  const revise = useCallback((page: PageItem, markdown: string) => {
    setGroups((prev) =>
      prev.map((g) =>
        g.pages.some((p) => p.key === page.key)
          ? { ...g, pages: g.pages.map((p) => (p.key === page.key ? revisePage(p, markdown) : p)) }
          : g
      )
    );
  }, []);

  const revertEdit = useCallback((page: PageItem) => {
    setGroups((prev) =>
      prev.map((g) =>
        g.pages.some((p) => p.key === page.key)
          ? { ...g, pages: g.pages.map((p) => (p.key === page.key ? revertPage(p) : p)) }
          : g
      )
    );
  }, []);

  // ── 搜索与跳页（G21）───────────────────────────────────────
  // 每敲一个字就把全量 markdown 重扫一遍，在几千页的会话里会明显掉帧：只让停顿后的
  // 那一次真正开扫（回车会跳过去抖直接生效）。
  const [searchQuery, setSearchQuery] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setSearchQuery(search), 150);
    return () => clearTimeout(t);
  }, [search]);

  const hits = useMemo(() => matchPages(groups, searchQuery), [groups, searchQuery]);
  /** 折叠组里的命中数得到却跳不到，所以计数与跳转共用这一个可见集合 */
  const hitPages = useMemo(() => visibleHits(groups, hits), [groups, hits]);

  /** 回车：跳到下一处命中（从当前页往后找，绕回开头） */
  const jumpToMatch = useCallback(
    (rawQuery?: string) => {
      const q = rawQuery ?? searchQuery;
      const list = visibleHits(groupsRef.current, matchPages(groupsRef.current, q));
      if (list.length === 0) {
        setNotice({ kind: 'info', text: q.trim() ? `没有结果包含「${q.trim()}」` : '先输入要搜的词' });
        return;
      }
      const i = list.findIndex((p) => p.key === activeKey);
      const next = list[(i + 1) % list.length];
      activateAndFocus(next.key);
      setNotice({
        kind: 'info',
        text: `命中 ${list.length} 页，跳到${next.pageNo ? `第 ${next.pageNo} 页` : ` ${next.name}`}`,
      });
    },
    [searchQuery, activeKey, activateAndFocus]
  );

  const jumpToPage = useCallback(() => {
    const n = Number.parseInt(jumpNo, 10);
    const key = jumpTarget(groupsRef.current, activeKey, n);
    if (!key) {
      setNotice({ kind: 'warn', text: `没有第 ${jumpNo || '?'} 页` });
      return;
    }
    activateAndFocus(key);
    setJumpNo('');
  }, [jumpNo, activeKey, activateAndFocus]);

  // ── 导出 ────────────────────────────────────────────────────
  const activeGroupId = useMemo(
    () => groups.find((g) => g.pages.some((p) => p.key === activeKey))?.id ?? null,
    [groups, activeKey]
  );

  const scopeCounts = useMemo(
    () => ({
      all: exportPages(groups, 'all', selected).length,
      group: activeGroupId ? exportPages(groups, 'group', selected, activeGroupId).length : 0,
      selection: exportPages(groups, 'selection', selected).length,
    }),
    [groups, selected, activeGroupId]
  );

  const doExport = useCallback(
    async (format: 'md' | 'html' | 'docx' | 'xlsx' | 'csv') => {
      setExportOpen(false);
      // 选中的范围可能被删空：回退到全部，而不是导出一个空文件
      const scope: Scope =
        exportScope === 'selection' && scopeCounts.selection === 0
          ? 'all'
          : exportScope === 'group' && (scopeCounts.group === 0 || !activeGroupId)
            ? 'all'
            : exportScope;
      const pages = exportPages(groups, scope, selected, activeGroupId ?? undefined);
      if (pages.length === 0) {
        setNotice({ kind: 'info', text: '还没有识别结果可导出' });
        return;
      }
      const defaultName = exportName(groups, pages, activeGroupId ?? undefined);
      const r = await api.export({ format, pages, defaultName, pageMode: keepPages ? 'keep' : 'merge' });
      if (r.ok) {
        // 导出的页数少于文件总页数时，成功提示必须带上范围（G2）；
        // CSV 一张表一个文件，多文件时要把个数说出来（G23）
        const many = r.paths && r.paths.length > 1 ? `（共 ${r.paths.length} 个文件）` : '';
        setNotice({
          kind: 'info',
          text: `已导出 ${r.path}${many}${exportRangeNote(groups, pages)}`,
          path: r.path,
        });
      } else if (!r.canceled) {
        setNotice({ kind: 'error', text: `导出失败：${r.error ?? '未知错误'}` });
      }
    },
    [groups, selected, exportScope, scopeCounts, activeGroupId, keepPages]
  );

  // ── 运行时 / 菜单 ───────────────────────────────────────────
  const openModelsDir = useCallback(async () => {
    const r = await api.openModelsDir();
    setNotice(r.ok ? { kind: 'info', text: `已打开模型目录：${r.path}` } : { kind: 'error', text: `打开失败：${r.error}` });
  }, []);

  const startRuntime = useCallback(async () => {
    setRuntimeStarting(true);
    setNotice(null);
    try {
      const r = await api.runtimeStart();
      if (r.status) setRuntime(r.status);
      if (!r.ok) setNotice({ kind: 'error', text: `下载失败：${r.error ?? '未知错误'}` });
    } finally {
      setRuntimeStarting(false);
    }
  }, []);

  const pauseRuntime = useCallback(() => {
    void api.runtimePause().then((r: { status: RuntimeStatusView }) => setRuntime(r.status));
  }, []);

  const importRuntime = useCallback(async () => {
    const r = await api.runtimeImport();
    if (r.status) setRuntime(r.status);
    if (r.canceled) return;
    setNotice({
      kind: r.ok ? 'info' : 'error',
      text: r.ok ? `已导入：${(r.imported ?? []).join('、') || '模型文件'}` : `导入失败：${r.error ?? '文件名或大小对不上清单'}`,
    });
  }, []);

  const resetRuntime = useCallback(async (kind: 'models' | 'all') => {
    const r = await api.runtimeReset(kind);
    if (r.status) setRuntime(r.status);
    setRtProgress(null);
    setNotice({ kind: 'info', text: '已删除应用内下载的权重，可重新下载或导入。' });
  }, []);

  const retryRuntime = useCallback(() => {
    setRtProgress(null);
    void startRuntime();
  }, [startRuntime]);

  const onMenuAction = useCallback(
    (action: string) => {
      switch (action) {
        case 'open':
          void pickFiles();
          break;
        case 'capture':
          void api.capture();
          break;
        case 'export-md':
          void doExport('md');
          break;
        case 'export-html':
          void doExport('html');
          break;
        case 'export-docx':
          void doExport('docx');
          break;
        case 'export-xlsx':
          void doExport('xlsx');
          break;
        case 'export-csv':
          void doExport('csv');
          break;
        case 'remove-group': {
          // 按当前页所属的组来删：组 id 与页 key 的拼法不统一（图片页没有 #页号），
          // 从页反查组比拆 key 可靠
          const group = groupsRef.current.find((g) => g.pages.some((p) => p.key === activeKey));
          if (!group) {
            setNotice({ kind: 'info', text: '先选一页，才知道要移除哪个文件' });
            break;
          }
          removeGroup(group.id);
          setNotice({ kind: 'info', text: `已把「${group.name}」移出列表（文件本身没动）` });
          break;
        }
        case 'clear-list':
          if (groups.length > 0) setConfirmClear(true);
          break;
        case 'clear-cache':
          // 清完要重读占用，否则界面上的数字停在清空前（G29）
          void api.menuAction(action).then(() => refreshCacheInfo());
          break;
        case 'theme-system':
        case 'theme-light':
        case 'theme-dark':
          setTheme(action.slice('theme-'.length) as ThemeMode);
          break;
        case 'runtime':
          setRuntimeOpen(true);
          break;
        default:
          void api.menuAction(action);
      }
    },
    [pickFiles, doExport, groups.length, refreshCacheInfo, removeGroup, activeKey]
  );

  // ── 派生值 ──────────────────────────────────────────────────
  const allPages = groups.reduce((n, g) => n + g.pages.length, 0);
  const doneCount = useMemo(() => flattenAll(groups).filter((p) => p.status === 'done' && p.result).length, [groups]);
  const buttonScope: Scope = selected.size > 0 ? 'selection' : 'all';
  const plan = useMemo(() => planScope(groups, selected, buttonScope, task, preset), [groups, selected, buttonScope, task, preset]);

  // register 的回调身份要稳，否则每次渲染都要重新摘挂滚动监听
  const regFiles = useMemo(() => sync.register('files'), [sync]);
  const regPreview = useMemo(() => sync.register('preview'), [sync]);
  const regResult = useMemo(() => sync.register('result'), [sync]);

  const primaryLabel = busy
    ? '取消'
    : plan.pending.length > 0
      ? `${buttonScope === 'selection' ? '识别选中' : '识别'} ${plan.pending.length}`
      : plan.pages.length > 0
        ? `${buttonScope === 'selection' ? '重跑选中' : '重跑'} ${plan.pages.length}`
        : '识别';

  // busy 时这个位置是「取消」，必须可点 —— 否则识别一开始就没法停
  const primaryDisabled = busy ? false : !runtime?.ready || plan.targets.length === 0;

  const primaryTitle = busy
    ? '停止派发新的页（已开工的页会跑完）'
    : !runtime?.ready
      ? '运行时未就绪：先下载模型权重'
      : groups.length === 0
        ? '还没有打开文件'
        : plan.targets.length === 0
          ? '所有页都是当前设置的结果'
          : `${buttonScope === 'selection' ? `选中的 ${selected.size} 页里` : ''}待处理 ${plan.targets.length} 页`;

  return (
    <div className="app">
      <MenuBar onAction={onMenuAction} hasResult={doneCount > 0} hasItems={groups.length > 0} theme={theme} />

      <header className="toolbar">
        <div className="controls">
          <label>
            任务
            <select value={task} onChange={(e) => setTask(e.target.value)}>
              {(caps?.tasks ?? Object.keys(TASK_LABELS)).map((t) => (
                <option key={t} value={t}>
                  {TASK_LABELS[t] ?? t}
                </option>
              ))}
            </select>
          </label>

          <label>
            预设
            <select
              value={preset}
              onChange={(e) => setPreset(e.target.value)}
              title={`固定档位按 ${PRESET_ORDER.join(' / ')} 排队；选 auto 则每页自己判档（同档的页放一批跑，最多重启一次服务）`}
            >
              {(caps?.presets ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.id} — {PRESET_HINTS[p.id] ?? `${p.imageMaxTokens} token`}
                </option>
              ))}
            </select>
          </label>

          <label>
            并发
            <select
              value={parallel}
              onChange={(e) => setParallel(Number(e.target.value))}
              title="实测：短页并发无收益（固定开销主导），长输出/大页才有 1.6 倍左右；自动 = 主进程按页复杂度分桶"
            >
              {/* 0 是主进程约定的「自动」：槽位按上限开，实际并发由分桶决定（G16） */}
              <option value={0}>自动</option>
              <option value={1}>1 — 默认</option>
              <option value={2}>2 — 大页</option>
              <option value={4}>4 — 批量大页</option>
            </select>
          </label>

          <label className="check" title="每页再跑一次短采样并比对两次结果（G12）：能发现「看着正常但内容少了」，代价是每页多一次前向">
            <input type="checkbox" checked={secondSample} onChange={(e) => setSecondSample(e.target.checked)} />
            二次采样
          </label>

          {/* 默认关：PDF 文本层「看着正常、字却全错」判断不出来，只能让用户显式选 */}
          <label
            className="check"
            title={
              textLayerMode
                ? '正在用 PDF 自带的文字层：正文本地拼装，只把表格公式送模型。快，但 PDF 的文本层本身若是坏的（很多转换/提取工具生成的 PDF 就是这样），整页字会全错。'
                : '默认整页交给模型识别。打开后，有文字层的 PDF 页会直接拼装正文（秒出、字符精确），只把表格与公式送模型 —— 前提是这个 PDF 的文字层是好的。'
            }
          >
            <input type="checkbox" checked={textLayerMode} onChange={(e) => setTextLayerMode(e.target.checked)} />
            文本层
          </label>

          {task === 'kie' && (
            <button className="ghost" onClick={() => setShowSchema((v) => !v)}>
              {showSchema ? '收起 schema' : '字段 schema'}
            </button>
          )}
        </div>

        {/* 第二组：动作。换行只发生在组与组之间，组内永不拆开（S2.2） */}
        <div className="controls toolbar-actions">

          <button
            className={busy ? 'danger' : 'primary'}
            onClick={() => (busy ? cancel() : void run(undefined, { force: plan.pending.length === 0 }))}
            disabled={primaryDisabled}
            title={primaryTitle}
          >
            {primaryLabel}
          </button>

          <button onClick={() => void pickFiles()} disabled={!!loading}>
            打开文件
          </button>

          <button className="ghost" title="Ctrl+Shift+O" onClick={() => void api.capture()} disabled={!!loading}>
            截屏
          </button>

          {/* 框选识别（G14）：不引入版面检测模型，让用户自己指一块 */}
          <div className="dropdown">
            <button
              className={regionTask ? 'ghost on' : 'ghost'}
              title="在中栏图片上拉一个框，只把框里那块送去识别 —— token 比整页少一个量级"
              onClick={() => setRegionTask((v) => (v ? null : 'table'))}
              disabled={!!loading}
            >
              {regionTask ? `框选：${regionTask === 'table' ? '表格' : '公式'}` : '框选识别'}
            </button>
            {regionTask && (
              <div className="menu">
                <button onClick={() => setRegionTask('table')}>按表格识别</button>
                <button onClick={() => setRegionTask('formula')}>按公式识别</button>
                <div className="menu-sep" />
                <button onClick={() => setRegionTask(null)}>退出框选</button>
              </div>
            )}
          </div>

          <div className="dropdown">
            <button onClick={() => setExportOpen((v) => !v)} disabled={doneCount === 0}>
              导出 ▾
            </button>
            {exportOpen && (
              <div className="menu">
                <button onClick={() => void doExport('md')}>Markdown (.md)</button>
                <button onClick={() => void doExport('html')}>HTML (.html)</button>
                <button onClick={() => void doExport('docx')}>Word (.docx)</button>
                <div className="menu-sep" />
                {/* 表格单独出口（G23）：抽出 20 张表想进 Excel，不必手工转 */}
                <button onClick={() => void doExport('xlsx')}>表格 → Excel (.xlsx)</button>
                <button onClick={() => void doExport('csv')}>表格 → CSV（一张表一个文件）</button>
                <div className="menu-sep" />
                <div className="menu-scope">
                  <label>
                    <input
                      type="radio"
                      name="export-scope"
                      checked={exportScope === 'all'}
                      onChange={() => setExportScope('all')}
                      disabled={scopeCounts.all === 0}
                    />
                    全部结果（{scopeCounts.all}）
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="export-scope"
                      checked={exportScope === 'group'}
                      onChange={() => setExportScope('group')}
                      disabled={scopeCounts.group === 0}
                    />
                    当前文件（{scopeCounts.group}）
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="export-scope"
                      checked={exportScope === 'selection'}
                      onChange={() => setExportScope('selection')}
                      disabled={scopeCounts.selection === 0}
                    />
                    选中的页（{scopeCounts.selection}）
                  </label>
                </div>
                <label className="menu-check" title="勾上则每页另起一页；不勾则跨页的句子和表格会接回一起">
                  <input type="checkbox" checked={keepPages} onChange={(e) => setKeepPages(e.target.checked)} />
                  保留原分页
                </label>
              </div>
            )}
          </div>
        </div>
      </header>

      {runtime && !runtime.ready && (
        <div className="banner error">
          运行时未就绪：还缺 {runtime.missing.length} 个文件。
          <button className="inline-action" onClick={() => setRuntimeOpen(true)}>
            打开运行时就绪向导
          </button>
          一键下载约 700 MB，支持断点续传；也可以导入本地已有的 .gguf。
        </div>
      )}
      {confirmClear && (
        <div className="banner warn">
          确认清空 {allPages} 页？识别结果会一起从列表移除（识别缓存仍在，重跑是毫秒级）。
          <button className="inline-action" onClick={clearAll}>
            确认清空
          </button>
          <button className="inline-action" onClick={() => setConfirmClear(false)}>
            取消
          </button>
        </div>
      )}
      {loading && (
        <div className="banner info">
          {loading}
          {/* 取消入口必须一直在：200 页文档的打开过程长得足以让人以为程序卡住了 */}
          <button className="inline-action" onClick={cancelPdfLoad}>
            取消（Esc）
          </button>
        </div>
      )}
      {/* 密码询问（G19）：只有弹一次输入，才知道「渲染失败」其实是缺密码 */}
      {passwordAsk && (
        <div className="banner info password-bar">
          {passwordAsk.name} 需要密码
          {passwordAsk.wrong ? '（上一次输错了，再试一次）' : ''}：
          <input
            type="password"
            autoFocus
            value={passwordText}
            placeholder="输入后回车"
            onChange={(e) => setPasswordText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') answerPassword(passwordText);
              if (e.key === 'Escape') answerPassword(null);
            }}
          />
          <button className="inline-action" onClick={() => answerPassword(passwordText)}>
            打开
          </button>
          <button className="inline-action" onClick={() => answerPassword(null)}>
            跳过这个文件
          </button>
        </div>
      )}
      {sessionNote && (
        <div className="banner warn">
          {sessionNote}
          <button className="inline-action" onClick={() => setSessionNote(null)}>
            知道了
          </button>
        </div>
      )}
      {notice && (
        <div className={`banner ${notice.kind ?? 'warn'}`}>
          {notice.text}
          {notice.path && (
            <button className="inline-action" onClick={() => void api.reveal(notice.path)}>
              打开所在文件夹
            </button>
          )}
          {notice.action && (
            <button className="inline-action" onClick={() => void api.menuAction(notice.action!)}>
              {notice.action === 'open-releases' ? '打开发布页' : '打开项目主页'}
            </button>
          )}
          <button className="inline-action" onClick={() => setNotice(null)}>
            关闭
          </button>
        </div>
      )}

      {showSchema && task === 'kie' && (
        <div className="schema-panel">
          <div className="schema-head">
            <span>KIE 字段 schema（JSON，模型会照此结构输出）</span>
            <button className="ghost" onClick={() => setShowSchema(false)}>
              关闭
            </button>
          </div>
          <textarea value={schemaText} onChange={(e) => setSchemaText(e.target.value)} spellCheck={false} rows={10} />
        </div>
      )}

      <main onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
        <FileTree
          groups={groups}
          activeKey={activeKey}
          selected={selected}
          task={task}
          preset={preset}
          busy={busy}
          batch={batch}
          hits={hits}
          registerScroll={regFiles}
          onActivate={activateAndFocus}
          onToggleSelect={toggleSelect}
          onSelectAll={selectAll}
          onSelectGroup={(g, on) => setSelected((prev) => selectGroup(prev, g, on))}
          onToggleCollapse={toggleCollapse}
          onRunGroup={(g) => runOrWarn(planScope(groups, selected, 'group', task, preset, g.id).targets)}
          onRunPage={(p) => runOrWarn([p])}
          onTogglePageMode={togglePageMode}
          textLayerMode={textLayerMode}
          onRemovePage={(p) => removePage(p.key)}
          onRemoveGroup={(g) => removeGroup(g.id)}
        />
        <PreviewStack
          groups={groups}
          activeKey={activeKey}
          task={task}
          preset={preset}
          busy={busy}
          hits={hits}
          registerScroll={regPreview}
          onActivate={(k) => activateIn(k, 'preview')}
          onRerun={(p) => runOrWarn([p])}
          regionTask={regionTask}
          onRegion={(p, rect) => void runRegion(p, rect)}
        />
        <ResultStack
          groups={groups}
          activeKey={activeKey}
          task={task}
          preset={preset}
          busy={busy}
          hits={hits}
          registerScroll={regResult}
          onActivate={(k) => activateIn(k, 'result')}
          onRerun={(p) => runOrWarn([p])}
          onRevise={revise}
          onRevert={revertEdit}
          search={search}
          hitCount={hitPages.length}
          jumpNo={jumpNo}
          onSearch={setSearch}
          onSubmitSearch={() => {
            // 回车不等去抖：先让关键词立即生效，再按它跳
            setSearchQuery(search);
            jumpToMatch(search);
          }}
          onJumpNo={setJumpNo}
          onSubmitJump={jumpToPage}
        />
      </main>

      {/* 全局状态栏（S2.4）：只读状态不进操作栏 */}
      <footer className="statusbar">
        <div className={`server ${server.state}`}>
          {server.state === 'idle' && '服务未启动'}
          {server.state === 'starting' && (server.message ?? '加载模型…')}
          {server.state === 'restarting' && '切换预设，重启服务…'}
          {server.state === 'ready' && `服务就绪 · ${server.preset}`}
        </div>
        {batch && (
          <span className="batch">
            识别中 {batch.done.size}/{batch.keys.length}
            {batch.keys.length > batch.done.size ? ` · 剩 ${batch.keys.length - batch.done.size}` : ''}
          </span>
        )}
        <span className="statusbar-spacer" />
        {/* 占用情况：OCR 是重活，用户需要一眼看出卡在 CPU、GPU 还是内存上 */}
        {perf && (
          <span className="perf" title="整机占用，约 2 秒刷新一次">
            <span className={perfTone(perf.cpu)} title="整机 CPU 占用">
              CPU {perf.cpu === null ? '—' : `${perf.cpu}%`}
            </span>
            <span
              className={perfTone(perf.gpu)}
              title={
                perf.gpu === null
                  ? '读不到 GPU 占用（需要 Windows 的 GPU 引擎计数器，且窗口可见时才采样）'
                  : 'GPU 引擎占用（取最忙的 3D / 计算队列）'
              }
            >
              GPU {perf.gpu === null ? '—' : `${perf.gpu}%`}
            </span>
            <span
              className={perfTone(Math.round((perf.memUsed / Math.max(1, perf.memTotal)) * 100))}
              title={`已用 ${gb(perf.memUsed)} / 共 ${gb(perf.memTotal)}`}
            >
              内存 {gb(perf.memUsed)} / {gb(perf.memTotal)}
            </span>
          </span>
        )}
        {cacheInfo && (
          <span
            className="cache-use"
            title={`识别结果缓存 ${cacheInfo.entries} 条，命中 ${cacheInfo.hits} 次 / 未命中 ${cacheInfo.misses} 次；截图 ${mb(
              cacheInfo.capturesBytes
            )}，粘贴 ${mb(cacheInfo.pastesBytes)}`}
          >
            缓存 {mb(cacheInfo.bytes)} / {mb(cacheInfo.limitBytes)}
          </span>
        )}
      </footer>

      {runtimeOpen && (
        <RuntimePanel
          status={runtime}
          progress={rtProgress}
          starting={runtimeStarting}
          onStart={() => void startRuntime()}
          onRetry={retryRuntime}
          onPause={pauseRuntime}
          onImport={() => void importRuntime()}
          onOpenDir={() => void openModelsDir()}
          onReset={(kind) => void resetRuntime(kind)}
          onClose={() => setRuntimeOpen(false)}
        />
      )}
    </div>
  );
}
