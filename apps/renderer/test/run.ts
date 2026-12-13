/**
 * 渲染进程列表模型的单测：不连网、不碰 DOM，只喂纯数据。
 *   node apps/renderer/test/run.ts
 */
import {
  BITMAP_MAX_ATTEMPTS,
  bitmapRetry,
  exportName,
  exportPages,
  exportRangeNote,
  flattenAll,
  flattenVisible,
  forgetResident,
  groupSelection,
  groupStats,
  isPending,
  isStale,
  jumpTarget,
  labelIndex,
  liveResident,
  matchPages,
  moveActive,
  pageFeature,
  pageKey,
  pageLabel,
  pageRevised,
  pickEviction,
  planScope,
  revertPage,
  restoredStatus,
  revisePage,
  sampleUnstable,
  selectGroup,
  selectRange,
  toggleSelection,
  touchResident,
  usesTextLayer,
  visibleHits,
  type FileGroup,
  type PageItem,
  type PageResult,
} from '../src/session.ts';
import { autoPreset } from '../../../packages/core/src/preset.ts';
import { textLayerFingerprint } from '../src/textlayer-run.ts';
import type { PageText } from '../../../packages/textlayer/src/index.ts';

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : detail);
  }
}

function eq<T>(name: string, actual: T, expected: T): void {
  check(name, Object.is(actual, expected), `实际 ${String(actual)} 期望 ${String(expected)}`);
}

function eqList(name: string, actual: string[], expected: string[]): void {
  check(name, actual.join(',') === expected.join(','), `实际 [${actual.join(',')}] 期望 [${expected.join(',')}]`);
}

function pageResult(markdown = '正文'): PageResult {
  return {
    file: 'x',
    task: 'document',
    markdown,
    summary: { chars: markdown.length, lines: 1, nonEmpty: 1, headings: 0, latexBlocks: 0, inlineLatex: 0, tables: 0 },
    timings: { wallMs: 1, promptTokens: null, cachedTokens: null, predictedTokens: null, prefillTps: null, decodeTps: null },
    attempts: [],
    finishReason: 'stop',
    degenerated: false,
    warnings: [],
  };
}

function page(groupId: string, pageNo: number | undefined, patch: Partial<PageItem> = {}): PageItem {
  return {
    key: pageKey(groupId, pageNo),
    path: groupId,
    label: pageLabel(groupId, pageNo),
    name: pageNo === undefined ? groupId.split(/[\\/]/).pop()! : `p${pageNo}`,
    pageNo,
    status: 'idle',
    ...patch,
  };
}

function group(id: string, pages: PageItem[], patch: Partial<FileGroup> = {}): FileGroup {
  return {
    id,
    path: id,
    name: id.split(/[\\/]/).pop()!,
    kind: pages.length > 1 || pages[0]?.pageNo ? 'pdf' : 'image',
    collapsed: false,
    loading: null,
    pages,
    ...patch,
  };
}

const donePage = (groupId: string, pageNo: number | undefined, task = 'document', preset = 'standard') =>
  page(groupId, pageNo, { status: 'done', result: pageResult(), resultTask: task, resultPreset: preset });

// ── label 唯一性（原来同名 PDF 会串页） ─────────────────────────
console.log('label');
{
  const a = pageLabel('C:\\a\\spec.pdf', 3);
  const b = pageLabel('C:\\b\\spec.pdf', 3);
  check('不同目录的同名 PDF 得到不同 label', a !== b, `${a} / ${b}`);
  eq('页 label 带页号', a, 'C:\\a\\spec.pdf · p3');
  eq('图片 label 就是路径', pageLabel('C:\\a\\x.png'), 'C:\\a\\x.png');
  eq('图片与 PDF 首页不撞', pageLabel('C:\\a\\x.png') === pageLabel('C:\\a\\x.png', 1), false);
}

