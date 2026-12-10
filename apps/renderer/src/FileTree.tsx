/**
 * 左栏：文件组树（docs/compose/spec/usability.md S2.2）。
 *
 * 组头承担文件名、整组进度、整组勾选与整组识别；页行只放页内区分信息（`p3`），
 * 这样多个文件同时在列表里时，边界一眼可见 —— 原来是每行都重复文件名还被截断。
 */
import { useEffect, useRef } from 'react';
import {
  groupSelection,
  groupStats,
  isStale,
  sampleUnstable,
  usesTextLayer,
  type FileGroup,
  type GroupStats,
  type PageItem,
} from './session';

/** 三态 checkbox：`indeterminate` 只能通过 DOM 设置 */
function TriCheckbox({
  checked,
  partial,
  title,
  onChange,
}: {
  checked: boolean;
  partial: boolean;
  title: string;
  onChange: (on: boolean, shift: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = partial;
  }, [partial]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="tri"
      checked={checked}
      title={title}
      onChange={(e) => onChange(e.target.checked, (e.nativeEvent as MouseEvent).shiftKey === true)}
      onClick={(e) => e.stopPropagation()}
    />
  );
}

export interface FileTreeProps {
  groups: FileGroup[];
  activeKey: string | null;
  selected: Set<string>;
  task: string;
  preset: string;
  busy: boolean;
  /** 本批识别的完成情况，用于组头与顶部显示「识别中 3/12」 */
  batch: { keys: string[]; done: Set<string> } | null;
  /** 结果区搜索命中的页（G21）：命中页在列表里也要标出来 */
  hits?: Set<string>;
  registerScroll: (el: HTMLElement | null) => void;
  onActivate: (key: string) => void;
  onToggleSelect: (key: string, shift: boolean) => void;
  onSelectAll: (on: boolean) => void;
  onSelectGroup: (group: FileGroup, on: boolean) => void;
  onToggleCollapse: (groupId: string) => void;
  onRunGroup: (group: FileGroup) => void;
  onRunPage: (page: PageItem) => void;
  /** 切换这一页的来源：用 PDF 文本层 / 整页走模型 */
  onTogglePageMode: (page: PageItem) => void;
  /** 全局「文本层」开关：决定没有单独指定来源的页走哪条路 */
  textLayerMode: boolean;
  onRemovePage: (page: PageItem) => void;
  onRemoveGroup: (group: FileGroup) => void;
}

function statusLabel(p: PageItem, task: string, preset: string): string {
  if (p.status === 'running') return '识别中';
  if (p.status === 'loading') return '准备中';
  if (p.error) return '失败';
  if (p.status === 'done' && p.result) return `${isStale(p, task, preset) ? '需重跑 · ' : ''}${p.result.summary.chars} 字`;
  return '待识别';
}

function batchLine(group: FileGroup, batch: FileTreeProps['batch']): string | null {
  if (!batch) return null;
  let total = 0;
  let done = 0;
  for (const p of group.pages) {
    if (!batch.keys.includes(p.key)) continue;
    total++;
    if (batch.done.has(p.key)) done++;
  }
  return total > 0 ? `识别中 ${done}/${total}` : null;
}

/**
 * 组头第二行。截断必须在组头上说出来，而不是只闪一条提示 ——
 * 用户关掉提示后还要能看见「这本 300 页的书只载入了 200 页」（G2）。
 */
function groupStatus(g: FileGroup, stats: GroupStats, running: string | null): string {
  if (g.error) return '打开失败';
  if (g.loading) return `渲染中 ${g.loading.done}${g.loading.total ? `/${g.loading.total}` : ''}`;
  if (running) return running;
  const loaded = g.truncated && g.totalPages ? `共 ${g.totalPages} 页，只载入前 ${g.pages.length} 页 · ` : '';
  return `${loaded}${stats.done}/${stats.total} 页${stats.failed ? ` · 失败 ${stats.failed}` : ''}${
    stats.stale && !stats.failed ? ` · 需重跑 ${stats.stale}` : ''
  }${stats.unstable ? ` · 不稳 ${stats.unstable}` : ''}`;
}

