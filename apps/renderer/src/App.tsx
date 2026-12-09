import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileTree } from './FileTree';
import { MenuBar, type ThemeMode } from './MenuBar';
import { PreviewStack, ResultStack } from './PageStack';
import { renderPdf, type PdfDocumentInfo } from './pdf';
import type { RuntimeProgressView, RuntimeStatusView } from './RuntimePanel';
import { RuntimePanel } from './RuntimePanel';
import { runTextLayerPage, type CropResponse } from './textlayer-run';
import { applyTheme, readTheme, saveTheme } from './theme';
import { useScrollSync } from './useScrollSync';
import {
  baseName,
  exportName,
  exportPages,
  exportRangeNote,
  flattenAll,
  flattenVisible,
  isPdf,
  labelIndex,
  moveActive,
  pageKey,
  pageLabel,
  planScope,
  selectGroup,
  selectRange,
  toggleSelection,
  type FileGroup,
  type PageItem,
  type PageResult,
  type Scope,
} from './session';
import './runtime-panel.css';

type ServerState = { state: string; preset?: string; message?: string; imageMaxTokens?: number };
/** 提示分级：主进程统一发 { kind, text }，渲染层按 kind 走不同底色（capability-gaps G3） */
type NoticeKind = 'info' | 'warn' | 'error';
type Notice = { kind?: NoticeKind; text: string; path?: string };

const TASK_LABELS: Record<string, string> = {
  document: '整页文档',
  text: '纯文本',
  table: '表格',
  formula: '公式',
  kie: '关键信息',
};

const PRESET_HINTS: Record<string, string> = {
  fast: '1024 token · 印刷体轻页',
  standard: '2560 token · 默认',
  accurate: '6144 token · 手写/小字',
  extreme: '12288 token · 极密排',
};

