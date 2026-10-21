/**
 * PgProbe（5433 测试集群控制）单测：注入 Runner 断言命令构造，
 * 不真执行（真停集群的用例归 S1-QA-01 的集成测试）。
 */
import { describe, expect, it } from 'vitest';
import { assertTestClusterPort, PgProbe, TEST_CLUSTER_PORT } from './pg-cluster-probe';

interface Call {
  readonly exe: string;
  readonly args: readonly string[];
}

function recorder(): { calls: Call[]; runner: (exe: string, args: readonly string[]) => { stdout: string } } {
  const calls: Call[] = [];
  return {
    calls,
    runner: (exe, args) => {
      calls.push({ exe, args });
      return { stdout: '' };
    },
  };
}

const BASE = { dataDir: 'C:/Users/ASUS/AppData/Local/Temp/novel-pg-test', port: TEST_CLUSTER_PORT };

describe('PgProbe 护栏（只允许 5433）', () => {
  it('成功：5433 放行', () => {
    expect(() => assertTestClusterPort(5433)).not.toThrow();
  });

  it('失败：5432 / 6379 一律拒绝，且文案点明用户服务', () => {
    expect(() => assertTestClusterPort(5432)).toThrow(/postgresql-x64-16/);
    expect(() => assertTestClusterPort(6379)).toThrow(/5433/);
  });

  it('失败：系统 PG 数据目录不可作为测试集群', () => {
    expect(
      () => new PgProbe({ dataDir: 'C:/Program Files/PostgreSQL/16/data', port: 5433 }),
    ).toThrow(/系统 PG 数据目录/);
  });
});

describe('PgProbe 命令构造', () => {
  it('成功：start 带 -D/-l（不等待就绪），stop 为 fast，stopImmediate 为 immediate', () => {
    const { calls, runner } = recorder();
    const probe = new PgProbe(BASE, runner);
    probe.start();
    probe.stop();
    probe.stopImmediate();
    expect(calls.map((c) => c.args.join(' '))).toEqual([
      `-D ${BASE.dataDir} -l ${BASE.dataDir}.log start`,
      `-D ${BASE.dataDir} stop -m fast`,
      `-D ${BASE.dataDir} stop -m immediate`,
    ]);
    expect(calls.every((c) => c.exe.endsWith('pg_ctl.exe'))).toBe(true);
  });

  it('成功：waitReady 只轮询 5433 的 pg_isready', () => {
    const { calls, runner } = recorder();
    const probe = new PgProbe(BASE, runner);
    probe.waitReady(500);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.exe.endsWith('pg_isready.exe')).toBe(true);
    expect(calls[0]?.args).toContain('5433');
  });

  it('成功：terminateBackends 只连 5433 且条件用 current_database()', () => {
    const { calls, runner } = recorder();
    const probe = new PgProbe(BASE, runner);
    probe.terminateBackends('novel_agent_test');
    const sql = calls[0]?.args.at(-1) ?? '';
    expect(calls[0]?.args).toContain('5433');
    expect(sql).toContain('datname = current_database()');
    expect(sql).toContain('pg_terminate_backend');
  });

  it('成功：setMaxConnections 走 ALTER SYSTEM 且带数值', () => {
    const { calls, runner } = recorder();
    const probe = new PgProbe(BASE, runner);
    probe.setMaxConnections(1);
    expect(calls[0]?.args.at(-1)).toBe('ALTER SYSTEM SET max_connections = 1');
  });

  it('失败：max_connections 非法值拒绝', () => {
    const probe = new PgProbe(BASE, () => ({ stdout: '' }));
    expect(() => probe.setMaxConnections(0)).toThrow(/非法/);
  });
});
