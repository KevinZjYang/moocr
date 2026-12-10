/**
 * 中栏与右栏：按页堆叠的连续视图（docs/compose/spec/usability.md S2.5）。
 *
 * 两栏的 section 一一对应 —— 右栏对没有结果的页也渲染占位块，
 * 否则「滚到第几页」在两栏里会指向不同的东西，滚动联动就无从对齐。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MarkdownView } from './MarkdownView';
import { isStale, pageRevised, visibleBlocks, type FileGroup, type PageItem, type PageResult } from './session';

export interface StackProps {
  groups: FileGroup[];
  activeKey: string | null;
  task: string;
  preset: string;
  busy: boolean;
  /** 结果区搜索命中的页（G21）：中栏与右栏都要标出来 */
  hits?: Set<string>;
  registerScroll: (el: HTMLElement | null) => void;
  onActivate: (key: string) => void;
  onRerun: (page: PageItem) => void;
  /** 框选识别（G14）：非 null 时中栏可以拉框，值为要识别的类型 */
  regionTask?: 'table' | 'formula' | null;
  onRegion?: (page: PageItem, rect: { x: number; y: number; width: number; height: number }) => void;
  /** 手工修订（G22） */
  onRevise?: (page: PageItem, markdown: string) => void;
  onRevert?: (page: PageItem) => void;
  /** 结果栏搜索与跳页（S2.3）：只在右栏头部渲染 */
  search?: string;
  hitCount?: number;
  jumpNo?: string;
  onSearch?: (v: string) => void;
  onSubmitSearch?: () => void;
  onJumpNo?: (v: string) => void;
  onSubmitJump?: () => void;
}

function fmtMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function pageMeta(result: PageResult): string[] {
  const t = result.timings;
  // 缓存命中时 timings 是首次识别的，报出来会误导，只留字数
  if (result.cached) {
    return ['缓存命中', `${result.summary.chars} 字`, result.summary.tables ? `${result.summary.tables} 表` : null].filter(
      Boolean
    ) as string[];
  }
  return [
    `总耗时 ${fmtMs(t.wallMs)}`,
    t.promptTokens !== null ? `输入 ${t.promptTokens} tok${t.cachedTokens ? `（缓存 ${t.cachedTokens}）` : ''}` : null,
    t.predictedTokens !== null ? `输出 ${t.predictedTokens} tok` : null,
    `${result.summary.chars} 字`,
    result.summary.tables ? `${result.summary.tables} 表` : null,
    result.attempts.length > 1 ? `重试 ${result.attempts.length - 1} 次` : null,
    // 自动选档 / 升档后这一页实际用的档位（G13/G9）：不写出来用户没法判断该不该信这一页
    result.preset ? `档位 ${result.preset}` : null,
  ].filter(Boolean) as string[];
}

function blockTitle(group: FileGroup, page: PageItem): string {
  return page.pageNo ? `${group.name} · 第 ${page.pageNo} 页` : group.name;
}

function stateChips(page: PageItem, task: string, preset: string): string[] {
  const chips: string[] = [];
  if (page.status === 'running') chips.push('识别中');
  else if (page.error) chips.push('失败');
  else if (page.status === 'done' && page.result) {
    if (isStale(page, task, preset)) chips.push('需重跑');
    if (page.result.source === 'textlayer') chips.push('文本层');
    if (page.result.cached) chips.push('缓存');
    // 页级风险（G8）：高风险的页值得人看一眼，不标出来用户只能靠运气
    if (page.result.risk?.level === 'high') chips.push('风险高');
    else if (page.result.risk?.level === 'watch') chips.push('留意');
    if (pageRevised(page)) chips.push('已修订');
  } else chips.push('待识别');
  return chips;
}

/** 页头（中栏与右栏共用）：文件名与页号、状态徽标、正在识别时的进度条 */
function PageHead({ group, page, task, preset, children }: {
  group: FileGroup;
  page: PageItem;
  task: string;
  preset: string;
  children?: React.ReactNode;
}) {
  return (
    <header className="page-head">
      <span className="page-title" title={group.path}>
        {blockTitle(group, page)}
      </span>
      {stateChips(page, task, preset).map((c) => (
        <span key={c} className={`chip${c === '需重跑' || c === '风险高' ? ' warn' : ''}`}>
          {c}
        </span>
      ))}
      {page.status === 'running' && <span className="page-pulse" title="这一页正在识别" />}
      {children}
    </header>
  );
}

type Box = { x: number; y: number; w: number; h: number };

/**
 * 一页预览块。
 *
 * 拉框（G14）必须在本块内部算坐标：框是相对**显示尺寸**画的，
 * 而模型要的是**原图像素**坐标，两者差一个缩放比。放在块里才能直接拿
 * 图片容器的 boundingRect 换算，不用把 DOM 尺寸往上层传。
 */