// ── 可见顺序与折叠 ─────────────────────────────────────────────
console.log('flatten');
{
  const groups = [
    group('C:\\a.pdf', [page('C:\\a.pdf', 1), page('C:\\a.pdf', 2)]),
    group('C:\\b.png', [page('C:\\b.png', undefined)], { kind: 'image' }),
    group('C:\\c.pdf', [page('C:\\c.pdf', 1)], { collapsed: true }),
  ];
  eqList('可见顺序跳过折叠组', flattenVisible(groups).map((p) => p.key), ['C:\\a.pdf#1', 'C:\\a.pdf#2', 'C:\\b.png#0']);
  eq('全部页包含折叠组', flattenAll(groups).length, 4);
  eq('label 索引覆盖折叠组', labelIndex(groups).size, 4);
  eq('label 索引能回指到 key', labelIndex(groups).get('C:\\c.pdf · p1'), 'C:\\c.pdf#1');
}

// ── 过期与待识别 ───────────────────────────────────────────────
console.log('pending');
{
  const fresh = donePage('C:\\a.pdf', 1, 'document', 'standard');
  check('同设置不算过期', !isStale(fresh, 'document', 'standard'));
  check('换预设即过期', isStale(fresh, 'document', 'accurate'));
  check('过期算待识别', isPending(fresh, 'document', 'accurate'));
  check('未识别算待识别', isPending(page('C:\\a.pdf', 2), 'document', 'standard'));
  check('失败算待识别', isPending(page('C:\\a.pdf', 3, { status: 'error' }), 'document', 'standard'));
  check('识别中不算待识别', !isPending(page('C:\\a.pdf', 4, { status: 'running' }), 'document', 'standard'));
}

// ── 组统计 ─────────────────────────────────────────────────────
console.log('stats');
{
  const g = group('C:\\a.pdf', [
    donePage('C:\\a.pdf', 1),
    donePage('C:\\a.pdf', 2, 'document', 'fast'),
    page('C:\\a.pdf', 3, { status: 'error' }),
    page('C:\\a.pdf', 4, { status: 'running' }),
    page('C:\\a.pdf', 5),
  ]);
  const s = groupStats(g, 'document', 'standard');
  eq('总数', s.total, 5);
  eq('完成数', s.done, 2);
  eq('过期数', s.stale, 1);
  eq('失败数', s.failed, 1);
  eq('进行中', s.running, 1);
  eq('待识别（含过期）', s.pending, 3);
  eq('没有不稳页时计数为 0', s.unstable, 0);
}

// ── 文本层：默认不走，单页覆盖优先 ─────────────────────────────
console.log('textlayer mode');
{
  const plain = page('C:\\a.pdf', 1, { status: 'done', result: pageResult(), resultTask: 'document', resultPreset: 'standard' });
  check('全局开关关着时默认走 OCR', !usesTextLayer(plain, false));
  check('全局开关打开后走文本层', usesTextLayer(plain, true));

  const forcedOcr = { ...plain, pageMode: 'ocr' as const };
  check('单页指定 OCR 时压过全局开关', !usesTextLayer(forcedOcr, true));
  const forcedText = { ...plain, pageMode: 'text' as const };
  check('单页指定文本层时压过全局开关', usesTextLayer(forcedText, false));
}

// ── 二次采样差异大的页（左栏标「不稳」） ───────────────────────
console.log('unstable');
{
  const withAgree = (agree: number | undefined, task = 'document', preset = 'standard') => {
    const r = pageResult();
    if (agree !== undefined) r.sampleAgreement = agree;
    return page('C:\\a.pdf', 1, { status: 'done', result: r, resultTask: task, resultPreset: preset });
  };
  eq('低于阈值返回相似度', sampleUnstable(withAgree(0.66), 'document', 'standard'), 0.66);
  eq('等于阈值不算不稳', sampleUnstable(withAgree(0.7), 'document', 'standard'), null);
  eq('高于阈值不算不稳', sampleUnstable(withAgree(0.95), 'document', 'standard'), null);
  eq('没做二次采样不算不稳', sampleUnstable(withAgree(undefined), 'document', 'standard'), null);
  eq('没有结果的页不算不稳', sampleUnstable(page('C:\\a.pdf', 2), 'document', 'standard'), null);
  eq('需重跑的页不叠加不稳', sampleUnstable(withAgree(0.5, 'document', 'fast'), 'document', 'standard'), null);

  const g = group('C:\\a.pdf', [
    withAgree(0.4),
    page('C:\\a.pdf', 2, { status: 'done', result: { ...pageResult(), sampleAgreement: 0.9 }, resultTask: 'document', resultPreset: 'standard' }),
    withAgree(0.6),
  ]);
  eq('组头统计不稳页数', groupStats(g, 'document', 'standard').unstable, 2);
}

