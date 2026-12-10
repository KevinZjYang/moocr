/**
 * 渲染层的环境类型（capability-gaps G25）。
 *
 * 两件事，缺了都会让 `tsc --noEmit` 报错，而只靠 esbuild 剥类型时看不见：
 *
 * 1) `?url` 导入（pdf.js 的 worker、e2e 夹具的 PDF）是 Vite 的约定，
 *    TypeScript 侧需要 `vite/client` 的模块声明，否则每个这样的导入都是一条 TS2307；
 * 2) `window.moocr` 是 preload 经 contextBridge 暴露的 API。不声明它的话，
 *    渲染层对它的每次调用都是 `any`，主进程改签名也照不到任何错。
 */
/// <reference types="vite/client" />
import type { Api } from '../../desktop/src/preload.ts';

declare global {
  interface Window {
    moocr: Api;
  }
}