function PreviewBlock({
  group,
  page,
  active,
  task,
  preset,
  regionTask,
  onActivate,
  onRegion,
}: {
  group: FileGroup;
  page: PageItem;
  active: boolean;
  task: string;
  preset: string;
  regionTask?: 'table' | 'formula' | null;
  onActivate: () => void;
  onRegion?: StackProps['onRegion'];
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const anchor = useRef<{ x: number; y: number } | null>(null);
  const live = useRef<Box | null>(null);
  const [drag, setDrag] = useState<Box | null>(null);

  const at = (e: React.MouseEvent): { x: number; y: number; rect: DOMRect } | null => {
    const el = box.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top, rect };
  };

  const down = (e: React.MouseEvent) => {
    if (!regionTask || e.button !== 0) return;
    const p = at(e);
    if (!p) return;
    e.preventDefault();
    e.stopPropagation();
    anchor.current = { x: p.x, y: p.y };
    live.current = { x: p.x, y: p.y, w: 0, h: 0 };
    setDrag(live.current);
  };

  const move = (e: React.MouseEvent) => {
    const a = anchor.current;
    if (!a) return;
    const p = at(e);
    if (!p) return;
    live.current = {
      x: Math.min(a.x, p.x),
      y: Math.min(a.y, p.y),
      w: Math.abs(p.x - a.x),
      h: Math.abs(p.y - a.y),
    };
    setDrag(live.current);
  };

  const up = () => {
    const a = anchor.current;
    const d = live.current;
    anchor.current = null;
    live.current = null;
    setDrag(null);
    if (!a || !d || !box.current) return;
    // 太小的框多半是误点：裁出来只有几个像素，送给模型也只会得到噪声
    if (d.w < 12 || d.h < 12) return;
    const shown = box.current.getBoundingClientRect();
    const naturalW = page.width || shown.width;
    const naturalH = page.height || shown.height;
    const sx = naturalW / shown.width;
    const sy = naturalH / shown.height;
    onRegion?.(page, {
      x: Math.round(d.x * sx),
      y: Math.round(d.y * sy),
      width: Math.round(d.w * sx),
      height: Math.round(d.h * sy),
    });
  };

  return (
    <section
      data-key={page.key}
      className={`page-block preview-block${active ? ' active' : ''}${regionTask ? ' region-mode' : ''}`}
      onClick={onActivate}
    >
      <PageHead group={group} page={page} task={task} preset={preset} />
      <div
        className="page-canvas"
        ref={box}
        onMouseDown={down}
        onMouseMove={move}
        onMouseUp={up}
        onMouseLeave={up}
      >
        {page.dataUrl ? (
          <img src={page.dataUrl} alt={blockTitle(group, page)} loading="lazy" decoding="async" draggable={false} />
        ) : (
          <div className="page-empty">
            {page.needsBitmap
              ? '这一页的位图按需渲染：选中它就会渲出来（G24）'
              : group.loading
                ? '这一页还在渲染'
                : '没有位图可预览'}
          </div>
        )}
        {drag && drag.w > 0 && (
          <div className="region-box" style={{ left: drag.x, top: drag.y, width: drag.w, height: drag.h }} />
        )}
        {page.regionResult && (
          <div className="region-note">
            已框选{page.regionResult.task === 'table' ? '表格' : '公式'}：输入{' '}
            {page.regionResult.promptTokens ?? '?'} tok（整页进模型通常要几千）
          </div>
        )}
      </div>
    </section>
  );
}

/** 一次滚轮手势只翻一页：手势里的连续事件靠这个时间窗合并掉 */
const WHEEL_STEP_MS = 320;
/** 滚动停下多久算「停稳」，再补一次对齐 */
const SETTLE_MS = 140;

