/**
 * QA-01 守卫 CLI：验证 URL 后立即退出，**不建立任何连接**。
 * 用法：`node --import tsx ops/test-env-guard.ts pg <url>` 或 `redis <url>`
 * 测试用它证明 5 条绕过路径都会 exit 1。
 */
'use strict';

import {
  assertSafeTestDatabaseUrl,
  assertSafeTestRedisUrl,
} from '../packages/storage/src/testing/test-env-guard';

const kind = process.argv[2] === 'redis' ? 'redis' : 'pg';
const raw =
  process.argv[3] ??
  (kind === 'redis' ? process.env.TEST_REDIS_URL : process.env.DATABASE_URL_TEST) ??
  '';

try {
  if (kind === 'redis') assertSafeTestRedisUrl(raw, 'test');
  else assertSafeTestDatabaseUrl(raw);
  process.stdout.write('GUARD_OK\n');
  process.exitCode = 0;
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exitCode = 1;
}