// ── 选中 ───────────────────────────────────────────────────────
console.log('selection');
{
  const sel = new Set<string>();
  const one = toggleSelection(sel, 'a');
  check('勾选加入', one.has('a') && !sel.has('a'));
  check('再点取消', !toggleSelection(one, 'a').has('a'));

  const order = [page('C:\\a.pdf', 1), page('C:\\a.pdf', 2), page('C:\\a.pdf', 3), page('C:\\b.png', undefined)];
  const forward = selectRange(new Set(['C:\\b.png#0']), order, 'C:\\a.pdf#1', 'C:\\a.pdf#3');
  eqList('向后范围选中', [...forward].sort(), ['C:\\a.pdf#1', 'C:\\a.pdf#2', 'C:\\a.pdf#3', 'C:\\b.png#0'].sort());
  const backward = selectRange(new Set<string>(), order, 'C:\\a.pdf#3', 'C:\\a.pdf#2');
  eqList('反向范围与正向等价', [...backward].sort(), ['C:\\a.pdf#2', 'C:\\a.pdf#3'].sort());
  eq('未知 key 不改选中', selectRange(new Set<string>(), order, 'nope', 'C:\\a.pdf#1').size, 0);

  const g = group('C:\\a.pdf', [page('C:\\a.pdf', 1), page('C:\\a.pdf', 2)]);
  eq('整组全选', selectGroup(new Set<string>(), g, true).size, 2);
  eq('整组取消', selectGroup(new Set(['C:\\a.pdf#1']), g, false).size, 0);
  const partial = groupSelection(new Set(['C:\\a.pdf#1']), g);
  check('部分选中标记', !partial.all && partial.partial, JSON.stringify(partial));
  const all = groupSelection(new Set(['C:\\a.pdf#1', 'C:\\a.pdf#2']), g);
  check('全选标记', all.all && !all.partial, JSON.stringify(all));
}

// ── 识别范围 ───────────────────────────────────────────────────
console.log('planScope');
{
  const groups = [
    group('C:\\a.pdf', [donePage('C:\\a.pdf', 1), page('C:\\a.pdf', 2), page('C:\\a.pdf', 3, { status: 'running' })]),
    group('C:\\b.png', [page('C:\\b.png', undefined)], { kind: 'image' }),
  ];
  const all = planScope(groups, new Set<string>(), 'all', 'document', 'standard');
  eqList('全部分支排除进行中页', all.pages.map((p) => p.key), ['C:\\a.pdf#1', 'C:\\a.pdf#2', 'C:\\b.png#0']);
  eqList('全部分支只跑待识别', all.pending.map((p) => p.key), ['C:\\a.pdf#2', 'C:\\b.png#0']);
  eqList('targets 等于 pending', all.targets.map((p) => p.key), ['C:\\a.pdf#2', 'C:\\b.png#0']);

  const sel = new Set(['C:\\a.pdf#1', 'C:\\b.png#0']);
  const bySel = planScope(groups, sel, 'selection', 'document', 'standard');
  eqList('选中分支范围', bySel.pages.map((p) => p.key), ['C:\\a.pdf#1', 'C:\\b.png#0']);
  eqList('选中分支只跑待识别的那一个', bySel.targets.map((p) => p.key), ['C:\\b.png#0']);

  const g2 = planScope(groups, new Set<string>(), 'group', 'document', 'standard', 'C:\\a.pdf');
  eqList('指定组只取该组', g2.pages.map((p) => p.key), ['C:\\a.pdf#1', 'C:\\a.pdf#2']);
  eq('未知组得到空计划', planScope(groups, new Set<string>(), 'group', 'document', 'standard', 'C:\\nope').pages.length, 0);

  // 全部已完成 → 按钮退化为「重跑」，targets 就是整组
  const done = [group('C:\\a.pdf', [donePage('C:\\a.pdf', 1), donePage('C:\\a.pdf', 2)])];
  const force = planScope(done, new Set<string>(), 'group', 'document', 'standard', 'C:\\a.pdf');
  eq('无 pending 时 pending 为空', force.pending.length, 0);
  eq('无 pending 时退化为全部重跑', force.targets.length, 2);
  // 换预设后整组过期 → 又回到「识别」
  const stale = planScope(done, new Set<string>(), 'group', 'document', 'fast', 'C:\\a.pdf');
  eq('换预设后全部过期', stale.pending.length, 2);
}

