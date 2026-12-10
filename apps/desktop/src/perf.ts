/**
 * 系统占用采样（状态栏 S2.4：CPU / GPU / 内存）。
 *
 * CPU 与内存直接读 `node:os`，几乎零成本。GPU 没有官方 Node 接口 ——
 * Electron 只提供静态的设备信息（`app.getGPUInfo`），给不了利用率 ——
 * 只能订阅 Windows 的性能计数器 `GPU Engine`。
 *
 * 那个计数器按「进程 × 引擎」铺开（这台机器上一次读取超过一百列），
 * 用 typeperf 常驻订阅，实测一次采样约 0.07 秒 CPU，所以采样间隔取 3 秒，
 * 而不是跟着界面刷新走；读不到时 GPU 显示为空，不编数字。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { cpus, freemem, totalmem } from 'node:os';

export interface PerfSample {
  /** 系统 CPU 占用 0–100；第一次采样没有基准差，为 null */
  cpu: number | null;
  /** 已用 / 总内存（字节） */
  memUsed: number;
  memTotal: number;
  /** GPU 占用 0–100；读不到为 null */
  gpu: number | null;
}

export interface CpuTick {
  idle: number;
  total: number;
}

/** `os.cpus()` 的累计时间快照：算占有率要两次采样做差，直接给的瞬时值不准 */
export function cpuTick(): CpuTick {
  let idle = 0;
  let total = 0;
  for (const c of cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { idle, total };
}

export function cpuUsage(prev: CpuTick | null, next: CpuTick): number | null {
  if (!prev) return null;
  const total = next.total - prev.total;
  if (total <= 0) return null;
  const idle = next.idle - prev.idle;
  return Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100)));
}

export function memUsage(total: number, free: number): { used: number; total: number } {
  return { used: Math.max(0, total - free), total };
}

/** 我们要看的引擎类型：OCR 的 Vulkan 计算落在 3D / Compute 队列上 */
const ENGINES = ['3D', 'Compute'];

/**
 * typeperf 的表头一行 → 每列属于哪种引擎。
 * 头部长这样：`"(PDH-CSV 4.0)","\\HOST\GPU Engine(pid_4_luid_0x0_eng_0_engtype_3D)\Utilization Percentage",…`
 * 空串表示这列不是我们要的引擎（engtype_ 后面是空的那些实例）。
 */
export function parseTypeperfHeader(line: string): string[] {
  const fields = line.split('","');
  return fields.slice(1).map((f) => {
    // 引擎名里带数字（3D），不能只用 [A-Za-z]
    const m = /engtype_([A-Za-z0-9]+)\)/.exec(f);
    return m ? m[1] : '';
  });
}

