/**
 * core 管线测试：不联网，用注入的 completeFn 覆盖退化守卫、截断告警、表格渲染。
 *   node packages/core/test/run.ts
 */
import { runPage, PROMPTS, DEFAULT_MAX_TOKENS } from '../src/pipeline.ts';
import { assessRisk, hanCoverage, medianChars, textSimilarity } from '../src/risk.ts';
import { autoPreset, bucketByPreset, nextPreset } from '../src/preset.ts';
import { bucketByWeight, concurrencyFor, pageWeight } from '../src/concurrency.ts';
import { applyRevisions, diffRevision, isRevised, revise, revert } from '../src/revisions.ts';
import { buildKiePrompt } from '../src/prompts.ts';
import type { CompletionResponse } from '../../inference/src/server.ts';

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

function res(text: string, finishReason = 'stop', wallMs = 100, promptTokens = 500): CompletionResponse {
  return {
    text,
    finishReason,
    timings: {
      promptTokens,
      cachedTokens: null,
      promptMs: 500,
      predictedTokens: 50,
      predictedMs: 300,
      wallMs,
      prefillTps: 1000,
      decodeTps: 166,
    },
  };
}

const FILE = 'fake.png';
const URI = 'data:image/png;base64,AAAA';
/** 明确的退化串：单字连发，被 degeneration 判为异常 */
const DEGENERATE = '㕥'.repeat(80);

/** 记录调用顺序的假推理函数 */
function scripted(seq: CompletionResponse[]) {
  const calls: { prompt: string; maxTokens: number }[] = [];
  const fn = async (r: { prompt: string; maxTokens: number }) => {
    calls.push({ prompt: r.prompt, maxTokens: r.maxTokens });
    const next = seq[Math.min(calls.length - 1, seq.length - 1)];
    return next;
  };
  return { fn, calls };
}

