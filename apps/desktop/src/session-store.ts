/**
 * 会话持久化：关掉应用不丢列表、结果与选中（capability-gaps G20）。
 *
 * 只落「用户看得见的状态」，不落位图：PDF 页的位图重启后按需重渲（G24），
 * 图片按路径重读。这样一份 200 页的会话也就几十 KB（结果文本），
 * 而不是几百 MB 的 base64。
 *
 * 写盘用「临时文件 + rename」：直接覆写时断电会留下半截 JSON，
 * 下次启动读不出来，用户的列表就凭空没了。
 */
import fs from 'node:fs';
import path from 'node:path';

export const SESSION_VERSION = 1;
/** 会话文件上限；超了就把结果体丢掉，只留列表（列表仍然比没有强） */
export const SESSION_MAX_BYTES = 24 * 1024 * 1024;

export interface SessionPage {
  pageNo?: number;
  name: string;
  status: string;
  error?: string;
  forceOcr?: boolean;
  result?: unknown;
  resultTask?: string;
  resultPreset?: string;
}

export interface SessionGroup {
  id: string;
  path: string;
  name: string;
  kind: 'image' | 'pdf';
  collapsed: boolean;
  totalPages?: number;
  truncated?: boolean;
  pages: SessionPage[];
}

export interface SessionSnapshot {
  version: number;
  savedAt: string;
  selected: string[];
  activeKey: string | null;
  groups: SessionGroup[];
  /** 结果体因为体积超限被丢掉了：界面要提示「结果需要重跑」而不是假装有结果 */
  resultsDropped?: boolean;
}

function isSnapshot(v: unknown): v is SessionSnapshot {
  const s = v as Partial<SessionSnapshot>;
  return (
    !!s &&
    s.version === SESSION_VERSION &&
    Array.isArray(s.groups) &&
    Array.isArray(s.selected) &&
    s.groups.every((g) => g && typeof g.id === 'string' && Array.isArray(g.pages))
  );
}

export function readSession(file: string): SessionSnapshot | null {
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return isSnapshot(parsed) ? parsed : null;
  } catch {
    // 坏文件不能挡住启动：当作没有会话
    return null;
  }
}

export function writeSession(file: string, snap: SessionSnapshot): { ok: true; bytes: number } | { ok: false; error: string } {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let body = JSON.stringify(snap);
    let payload = snap;
    if (Buffer.byteLength(body) > SESSION_MAX_BYTES) {
      // 结果太大：保留列表与状态，结果标记为「需要重跑」
      payload = {
        ...snap,
        resultsDropped: true,
        groups: snap.groups.map((g) => ({
          ...g,
          pages: g.pages.map((p) => ({ ...p, result: undefined, status: p.status === 'done' ? 'idle' : p.status })),
        })),
      };
      body = JSON.stringify(payload);
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, bytes: Buffer.byteLength(body) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export function clearSession(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    /* 本来就没有 */
  }
}
