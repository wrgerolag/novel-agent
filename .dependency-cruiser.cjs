/**
 * 反向依赖断言（架构设计 §3.2「反向依赖规则（CI 检查）」五条，ADR-21 的缝）。
 *
 * 运行：`pnpm verify`（= depcruise --config .dependency-cruiser.cjs --output-type err packages apps）
 * 门禁：任一条规则违规 → 退出码非 0。
 *
 *   ① ui 不得 import 除 shared-types 外的任何 packages/*
 *   ② core-domain 不得 import storage / node:*
 *   ③ ai-engine 不得 import server
 *   ④ prompt-kit 不得 import storage
 *   ⑤ server / ai-engine / core-domain 不得 import
 *      drizzle-orm / pg / ioredis / better-sqlite3
 *      —— 只有 packages/storage/src/drivers/** 可以
 *
 * 路径正则说明：
 * - S  = 匹配一个路径分隔符（/ 或 \，兼容 Windows）
 * - NC = 字符类内部的分隔符字符（用于 [^NC] = 非分隔符）
 * - depcruise 会把 workspace 链接 realpath 成 packages/<pkg>/src/... 形态；
 *   软链形态（.../node_modules/@novel/<pkg>/...）的模式一并保留作兜底。
 * - tsPreCompilationDeps: true 让 TS type-only import 也进依赖图，
 *   否则纯类型跨包边对断言完全不可见（规则会被架空）。
 */
'use strict';

/** 一个路径分隔符（/ 或 \）。 */
const S = '[\\\\/]';
/** 字符类内部使用的分隔符字符（配合 [^...] 表示「非分隔符」）。 */
const NC = '\\\\/';

/** workspace 包真实源码路径（src/lib/dist 三种产物目录）。 */
const realPkg = (pkg) => `^packages${S}${pkg}${S}(?:src|lib|dist)${S}`;
/** 通过 workspace 协议软链进来的依赖路径（未被 realpath 时的形态）。 */
const linkedPkg = (pkg) =>
  `^packages${S}[^${NC}]+${S}node_modules${S}@novel${S}${pkg}${S}`;
/** Node 内置模块名（depcruise 会把 node:fs 归一为 fs；两者都匹配）。 */
const nodeBuiltins =
  '^(?:node:)?(?:assert|assert/strict|async_hooks|buffer|child_process|cluster|console|constants|crypto|dgram|diagnostics_channel|dns|domain|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|punycode|querystring|readline|repl|stream|string_decoder|sys|timers|tls|trace_events|tty|url|util|v8|vm|wasi|worker_threads|zlib)$';

