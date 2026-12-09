/**
 * 三栏滚动联动（docs/compose/spec/usability.md S2.5）。
 *
 * 规则只有一条：**页首对齐**。谁在滚动，就用它的参考线（可视区顶 + 8px）算出当前是第几页，
 * 然后把另外两栏滚到同一页的 section 顶部。左栏是列表，只在目标行不可见时才挪，避免列表自己抖。
 *
 * 防回环靠「预期滚动位置」：程序化设置 scrollTop 前记下目标值，
 * 该栏下一次 scroll 事件若正好落在这个值附近，说明是自己造成的，直接忽略。
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';

export type Column = 'files' | 'preview' | 'result';
const COLUMNS: Column[] = ['files', 'preview', 'result'];

export interface ScrollSync {
  register: (col: Column) => (el: HTMLElement | null) => void;
  /**
   * 用户显式导航（点击 / 键盘 / 新文件入列）：三栏一起对齐过去。
   * `except` 用于「点哪一栏就不要再挪它」——点中右侧某页的中段时不该把它顶到页首。
   */
  focus: (key: string, except?: Column) => void;
}

function findNode(el: HTMLElement, key: string): HTMLElement | null {
  for (const n of el.querySelectorAll<HTMLElement>('[data-key]')) if (n.dataset.key === key) return n;
  return null;
}

/** 参考线落在哪个 section 里，就算哪一页是当前页 */
function keyAt(el: HTMLElement): string | null {
  const nodes = el.querySelectorAll<HTMLElement>('[data-key]');
  if (nodes.length === 0) return null;
  const ref = el.getBoundingClientRect().top + 8;
  let candidate = nodes[0].dataset.key ?? null;
  for (const n of nodes) {
    if (n.getBoundingClientRect().top > ref) break;
    candidate = n.dataset.key ?? candidate;
  }
  return candidate;
}

export function useScrollSync(activeKey: string | null, onActivate: (key: string) => void): ScrollSync {
  const cols = useRef<Record<Column, HTMLElement | null>>({ files: null, preview: null, result: null });
  const listeners = useRef<Record<Column, ((e: Event) => void) | null>>({ files: null, preview: null, result: null });
  const expected = useRef<Record<Column, number | null>>({ files: null, preview: null, result: null });
  const raf = useRef<Record<Column, number>>({ files: 0, preview: 0, result: 0 });
  const active = useRef<string | null>(activeKey);
  const activate = useRef(onActivate);

  useEffect(() => {
    activate.current = onActivate;
  }, [onActivate]);
  useEffect(() => {
    active.current = activeKey;
  }, [activeKey]);

  const align = useCallback((col: Column, key: string, onlyIfOut = false) => {
    const el = cols.current[col];
    if (!el) return;
    const node = findNode(el, key);
    if (!node) return;
    const elRect = el.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();
    if (onlyIfOut && nodeRect.top >= elRect.top + 4 && nodeRect.bottom <= elRect.bottom - 4) return;
    // 列表行顶对齐会贴着边，留 8px 呼吸；文档 section 则严格贴顶（页头是 sticky 的）
    const delta = nodeRect.top - elRect.top - (col === 'files' ? 8 : 0);
    if (Math.abs(delta) < 2) return;
    el.scrollTop = Math.max(0, el.scrollTop + delta);
    // 记「实际落点」而不是「请求值」：目标栏更短时会被 clamp，
    // 按请求值比对就会把这次程序化滚动当成用户滚动，反过来驱动别的栏
    expected.current[col] = el.scrollTop;
  }, []);

  const handle = useCallback(
    (col: Column) => {
      const el = cols.current[col];
      if (!el) return;
      const want = expected.current[col];
      if (want !== null) {
        // 自己造成的那一次，忽略；若用户中途插手（值对不上），当作用户滚动照常处理
        if (Math.abs(el.scrollTop - want) <= 2) {
          expected.current[col] = null;
          return;
        }
        expected.current[col] = null;
      }
      const key = keyAt(el);
      if (!key || key === active.current) return;
      active.current = key;
      activate.current(key);
      for (const other of COLUMNS) if (other !== col) align(other, key, other === 'files');
    },
    [align]
  );

  const register = useCallback(
    (col: Column) => (el: HTMLElement | null) => {
      // ref 回调每次渲染都会换身份：先摘掉挂在旧元素上的监听，否则会越攒越多
      const prevEl = cols.current[col];
      const prevOn = listeners.current[col];
      if (prevEl && prevOn) prevEl.removeEventListener('scroll', prevOn);
      listeners.current[col] = null;
      cols.current[col] = el;
      if (!el) return;
      const onScroll = () => {
        if (raf.current[col]) return;
        raf.current[col] = requestAnimationFrame(() => {
          raf.current[col] = 0;
          handle(col);
        });
      };
      listeners.current[col] = onScroll;
      el.addEventListener('scroll', onScroll, { passive: true });
    },
    [handle]
  );

  const focus = useCallback(
    (key: string, except?: Column) => {
      active.current = key;
      // 等 React 把这批 DOM 提交完再对齐（新入列的页此刻还没挂载）
      requestAnimationFrame(() => {
        for (const col of COLUMNS) if (col !== except) align(col, key, col === 'files');
      });
    },
    [align]
  );

  return useMemo(() => ({ register, focus }), [register, focus]);
}
