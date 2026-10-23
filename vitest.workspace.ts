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
    // WorkBuddy fs 垫片在 %TEMP% 下偶发 EPERM（vitest 写 SSR 缓存）→ 缓存改到仓库内
    cacheDir: 'node_modules/.vitest-cache/packages',
    test: {
      name: 'packages',
      pool: 'forks',
      fileParallelism: false,
      setupFiles: ['vitest.setup.ts'],
      // 备份/恢复类集成套件的 beforeAll 要建库 + pg_dump + 恢复，实测 12–18s，
      // 默认 10s hookTimeout 会让它随机判失败（断言本身从不超时，故只放宽钩子）。
      hookTimeout: 30_000,
      /**
       * 真库集成用例同样不能用默认 5s `testTimeout`：实测 `with-test-db.integration.test.ts`
       * 的两条 `reset` 用例单跑 1.29s / 1.36s，全量套件里（同一 5433 上还要跑 pg_dump/restore）
       * 被压到 >5s 直接判超时（2026-10-23 连续两次全量复现）。放宽到 30s，
       * 更长的建库/恢复类用例仍按文件内显式超时（180s/90s）单独标注。
       */
      testTimeout: 30_000,
      // 单 fork：WorkBuddy fs 垫片下多 fork 并发写 vitest SSR 缓存会 EPERM（2026-10-20 实测）
      poolOptions: { forks: { singleFork: true } },
      include: [
        'packages/*/src/**/*.{test,spec}.{ts,tsx}',
        'packages/*/{test,tests}/**/*.{test,spec}.{ts,tsx}',
      ],
    },
  },
  {
    cacheDir: 'node_modules/.vitest-cache/apps',
    test: {
      name: 'apps',
      pool: 'forks',
      fileParallelism: false,
      // 单 fork：WorkBuddy fs 垫片下多 fork 并发写 vitest SSR 缓存会 EPERM（2026-10-20 实测）
      poolOptions: { forks: { singleFork: true } },
      include: ['apps/*/{src,test,tests}/**/*.{test,spec}.{ts,tsx}'],
    },
  },
  {
    cacheDir: 'node_modules/.vitest-cache/ops',
    test: {
      name: 'ops',
      pool: 'forks',
      fileParallelism: false,
      // 单 fork：WorkBuddy fs 垫片下多 fork 并发写 vitest SSR 缓存会 EPERM（2026-10-20 实测）
      poolOptions: { forks: { singleFork: true } },
      include: ['ops/**/*.test.ts'],
    },
  },
]);