module.exports = {
  options: {
    // 把 TS type-only import（import type / export type）也纳入依赖图：
    // 否则纯类型跨包边对断言完全不可见（骨架期跨包 import 均为 type-only，
    // 规则①~⑤会被架空）。类型依赖同样是架构约束，必须可被规则命中。
    tsPreCompilationDeps: true,
    // 不遍历 node_modules 内部（边仍会出现在依赖图里，规则可断言；
    // 只遍历会让 10 个 workspace 的巡航保持秒级）。
    doNotFollow: { path: 'node_modules' },
  },
  forbidden: [
    {
      // ① ui 只允许依赖 shared-types（且仅类型）；禁止绕过 HTTP API 直连后端包。
      name: 'ui-only-talks-to-shared-types',
      comment:
        '架构 §3.2 规则①：ui 不得 import 除 shared-types 外的任何 packages/*（禁止绕过 API 直连 DB）',
      severity: 'error',
      from: { path: `^packages${S}ui${S}` },
      to: {
        path: [
          // 真实路径（realpath 后）：其它包的 src/lib/dist（排除 ui 自身与 shared-types）
          `^packages${S}(?!shared-types${S}|ui${S})[^${NC}]+${S}(?:src|lib|dist)${S}`,
          // 软链路径：ui 依赖里的 workspace 包（排除 shared-types）
          `^packages${S}ui${S}node_modules${S}@novel${S}(?!shared-types${S})`,
        ],
      },
    },
    {
      // ② core-domain 不含 IO：不得 import storage，也不得 import node: 内置模块。
      name: 'core-domain-no-storage-no-node-core',
      comment:
        '架构 §3.2 规则②：core-domain 不得 import storage / node:*（业务规则与状态机保持纯粹）',
      severity: 'error',
      from: { path: `^packages${S}core-domain${S}` },
      to: {
        path: [
          realPkg('storage'),
          linkedPkg('storage'),
          '^node:',
          nodeBuiltins,
        ],
      },
    },
    {
      // ③ ai-engine 不依赖 server（依赖方向单向：server → ai-engine）。
      name: 'ai-engine-never-imports-server',
      comment: '架构 §3.2 规则③：ai-engine 不得 import server',
      severity: 'error',
      from: { path: `^packages${S}ai-engine${S}` },
      to: {
        path: [realPkg('server'), linkedPkg('server')],
      },
    },
    {
      // ④ prompt-kit 保持纯粹：模板内容由 server 传入，不得 import storage。
      name: 'prompt-kit-no-storage',
      comment: '架构 §3.2 规则④：prompt-kit 不得 import storage',
      severity: 'error',
      from: { path: `^packages${S}prompt-kit${S}` },
      to: {
        path: [realPkg('storage'), linkedPkg('storage')],
      },
    },
    {
      // ⑤ ADR-21 的缝：基础设施驱动只能出现在 storage/src/drivers/**。
      // from 只列业务层，storage/src/drivers/** 天然不在约束范围内。
      name: 'no-infra-drivers-in-business-layers',
      comment:
        '架构 §3.2 规则⑤（ADR-21）：server/ai-engine/core-domain 不得 import drizzle-orm/pg/ioredis/better-sqlite3，只有 packages/storage/src/drivers/** 可以',
      severity: 'error',
      from: {
        path: [
          `^packages${S}server${S}`,
          `^packages${S}ai-engine${S}`,
          `^packages${S}core-domain${S}`,
        ],
        // ADR-21 约束的是生产模块。集成测试需要直接驱动 PG 错误、连接池与踢连接，
        // 这类基础设施断言无法仅靠 storage 抽象复现；`.test.ts` 不进入生产包。
        pathNot: ['\\.test\\.tsx?$'],
      },
      to: {
        path: [
          // npm / pnpm hoisted 平铺布局：node_modules/<pkg>
          `^node_modules${S}(?:pg|drizzle-orm|ioredis|better-sqlite3)(?:${S}|$)`,
          // isolated 布局的虚拟仓库 slot：node_modules/<slot>/node_modules/<pkg>
          `^node_modules${S}[^${NC}]+${S}node_modules${S}(?:pg|drizzle-orm|ioredis|better-sqlite3)(?:${S}|$)`,
          // 依赖直接软链在包内 node_modules 且未被 realpath 的布局
          `^packages${S}[^${NC}]+${S}node_modules${S}(?:pg|drizzle-orm|ioredis|better-sqlite3)(?:${S}|$)`,
          // 尚未安装 / 无法解析时的裸限定符兜底
          '^(?:pg|ioredis|better-sqlite3)$',
          `^drizzle-orm(?:${S}|$)`,
        ],
      },
    },
    {
      // ⑥ 桌面运行时保持「无 workspace 依赖」：它要能被打进 Electron 主进程，
      // 一旦 import 了 storage/server，就会把 pg/ioredis/Fastify 拖进主进程包。
      name: 'desktop-runtime-no-workspace-deps',
      comment:
        'S3-APP-01：packages/desktop-runtime 只允许 Node 内置模块与自身文件，不得 import 其它 workspace 包',
      severity: 'error',
      from: { path: `^packages${S}desktop-runtime${S}` },
      to: {
        path: [
          `^packages${S}(?!desktop-runtime${S})[^${NC}]+${S}(?:src|lib|dist)${S}`,
          `^packages${S}desktop-runtime${S}node_modules${S}@novel${S}`,
        ],
      },
    },
  ],
};