// ── 导航 ───────────────────────────────────────────────────────
console.log('moveActive');
{
  const order = [page('C:\\a.pdf', 1), page('C:\\a.pdf', 2), page('C:\\a.pdf', 3)];
  eq('下一张', moveActive(order, 'C:\\a.pdf#1', 'next'), 'C:\\a.pdf#2');
  eq('上一张', moveActive(order, 'C:\\a.pdf#2', 'prev'), 'C:\\a.pdf#1');
  eq('首张再上一张不变', moveActive(order, 'C:\\a.pdf#1', 'prev'), 'C:\\a.pdf#1');
  eq('末张再下一张不变', moveActive(order, 'C:\\a.pdf#3', 'next'), 'C:\\a.pdf#3');
  eq('无选中时下一张落到首张', moveActive(order, null, 'next'), 'C:\\a.pdf#1');
  eq('Home', moveActive(order, 'C:\\a.pdf#2', 'first'), 'C:\\a.pdf#1');
  eq('End', moveActive(order, 'C:\\a.pdf#2', 'last'), 'C:\\a.pdf#3');
  eq('空列表返回 null', moveActive([], null, 'next'), null);
}

// ── 导出范围 ───────────────────────────────────────────────────
console.log('export');
{
  const groups = [
    group('C:\\a.pdf', [donePage('C:\\a.pdf', 2), page('C:\\a.pdf', 1), donePage('C:\\a.pdf', 3)]),
    group('C:\\b.pdf', [donePage('C:\\b.pdf', 1)]),
  ];
  // 组内页序与插入顺序无关：导出必须按 group.pages 的顺序，而不是「完成的先后」
  const all = exportPages(groups, 'all', new Set<string>());
  eqList('导出按组与页序', all.map((p) => `${p.label}`), ['a.pdf p2', 'a.pdf p3', 'b.pdf p1']);
  eqList('导出页保留源文件分组与名称', all.map((p) => `${p.groupId}:${p.sourceName}`), [
    'C:\\a.pdf:a.pdf',
    'C:\\a.pdf:a.pdf',
    'C:\\b.pdf:b.pdf',
  ]);
  eq('未完成的页不进导出', all.length, 3);
  check('导出锚点带文件名', all[0].label === 'a.pdf p2', all[0].label);

  const sel = new Set(['C:\\b.pdf#1', 'C:\\a.pdf#3']);
  const bySel = exportPages(groups, 'selection', sel);
  eqList('选中导出只含选中页', bySel.map((p) => p.label), ['a.pdf p3', 'b.pdf p1']);

  const byGroup = exportPages(groups, 'group', new Set<string>(), 'C:\\a.pdf');
  eq('按组导出', byGroup.length, 2);

  eq('单文件范围用文件名', exportName(groups, byGroup, 'C:\\a.pdf'), 'a-2页');
  const oneGroup = exportPages(groups, 'selection', new Set(['C:\\b.pdf#1']));
  eq('单文件选中范围用文件名', exportName(groups, oneGroup), 'b-1页');
  const twoGroups = exportPages(groups, 'selection', new Set(['C:\\a.pdf#3', 'C:\\b.pdf#1']));
  eq('多文件选中按页数命名', exportName(groups, twoGroups), 'moocr-2pages');
  eq('多文件全部按页数命名', exportName(groups, all), 'moocr-3pages');
  eq('只导出选中里的已完成页', exportPages(groups, 'selection', new Set(['C:\\a.pdf#1', 'C:\\b.pdf#1'])).length, 1);
}

