/**
 * E2E 环境解析单测（QA-01 ⑥）：5433 / novel_agent_e2e / Redis 6380 index 14。
 * 不依赖 Playwright；配置层只调用 resolveE2eEnv()。
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveE2eEnv } from './e2e-env';

const DB = 'postgres://postgres:1234@127.0.0.1:5433/novel_agent_e2e';
const REDIS = 'redis://127.0.0.1:6380/14';
const ENV = { DATABASE_URL_E2E: DB, E2E_REDIS_URL: REDIS };

function envFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'qa01-e2e-env-'));
  const file = join(dir, '.env');
  writeFileSync(file, content, 'utf8');
  return file;
}

describe('resolveE2eEnv', () => {
  it('合法 env → 原样返回', () => {
    expect(resolveE2eEnv(ENV, null)).toEqual({ databaseUrl: DB, redisUrl: REDIS });
  });

  it('env 为空时从 .env 读取', () => {
    const file = envFile(`DATABASE_URL_E2E=${DB}
E2E_REDIS_URL=${REDIS}
`);
    expect(resolveE2eEnv({}, file)).toEqual({ databaseUrl: DB, redisUrl: REDIS });
  });

  it('5432 用户库端口 → 拒绝', () => {
    expect(() =>
      resolveE2eEnv({ DATABASE_URL_E2E: 'postgres://postgres:1234@127.0.0.1:5432/novel_agent_e2e', E2E_REDIS_URL: REDIS }, null),
    ).toThrow(/5433/);
  });

  it('测试库 novel_agent_test_main → 拒绝（e2e 必须独立库）', () => {
    expect(() =>
      resolveE2eEnv({ DATABASE_URL_E2E: 'postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main', E2E_REDIS_URL: REDIS }, null),
    ).toThrow(/novel_agent_/);
  });

  it('6379 用户 Redis → 拒绝', () => {
    expect(() =>
      resolveE2eEnv({ DATABASE_URL_E2E: DB, E2E_REDIS_URL: 'redis://127.0.0.1:6379/14' }, null),
    ).toThrow(/6380/);
  });

  it('Redis index 15（集成测试的）→ 拒绝', () => {
    expect(() =>
      resolveE2eEnv({ DATABASE_URL_E2E: DB, E2E_REDIS_URL: 'redis://127.0.0.1:6380/15' }, null),
    ).toThrow(/index 14/);
  });

  it('缺少键 → 明确报缺哪个键', () => {
    expect(() => resolveE2eEnv({ E2E_REDIS_URL: REDIS }, null)).toThrow(/DATABASE_URL_E2E/);
    expect(() => resolveE2eEnv({ DATABASE_URL_E2E: DB }, null)).toThrow(/E2E_REDIS_URL/);
  });

  it('PGDATABASE 环境变量覆盖 → 拒绝（第 0 层守卫）', () => {
    expect(() => resolveE2eEnv({ ...ENV, PGDATABASE: 'postgres' }, null)).toThrow(/PGDATABASE/);
  });
});
