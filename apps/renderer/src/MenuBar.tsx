import { useEffect, useRef, useState } from 'react';

export interface MenuEntry {
  kind?: 'item' | 'sep';
  label?: string;
  accel?: string;
  action?: string;
  /** 需要结果才能用的项（导出） */
  needsResult?: boolean;
  /** 需要有文件才能用的项（清空列表：列表里有文件但还没识别时也要能清） */
  needsItems?: boolean;
  /** 当前选中项（主题） */
  checked?: boolean;
}

interface MenuGroup {
  id: string;
  label: string;
  items: MenuEntry[];
}

export type ThemeMode = 'system' | 'light' | 'dark';

const menuFor = (theme: ThemeMode): MenuGroup[] => [
  {
    id: 'file',
    label: '文件',
    items: [
      { label: '打开图片或 PDF…', accel: 'Ctrl+O', action: 'open' },
      { label: '截取屏幕区域…', accel: 'Ctrl+Shift+O', action: 'capture' },
      { kind: 'sep' },
      { label: '导出 Markdown', action: 'export-md', needsResult: true },
      { label: '导出 HTML', action: 'export-html', needsResult: true },
      { label: '导出 Word', action: 'export-docx', needsResult: true },
      { label: '导出表格 Excel', action: 'export-xlsx', needsResult: true },
      { label: '导出表格 CSV', action: 'export-csv', needsResult: true },
      { kind: 'sep' },
      // 组头那个 × 只有悬停才出现，藏得太深：整个文件移出列表需要一个能找得到的入口
      { label: '移除当前文件', action: 'remove-group', needsItems: true },
      { label: '清空列表', action: 'clear-list', needsItems: true },
      { label: '清空识别缓存', action: 'clear-cache' },
      { kind: 'sep' },
      { label: '检查更新…', action: 'check-update' },
      { label: '开机自启（开/关）', action: 'toggle-autostart' },
      { kind: 'sep' },
      { label: '退出', accel: 'Alt+F4', action: 'quit' },
    ],
  },
  {
    id: 'edit',
    label: '编辑',
    items: [
      { label: '撤销', accel: 'Ctrl+Z', action: 'edit-undo' },
      { label: '重做', accel: 'Ctrl+Shift+Z', action: 'edit-redo' },
      { kind: 'sep' },
      { label: '剪切', accel: 'Ctrl+X', action: 'edit-cut' },
      { label: '复制', accel: 'Ctrl+C', action: 'edit-copy' },
      { label: '粘贴', accel: 'Ctrl+V', action: 'edit-paste' },
      { label: '全选', accel: 'Ctrl+A', action: 'edit-selectall' },
    ],
  },
  {
    id: 'view',
    label: '视图',
    items: [
      { label: '重新加载', accel: 'Ctrl+R', action: 'reload' },
      { label: '开发者工具', accel: 'F12', action: 'devtools' },
      { kind: 'sep' },
      { label: '放大', accel: 'Ctrl+=', action: 'zoom-in' },
      { label: '缩小', accel: 'Ctrl+-', action: 'zoom-out' },
      { label: '实际大小', accel: 'Ctrl+0', action: 'zoom-reset' },
      { kind: 'sep' },
      { label: '全屏', accel: 'F11', action: 'fullscreen' },
      { kind: 'sep' },
      { label: '主题 · 跟随系统', action: 'theme-system', checked: theme === 'system' },
      { label: '主题 · 浅色', action: 'theme-light', checked: theme === 'light' },
      { label: '主题 · 深色', action: 'theme-dark', checked: theme === 'dark' },
    ],
  },
  {
    id: 'help',
    label: '帮助',
    items: [
      { label: '运行时与模型…', action: 'runtime' },
      { kind: 'sep' },
      // 开源项目的地址直接露在菜单里：检查更新失败时用户至少能自己去看
      { label: '项目主页（GitHub）', action: 'open-project' },
      { label: '发布页（下载与更新）', action: 'open-releases' },
      { kind: 'sep' },
      { label: '关于墨客', action: 'about' },
    ],
  },
];

export function MenuBar({
  onAction,
  hasResult,
  hasItems,
  theme,
}: {
  onAction: (action: string) => void;
  hasResult: boolean;
  hasItems: boolean;
  theme: ThemeMode;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const MENUS = menuFor(theme);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const blocked = (entry: MenuEntry): boolean =>
    (!!entry.needsResult && !hasResult) || (!!entry.needsItems && !hasItems);

  const fire = (entry: MenuEntry) => {
    setOpen(null);
    if (entry.action && !blocked(entry)) onAction(entry.action);
  };

  return (
    <div className="titlebar" ref={barRef}>
      <div className="tb-brand">
        <span className="dot" />
        墨客
      </div>

      <nav className="menus">
        {MENUS.map((g) => (
          <div key={g.id} className={`menu-group${open === g.id ? ' open' : ''}`}>
            <button
              className="menu-title"
              onClick={() => setOpen((o) => (o === g.id ? null : g.id))}
              onMouseEnter={() => open && setOpen(g.id)}
            >
              {g.label}
            </button>
            {open === g.id && (
              <div className="menu-pop" role="menu">
                {g.items.map((it, i) =>
                  it.kind === 'sep' ? (
                    <div key={i} className="menu-sep" />
                  ) : (
                    <button
                      key={i}
                      className={`menu-item${it.checked ? ' checked' : ''}`}
                      role="menuitemradio"
                      aria-checked={!!it.checked}
                      disabled={blocked(it)}
                      onClick={() => fire(it)}
                    >
                      <span>
                        <span className="tick">{it.checked ? '✓' : ''}</span>
                        {it.label}
                      </span>
                      {it.accel && <span className="accel">{it.accel}</span>}
                    </button>
                  )
                )}
              </div>
            )}
          </div>
        ))}
      </nav>

      <div className="tb-drag" />
      <span className="tb-hint">Xiaomi-OCR-0 · 本地推理</span>
      {/* 开源项目入口放成图标：它比藏在帮助菜单里好找，且不占工具栏宽度 */}
      <button
        className="tb-gh"
        title="项目主页（GitHub）"
        aria-label="打开项目主页"
        onClick={() => onAction('open-project')}
      >
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.4 7.4 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"
          />
        </svg>
      </button>
    </div>
  );
}
