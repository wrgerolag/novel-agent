/**
 * QA-01 越界守卫单测：
 * - 5 条绕过路径（库名/端口/options/PGSERVICEFILE/PGDATABASE）在当前进程抛出；
 * - 子进程运行守卫 CLI，逐条断言 **exit 1 且不建立连接**；
 * - Redis 只允许 6380（test 15 / e2e 14）。
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertSafeTestDatabaseUrl,
  assertSafeTestRedisUrl,
  TestEnvironmentGuardError,
} from './test-env-guard';

const VALID = 'postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main';
const TSX_CLI = join(__dirname, '../../../../node_modules/tsx/dist/cli.mjs');
const SCRIPT = join(__dirname, '../../../../ops/test-env-guard.ts');

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PGSERVICEFILE;
  delete env.PGDATABASE;
  delete env.PGPORT;
  return { ...env, ...overrides };
}

interface CliResult {
  readonly ok: boolean;
  readonly status: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

function runGuard(url: string, env: NodeJS.ProcessEnv = cleanEnv()): CliResult {
  try {
    const stdout = execFileSync(process.execPath, [TSX_CLI, SCRIPT, 'pg', url], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stderr: '', stdout };
  } catch (error) {
    const failure = error as { status?: number; stderr?: Buffer | string; stdout?: Buffer | string };
    return {
      ok: false,
      status: failure.status ?? null,
      stderr: String(failure.stderr ?? ''),
      stdout: String(failure.stdout ?? ''),
    };
  }
}

describe('PG 守卫：5 条绕过路径（纯函数）', () => {
  it('合法 URL 通过', () => {
    expect(assertSafeTestDatabaseUrl(VALID).hostname).toBe('127.0.0.1');
  });

  it('库名不在 ^novel_agent_(test_.+|e2e)$ → 拒绝', () => {
    expect(() =>
      assertSafeTestDatabaseUrl('postgres://postgres:1234@127.0.0.1:5433/novel_agent'),
    ).toThrowError(TestEnvironmentGuardError);
  });

  it('端口 5432（用户服务）→ 拒绝', () => {
    expect(() =>
      assertSafeTestDatabaseUrl('postgres://postgres:1234@127.0.0.1:5432/novel_agent_test_main'),
    ).toThrowError(/5433|5432/);
  });

  it('连接串 options= → 拒绝（最隐蔽的 search_path 绕过）', () => {
    expect(() =>
      assertSafeTestDatabaseUrl(
        'postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main?options=-c%20search_path%3Dpublic',
      ),
    ).toThrowError(/options/);
  });

  it('PGSERVICEFILE / PGDATABASE 覆盖 → 拒绝', () => {
    expect(() => assertSafeTestDatabaseUrl(VALID, cleanEnv({ PGSERVICEFILE: 'C:/x.pg_service' }))).toThrowError(
      /PGSERVICEFILE/,
    );
    expect(() => assertSafeTestDatabaseUrl(VALID, cleanEnv({ PGDATABASE: 'postgres' }))).toThrowError(
      /PGDATABASE/,
    );
  });

  it('dbname 参数与路径不一致 → 拒绝', () => {
    expect(() =>
      assertSafeTestDatabaseUrl(
        'postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main?dbname=postgres',
      ),
    ).toThrowError(/dbname/);
  });
});

describe('PG 守卫：CLI exit 1 且不建连接', () => {
  it('合法 URL → exit 0（只校验，不连接）', () => {
    const result = runGuard(VALID);
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain('GUARD_OK');
  });

  const bypasses: readonly { name: string; url: string; env?: Record<string, string> }[] = [
    { name: '库名', url: 'postgres://postgres:1234@127.0.0.1:5433/novel_agent' },
    { name: '端口', url: 'postgres://postgres:1234@127.0.0.1:5432/novel_agent_test_main' },
    {
      name: 'options',
      url: 'postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main?options=-c%20search_path%3Dpublic',
    },
    { name: 'PGSERVICEFILE', url: VALID, env: { PGSERVICEFILE: 'C:/x.pg_service' } },
    { name: 'PGDATABASE', url: VALID, env: { PGDATABASE: 'postgres' } },
  ];

  for (const bypass of bypasses) {
    it(`${bypass.name} 绕过 → exit 1`, () => {
      const result = runGuard(bypass.url, cleanEnv(bypass.env ?? {}));
      expect(result.ok).toBe(false);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/GUARD|测试环境守卫拒绝/);
    });
  }
});

describe('Redis 守卫：只允许 6380', () => {
  it('6379 用户实例 → 拒绝', () => {
    expect(() => assertSafeTestRedisUrl('redis://127.0.0.1:6379/15', 'test')).toThrowError(/6380|6379/);
  });

  it('6380 + test index 15 / e2e index 14 → 通过', () => {
    expect(assertSafeTestRedisUrl('redis://127.0.0.1:6380/15', 'test').port).toBe('6380');
    expect(assertSafeTestRedisUrl('redis://127.0.0.1:6380/14', 'e2e').port).toBe('6380');
  });

  it('6380 但 index 错误 → 拒绝', () => {
    expect(() => assertSafeTestRedisUrl('redis://127.0.0.1:6380/0', 'test')).toThrowError(/index 15/);
  });
});

describe('PG 守卫：URL 组件覆盖类绕过', () => {
  it('host 查询参数覆盖 → 拒绝', () => {
    expect(() =>
      assertSafeTestDatabaseUrl(
        'postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main?host=evil.example.com',
      ),
    ).toThrowError(/host=/);
  });

  it('port 查询参数覆盖 → 拒绝（不能把 5433 写成 5432 再绕过）', () => {
    expect(() =>
      assertSafeTestDatabaseUrl('postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main?port=5432'),
    ).toThrowError(/port=/);
  });

  it('user 查询参数覆盖 → 拒绝', () => {
    expect(() =>
      assertSafeTestDatabaseUrl('postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main?user=postgres'),
    ).toThrowError(/user=/);
  });

  it('重复 dbname 参数（任一不一致）→ 拒绝', () => {
    expect(() =>
      assertSafeTestDatabaseUrl(
        'postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main?dbname=novel_agent_test_main&dbname=postgres',
      ),
    ).toThrowError(/dbname/);
  });
});
