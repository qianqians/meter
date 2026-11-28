// esbuild 打包 main（Node 不认 TS 的无扩展名 import，与 e2e 同一条打包管线）：
//   node scripts/main.build.mjs && node scripts/.main.bundle.mjs -config logic.json
import { build } from 'esbuild';
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: 'scripts/.main.bundle.mjs',
  packages: 'external',
});
