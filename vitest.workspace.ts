import { defineWorkspace } from 'vitest/config';

/**
 * vitest 多包编排（架构 §4）。
 *
 * - `pool: 'forks'`：Node 侧集成测试（PG / Redis）要求每 worker 进程隔离，
 *   避免共享连接与全局状态串味；「每 worker 独立 PG schema + Redis index 15」
 *   的落地细节归 S1-QA-01。
 * - `fileParallelism: false`：文件级串行收集——本机（WorkBuddy fs 垫片环境）
 *   vitest 外部模块执行器并发写同一临时缓存文件会 EPERM，导致个别测试文件
 *   被静默漏收集（2026-10-20 实测：3 project 并行时偶发）。串行收集消除竞争；
 *   worker 级并行（forks）保留，供 S1-QA-01 的 PG/Redis 集成测试扩展。
 * - include 只声明发现规则。
 */
export default defineWorkspace([
  {
    test: {
      name: 'packages',
      pool: 'forks',
      fileParallelism: false,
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
      fileParallelism: false,
      include: ['apps/*/{src,test,tests}/**/*.{test,spec}.{ts,tsx}'],
    },
  },
  {
    test: {
      name: 'ops',
      pool: 'forks',
      fileParallelism: false,
      include: ['ops/**/*.test.ts'],
    },
  },
]);
