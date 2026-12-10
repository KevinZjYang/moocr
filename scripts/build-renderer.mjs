/**
 * 构建渲染进程（vite build）。独立成脚本是为了让 `npm start` 也能一条龙。
 *
 * 顺带把 pdfjs 的 cmaps / standard_fonts 拷进产物：中文 PDF 里常见的 CID 字体
 * 需要 cmap 才能拿到字形映射，缺了会让 page.render() 卡在字体加载上不 resolve
 * （既不报错也不出图）。它们不在 node_modules 之外，所以必须随产物一起走。
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const outDir = path.join(root, 'dist', 'renderer');

function copyPdfAssets() {
  const src = path.join(root, 'node_modules', 'pdfjs-dist');
  for (const dir of ['cmaps', 'standard_fonts']) {
    const from = path.join(src, dir);
    const to = path.join(outDir, dir);
    if (!fs.existsSync(from)) {
      console.warn(`跳过 ${dir}：pdfjs-dist 里没有这个目录`);
      continue;
    }
    fs.mkdirSync(to, { recursive: true });
    // 用 cpSync 保持逐字节一致；pdfjs 会按固定文件名去取，不能改名或压缩
    fs.cpSync(from, to, { recursive: true });
    const n = fs.readdirSync(to).length;
    console.log(`已拷贝 pdfjs/${dir} → dist/renderer/${dir}（${n} 个文件）`);
  }
}

const child = spawn(process.execPath, [viteBin, 'build'], { stdio: 'inherit', cwd: root });
child.on('exit', (code) => {
  if (code !== 0) process.exit(code ?? 1);
  copyPdfAssets();
  process.exit(0);
});
