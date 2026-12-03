// 构建可运行样例：main 逻辑进程 + sample 编排脚本（Node 不认 TS，与 e2e 同一条打包管线）。
import { build } from 'esbuild';

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
};

await build({
  ...common,
  entryPoints: ['src/main.ts'],
  outfile: 'scripts/.main.bundle.mjs',
});
await build({
  ...common,
  entryPoints: ['scripts/sample-enter.ts'],
  outfile: 'scripts/.sample.bundle.mjs',
});
