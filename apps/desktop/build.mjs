/**
 * 桌面壳构建（esbuild）：主进程 / 健康子进程 / 真实 Fastify 服务 各打一个文件。
 *
 * 服务用 ESM + `createRequire` 横幅：Fastify 是 ESM，而 `pg` 等依赖里有动态 `require`，
 * 纯 ESM 包里会抛 `Dynamic require of "events" is not supported`（实测）。
 */
import { build } from 'esbuild';

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  logLevel: 'info',
};

await build({
  ...shared,
  entryPoints: ['src/main.ts'],
  format: 'cjs',
  external: ['electron'],
  outfile: 'dist/main.js',
});

await build({
  ...shared,
  entryPoints: ['src/service/health-server.ts'],
  format: 'cjs',
  outfile: 'dist/service/health-server.js',
});

await build({
  ...shared,
  entryPoints: ['../../packages/server/src/main.ts'],
  format: 'esm',
  external: ['pg-native'],
  outfile: 'dist/service/server.mjs',
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});
