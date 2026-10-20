import { defineWorkspace } from 'vitest/config';

/**
 * vitest 多包编排（架构设计 §4）。
 *
 * - `pool: 'forks'`：Node 侧集成测试（PG / Redis）要求每 worker 进程隔离，
 *   避免共享连接与全局状态串味；「每 worker 独立 PG schema + Redis index 15」
 *   的落地细节归 S1-QA-01。
 * - include 只声明发现规则；本骨架期无任何 *.test.ts，由
 *   `vitest run --passWithNoTests`（根 package.json 的 test 脚本）保证退出码 0。
 */
export default defineWorkspace([
  {
    test: {
      name: 'packages',
      pool: 'forks',
      include: [
        'packages/*/src/**/*.{test,spec}.{ts,tsx}',
        'packages/*/{test,tests}/**/*.{test,spec}.{ts,tsx}',
      ],
    },
  },
  {
    test: {
      name: 'apps',
      pool: 'forks',
      include: ['apps/*/{src,test,tests}/**/*.{test,spec}.{ts,tsx}'],
    },
  },
]);
