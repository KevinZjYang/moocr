/**
 * 绝对路径导出（`export({ savePath })`）的测试侧开关。
 *
 * 主进程那道闸门是**故意**卡死的：`savePath` 直写任意绝对路径，而且渲染进程被注入时
 * 它就成了「往任意位置写文件」的后门。所以它要求两件事同时成立：
 *   1. 非打包构建（`!app.isPackaged`，即 electron 跑的是 main.cjs 而不是安装版）；
 *   2. 环境变量 `MOOCR_ALLOW_SAVE_PATH=1`。
 *
 * 这些 m3/m5/m7 脚本必须直传绝对路径 —— 它们要拿落盘的文件去做后续断言（尺寸、zip 头、
 * 旁置资产目录）。所以每个脚本开头都调 `allowSavePath()`。
 *
 * 为什么还要 `explainSavePathGate`：脚本连的是**已经启动**的 Electron（CDP），
 * 自己进程里的环境变量传不过去。只把闸门当成一条普通错误抛出来，下一个人根本看不出
 * 「要重开 UI」这件事 —— 这里把拒绝文案翻译成一句能照做的话。
 * 也就是说：真正的注入点在启动 UI 的那条命令上（`MOOCR_ALLOW_SAVE_PATH=1 npm start -- …`），
 * 脚本里这一行是给「脚本自己拉起 / 透传 Electron」的路径兜底，也是它为什么需要这个变量的
 * 唯一书面说明。
 */
export const SAVE_PATH_ENV = 'MOOCR_ALLOW_SAVE_PATH';

/** 把当前进程（以及它派生的子进程）标记为允许绝对路径直写 */
export function allowSavePath() {
  process.env[SAVE_PATH_ENV] = '1';
}

/**
 * 导出失败时给一条能照做的信息；不是闸门造成的错误原样返回。
 * @param res 主进程 `export` 的返回
 * @param port 当前调试端口，用来拼启动命令
 * @param format 导出格式，仅用于文案
 */
export function explainSavePathGate(res, port, format = 'file') {
  const err = res && typeof res.error === 'string' ? res.error : '';
  if (!err || !err.includes(SAVE_PATH_ENV)) {
    return new Error(`export ${format} failed: ${err || JSON.stringify(res)}`);
  }
  const ps = `$env:${SAVE_PATH_ENV}=1; npm start -- --remote-debugging-port=${port}`;
  return new Error(
    [
      `导出 ${format} 被主进程拒绝：这个 Electron 启动时没有带 ${SAVE_PATH_ENV}=1。`,
      '本脚本只负责连上已经启动的 UI，改自己进程的环境变量传不过去 —— 要重开 UI：',
      `  ${ps}`,
      '（bash/sh: MOOCR_ALLOW_SAVE_PATH=1 npm start -- --remote-debugging-port=' + port + '）',
    ].join('\n')
  );
}