const api = (window as unknown as { moocr: Record<string, any> }).moocr;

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

  const groupsRef = useRef<FileGroup[]>([]);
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

  // ── 打开文件 ────────────────────────────────────────────────
  const addPaths = useCallback(
    async (paths: string[]) => {
      if (!paths.length) return;
      const dup = paths.filter((p) => knownIds.current.has(p));
      const fresh = paths.filter((p) => !knownIds.current.has(p));
      if (dup.length > 0) setNotice({ text: `${dup.map(baseName).join('、')} 已在列表中` });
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
        if (r.ok) patchPage(g.pages[0].key, { dataUrl: r.dataUrl });
        else patchPage(g.pages[0].key, { status: 'error', error: r.error });
      }

      for (const g of pdfGroups) {
        setLoading(`解析 PDF：${g.name}`);
        let total: number | null = null;
        /** 文档总页数/是否截断：renderPdf 拿到 document 后立刻回调（G2） */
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
          await renderPdf(r.data, {
            maxEdge: 1600,
            onDocumentInfo: (i) => {
              info.value = i;
            },
            onPage: (n, t) => {
              total = t;
              setLoading(`渲染 ${g.name} 第 ${n}/${t} 页`);
              setGroups((prev) => prev.map((x) => (x.id === g.id ? { ...x, loading: { done: x.pages.length, total: t } } : x)));
            },
            // 逐页入列：不等整本渲完才出现（S2.8）
            onRenderedPage: (pg) => {
              const item: PageItem = {
                key: pageKey(g.id, pg.pageNo),
                label: pageLabel(g.id, pg.pageNo),
                name: `p${pg.pageNo}`,
                path: g.id,
                pageNo: pg.pageNo,
                dataUrl: pg.dataUrl,
                structure: pg.structure,
                textLayer: pg.textLayer,
                crops: pg.crops,
                status: 'idle',
              };
              setGroups((prev) =>
                prev.map((x) =>
                  x.id === g.id
                    ? {
                        ...x,
                        pages: [...x.pages, item],
                        loading: { done: x.pages.length + 1, total: total ?? x.loading?.total ?? null },
                      }
                    : x
                )
              );
              if (pendingFirstPage.current && !firstTaken) {
                firstTaken = true;
                pendingFirstPage.current = false;
                pendingFocus.current = item.key;
              }
            },
          });
          const doc = info.value;
          patchGroup(g.id, { loading: null, totalPages: doc?.totalPages, truncated: doc?.truncated ?? false });
          // 截断必须说出来：用户以为导全了，拿去交稿才发现少了三分之一（G2）
          if (doc?.truncated) {
            setNotice({
              kind: 'warn',
              text: `${g.name} 共 ${doc.totalPages} 页，单次最多载入 ${doc.renderedPages} 页，已只载入前 ${doc.renderedPages} 页；导出的结果同样不含后面的页。`,
            });
          }
        } catch (e) {
          patchGroup(g.id, { error: (e as Error).message, loading: null });
          setNotice({ kind: 'error', text: `PDF 渲染失败：${(e as Error).message}` });
        } finally {
          setLoading(null);
        }
      }
    },
    [patchGroup, patchPage]
  );

  // 主进程缓存了命令行文件，挂载完主动取一次（不取就丢了）
  useEffect(() => {
    void api.claimArgv().then((paths: string[]) => {
      if (paths.length > 0) void addPaths(paths);
    });
  }, [addPaths]);

  // 命令行参数 / 「用 moocr 打开」传来的路径
  useEffect(() => api.onOpenPaths((paths: string[]) => void addPaths(paths)), [addPaths]);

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
    return () => {
      offA();
      offB();
      offC();
      offD();
      offE();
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
        setNotice({ text: '拖拽拿不到文件路径，请用「打开文件」按钮' });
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
  }, [order, activeKey, selected, activateAndFocus]);

  // ── 识别 ────────────────────────────────────────────────────
  const run = useCallback(
    async (only?: PageItem[]) => {
      if (busy) return;
      if (runtime && !runtime.ready) {
        setRuntimeOpen(true);
        setNotice({ text: '先把运行时资产下载完，才能开始识别。' });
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
        setNotice({ text: `已取消：本批 ${targets.length} 页里完成了 ${settled} 页，剩余 ${targets.length - settled} 页未识别` });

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

        if (task === 'document') {
          for (const t of targets) {
            if (cancelRef.current) break;
            if (!t.textLayer || t.forceOcr || !t.crops) continue;
            const outcome = await runTextLayerPage({
              label: t.label,
              pageText: t.textLayer,
              crops: t.crops,
              preset,
              parallel,
              identify: (req) => api.identify(req) as Promise<CropResponse>,
            });
            if ('result' in outcome) {
              settled.add(t.key);
              patchPage(t.key, {
                result: outcome.result as PageResult,
                status: 'done',
                resultTask: task,
                resultPreset: preset,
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
        if (ocrTargets.length === 0) return;

        const ocrKeys = new Set(ocrTargets.map((t) => t.key));
        const res = await api.identify({
          targets: ocrTargets.map((t) => ({ label: t.label, path: t.pageNo ? undefined : t.path, imageUri: t.dataUrl })),
          task,
          preset,
          parallel,
          kieSchema,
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

        const patched = new Map<string, PageResult>();
        for (const t of ocrTargets) {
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
                return { ...p, result: r, status: 'done' as const, resultTask: task, resultPreset: preset, error: undefined };
              }
              return failed.has(p.key) ? { ...p, status: 'error' as const, error: '这一页没有返回结果，可以重试' } : p;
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
      }
    },
    [busy, groups, selected, task, preset, parallel, schemaText, runtime, patchPage, markBatchDone]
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
        setNotice({ text: '正在识别中，先点主按钮「取消」再单独重跑这一页' });
        return;
      }
      void run(pages);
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
        else setNotice({ text: `${name}：读取失败，可直接点识别重试` });
      })();
    });
    return off;
  }, [run]);

  // 主进程的提示一律走 { kind, text }；缺 text 的载荷在这里挡掉，
  // 否则界面上只会闪一条空白的黄条（G3 的原始形态）
  useEffect(() => {
    const off = api.onNotice((n: { kind?: NoticeKind; text?: string }) => {
      if (!n || !n.text) {
        console.warn('notice 载荷缺少 text', n);
        return;
      }
      setNotice({ kind: n.kind ?? 'warn', text: n.text });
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
      setGroups((prev) =>
        prev
          .map((g) => (g.pages.some((p) => p.key === key) ? { ...g, pages: g.pages.filter((p) => p.key !== key) } : g))
          // 整组被删空且没在渲染：连组一起走，避免留下一个空壳
          .filter((g) => g.pages.length > 0 || g.loading !== null || g.error !== undefined)
      );
      setSelected((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      if (activeKey === key) setActiveKey(neighbor);
    },
    [activeKey]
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
      setGroups((prev) => prev.filter((g) => g.id !== id));
      setSelected((prev) => {
        const next = new Set(prev);
        for (const k of prev) if (k.startsWith(`${id}#`)) next.delete(k);
        return next;
      });
      if (activeKey?.startsWith(`${id}#`)) setActiveKey(neighbor);
    },
    [activeKey]
  );

  const clearAll = useCallback(() => {
    setConfirmClear(false);
    knownIds.current.clear();
    setGroups([]);
    setSelected(new Set());
    setActiveKey(null);
    setBatch(null);
    setNotice(null);
  }, []);

  const toggleCollapse = useCallback((id: string) => {
    setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, collapsed: !g.collapsed } : g)));
  }, []);

  const toggleForceOcr = useCallback(
    (page: PageItem) => {
      if (busy) {
        setNotice({ text: '正在识别中，先点主按钮「取消」再切换这一页的来源' });
        return;
      }
      const next = !page.forceOcr;
      patchPage(page.key, { forceOcr: next });
      // 只切标记不重跑的话，用户会以为按钮没反应：直接按新选择跑这一页
      void run([{ ...page, forceOcr: next, status: 'idle' }]);
    },
    [busy, patchPage, run]
  );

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
    async (format: 'md' | 'html' | 'docx') => {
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
        // 导出的页数少于文件总页数时，成功提示必须带上范围（G2）
        setNotice({ kind: 'info', text: `已导出 ${r.path}${exportRangeNote(groups, pages)}`, path: r.path });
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
        case 'clear-list':
          if (groups.length > 0) setConfirmClear(true);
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
    [pickFiles, doExport, groups.length]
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
            <select value={preset} onChange={(e) => setPreset(e.target.value)}>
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
              title="实测：短页并发无收益（固定开销主导），长输出/大页才有 1.6 倍左右"
            >
              <option value={1}>1 — 默认</option>
              <option value={2}>2 — 大页/长表格</option>
              <option value={4}>4 — 大批量大页，约 8G 显存</option>
            </select>
          </label>

          {task === 'kie' && (
            <button className="ghost" onClick={() => setShowSchema((v) => !v)}>
              {showSchema ? '收起 schema' : '字段 schema'}
            </button>
          )}

          <button
            className={busy ? 'danger' : 'primary'}
            onClick={() => (busy ? cancel() : void run())}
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

        <div className="server-group">
          {batch && (
            <span className="batch">
              识别中 {batch.done.size}/{batch.keys.length}
              {batch.keys.length > batch.done.size ? ` · 剩 ${batch.keys.length - batch.done.size}` : ''}
            </span>
          )}
          <div className={`server ${server.state}`}>
            {server.state === 'idle' && '服务未启动'}
            {server.state === 'starting' && (server.message ?? '加载模型…')}
            {server.state === 'restarting' && '切换预设，重启服务…'}
            {server.state === 'ready' && `服务就绪 · ${server.preset}`}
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
      {loading && <div className="banner info">{loading}</div>}
      {notice && (
        <div className={`banner ${notice.kind ?? 'warn'}`}>
          {notice.text}
          {notice.path && (
            <button className="inline-action" onClick={() => void api.reveal(notice.path)}>
              打开所在文件夹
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
          registerScroll={regFiles}
          onActivate={activateAndFocus}
          onToggleSelect={toggleSelect}
          onSelectAll={selectAll}
          onSelectGroup={(g, on) => setSelected((prev) => selectGroup(prev, g, on))}
          onToggleCollapse={toggleCollapse}
          onRunGroup={(g) => runOrWarn(planScope(groups, selected, 'group', task, preset, g.id).targets)}
          onRunPage={(p) => runOrWarn([p])}
          onToggleForceOcr={toggleForceOcr}
          onRemovePage={(p) => removePage(p.key)}
          onRemoveGroup={(g) => removeGroup(g.id)}
        />
        <PreviewStack
          groups={groups}
          activeKey={activeKey}
          task={task}
          preset={preset}
          busy={busy}
          registerScroll={regPreview}
          onActivate={(k) => activateIn(k, 'preview')}
          onRerun={(p) => runOrWarn([p])}
        />
        <ResultStack
          groups={groups}
          activeKey={activeKey}
          task={task}
          preset={preset}
          busy={busy}
          registerScroll={regResult}
          onActivate={(k) => activateIn(k, 'result')}
          onRerun={(p) => runOrWarn([p])}
        />
      </main>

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
