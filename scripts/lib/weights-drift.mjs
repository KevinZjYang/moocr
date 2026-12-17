/**
 * 权重「上游还是不是清单里那一份」的判定 —— hub 发布闸与权重审计共用这一处。
 *
 * 为什么值得单独成模块：这判断要出现在两个地方（发版前阻断、审计脚本），
 * 而它的正确性依赖一个不显眼的事实——**Hugging Face 会把量化文件原地换掉**。
 * Q4_K_M 就被换成了另一个大小的文件，两个公共镜像同时跟着变，客户端对此毫无察觉，
 * 直到 sha256 校验失败。判据必须只有一份，否则两处会各自漂移。
 *
 * 判定顺序：
 *  1. 原地址是 huggingface.co 的 resolve 链接 → 查 HF API 的 `lfs.sha256`，这是权威答案，零下载；
 *  2. 否则退回 HEAD：比 `content-length`，拿不到就报「不知道」。
 *
 * 注意 HEAD 只比大小：同大小、不同内容的替换看不出来。要绝对确定就 `--evaluate`
 * 把文件下下来自己算 sha256（审计脚本会这么干）。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 条目的原地址兜底：优先用清单里的 Hugging Face 直链 */
export function originOf(model) {
  const mirrors = model.mirrors ?? [];
  return mirrors.find((u) => /^https:\/\/huggingface\.co\//.test(u)) ?? mirrors[0] ?? model.url;
}

/** 条目 slug：以清单里的下载中心地址为唯一事实来源（换文件时只改清单） */
export function slugOf(model) {
  try {
    const u = new URL(model.url);
    return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '');
  } catch {
    return '';
  }
}

const HF_RESOLVE = /^https:\/\/huggingface\.co\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/;

/** 从 HF resolve 链接推 API 清单地址；不是 HF 就返回 null */
function hfApiUrl(origin) {
  const m = HF_RESOLVE.exec(origin);
  if (!m) return null;
  return `https://huggingface.co/api/models/${m[1]}/tree/${encodeURIComponent(m[2])}?recursive=true`;
}

async function hfUpstream(origin, signal) {
  const api = hfApiUrl(origin);
  if (!api) return null;
  const m = HF_RESOLVE.exec(origin);
  const want = decodeURIComponent(m[3]);
  const res = await fetch(api, { headers: { 'user-agent': 'moocr-weights-audit' }, signal });
  if (!res.ok) return { status: 'unknown', detail: `HF API 返回 ${res.status}` };
  const tree = await res.json();
  const hit = (Array.isArray(tree) ? tree : []).find((f) => f.path === want);
  if (!hit) return { status: 'unknown', detail: 'HF API 里找不到这个文件' };
  // LFS 的 oid 就是内容的 sha256（git-lfs 的定义）；有的仓库另给 sha256 字段，两者等价
  const sha = String(hit.lfs?.sha256 ?? hit.lfs?.oid ?? '').toLowerCase();
  if (!sha) return { status: 'unknown', detail: '这个文件不是 LFS 对象，HF 没给内容哈希' };
  return { status: 'known', sha256: sha, bytes: Number(hit.lfs?.size ?? hit.size ?? 0) };
}

async function headUpstream(origin, signal) {
  try {
    const res = await fetch(origin, { method: 'HEAD', headers: { 'accept-encoding': 'identity' }, signal });
    if (!res.ok) return { status: 'unknown', detail: `HEAD ${res.status}` };
    const bytes = Number(res.headers.get('content-length') ?? 0);
    if (!bytes) return { status: 'unknown', detail: '上游没给 content-length' };
    return { status: 'known', sha256: null, bytes };
  } catch (e) {
    return { status: 'unknown', detail: e.message };
  }
}

/**
 * 返回 `{ status: 'match' | 'drift' | 'unknown', detail, upstreamSha?, upstreamBytes? }`。
 * 'drift' 只在证据明确时给出：算出了不同的 sha256，或大小不同。
 */
export async function upstreamState(model, { timeoutMs = 30_000 } = {}) {
  const origin = originOf(model);
  let got;
  try {
    // HF API 拿不到（403/超时/库结构变了）时退回比大小，别把「问不到」当成最终结论
    got = await hfUpstream(origin, AbortSignal.timeout(timeoutMs));
    if (!got || got.status !== 'known') {
      const head = await headUpstream(origin, AbortSignal.timeout(timeoutMs));
      got = head.status === 'known' ? head : { status: 'unknown', detail: `${got?.detail ?? ''}${got?.detail ? '；' : ''}${head.detail}` };
    }
  } catch (e) {
    return { status: 'unknown', detail: e.message };
  }
  if (got.status !== 'known') return { status: 'unknown', detail: got.detail };

  if (got.sha256) {
    if (got.sha256 === model.sha256) {
      return { status: 'match', detail: `HF 的 lfs.sha256 与清单一致（${model.bytes} 字节）`, upstreamSha: got.sha256 };
    }
    return {
      status: 'drift',
      detail: `HF 上的 sha256 是 ${got.sha256.slice(0, 16)}…，清单是 ${model.sha256.slice(0, 16)}…（${got.bytes || '?'} 字节 vs ${model.bytes}）`,
      upstreamSha: got.sha256,
      upstreamBytes: got.bytes || null,
    };
  }
  if (got.bytes && got.bytes !== model.bytes) {
    return {
      status: 'drift',
      detail: `上游大小 ${got.bytes} 字节，清单 ${model.bytes} 字节`,
      upstreamBytes: got.bytes,
    };
  }
  // 只比到大小：同大小不同内容看不出来，如实说「没证据证明一致」
  return { status: 'unknown', detail: `上游大小与清单一致（${got.bytes} 字节），但拿不到 sha256，需下载才能确认` };
}

// ------------------------------------------------------------------ 已认可标记

/**
 * 「这次漂移我们看过了、决定不跟」要能被记住。
 *
 * 否则上游一旦永久换了文件，每次发版都得加 `--allow-drift`：第一次是提醒，第二次是噪音，
 * 第三次就变成肌肉记忆里的一个后缀 —— 真出事那次也会被顺手加上。
 * 标记按**上游 sha256** 记，不是按模型：上游再换一次，闸门会重新亮。
 */
const ACK_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/runtime/upstream-ack.json'
);

export function ackPath() {
  return ACK_FILE;
}

export async function readAck() {
  try {
    return JSON.parse(await fsp.readFile(ackPath(), 'utf8'));
  } catch {
    return {};
  }
}

/** 这条漂移是否已被明确认可（认的是同一个上游 sha256） */
export function isAcknowledged(ack, model, state) {
  const entry = ack?.[model.id];
  if (!entry || !state?.upstreamSha) return false;
  return String(entry.upstreamSha256).toLowerCase() === String(state.upstreamSha).toLowerCase();
}

