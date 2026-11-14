/**
 * ESLint 扁平配置（P1-A）——只开「真会出事」的规则，不做风格之争。
 *
 * 背景：本仓此前只有 `tsc --noEmit` 与 vitest 两道门禁。类型系统抓不到
 * 「Promise 忘了 await」（不报错、静默半途而废）和「把 async 函数直接塞给 onClick」
 * 这类运行时坑，而这正是本仓最常见的两种写法。
 *
 * 刻意不开的：
 * - 格式类（缩进/引号/排序）交给各自文件，避免一次全仓重排掩盖真实 diff；
 * - `no-unused-vars` 交给 tsc 的 noUnusedLocals（同一件事不要两个口径）；
 * - `no-explicit-any` 开着，但仓里当前是 0 处，属于「保持现状」而不是改造任务。
 */
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/release/**',
      '**/coverage/**',
      '**/*.d.ts',
      '参考项目/**',
      'build/**',
      'bench/**',
      'data/**',
      'tmp/**',
      'apps/desktop/dist/**',
    ],
  },
  {
    files: ['packages/**/*.ts', 'packages/**/*.tsx', 'apps/**/*.ts', 'apps/**/*.tsx', 'ops/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        // 用 projectService 而不是手写 project 列表：monorepo 每个包一个 tsconfig，
        // 手写清单在新增包时会静默落下（lint 通过但没检查）。
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      // 只注册插件、不铺 recommended 规则集：本批的目标是「补上缺失的门禁」，
      // 不是把整仓风格重排一遍。
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-debugger': 'error',
      'no-console': 'error',
      // 吞错是这仓的另一类老问题：空 catch 让「降级」看起来像「成功」。
      'no-empty': ['error', { allowEmptyCatch: false }],
    },
  },
  {
    // 桌面壳与运维脚本的职责就是往终端写字；测试里允许 console 便于定位。
    files: ['apps/desktop/**/*.ts', 'ops/**/*.ts', '**/*.test.ts', '**/*.test.tsx', '**/*.integration.test.ts', '**/*.e2e.test.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    // React 侧只开「真 bug」的那条：条件式调用 Hook 会让组件状态错位。
    // exhaustive-deps 保持 warn（存量里有多处刻意省略依赖，并带有 disable 注释）。
    files: ['packages/ui/**/*.tsx', 'packages/ui/**/*.ts'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    // 依赖注入点常需要用 `undefined` 与 `null` 表达「没传」与「显式清空」，
    // 这里不放开 `== null`（会掩盖 0/'' 与 null 的区别），只在测试里放宽空块。
    files: ['**/*.test.ts', '**/*.test.tsx', '**/*.integration.test.ts', '**/*.e2e.test.ts'],
    rules: { 'no-empty': 'off' },
  },
);