/** 数据行 → 各列数值；行不合法（时间戳缺失、全是空值）返回 null */
export function parseTypeperfRow(line: string): number[] | null {
  const fields = line.split('","');
  if (fields.length < 2) return null;
  const values: number[] = [];
  for (let i = 1; i < fields.length; i++) {
    // 最后一列结尾多一个引号
    const raw = fields[i].replace(/"$/, '');
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    values.push(n);
  }
  return values.length ? values : null;
}

/**
 * 把一行的各列折成一个 GPU 占用百分比。
 *
 * 规则与任务管理器一致：同一引擎类型的各个实例相加（它们是同一个引擎上的不同
 * 队列），再取最忙的那一类 —— 显卡不可能「3D 队列 40% + 计算队列 40% = 80%」，
 * 两个数说的是同一块卡在两种用法下的忙碌程度。
 */
export function gpuUtilization(engines: string[], values: number[]): number | null {
  const sums = new Map<string, number>();
  let seen = false;
  for (let i = 0; i < engines.length && i < values.length; i++) {
    const engine = engines[i];
    if (!engine || !ENGINES.includes(engine)) continue;
    seen = true;
    // 计数器在没数据时会给 -1
    const v = values[i] > 0 ? values[i] : 0;
    sums.set(engine, (sums.get(engine) ?? 0) + v);
  }
  if (!seen) return null;
  return Math.max(0, Math.min(100, Math.round(Math.max(...sums.values()))));
}

export interface PerfSampler {
  stop(): void;
}

export interface PerfSamplerOptions {
  /** CPU / 内存的推送间隔 */
  tickMs?: number;
  /** typeperf 的采样间隔（秒）；每次采样约 0.07 秒 CPU，别调太小 */
  gpuSeconds?: number;
  /** 一次订阅取几个样本后重启（见下：实例列表只在订阅建立时枚举一次） */
  samplesPerRun?: number;
  onSample: (s: PerfSample) => void;
}

/** 最后一个 GPU 数字最多沿用多久；超过就当读不到 */
const GPU_STALE_MS = 20_000;

/**
 * 开始推送占用采样。
 *
 * GPU 计数器读不到（非 Windows、系统精简掉 typeperf、计数器被禁用）时
 * `gpu` 恒为 null，界面显示「—」，而不是拿 0 冒充。
 *
 * 订阅要定期重启：wildcard 实例列表只在建立订阅时枚举一次，
 * 之后新出现的进程（比如刚开始跑推理的 sidecar）不会进入订阅。
 * 实测过一次：推理把 Compute 队列打到 89%，而我们常驻的那份订阅还停在 5%
 * —— 因为它的实例表是 sidecar 启动之前抓的。所以每轮只取几个样本就重开订阅，
 * 让它重新枚举实例；重开的空档沿用上一个数字，不闪成「—」。
 */
export function startPerfSampler(opts: PerfSamplerOptions): PerfSampler {
  const tickMs = opts.tickMs ?? 2000;
  const gpuSeconds = opts.gpuSeconds ?? 3;
  const samplesPerRun = opts.samplesPerRun ?? 4;
  let prev = cpuTick();
  let gpu: number | null = null;
  let gpuAt = 0;
  let child: ChildProcess | null = null;
  let stopped = false;
  let respawn: NodeJS.Timeout | null = null;

  const tick = () => {
    const next = cpuTick();
    const cpu = cpuUsage(prev, next);
    prev = next;
    const mem = memUsage(totalmem(), freemem());
    const fresh = gpu !== null && Date.now() - gpuAt < GPU_STALE_MS;
    opts.onSample({ cpu, memUsed: mem.used, memTotal: mem.total, gpu: fresh ? gpu : null });
  };

  const timer = setInterval(tick, tickMs);

  const counters = ENGINES.map((t) => `\\GPU Engine(*engtype_${t})\\Utilization Percentage`);
  const subscribe = () => {
    if (stopped || process.platform !== 'win32') return;
    let cp: ChildProcess;
    try {
      cp = spawn('typeperf.exe', [...counters, '-si', String(gpuSeconds), '-sc', String(samplesPerRun)], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return;
    }
    child = cp;
    let engines: string[] = [];
    let buf = '';
    cp.stdout?.setEncoding('utf8');
    cp.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const text = line.trim();
        if (!text) continue;
        if (text.startsWith('"(PDH-CSV')) {
          engines = parseTypeperfHeader(text);
          continue;
        }
        if (!text.startsWith('"')) continue;
        const values = parseTypeperfRow(text);
        if (!values) continue;
        const nextGpu = gpuUtilization(engines, values);
        if (nextGpu !== null) {
          gpu = nextGpu;
          gpuAt = Date.now();
        }
      }
    });
    const finish = () => {
      if (child === cp) child = null;
      if (stopped) return;
      respawn = setTimeout(subscribe, 500);
    };
    cp.on('error', finish);
    cp.on('exit', finish);
  };
  subscribe();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      if (respawn) clearTimeout(respawn);
      respawn = null;
      if (child) {
        child.kill();
        child = null;
      }
      gpu = null;
    },
  };
}
