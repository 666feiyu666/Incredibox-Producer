import { defineConfig } from 'vite';
import pkg from './package.json' with { type: 'json' };
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const wsPort = Number(process.env.IC_WS_PORT ?? 9451);

/**
 * Guest 运行时打包：单文件 IIFE，无外部依赖，产出 dist/guest.bundle.js。
 * Bridge 直接把这个文件的内容丢进 Runtime.evaluate，完成热注入。
 */
export default defineConfig({
  build: {
    lib: {
      entry: resolve(here, 'src/index.ts'),
      name: 'IncrediboxAgent',
      formats: ['iife'],
      fileName: () => 'guest.bundle.js',
    },
    outDir: resolve(here, '../../dist'),
    emptyOutDir: false,
    target: 'chrome110',
    minify: false,
    sourcemap: false,
    reportCompressedSize: false,
  },
  define: {
    __AGENT_VERSION__: JSON.stringify(pkg.version),
    __WS_PORT__: JSON.stringify(wsPort),
  },
});