// ── 导出范围提示（G2） ─────────────────────────────────────────
console.log('exportRangeNote');
{
  const truncated = group('C:\\big.pdf', [donePage('C:\\big.pdf', 1), donePage('C:\\big.pdf', 2)], {
    totalPages: 300,
    truncated: true,
  });
  const whole = group('C:\\small.pdf', [donePage('C:\\small.pdf', 1), donePage('C:\\small.pdf', 2)], { totalPages: 2 });
  const groups = [truncated, whole];

  const partial = exportPages([truncated], 'all', new Set<string>());
  eq('截断时带上「共 N 页中的 M 页」', exportRangeNote([truncated], partial), '（共 300 页中的 2 页）');
  const full = exportPages([whole], 'all', new Set<string>());
  eq('导全了就不加范围说明', exportRangeNote([whole], full), '');
  const imageOnly = group('C:\\a.png', [donePage('C:\\a.png', undefined)]);
  eq('图片没有总页数，不加说明', exportRangeNote([imageOnly], exportPages([imageOnly], 'all', new Set<string>())), '');
  const mixed = exportPages(groups, 'selection', new Set(['C:\\big.pdf#1', 'C:\\small.pdf#1']));
  eq('跨文件导出不加说明', exportRangeNote(groups, mixed), '');
}

// ── 自动选档（G13） ────────────────────────────────────────────
console.log('autoPreset');
{
  /** 只带文本层的页：lines 是 pageFeature 唯一读的字段 */
  const textPage = (text: string, patch: Partial<PageItem> = {}): PageItem =>
    page('C:\\a.pdf', 1, {
      textLayer: { lines: [{ text }], hasTextLayer: true } as unknown as PageItem['textLayer'],
      ...patch,
    });

  eq('短正文无裁片给 fast', autoPreset(pageFeature(textPage('价格表见附件'))), 'fast');
  eq(
    '公式密集给 accurate',
    autoPreset(pageFeature(textPage('设 x ≤ 5 且 y ≥ 3 时取 ∫∑ 的近似值'))),
    'accurate'
  );
  eq(
    '裁片多给 accurate',
    autoPreset(
      pageFeature(
        page('C:\\a.pdf', 1, {
          textLayer: { lines: [{ text: '正文' }], hasTextLayer: true } as unknown as PageItem['textLayer'],
          crops: [
            { kind: 'table', rect: { x: 0, y: 0, width: 1, height: 1 }, dataUrl: 'd' },
            { kind: 'table', rect: { x: 0, y: 0, width: 1, height: 1 }, dataUrl: 'd' },
            { kind: 'formula', rect: { x: 0, y: 0, width: 1, height: 1 }, dataUrl: 'd' },
          ],
        })
      )
    ),
    'accurate'
  );
  // 扫描件没有文本层：只能按像素量判，大页给小档会糊
  eq('无文本层小图给 standard', autoPreset(pageFeature(page('C:\\a.png', undefined))), 'standard');
  eq(
    '无文本层大图给 accurate',
    autoPreset(pageFeature(page('C:\\a.png', undefined, { width: 2000, height: 1600 }))),
    'accurate'
  );
  // auto 档下每页档位本来就不同，只有换任务才算过期
  const autoDone = page('C:\\a.pdf', 1, { status: 'done', result: pageResult(), resultTask: 'document', resultPreset: 'fast' });
  check('auto 档不按页档位判过期', !isStale(autoDone, 'document', 'auto'));
  check('auto 档换任务仍算过期', isStale(autoDone, 'table', 'auto'));
}