export function PreviewStack(props: StackProps) {
  const blocks = useMemo(() => visibleBlocks(props.groups), [props.groups]);
  const scrollEl = useRef<HTMLDivElement | null>(null);
  const lastStep = useRef(0);
  const settle = useRef(0);
  const { registerScroll } = props;

  /**
   * 把落点对回最近的页首。
   *
   * CSS 吸附只在滚动时重算：结果更新、窗口缩放这些「内容变了但没人滚动」的场合，
   * 中栏会停在两页交界处（实测一页 952px 时停在 3330），一页一屏就破了。
   * 滚轮与联动本来只产生页首落点，所以这里只补漏，不会跟它们抢。
   */
  const snapToPage = useCallback(() => {
    const el = scrollEl.current;
    if (!el) return;
    const step = el.querySelector<HTMLElement>('.preview-block')?.offsetHeight || el.clientHeight;
    if (step <= 0) return;
    const off = el.scrollTop % step;
    if (off <= 2 || step - off <= 2) return;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = Math.min(max, Math.round(el.scrollTop / step) * step);
  }, []);

  const scheduleSnap = useCallback(() => {
    window.clearTimeout(settle.current);
    settle.current = window.setTimeout(snapToPage, SETTLE_MS);
  }, [snapToPage]);

  // 滚轮自己接管：交给浏览器的吸附时，滚动量得过半屏才会翻页，
  // 一格滚轮（约 100px）会原样弹回来，看起来就是「滚不动」。
  // React 的 onWheel 是挂在根上的 passive 监听，preventDefault 不生效，只能原生挂；
  // 监听跟着元素走：元素被重建时旧的必须摘掉，否则滚轮会静默失效。
  const onWheel = useCallback((e: WheelEvent) => {
    const el = scrollEl.current;
    if (!el) return;
    if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY) || Math.abs(e.deltaY) < 1) return;
    e.preventDefault();
    const now = performance.now();
    if (now - lastStep.current < WHEEL_STEP_MS) return;
    lastStep.current = now;
    const step = el.querySelector<HTMLElement>('.preview-block')?.offsetHeight || el.clientHeight;
    if (step <= 0) return;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const next = Math.round(el.scrollTop / step) + (e.deltaY > 0 ? 1 : -1);
    el.scrollTop = Math.min(max, Math.max(0, next * step));
  }, []);

  const setScroll = useCallback(
    (el: HTMLDivElement | null) => {
      const prev = scrollEl.current;
      if (prev && prev !== el) {
        prev.removeEventListener('wheel', onWheel);
        prev.removeEventListener('scroll', scheduleSnap);
      }
      scrollEl.current = el;
      if (el) {
        el.addEventListener('wheel', onWheel, { passive: false });
        el.addEventListener('scroll', scheduleSnap, { passive: true });
      }
      registerScroll(el);
    },
    [onWheel, registerScroll, scheduleSnap]
  );

  // 窗口尺寸一变，块高跟着变，原来的落点就不再是页首
  useEffect(() => {
    window.addEventListener('resize', scheduleSnap);
    return () => {
      window.removeEventListener('resize', scheduleSnap);
      window.clearTimeout(settle.current);
    };
  }, [scheduleSnap]);

  return (
    <section className="stack">
      {/* 左右两栏都有栏头，中栏少了这一条会让三栏的内容起点错开一截 */}
      <div className="col-head">
        <span className="col-head-title">原图</span>
      </div>
      <div className="stack-scroll" ref={setScroll}>
        {blocks.length === 0 && <div className="empty">没有可预览的页</div>}
        {props.regionTask && blocks.length > 0 && (
          <div className="region-hint">
            拉框选中要识别的{props.regionTask === 'table' ? '表格' : '公式'}区域：只把框里那块送给模型，token 远低于整页
          </div>
        )}
        {blocks.map(({ group, page }) => (
          <PreviewBlock
            key={page.key}
            group={group}
            page={page}
            active={page.key === props.activeKey}
            task={props.task}
            preset={props.preset}
            regionTask={props.regionTask}
            onActivate={() => props.onActivate(page.key)}
            onRegion={props.onRegion}
          />
        ))}
      </div>
    </section>
  );
}

