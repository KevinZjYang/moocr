/**
 * 目录容量治理（capability-gaps G29）。
 *
 * 截图与识别缓存都是「只增不减」：`cacheStats` 早就实现了，但界面从不调用，
 * 也没有任何淘汰策略。长期使用下来 captures 会堆到几十 GB、result-cache 能到几 GB。
 *
 * 淘汰策略的**真实语义**（别叫它 LRU）：按文件的写入时间（mtime）从旧到新删，
 * 直到同时满足条数与字节上限。不是「最近最少使用」—— 这两个目录里的文件写完就不再
 * 修改，也没有任何地方读它们，所以 mtime 就是创建时间，这里实际是「最旧优先」(FIFO)。
 *
 * 为什么不用 atime：Windows 默认关闭最后访问时间更新（NtfsDisableLastAccessUpdate，
 * 绝大多数机器上 atime 停留在写入时刻），macOS/Linux 也常以 relatime 挂载。
 * 拿 atime 当 LRU 依据只会得到一个自欺欺人的假 LRU。
 *
 * 还有一条硬约束：**会话仍然引用的文件不能删**。`session.json` 里的 `SessionGroup.path`
 * 直接指向 captures/pastes 下的截图；启动时无条件清理会让下次恢复会话指向不存在的文件
 * （界面上一张图都打不开）。所以淘汰前要把这些路径排除掉，见 `planEvictions` 的 keep。
 */
import fs from 'node:fs';
import path from 'node:path';

interface Entry {
  file: string;
  size: number;
  /** 写入时间（mtime）；这两个目录里的文件写完就不再改，等价于创建时间 */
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
      out.push({ file, size: st.size, at: st.mtimeMs });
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

/** 同一个文件的比较键：Windows 上大小写不敏感，两种分隔符都可能出现 */
export function pathKey(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

/**
 * 选出该删哪些文件（纯函数，不碰磁盘）。
 *
 * 从最旧的开始删，跳过 `keep` 里的路径（会话还指着它们），
 * 直到剩余条数与字节都落在上限内。被跳过的文件照旧计入占用 ——
 * 也就是说「会话引用得多」时可能一条也删不掉，这是对的：宁可不省空间，也不能删活文件。
 */
export function planEvictions(
  entries: Entry[],
  maxBytes: number,
  maxFiles: number,
  keep: Iterable<string> = []
): Entry[] {
  const keepSet = new Set<string>();
  for (const k of keep) if (k) keepSet.add(pathKey(k));

  const sorted = [...entries].sort((a, b) => a.at - b.at); // 最旧在前
  let bytes = entries.reduce((n, e) => n + e.size, 0);
  let count = entries.length;
  const doomed: Entry[] = [];

  for (const e of sorted) {
    if (bytes <= maxBytes && count <= maxFiles) break;
    if (keepSet.has(pathKey(e.file))) continue;
    doomed.push(e);
    bytes -= e.size;
    count--;
  }
  return doomed;
}

function evict(
  dir: string,
  match: (name: string) => boolean,
  maxBytes: number,
  maxFiles: number,
  keep: Iterable<string>
): LimitResult {
  const entries = listFiles(dir, match);
  const total = entries.reduce((n, e) => n + e.size, 0);
  let removed = 0;
  let freed = 0;
  for (const e of planEvictions(entries, maxBytes, maxFiles, keep)) {
    try {
      fs.unlinkSync(e.file);
      removed++;
      freed += e.size;
    } catch {
      /* 被占用就跳过，下次再说 */
    }
  }
  return { removed, freedBytes: freed, remainingBytes: Math.max(0, total - freed) };
}

/**
 * captures 目录：只认我们自己写的 `cap-*.png`。
 *
 * `keep` 传当前会话里所有 group 的图片路径：这些文件还在界面上挂着。
 */
export function limitCaptures(dir: string, maxFiles: number, maxBytes: number, keep: Iterable<string> = []): LimitResult {
  return evict(dir, (n) => /^cap-[\w-]+\.png$/.test(n), maxBytes, maxFiles, keep);
}

/** 结果缓存：`<sha256>.json` */
export function pruneCacheDir(dir: string, maxBytes: number): LimitResult {
  return evict(dir, (n) => /^[0-9a-f]{64}\.json$/.test(n), maxBytes, Number.POSITIVE_INFINITY, []);
}

/** 粘贴进来的图片（`paste-*.png`）与截图同源，一起按截图上限治理 */
export function limitPastes(dir: string, maxFiles: number, maxBytes: number, keep: Iterable<string> = []): LimitResult {
  return evict(dir, (n) => /^paste-[\w-]+\.png$/.test(n), maxBytes, maxFiles, keep);
}