// ── 搜索与跳页（G21） ─────────────────────────────────────────
console.log('搜索与跳页');
{
  const g = group('C:\\a.pdf', [
    page('C:\\a.pdf', 1, { status: 'done', result: pageResult('第一章 总则') }),
    page('C:\\a.pdf', 2, { status: 'done', result: pageResult('附件 A：清单') }),
    page('C:\\a.pdf', 3, { status: 'done', result: pageResult('附件 A 续') }),
    page('C:\\a.pdf', 4, { status: 'idle' }),
  ]);
  const groups = [g];
  eq('关键词命中两页', matchPages(groups, '附件 a').size, 2);
  eq('未识别的页不算命中', matchPages(groups, 'zip').size, 0);
  eq('空关键词不算命中', matchPages(groups, '   ').size, 0);

  eq('按物理页号跳', jumpTarget(groups, 'C:\\a.pdf#1', 3), 'C:\\a.pdf#3');
  // 图片没有物理页号：退回可见顺序数第 N 个块
  const imgs = [
    group('C:\\a.png', [page('C:\\a.png', undefined)], { kind: 'image' }),
    group('C:\\b.png', [page('C:\\b.png', undefined)], { kind: 'image' }),
  ];
  eq('无物理页号时按可见顺序', jumpTarget(imgs, null, 2), 'C:\\b.png#0');
  eq('越界返回 null', jumpTarget(imgs, null, 9), null);
  eq('页号非法返回 null', jumpTarget(imgs, null, 0), null);

  // 计数与「跳到下一处」必须用同一套页集合：折叠组里的命中数得到、跳不到
  const folded = [
    group('C:\\a.pdf', [
      page('C:\\a.pdf', 1, { status: 'done', result: pageResult('附件 A') }),
      page('C:\\a.pdf', 2, { status: 'done', result: pageResult('附件 A 续') }),
    ]),
    group('C:\\b.pdf', [page('C:\\b.pdf', 1, { status: 'done', result: pageResult('附件 A') })], { collapsed: true }),
  ];
  const allHits = matchPages(folded, '附件 a');
  eq('原始命中含折叠组', allHits.size, 3);
  eqList(
    '可见命中跳过折叠组',
    visibleHits(folded, allHits).map((p) => p.key),
    ['C:\\a.pdf#1', 'C:\\a.pdf#2']
  );
  eq('空命中集得到空列表', visibleHits(folded, new Set<string>()).length, 0);
}

// ── 手工修订（G22） ───────────────────────────────────────────
console.log('修订');
{
  const original = '第一行\n错字在这里';
  const p = page('C:\\a.pdf', 1, { status: 'done', result: pageResult(original) });
  check('没改过不算已修订', !pageRevised(p));

  const edited = revisePage(p, '第一行\n改对了');
  check('改过就算已修订', pageRevised(edited));
  eq('正文用改后的', edited.result!.markdown, '第一行\n改对了');
  eq('原文留在 base', edited.result!.base, original);
  eq('修订是最小编辑而不是整篇', edited.result!.revisions!.length, 1);

  const back = revertPage(edited);
  eq('还原回到原文', back.result!.markdown, original);
  eq('还原后没有修订', back.result!.revisions!.length, 0);

  const noResult = page('C:\\a.pdf', 2);
  eq('没有结果的页改了也不动', revisePage(noResult, 'x'), noResult);
}