async function main(): Promise<void> {
  console.log('[prompts]');
  eq('document prompt 逐字匹配官方', PROMPTS.document.startsWith('Extract all information from the main body'), true);
  eq('每个任务都有默认预算', Object.keys(DEFAULT_MAX_TOKENS).length, Object.keys(PROMPTS).length);

  console.log('\n[退化守卫]');
  {
    const s = scripted([res(DEGENERATE), res('干净正文')]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'text',
      completeFn: s.fn,
    });
    eq('text 任务退化后重试一次', s.calls.length, 2);
    check('重试用的是 document prompt', s.calls[1].prompt === PROMPTS.document, s.calls[1].prompt.slice(0, 40));
    eq('结果采用重试输出', r.markdown, '干净正文');
    check('warnings 说明已改整页重试', r.warnings.some((w) => w.includes('整页 prompt 重试')), r.warnings);
    eq('attempts 记录两次', r.attempts.length, 2);
    eq('wallMs 为两次之和', r.timings.wallMs, 200);
    eq('最终 degenerated=false', r.degenerated, false);
  }

  {
    const s = scripted([res(DEGENERATE)]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'document',
      completeFn: s.fn,
    });
    eq('document 任务退化不重试', s.calls.length, 1);
    check('warnings 提示截断', r.warnings.some((w) => w.includes('截断')), r.warnings);
    check('截断后不再含 80 连发', !r.markdown.includes('㕥'.repeat(80)), r.markdown.length);
    eq('degenerated 标记为 true', r.degenerated, true);
    // 截断文案必须报「丢弃 N 字符」，不能把 boolean 当字符数打印出来
    check('截断文案给出丢弃字符数', r.warnings.some((w) => /丢弃 \d+ 字符/.test(w)), r.warnings);
    check('截断文案不再出现 true', !r.warnings.some((w) => w.includes('true')), r.warnings);
  }

  // 大表格页：整页输出在表格中途重复 → 换表格 prompt 重试
  {
    const prefix = '<fcel>路面<fcel>沥青混凝土路面<fcel>15<fcel>12<nl><fcel>桥涵<fcel>主体结构<fcel>特大跨<nl>';
    const loop = '<fcel>中桥<fcel>100<fcel>50<nl>'.repeat(8);
    const fullTable = prefix + '<fcel>中桥<fcel>100<fcel>50<nl><fcel>小桥<fcel>50<fcel>30<nl>';
    const s = scripted([res(prefix + loop), res(fullTable)]);
    const r = await runPage({ file: FILE, baseUrl: 'http://x', imageUri: URI, task: 'document', completeFn: s.fn });

    eq('表格中途退化会重试', s.calls.length, 2);
    check('重试用的是表格 prompt', s.calls[1].prompt === PROMPTS.table, s.calls[1].prompt.slice(0, 40));
    check('重试预算不低于表格默认值', s.calls[1].maxTokens >= DEFAULT_MAX_TOKENS.table, s.calls[1].maxTokens);
    check('warnings 说明改用表格 prompt', r.warnings.some((w) => w.includes('表格 prompt 重试')), r.warnings);
    eq('重试干净时采用重试结果', r.degenerated, false);
    check('结果里保留了完整表格', r.markdown.includes('小桥') && r.markdown.includes('<table'), r.markdown.slice(0, 120));
    eq('attempts 记录两次', r.attempts.length, 2);
  }

  // 表格重试也退化：保留截断结果，并给出可操作建议
  {
    const prefix = '<fcel>桥涵<fcel>主体结构<nl>';
    const loop = '<fcel>中桥<fcel>100<nl>'.repeat(8);
    const s = scripted([res(prefix + loop), res(loop)]);
    const r = await runPage({ file: FILE, baseUrl: 'http://x', imageUri: URI, task: 'document', completeFn: s.fn });

    eq('表格重试也退化时共两次调用', s.calls.length, 2);
    eq('仍然标记退化', r.degenerated, true);
    check('给出换档重跑的建议', r.warnings.some((w) => w.includes('高保真')), r.warnings);
  }

  // 退化的位置在表格之外（纯文字重复）：保持原来「不重试」的行为
  {
    const propLoop = '这是一段正常的正文'.repeat(10);
    const s = scripted([res(propLoop), res('不该被用到')]);
    const r = await runPage({ file: FILE, baseUrl: 'http://x', imageUri: URI, task: 'document', completeFn: s.fn });
    eq('纯文字退化不换 prompt 重试', s.calls.length, 1);
    eq('仍然标记退化', r.degenerated, true);
  }

  {
    const s = scripted([res('正文')]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'text',
      completeFn: s.fn,
      maxTokens: 2048,
    });
    eq('正常输出不触发重试', s.calls.length, 1);
    eq('maxTokens 透传到请求', s.calls[0].maxTokens, 2048);
    eq('无 warning', r.warnings.length, 0);
  }

  console.log('\n[截断告警]');
  {
    const s = scripted([res('部分输出', 'length')]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'document',
      completeFn: s.fn,
    });
    check('finish_reason=length 产生告警', r.warnings.some((w) => w.includes('token 上限')), r.warnings);
    eq('finishReason 保留原值', r.finishReason, 'length');
  }

  console.log('\n[渲染]');
  {
    const otsl = '<fcel>a<fcel>b<nl><fcel>c<fcel>d<nl>';
    const s = scripted([res(otsl)]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'table',
      completeFn: s.fn,
    });
    check('table 任务输出 HTML 表格', r.markdown.includes('<table'), r.markdown.slice(0, 80));
    eq('table 任务 2 行', (r.markdown.match(/<tr>/g) ?? []).length, 2);
    eq('summary 统计到表', r.summary.tables, 1);
  }

  {
    const s = scripted([res('# 标题\n\n<fcel>a<fcel>b<nl><fcel>c<fcel>d<nl>\n\n尾注')]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'document',
      completeFn: s.fn,
    });
    check('document 内嵌表转 HTML', r.markdown.includes('<table'), r.markdown.slice(0, 120));
    check('标题保留', r.markdown.startsWith('# 标题'), r.markdown.slice(0, 20));
    check('尾注保留', r.markdown.includes('尾注'));
  }

  {
    const s = scripted([res('这不是表格')]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'table',
      completeFn: s.fn,
    });
    check('非 OTSL 表格输出退回纯文本并告警', r.warnings.some((w) => w.includes('未识别为 OTSL')), r.warnings);
    eq('纯文本内容保留', r.markdown, '这不是表格');
  }

  // ---- KIE ----
  {
    const p = buildKiePrompt();
    check('KIE prompt 含固定指令', p.startsWith(PROMPTS.kie));
    check('KIE prompt 含 schema 指令', p.includes('according to the following schema'));
    for (const k of ['date', 'seller_name', 'total_amount', 'total_tax']) {
      check(`KIE 默认模板含 ${k}`, p.includes(`"${k}"`), p);
    }
    check('KIE 默认模板不是 JSON Schema 元语言', !p.includes('"properties"'));

    const fromSchema = buildKiePrompt({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      required: ['a'],
    });
    check('KIE 识别 properties 并转模板', fromSchema.includes('"a"') && !fromSchema.includes('required'), fromSchema);
  }

  {
    const s = scripted([res('{"date":"2017-10-18","total_amount":"5.90"}')]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'kie',
      completeFn: s.fn,
    });
    eq('KIE json 已解析', (r.json as { total_amount?: string })?.total_amount, '5.90');
    check('KIE markdown 是 json 围栏', r.markdown.startsWith('```json'), r.markdown.slice(0, 20));
    check('KIE 无退化告警', r.warnings.length === 0, r.warnings);
  }

  {
    const s = scripted([res('[{"total_amount":"1.00"}]')]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'kie',
      completeFn: s.fn,
    });
    eq('KIE 单元素数组解包', (r.json as { total_amount?: string })?.total_amount, '1.00');
  }

  {
    const s = scripted([res('抱歉，我无法识别')]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'kie',
      completeFn: s.fn,
    });
    check('KIE 非 JSON 时告警', r.warnings.some((w) => w.includes('不是合法 JSON')), r.warnings);
    check('KIE 非 JSON 保留原文', r.markdown.includes('抱歉'));
    check('KIE 非 JSON 时不设置 json 字段', r.json === undefined);
  }

  {
    // kie 退化时应保持自己的 prompt（换 document prompt 会丢 JSON 结构）
    const s = scripted([res('㕥'.repeat(200)), res('{"total_amount":"2.00"}')]);
    const r = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'kie',
      completeFn: s.fn,
    });
    eq('KIE 退化后重试一次', r.attempts.length, 2);
    check('KIE 重试仍用 kie prompt', s.calls[1].prompt.includes('according to the following schema'), s.calls[1].prompt.slice(0, 80));
    eq('KIE 重试结果被采用', (r.json as { total_amount?: string })?.total_amount, '2.00');
  }

  // ---- G9：退化后由管线自己升档重跑，而不是只留一句「可改用高保真档」 ----
  {
    let escalated = 0;
    const s = scripted([res(DEGENERATE), res('# 标题\n\n正文内容，完整的一段话。')]);
    const r = await runPage(
      { file: FILE, baseUrl: 'http://x', imageUri: URI, task: 'document', completeFn: s.fn },
      {
        escalate: async (req) => {
          escalated++;
          return { req: { ...req, file: `${req.file}@accurate` }, note: '已升到「高保真」档重跑' };
        },
      }
    );
    eq('退化后调用了一次升档', escalated, 1);
    eq('采用升档后的结果', r.degenerated, false);
    check('结果里写明升过档', r.warnings.some((w) => w.includes('高保真')), r.warnings);
    eq('升档请求换了 label', r.file, `${FILE}@accurate`);
  }

  {
    // 升档后仍然退化：保留原结果，并留下可见记录，不能把好文本换成更差的
    const s = scripted([res(DEGENERATE), res(DEGENERATE)]);
    const r = await runPage(
      { file: FILE, baseUrl: 'http://x', imageUri: URI, task: 'document', completeFn: s.fn },
      { escalate: async (req) => ({ req, note: '已升到「高保真」档重跑' }) }
    );
    eq('升档失败时仍退化', r.degenerated, true);
    check('升档失败有可见记录', r.warnings.some((w) => w.includes('已保留原结果')), r.warnings);
  }

  // ---- G12：二次短采样默认关闭，开启时只加信号不改结果 ----
  {
    const off = scripted([res('# 正文\n\n内容完整。')]);
    const r1 = await runPage({ file: FILE, baseUrl: 'http://x', imageUri: URI, task: 'document', completeFn: off.fn });
    eq('默认不做二次采样（只调一次）', off.calls.length, 1);
    eq('默认不带相似度告警', r1.warnings.some((w) => w.includes('二次采样')), false);

    const on = scripted([res('# 正文\n\n内容完整。'), res('# 正文\n\n内容完全不同的另一段输出文本。')]);
    const r2 = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'document',
      secondSample: true,
      completeFn: on.fn,
    });
    eq('开启后调两次', on.calls.length, 2);
    eq('主结果不被第二次覆盖', r2.markdown, '# 正文\n\n内容完整。');
    check('两次差异大时给出告警', r2.warnings.some((w) => w.includes('二次采样一致性偏低')), r2.warnings);
    check('差异大提高风险分', (r2.risk?.score ?? 0) >= 0.3, r2.risk);
  }

  // ---- G8：风险信号 ----
  {
    const clean = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'document',
      completeFn: scripted([res('这是一段完整的正文，长度正常，没有重复也没有截断。'.repeat(3))]).fn,
    });
    eq('干净页风险等级 ok', clean.risk?.level, 'ok');

    const truncated = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'document',
      completeFn: scripted([res('正文写到一半', 'length')]).fn,
    });
    check('截断页被判为有风险', truncated.risk?.level !== 'ok', truncated.risk);
    check('截断原因可读', truncated.risk?.reasons.some((x) => x.includes('截断')) ?? false, truncated.risk?.reasons);

    const short = await runPage({
      file: FILE,
      baseUrl: 'http://x',
      imageUri: URI,
      task: 'document',
      pageTextChars: 600,
      completeFn: scripted([res('只出了一小段。')]).fn,
    });
    eq('远短于页面文本判为 high', short.risk?.level, 'high');
    check('漏段原因可读', short.risk?.reasons.some((x) => x.includes('疑似漏段')) ?? false, short.risk?.reasons);
  }

  // ---- G8 验收：召回 ≥80% 且误报 ≤10%（两个数都要报，只报召回等于没验） ----
  {
    const body = '本条规定了系统的基本要求，适用于新建、改建和扩建工程的设计与施工。'.repeat(4);
    const bad: Parameters<typeof assessRisk>[0][] = [
      { markdown: DEGENERATE, degenerated: true, finishReason: 'stop', attempts: 1 },
      { markdown: '正文写到一半', degenerated: false, finishReason: 'length', attempts: 1 },
      { markdown: '只出了一小段。', degenerated: false, finishReason: 'stop', attempts: 1, pageTextChars: 600 },
      { markdown: '甲', degenerated: false, finishReason: 'stop', attempts: 1 },
      {
        markdown: '这是完全不同的另一段文字，页面上的字几乎都没了。',
        degenerated: false,
        finishReason: 'stop',
        attempts: 1,
        pageHan: '本条规定了系统的基本要求适用于新建改建扩建工程设计与施',
      },
      { markdown: body, degenerated: false, finishReason: 'stop', attempts: 3 },
    ];
    const clean: Parameters<typeof assessRisk>[0][] = [
      { markdown: body, degenerated: false, finishReason: 'stop', attempts: 1 },
      { markdown: body, degenerated: false, finishReason: 'stop', attempts: 1, pageTextChars: 200 },
      { markdown: body, degenerated: false, finishReason: 'stop', attempts: 1, pageTextChars: 220 },
      { markdown: `${body}\n\n${body}`, degenerated: false, finishReason: 'stop', attempts: 2 },
      {
        markdown: body,
        degenerated: false,
        finishReason: 'stop',
        attempts: 1,
        pageHan: '本条规定了系统的基本要求适用于新建改建扩建工程设计与施工',
      },
      { markdown: '短页正文。', degenerated: false, finishReason: 'stop', attempts: 1, pageTextChars: 12 },
      { markdown: body, degenerated: false, finishReason: 'stop', attempts: 1, pageTextChars: 210 },
      { markdown: `${body.slice(0, 40)}`, degenerated: false, finishReason: 'stop', attempts: 1 },
    ];

    const flagged = (x: Parameters<typeof assessRisk>[0]) => assessRisk(x).level !== 'ok';
    const tp = bad.filter(flagged).length;
    const fp = clean.filter(flagged).length;
    const recall = tp / bad.length;
    const fpr = fp / clean.length;
    console.log(`       召回 ${(recall * 100).toFixed(0)}%（${tp}/${bad.length}）· 误报 ${(fpr * 100).toFixed(0)}%（${fp}/${clean.length}）`);
    check('风险召回 ≥80%', recall >= 0.8, recall);
    check('干净页误报 ≤10%', fpr <= 0.1, fpr);
  }

  // ---- G22：最小编辑 + 回滚 ----
  {
    const base = '第一段正确。\n\n第二段有一个错字：甲。\n\n第三段。';
    const one = revise(base, base.replace('甲', '乙'), {});
    eq('记一条修订', one.revisions.length, 1);
    eq('修订只覆盖变化的那一段', `${one.revisions[0].del}|${one.revisions[0].ins}`, '1|乙');

    const two = revise(one.markdown, one.markdown.replace('第三段', '第四段'), { base: one.base, revisions: one.revisions });
    eq('两条修订', two.revisions.length, 2);
    eq('重放两条修订得到当前文本', applyRevisions(two.base, two.revisions), two.markdown);
    eq('修订状态可判定', isRevised(two), true);

    const back = revert(two, base);
    eq('还原后与原文逐字一致', back.markdown, base);
    eq('还原后修订清空', isRevised(back), false);
    eq('没改时不记录', diffRevision(base, base), null);
    eq('相似度：同一段文字 1', textSimilarity(base, base), 1);
    check('相似度：不同文字 <0.5', textSimilarity('甲乙丙丁', '子丑寅卯') < 0.5, textSimilarity('甲乙丙丁', '子丑寅卯'));
    eq('中位数取中间', medianChars([10, 20, 30, 40]), 25);
    eq('少于三页不给中位数', medianChars([10, 20]), null);
    const cov = hanCoverage('一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯', '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸');
    check('页面汉字覆盖率按集合算', cov !== null && Math.abs(cov - 20 / 24) < 1e-9, cov);
    eq('页面汉字太少时不给结论', hanCoverage('本条', '本条'), null);
  }

  // ---- G13 / G16：自动档位与并发分桶 ----
  {
    eq('短页给小档', autoPreset({ textChars: 120, crops: 0, mathRatio: 0 }), 'fast');
    eq('普通页给标准档', autoPreset({ textChars: 900, crops: 0, mathRatio: 0 }), 'standard');
    eq('公式密集给高保真', autoPreset({ textChars: 800, crops: 0, mathRatio: 0.05 }), 'accurate');
    eq('区域多给高保真', autoPreset({ textChars: 800, crops: 3 }), 'accurate');
    eq('扫描件按像素给档', autoPreset({ imageOnly: true, megapixels: 3 }), 'accurate');
    eq('小截图给标准档', autoPreset({ imageOnly: true, megapixels: 0.5 }), 'standard');

    const buckets = bucketByPreset(
      [
        { id: 'a', preset: 'accurate' },
        { id: 'b', preset: 'fast' },
        { id: 'c', preset: 'accurate' },
        { id: 'd', preset: 'nonsense' },
      ],
      (x) => x.preset
    );
    eq(
      '同档合桶且顺序固定',
      buckets.map((b) => `${b.preset}:${b.items.map((i) => i.id).join('')}`).join(','),
      'fast:b,standard:d,accurate:ac'
    );

    eq('升一档', nextPreset('standard'), 'accurate');
    eq('最高档不再升', nextPreset('extreme'), null);
    eq('未知档升到标准档', nextPreset('weird'), 'standard');

    eq('短页是轻桶', pageWeight({ textChars: 200, crops: 0 }), 'light');
    eq('长页是重桶', pageWeight({ textChars: 900 }), 'heavy');
    eq('多区域是重桶', pageWeight({ textChars: 200, crops: 2 }), 'heavy');
    const wb = bucketByWeight([{ n: 1, c: 100 }, { n: 2, c: 900 }], (x) => pageWeight({ textChars: x.c }));
    eq('分桶不丢页', `${wb.light.length}|${wb.heavy.length}`, '1|1');
    eq('轻页 1 路', concurrencyFor('light', 4), 1);
    eq('重页吃满槽位', concurrencyFor('heavy', 4), 4);
    eq('槽位只有 2 时不超', concurrencyFor('heavy', 2), 2);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
}

void main();
