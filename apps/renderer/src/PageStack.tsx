/**
 * 中栏与右栏：按页堆叠的连续视图（docs/compose/spec/usability.md S2.5）。
 *
 * 两栏的 section 一一对应 —— 右栏对没有结果的页也渲染占位块，
 * 否则「滚到第几页」在两栏里会指向不同的东西，滚动联动就无从对齐。
 */
import { useMemo, useState } from 'react';
import { MarkdownView } from './MarkdownView';
import { isStale, visibleBlocks, type FileGroup, type PageItem, type PageResult } from './session';

export interface StackProps {
  groups: FileGroup[];
  activeKey: string | null;
  task: string;
  preset: string;
  busy: boolean;
  registerScroll: (el: HTMLElement | null) => void;
  onActivate: (key: string) => void;
  onRerun: (page: PageItem) => void;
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
        <span key={c} className={`chip${c === '需重跑' ? ' warn' : ''}`}>
          {c}
        </span>
      ))}
      {page.status === 'running' && <span className="page-pulse" title="这一页正在识别" />}
      {children}
    </header>
  );
}

export function PreviewStack(props: StackProps) {
  const blocks = useMemo(() => visibleBlocks(props.groups), [props.groups]);

  return (
    <section className="stack">
      <div className="stack-scroll" ref={props.registerScroll}>
        {blocks.length === 0 && <div className="empty">没有可预览的页</div>}
        {blocks.map(({ group, page }) => (
          <section
            key={page.key}
            data-key={page.key}
            className={`page-block preview-block${page.key === props.activeKey ? ' active' : ''}`}
            onClick={() => props.onActivate(page.key)}
          >
            <PageHead group={group} page={page} task={props.task} preset={props.preset} />
            {page.dataUrl ? (
              <img src={page.dataUrl} alt={blockTitle(group, page)} loading="lazy" decoding="async" />
            ) : (
              <div className="page-empty">{group.loading ? '这一页还在渲染' : '没有位图可预览'}</div>
            )}
          </section>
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
}: {
  group: FileGroup;
  page: PageItem;
  task: string;
  preset: string;
  busy: boolean;
  onRerun: (page: PageItem) => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const result = page.result;
  const stale = isStale(page, task, preset);

  return (
    <>
      <PageHead group={group} page={page} task={task} preset={preset}>
        <span className="page-acts">
          {result && result.json !== undefined && (
            <button className="ghost" onClick={() => setShowRaw((v) => !v)}>
              {showRaw ? '显示正文' : '显示 JSON'}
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
            {result.json !== undefined && !showRaw ? (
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
      <div className="stack-scroll" ref={props.registerScroll}>
        {blocks.length === 0 && <div className="empty">识别结果会显示在这里</div>}
        {blocks.map(({ group, page }) => (
          <section
            key={page.key}
            data-key={page.key}
            className={`page-block result-block${page.key === props.activeKey ? ' active' : ''}`}
            onClick={() => props.onActivate(page.key)}
          >
            <ResultBlock
              group={group}
              page={page}
              task={props.task}
              preset={props.preset}
              busy={props.busy}
              onRerun={props.onRerun}
            />
          </section>
        ))}
      </div>
    </section>
  );
}
