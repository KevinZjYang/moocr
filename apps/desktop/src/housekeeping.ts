/**
 * 目录容量治理（capability-gaps G29）。
 *
 * 截图与识别缓存都是「只增不减」：`cacheStats` 早就实现了，但界面从不调用，
 * 也没有任何淘汰策略。长期使用下来 captures 会堆到几十 GB、result-cache 能到几 GB。
 *
 * 策略统一成「按最后访问时间淘汰，直到同时满足条数与字节上限」：
 * - 截图是用户的中间产物，删了可以重截，上限按条数 + 字节双控；
 * - 缓存删了只是重跑一次，上限按字节。
 *
 * 两个函数都只删「按时间排到后面的」，且先删最旧 —— 不做随机删除，
 * 否则用户刚跑过的那批页会被淘汰掉，表现为「刚识别完又变慢」。
 */
import fs from 'node:fs';
import path from 'node:path';

interface Entry {
  file: string;
  size: number;
  /** 最后访问时间：Windows 上 atime 可能是关闭延迟更新的，取 max(atime, mtime) */
  at: number;
}

function listFiles(dir: string, match: (name: string) => boolean): Entry[] {
  const out: Entry[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!match(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      out.push({ file, size: st.size, at: Math.max(st.atimeMs, st.mtimeMs) });
    } catch {
      /* 读不到就跳过 */
    }
  }
  return out;
}

export interface LimitResult {
  removed: number;
  freedBytes: number;
  remainingBytes: number;
}

function evict(dir: string, match: (name: string) => boolean, maxBytes: number, maxFiles: number): LimitResult {
  const entries = listFiles(dir, match).sort((a, b) => a.at - b.at); // 最旧在前
  let bytes = entries.reduce((n, e) => n + e.size, 0);
  let count = entries.length;
  let removed = 0;
  let freed = 0;

  for (const e of entries) {
    if (bytes <= maxBytes && count <= maxFiles) break;
    try {
      fs.unlinkSync(e.file);
      bytes -= e.size;
      count--;
      removed++;
      freed += e.size;
    } catch {
      /* 被占用就跳过，下次再说 */
    }
  }
  return { removed, freedBytes: freed, remainingBytes: Math.max(0, bytes) };
}

/** captures 目录：只认我们自己写的 `cap-*.png` */
export function limitCaptures(dir: string, maxFiles: number, maxBytes: number): LimitResult {
  return evict(dir, (n) => /^cap-[\w-]+\.png$/.test(n), maxBytes, maxFiles);
}

/** 结果缓存：`<sha256>.json` */
export function pruneCacheDir(dir: string, maxBytes: number): LimitResult {
  return evict(dir, (n) => /^[0-9a-f]{64}\.json$/.test(n), maxBytes, Number.POSITIVE_INFINITY);
}

/** 粘贴进来的图片（`paste-*.png`）与截图同源，一起按截图上限治理 */
export function limitPastes(dir: string, maxFiles: number, maxBytes: number): LimitResult {
  return evict(dir, (n) => /^paste-[\w-]+\.png$/.test(n), maxBytes, maxFiles);
}
