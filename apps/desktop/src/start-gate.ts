/**
 * 启动 / 重启 sidecar 的并发治理（纯状态机，不 import electron）。
 *
 * 两件事合成一个状态机，是因为它们回答的是同一个问题：「这一刻还能不能再起一次 sidecar」。
 *
 * - 单飞：批内多路并发同时撞上连接断开时，每一路都会去重启同一个端口 ——
 *   后一路把前一路刚起来的 sidecar 掐掉重起，最后谁也没能开始推理，表现成「每页重启一次」。
 *   同一个配置的并发请求共享同一次启动，后来者等价等待。
 * - 限频：重启是最重的动作（几秒到几十秒，且要重新吃显存）。超频时明说还能等多久，
 *   由上层报一条可读错误，比让用户看一串接一串的「连接被拒」要好。
 *
 * 额度在**发起**时记掉、不是成功时：启动失败（端口被占、显存不够）如果立刻可重试，
 * 就会变成一个自旋循环，把日志和显存一起刷满。
 */

export type StartOutcome<T> = { ok: true; value: T; shared: boolean } | { ok: false; waitMs: number };

export class StartGate {
  private clock: () => number;
  private intervalMs: number;
  private inflight: Promise<unknown> | null = null;
  private inflightKey = '';
  private lastStartAt = Number.NEGATIVE_INFINITY;

  /**
   * @param clock 取当前时间（毫秒）；测试注入假时钟，生产传 Date.now
   * @param intervalMs 两次启动的最小间隔；0 表示不限频
   */
  constructor(clock: () => number, intervalMs: number) {
    this.clock = clock;
    this.intervalMs = Math.max(0, intervalMs);
  }

  /** 还要等多久才能再起一次；0 表示现在就可以 */
  cooldownMs(): number {
    const since = this.clock() - this.lastStartAt;
    return since >= this.intervalMs ? 0 : this.intervalMs - since;
  }

  /** 正在启动的那一次是不是这个配置（上层据此决定要不要发「正在重启」的提示） */
  isStarting(key: string): boolean {
    return this.inflight !== null && this.inflightKey === key;
  }

  async start<T>(key: string, run: () => Promise<T>): Promise<StartOutcome<T>> {
    if (this.inflight && this.inflightKey === key) {
      return { ok: true, value: (await this.inflight) as T, shared: true };
    }
    const wait = this.cooldownMs();
    if (wait > 0) return { ok: false, waitMs: wait };

    this.lastStartAt = this.clock();
    const p = run();
    this.inflight = p;
    this.inflightKey = key;
    try {
      return { ok: true, value: await p, shared: false };
    } finally {
      if (this.inflight === p) {
        this.inflight = null;
        this.inflightKey = '';
      }
    }
  }
}
