/**
 * S3-INF-01 随包捆绑判定单测（纯函数，无需安装包）。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PORTS,
  PG_BUNDLE_BINS,
  PG_BUNDLE_DLLS,
  QA_RESERVED_PORTS,
  REDIS_BUNDLE_BINS,
  REDIS_BUNDLE_DLLS,
  dataDirs,
  firstLaunchPostgresConf,
  firstLaunchRedisConf,
  pickPort,
  planBundle,
  planPorts,
  planRetention,
  sparePort,
  portNotice,
  PORT_LADDER,
} from './plan';

const PG_ROOT = 'C:/Program Files/PostgreSQL/16';
const REDIS_ROOT = 'D:/RedisGo/redis';

function fakeFs(files: Record<string, number>, dirs: Record<string, number>) {
  return {
    fileSize: (path: string) => files[path] ?? null,
    dirSize: (path: string) => dirs[path] ?? null,
  };
}

describe('planBundle 清单与体积', () => {
  it('齐件时按分组合计，缺件必须点名（不许按 0 字节混过去）', () => {
    const files: Record<string, number> = {};
    for (const bin of [...PG_BUNDLE_BINS, ...PG_BUNDLE_DLLS]) files[`${PG_ROOT}/bin/${bin}`] = 1_000;
    for (const dll of REDIS_BUNDLE_DLLS) files[`${REDIS_ROOT}/${dll}`] = 2_000;
    const dirs: Record<string, number> = {
      [`${PG_ROOT}/lib`]: 10_000,
      [`${PG_ROOT}/share`]: 20_000,
    };
    const plan = planBundle({
      pgRoot: PG_ROOT,
      redisRoot: REDIS_ROOT,
      ...fakeFs(files, dirs),
    });
    // Redis 可执行文件未提供 → 逐项进 missing；check-aof/rdb/sentinel 刻意不进包（见模块注释）
    expect(plan.missing).toEqual(REDIS_BUNDLE_BINS.map((bin) => `redis/${bin}`));
    expect(plan.pgBytes).toBe((PG_BUNDLE_BINS.length + PG_BUNDLE_DLLS.length) * 1_000 + 30_000);
    expect(plan.redisBytes).toBe(REDIS_BUNDLE_DLLS.length * 2_000);
    expect(plan.totalBytes).toBe(plan.pgBytes + plan.redisBytes);
    expect(plan.entries.some((entry) => entry.label === 'pg/share/**')).toBe(true);
  });

  it('exe 齐但依赖 DLL 没进包 → 必须点名（现场只给一句「连接数据库失败」，看不出是包散架）', () => {
    const files: Record<string, number> = {};
    for (const bin of PG_BUNDLE_BINS) files[`${PG_ROOT}/bin/${bin}`] = 1_000;
    for (const dll of REDIS_BUNDLE_DLLS) files[`${REDIS_ROOT}/${dll}`] = 2_000;
    const plan = planBundle({
      pgRoot: PG_ROOT,
      redisRoot: REDIS_ROOT,
      ...fakeFs(files, { [`${PG_ROOT}/lib`]: 10_000, [`${PG_ROOT}/share`]: 20_000 }),
    });
    // 缺件里必须逐条列出 pg/bin/*.dll，尤其 libpq.dll——psql.exe 没有它连进程都起不来
    expect(plan.missing).toEqual([
      ...PG_BUNDLE_DLLS.map((dll) => `pg/bin/${dll}`),
      ...REDIS_BUNDLE_BINS.map((bin) => `redis/${bin}`),
    ]);
    expect(plan.missing).toContain('pg/bin/libpq.dll');
  });

  it('PG 整目录缺一个就判不可打包（扩展/时区/bki 不可省）', () => {
    const files: Record<string, number> = {};
    for (const bin of PG_BUNDLE_BINS) files[`${PG_ROOT}/bin/${bin}`] = 1;
    const plan = planBundle({
      pgRoot: PG_ROOT,
      redisRoot: REDIS_ROOT,
      ...fakeFs(files, { [`${PG_ROOT}/lib`]: 1 }),
    });
    expect(plan.missing).toContain('pg/share/**');
  });
});

describe('端口分配', () => {
  it('全空闲时用默认端口，且不产生降级提示', () => {
    const plan = planPorts(new Set<number>());
    expect(plan.pg).toBe(DEFAULT_PORTS.pg);
    expect(plan.redis).toBe(DEFAULT_PORTS.redis);
    expect(plan.degraded).toEqual([]);
    expect(plan.blocked).toEqual([]);
    expect(portNotice(plan)).toContain('默认端口');
  });

  it('5432/6379 被占时按阶梯降级并在文案里写明新旧端口', () => {
    const plan = planPorts(new Set([5432, 6379]));
    expect(plan.pg).toBe(PORT_LADDER.pg[1]);
    expect(plan.redis).toBe(PORT_LADDER.redis[1]);
    expect(plan.degraded).toEqual([
      { service: 'pg', from: 5432, to: PORT_LADDER.pg[1] },
      { service: 'redis', from: 6379, to: PORT_LADDER.redis[1] },
    ]);
    const notice = portNotice(plan);
    expect(notice).toContain('PostgreSQL 5432 已被占用');
    expect(notice).toContain('Redis 6379 已被占用');
    expect(notice).toContain('下次启动沿用');
  });

  it('永不选 QA 预留端口 5433/6380（那是测试实例的）', () => {
    expect(pickPort(PORT_LADDER.pg, new Set<number>())).toBe(5432);
    // 5432 被占：跳过 5433（预留），落到 5434
    expect(pickPort(PORT_LADDER.pg, new Set([5432]))).toBe(5434);
    expect(pickPort(PORT_LADDER.pg, new Set([5432, 5433]))).toBe(5434);
    expect(pickPort(PORT_LADDER.redis, new Set([6379, 6380]))).toBe(6381);
    const plan = planPorts(new Set([5432, 6379, 5434, 6381]));
    expect(plan.pg).not.toBe(QA_RESERVED_PORTS.pg);
    expect(plan.redis).not.toBe(QA_RESERVED_PORTS.redis);
  });

  it('阶梯耗尽时报 blocked 并停在提示语义，不自编端口', () => {
    const taken = new Set<number>([...PORT_LADDER.pg, ...PORT_LADDER.redis]);
    const plan = planPorts(taken);
    expect(plan.blocked).toEqual(['pg', 'redis']);
    expect(portNotice(plan)).toContain('端口不足');
  });

  it('一次性实例的备用端口永不拿默认端口与 QA 预留端口', () => {
    // 全空闲时也必须跳过 5432/6379（预检抢默认端口 = 用户正式版首启报占用）
    expect(sparePort('pg', new Set<number>())).toBe(5434);
    expect(sparePort('redis', new Set<number>())).toBe(6381);
    expect(sparePort('pg', new Set([5434, 5433]))).toBe(5435);
    expect(sparePort('redis', new Set([6381, 6380]))).toBe(6382);
    expect(sparePort('pg', new Set([5434, 5435, 5436, 5437, 5438]))).toBeNull();
  });

  it('PG 与 Redis 不会拿到同一个端口', () => {
    const plan = planPorts(new Set([5432, 5434, 5435, 5436, 5437, 5438]));
    expect(plan.blocked).toEqual(['pg']);
    expect(plan.redis).not.toBe(plan.pg);
  });
});

describe('数据目录与保留策略', () => {
  it('目录布局固定在数据根下，尾部斜杠不产生 //', () => {
    const dirs = dataDirs('C:/Users/x/AppData/Local/novel-agent/');
    expect(dirs.pgData).toBe('C:/Users/x/AppData/Local/novel-agent/pgdata');
    expect(dirs.runtime.endsWith('runtime.json')).toBe(true);
    expect(Object.values(dirs).some((value) => value.includes('//'))).toBe(false);
  });

  it('升级不删任何数据；卸载只删可再生物', () => {
    const upgrade = planRetention('upgrade', 'R');
    expect(upgrade.remove).toEqual([]);
    expect(upgrade.keep).toHaveLength(4);

    const uninstall = planRetention('uninstall', 'R');
    expect(uninstall.keep).toEqual(['R/pgdata', 'R/redis', 'R/backups']);
    expect(uninstall.remove).toEqual(['R/logs', 'R/runtime.json']);
    expect(uninstall.reason).toContain('二次确认');
  });
});

describe('首启模板配置', () => {
  it('PG 只回环监听并写死所选端口', () => {
    const conf = firstLaunchPostgresConf(5436);
    expect(conf).toContain('port = 5436');
    expect(conf).toContain("listen_addresses = 'localhost'");
    expect(conf).toContain('synchronous_commit = on');
  });

  it('Redis AOF everysec + 回环 + 独立 dir（ADR-20 与 cygwin 注意项）', () => {
    const conf = firstLaunchRedisConf(6381, 'R/redis');
    expect(conf).toContain('port 6381');
    expect(conf).toContain('bind 127.0.0.1');
    expect(conf).toContain('appendonly yes');
    expect(conf).toContain('appendfsync everysec');
    expect(conf).toContain('dir R/redis');
    expect(conf).toContain('daemonize no');
  });
});