function ResultBlock({
  group,
  page,
  task,
  preset,
  busy,
  onRerun,
  onRevise,
  onRevert,
}: {
  group: FileGroup;
  page: PageItem;
  task: string;
  preset: string;
  busy: boolean;
  onRerun: (page: PageItem) => void;
  onRevise?: StackProps['onRevise'];
  onRevert?: StackProps['onRevert'];
}) {
  const [showRaw, setShowRaw] = useState(false);
  /** 编辑态的草稿（G22）：只在本地累积，失焦或点「保存」才落成修订 */
  const [draft, setDraft] = useState<string | null>(null);
  const result = page.result;
  const stale = isStale(page, task, preset);

  const commit = () => {
    if (draft !== null && result && draft !== result.markdown) onRevise?.(page, draft);
    setDraft(null);
  };

  return (
    <>
      <PageHead group={group} page={page} task={task} preset={preset}>
        <span className="page-acts">
          {result && result.json !== undefined && (
            <button className="ghost" onClick={() => setShowRaw((v) => !v)}>
              {showRaw ? '显示正文' : '显示 JSON'}
            </button>
          )}
          {result && draft === null && (
            <button
              className="ghost"
              title="直接改这一页的文字，导出会用改过的版本（不改模型输出）"
              onClick={() => setDraft(result.markdown)}
            >
              编辑
            </button>
          )}
          {draft !== null && (
            <button className="ghost" title="保存这一页的改动" onClick={commit}>
              保存
            </button>
          )}
          {pageRevised(page) && (
            <button
              className="ghost"
              title="丢弃这一页的全部手工改动，回到模型原文"
              onClick={() => {
                setDraft(null);
                onRevert?.(page);
              }}
            >
              还原
            </button>
          )}
          {result && (
            <button
              className="ghost"
              title="复制这一页的 Markdown 原文"
              onClick={() => void navigator.clipboard.writeText(result.markdown)}
            >
              复制
            </button>
          )}
          <button
            className="ghost"
            title={busy ? '正在识别中，先点工具栏「取消」' : '重新识别这一页'}
            onClick={() => onRerun(page)}
          >
            ↻
          </button>
        </span>
      </PageHead>

      {!result && (
        <div className={`page-empty${page.error ? ' err' : ''}`}>
          {page.status === 'running'
            ? '识别中…'
            : page.error
              ? `失败：${page.error}`
              : '待识别 —— 选中它后点「识别」，或直接点这一行的 ↻'}
        </div>
      )}

      {result && (
        <>
          <div className="meta">
            {pageMeta(result).map((m) => (
              <span key={m}>{m}</span>
            ))}
          </div>
          {stale && (
            <div className="page-note">
              这份结果用的是 {page.resultPreset} / {page.resultTask}，与当前设置（{preset} / {task}）不同；点 ↻ 按当前设置重跑。
            </div>
          )}
          {result.risk && result.risk.level !== 'ok' && (
            <div className={`page-note${result.risk.level === 'high' ? '' : ' info'}`}>
              {result.risk.level === 'high' ? '这一页可能不可靠' : '这一页值得看一眼'}：{result.risk.reasons.join('；')}
            </div>
          )}
          {result.source === 'textlayer' && (
            <div className="page-note info">
              本页正文来自 PDF 文本层，没有经过模型认字
              {result.patchSummary && result.patchSummary.tables + result.patchSummary.formulas > 0
                ? `；局部 OCR：表格 ${result.patchSummary.tables}、公式 ${result.patchSummary.formulas}`
                : ''}
              。
            </div>
          )}
          {result.warnings.length > 0 && (
            <ul className="warnings">
              {result.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <div className="page-body">
            {draft !== null ? (
              <textarea
                className="editor"
                value={draft}
                spellCheck={false}
                rows={Math.min(30, Math.max(8, draft.split('\n').length + 1))}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={commit}
              />
            ) : result.json !== undefined && !showRaw ? (
              <pre className="json">{JSON.stringify(result.json, null, 2)}</pre>
            ) : (
              <MarkdownView markdown={result.markdown} />
            )}
          </div>
        </>
      )}
    </>
  );
}

export function ResultStack(props: StackProps) {
  const blocks = useMemo(() => visibleBlocks(props.groups), [props.groups]);

  return (
    <section className="stack result-stack">
      {/* 搜索与跳页属于结果栏（S2.3）：它们只作用于结果内容，
          放在文档级工具栏里既占位置又容易和窗口宽度打架 */}
      {props.search !== undefined && (
        <div className="col-head">
          <span className="col-head-title">识别结果</span>
          <span className="find">
            <input
              type="search"
              value={props.search}
              placeholder="搜结果…（回车跳下一处）"
              onChange={(e) => props.onSearch?.(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                props.onSubmitSearch?.();
              }}
            />
            {props.search.trim() !== '' && (
              <span className="find-count" title="命中的可见页数（折叠起来的组不算）">
                {props.hitCount ?? 0}
              </span>
            )}
            <input
              className="jump"
              type="text"
              inputMode="numeric"
              value={props.jumpNo ?? ''}
              placeholder="跳到页"
              title="输入页号后回车：先在本文件里找物理页号，找不到再按可见顺序数"
              onChange={(e) => props.onJumpNo?.(e.target.value.replace(/[^\d]/g, ''))}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                props.onSubmitJump?.();
              }}
            />
          </span>
        </div>
      )}
      <div className="stack-scroll" ref={props.registerScroll}>
        {blocks.length === 0 && <div className="empty">识别结果会显示在这里</div>}
        {blocks.map(({ group, page }) => (
          <section
            key={page.key}
            data-key={page.key}
            className={`page-block result-block${page.key === props.activeKey ? ' active' : ''}${
              props.hits?.has(page.key) ? ' hit' : ''
            }`}
            onClick={() => props.onActivate(page.key)}
          >
            <ResultBlock
              group={group}
              page={page}
              task={props.task}
              preset={props.preset}
              busy={props.busy}
              onRerun={props.onRerun}
              onRevise={props.onRevise}
              onRevert={props.onRevert}
            />
          </section>
        ))}
      </div>
    </section>
  );
}