// ── 位图驻留（G24） ───────────────────────────────────────────
console.log('位图驻留');
{
  const pages = [1, 2, 3, 4, 5].map((n) => page('C:\\a.pdf', n));
  const groups = [group('C:\\a.pdf', pages)];
  const resident = ['C:\\a.pdf#1', 'C:\\a.pdf#2', 'C:\\a.pdf#3', 'C:\\a.pdf#4'];
  // 上限 3、当前在第 4 页：只淘汰最旧的那一页，当前页永不淘汰
  eqList('超出上限时淘汰最旧的', pickEviction(groups, 'C:\\a.pdf#4', new Set(), 3, resident), ['C:\\a.pdf#1']);
  eqList('当前页不淘汰', pickEviction(groups, 'C:\\a.pdf#1', new Set(), 0, resident).includes('C:\\a.pdf#1') ? ['bad'] : [], []);
  eqList('正在识别的页不淘汰', pickEviction(groups, 'C:\\a.pdf#4', new Set(['C:\\a.pdf#1']), 3, resident), ['C:\\a.pdf#2']);
  eqList('没超上限不淘汰', pickEviction(groups, 'C:\\a.pdf#4', new Set(), 9, resident), []);

  // 失败必须有上限：每次失败都把 needsBitmap 写回去会触发依赖 groups 的 effect，自己叫自己
  const firstTry = bitmapRetry(0);
  check('首次失败再试一次', firstTry.retry && firstTry.tries === 1, JSON.stringify(firstTry));
  const secondTry = bitmapRetry(firstTry.tries);
  check(
    '到上限就停手',
    !secondTry.retry && secondTry.tries === BITMAP_MAX_ATTEMPTS,
    JSON.stringify(secondTry)
  );
  check('再往后也不会复活', !bitmapRetry(BITMAP_MAX_ATTEMPTS).retry);

  // 会话恢复不继承上一轮的失败：那次失败可能是取消打开、模型没就绪或文件临时读不到，
  // 继承下来会让用户下次启动就看到整本标红，而真正的原因早就不在了。
  eq('上一轮的失败在恢复时回到 idle', restoredStatus('error'), 'idle');
  eq('已完成页保持 done', restoredStatus('done'), 'done');
  eq('没有状态按 idle 处理', restoredStatus(undefined), 'idle');
  eq('跑一半被杀掉的 running 也回到 idle', restoredStatus('running'), 'idle');

  eqList('刚碰过的挪到末尾', touchResident(['a', 'b', 'c'], 'b'), ['a', 'c', 'b']);
  eqList('新 key 追加到末尾', touchResident(['a'], 'd'), ['a', 'd']);

  // 幽灵 key：页已经删了，驻留表里还留着 → 淘汰会挑到不存在的 key，真实页永不淘汰
  const ghosts = ['C:\\gone.pdf#1', 'C:\\gone.pdf#2', 'C:\\a.pdf#1'];
  const only = [group('C:\\a.pdf', [page('C:\\a.pdf', 1), page('C:\\a.pdf', 2)])];
  eqList(
    '驻留表剔掉已不存在的页',
    liveResident(only, ghosts),
    ['C:\\a.pdf#1']
  );
  eqList(
    '未过滤时超限全花在幽灵 key 上',
    pickEviction(only, 'C:\\a.pdf#2', new Set(), 1, ghosts),
    ['C:\\gone.pdf#1', 'C:\\gone.pdf#2']
  );
  eqList(
    '过滤后按真实驻留量淘汰',
    pickEviction(only, 'C:\\a.pdf#2', new Set(), 0, liveResident(only, ghosts)),
    ['C:\\a.pdf#1']
  );
  eqList('整组移除时清掉它的 key', forgetResident(['C:\\a.pdf#1', 'C:\\b.png#0'], 'C:\\a.pdf'), ['C:\\b.png#0']);
}

console.log('textlayer cache fingerprint');
{
  const pageText: PageText = {
    hasTextLayer: true,
    pageWidth: 100,
    pageHeight: 200,
    lines: [{ text: 'same text', size: 10, x: 1, y: 2, width: 30 }],
    rules: [],
  };
  const crop = (dataUrl: string) => ({
    kind: 'table' as const,
    rect: { x: 1, y: 2, width: 30, height: 10 },
    dataUrl,
  });
  const a = await textLayerFingerprint({ pageText, crops: [crop('data:image/png;base64,AAAA')], preset: 'standard' });
  const b = await textLayerFingerprint({ pageText, crops: [crop('data:image/png;base64,BBBB')], preset: 'standard' });
  check('相同长度但图像内容不同的裁片得到不同缓存键', a !== b);
  const changedLayout = await textLayerFingerprint({
    pageText: { ...pageText, lines: [{ ...pageText.lines[0], x: 2 }] },
    crops: [crop('data:image/png;base64,AAAA')],
    preset: 'standard',
  });
  check('文本层几何变化使缓存失效', a !== changedLayout);
  check('指纹使用完整 SHA-256 摘要', /^tl4-[0-9a-f]{64}$/.test(a), a);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