export function FileTree(props: FileTreeProps) {
  const { groups, activeKey, selected, task, preset, busy, batch } = props;
  const totalPages = groups.reduce((n, g) => n + g.pages.length, 0);
  // 勾选框只覆盖「可见页」：折叠组里的页 Ctrl+A 也选不到，两者口径必须一致，
  // 否则折叠时会出现「全选后仍是半选」的怪状态
  const visible = groups.filter((g) => !g.collapsed).flatMap((g) => g.pages);
  const selectedCount = visible.filter((p) => selected.has(p.key)).length;

  return (
    <aside className="files">
      <div className="files-head">
        <TriCheckbox
          checked={visible.length > 0 && selectedCount === visible.length}
          partial={selectedCount > 0 && selectedCount < visible.length}
          title="全选 / 取消全选所有可见页（Ctrl+A）"
          onChange={(on) => props.onSelectAll(on)}
        />
        <span className="files-count">
          {totalPages} 页 · {groups.length} 个文件
        </span>
        {selectedCount > 0 && <span className="files-selected">已选 {selectedCount}</span>}
      </div>

      <div className="files-list" ref={props.registerScroll}>
        {groups.length === 0 && (
          <div className="empty">
            <p>拖入图片或 PDF，或点「打开文件」</p>
            <p className="hint">支持 png / jpg / webp / bmp / tiff / pdf</p>
          </div>
        )}

        {groups.map((g) => {
          const stats = groupStats(g, task, preset);
          const sel = groupSelection(selected, g);
          const running = batchLine(g, batch);
          const groupRunLabel = stats.pending > 0 ? `识别 ${stats.pending}` : `重跑 ${stats.total}`;
          return (
            <div className={`group${g.collapsed ? ' collapsed' : ''}`} key={g.id}>
              <div className="group-head" title={g.path}>
                <button
                  className="chev"
                  title={g.collapsed ? '展开' : '折叠'}
                  onClick={() => props.onToggleCollapse(g.id)}
                  aria-expanded={!g.collapsed}
                >
                  {g.collapsed ? '▸' : '▾'}
                </button>
                <TriCheckbox
                  checked={sel.all}
                  partial={sel.partial}
                  title="选中这个文件的所有页"
                  onChange={(on) => props.onSelectGroup(g, on)}
                />
                <span className="thumb">
                  {g.pages[0]?.dataUrl ? <img src={g.pages[0].dataUrl} alt="" /> : <span className="ph">{g.name.slice(0, 1)}</span>}
                </span>
                <span className="info">
                  <span className="name">{g.name}</span>
                  <span className={`status${g.error ? ' err' : ''}`}>
                    {groupStatus(g, stats, running)}
                  </span>
                </span>
                <span className="acts">
                  <button
                    title={busy ? '正在识别中，先点工具栏「取消」' : `${groupRunLabel}（只处理这个文件）`}
                    disabled={stats.total === 0}
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onRunGroup(g);
                    }}
                  >
                    {stats.pending > 0 ? '识' : '↻'}
                  </button>
                  <button
                    title="移除这个文件"
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onRemoveGroup(g);
                    }}
                  >
                    ×
                  </button>
                </span>
              </div>

              {!g.collapsed &&
                g.pages.map((p) => {
                  const stale = isStale(p, task, preset);
                  const hit = props.hits?.has(p.key) ?? false;
                  // 二次采样两次结果差得多：这一页最该人工核对，必须在列表里就看得见，
                  // 而不是滚到右栏才发现
                  const unstable = sampleUnstable(p, task, preset);
                  return (
                    <div
                      key={p.key}
                      data-key={p.key}
                      className={`file ${p.key === activeKey ? 'active' : ''} ${p.status}${hit ? ' hit' : ''}${
                        unstable === null ? '' : ' unstable'
                      }`}
                      onClick={() => props.onActivate(p.key)}
                      title={`${g.path}${p.pageNo ? ` 第 ${p.pageNo} 页` : ''}${hit ? '（命中搜索）' : ''}${
                        unstable === null
                          ? ''
                          : `（二次采样一致性 ${Math.round(unstable * 100)}%，同一页两次结果差异较大，建议核对）`
                      }`}
                    >
                      <TriCheckbox
                        checked={selected.has(p.key)}
                        partial={false}
                        title="选中这一页（Shift 连选）"
                        onChange={(_on, shift) => props.onToggleSelect(p.key, shift)}
                      />
                      <span className="thumb">
                        {p.dataUrl ? <img src={p.dataUrl} alt="" /> : <span className="ph">{p.name.slice(0, 1)}</span>}
                      </span>
                      <span className="info">
                        <span className="name">{p.pageNo ? `第 ${p.pageNo} 页` : p.name}</span>
                        <span className={`status${stale ? ' stale' : ''}`}>
                          {unstable !== null && (
                            <span className="unstable-tag" aria-label="二次采样差异大">
                              不稳 {Math.round(unstable * 100)}%
                            </span>
                          )}
                          {p.textLayerFallback && (
                            <span className="fallback-tag" title={`文本层不可用，已改整页识别：${p.textLayerFallback}`}>
                              转 OCR
                            </span>
                          )}
                          <span className="status-text">
                            {hit ? '命中 · ' : ''}
                            {statusLabel(p, task, preset)}
                          </span>
                        </span>
                      </span>
                      <span className="acts">
                        {/* PDF 页才有「用文本层/走模型」这个选择。默认模式关着时这些页还没有
                            文本层数据，但按钮要照常出现：点它就是「这一页改用文本层」，
                            数据在做这个决定时按需抽取（抽不到会明确告诉用户） */}
                        {(p.pageNo !== undefined || p.textLayer) && (
                          <button
                            title={
                              usesTextLayer(p, props.textLayerMode)
                                ? '这一页当前用 PDF 文本层拼正文，点击改成整页模型识别并重跑'
                                : '这一页当前走整页模型识别，点击改成用 PDF 文本层并重跑'
                            }
                            className={usesTextLayer(p, props.textLayerMode) ? 'on' : undefined}
                            onClick={(e) => {
                              e.stopPropagation();
                              props.onTogglePageMode(p);
                            }}
                          >
                            {usesTextLayer(p, props.textLayerMode) ? '文' : '模'}
                          </button>
                        )}
                        <button
                          title={busy ? '正在识别中，先点工具栏「取消」' : '重新识别这一页'}
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onRunPage(p);
                          }}
                        >
                          ↻
                        </button>
                        <button
                          title="移除这一页"
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onRemovePage(p);
                          }}
                        >
                          ×
                        </button>
                      </span>
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
