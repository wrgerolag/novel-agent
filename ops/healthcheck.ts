#!/usr/bin/env tsx
/**
 * ops/healthcheck.ts —— /doctor 的命令行壳（架构 §4）。
 *
 * **与 GET /doctor 同源实现、同一判据**：直接 import @novel/server/doctor 的
 * 运行时，不走 HTTP（服务未起时也能体检）。
 * 退出码：overall=fail → 1；其余 → 0（符合架构 §4「退出码 0/1」）。
 */
'use strict';

import { createDoctorRuntime, ensureDataDirs } from '@novel/server/doctor';
import { createLogger, loadConfig } from '@novel/server';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger('healthcheck', 'error'); // CLI 只输出最终 JSON，不混日志
  await ensureDataDirs(config);
  const runtime = createDoctorRuntime(config, logger);
  try {
    const report = await runtime.runDoctor();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.overall === 'fail' ? 1 : 0);
  } finally {
    await runtime.dispose();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`healthcheck 失败：${(error as Error).message}\n`);
  process.exit(1);
});
