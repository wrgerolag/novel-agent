/**
 * 附着外部实例的真库集成测试（ADR-21 改向的核心保证）。
 *
 * 「外部实例」在这里是自己用随包二进制起出来的一个集群——刻意不用开发机上的 5432，
 * 因为那条断言要的是**同一个 postmaster 上，附着句柄停不掉它、随包句柄停得掉**。
 * 拿用户的正式库做这个实验，失败一次就是丢数据。
 */
import { connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { QA_RESERVED_PORTS } from './plan';
import { ensureDatabase, probePortFree, startRuntime, type RuntimeHandles } from './supervisor';

const PG_ROOT = process.env.NOVEL_PG_ROOT ?? 'C:/Program Files/PostgreSQL/16';
const REDIS_ROOT =
  process.env.NOVEL_REDIS_ROOT ??
  'D:/RedisGo/Redis-8.6.3-Windows-x64-cygwin/Redis-8.6.3-Windows-x64-cygwin';

let dataRoot = '';
const started: RuntimeHandles[] = [];

function tcpOpen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = connect({ host, port });
    socket.setTimeout(1_000, () => {
      socket.destroy();
      resolveOpen(false);
    });
    socket.once('connect', () => {
      socket.destroy();
      resolveOpen(true);
    });
    socket.once('error', () => resolveOpen(false));
  });
}

beforeAll(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), 'novel-desktop-attach-'));
});

afterAll(async () => {
  for (const handle of started) await handle.stop().catch(() => undefined);
  if (dataRoot !== '') await rm(dataRoot, { recursive: true, force: true });
});

describe('S3-APP-01 附着已有 PostgreSQL', () => {
  it('附着能连上并自证；stop() 之后实例必须还活着', async () => {
    // 1) 先用随包路径造一个「别人的实例」：initdb + pg_ctl start，跑着不动。
    const bundled = await startRuntime({
      runtimeRoot: join(dataRoot, 'runtime-unused'),
      dataRoot: join(dataRoot, 'appdata'),
      pgRootOverride: PG_ROOT,
      redisRootOverride: REDIS_ROOT,
    });
    started.push(bundled);
    const target = {
      host: '127.0.0.1',
      port: bundled.ports.pg,
      user: 'postgres',
      database: 'novel_agent',
    };
    expect(await ensureDatabase({ pgRoot: bundled.pgRoot, port: bundled.ports.pg, name: 'novel_agent' })).toBe(
      true,
    );

    // 2) 换附着路径连同一个实例。
    const attached = await startRuntime({
      runtimeRoot: join(dataRoot, 'runtime-unused'),
      dataRoot: join(dataRoot, 'appdata-external'),
      pgRootOverride: PG_ROOT,
      redisRootOverride: REDIS_ROOT,
      postgres: { mode: 'external', target },
    });
    started.push(attached);

    expect(attached.pgSource).toBe('external');
    expect(attached.initdbRan).toBe(false);
    expect(attached.ports.pg).toBe(target.port);
    expect(attached.databaseUrl).toBe(`postgres://postgres@127.0.0.1:${String(target.port)}/novel_agent`);
    expect(attached.externalIdentity).toMatchObject({
      database: 'novel_agent',
      serverPort: target.port,
    });
    // 全新 initdb 出来的集群还没跑过迁移，三个扩展是「装得上」而不是「已装」——
    // 这正是预检要放行的那一档（0000_extensions.sql 在服务启动时才 CREATE EXTENSION）。
    expect(attached.externalIdentity?.installedExtensions).toEqual([]);
    expect(attached.externalIdentity?.availableExtensions).toEqual(
      expect.arrayContaining(['vector', 'pg_trgm', 'pgcrypto']),
    );
    // 附着模式不占 PG 端口，所以向导里不该出现「PostgreSQL 端口已降级」这种幻影通知。
    expect(attached.degraded.filter((item) => item.service === 'pg')).toEqual([]);
    // 附着模式不建 pgdata：留着它会让下次切回随包时误判「已有库」。
    expect(await probePortFree(target.port)).toBe(false);

    // 3) 核心一条：附着句柄收尾之后，那个 postmaster 仍在接受连接。
    await attached.stop();
    expect(await tcpOpen(target.port)).toBe(true);
    expect(await ensureDatabase({ pgRoot: bundled.pgRoot, port: target.port, name: 'novel_agent' })).toBe(false);

    // 4) 对照：随包句柄停得掉同一个实例——证明第 3 步不是「谁都停不掉」。
    await bundled.stop();
    expect(await tcpOpen(target.port)).toBe(false);
    expect(attached.ports.redis).not.toBe(QA_RESERVED_PORTS.redis);
  }, 180_000);

  it('端口不通时停在「不可达」，不会去 initdb 也不会起随包 PG', async () => {
    // 现挑一个确定没人在听的端口——写死端口会撞上「那台上恰好有实例」，
    // 那时报错变成「不存在该库」，测试就在验证另一件事了。
    let deadPort = 0;
    for (let candidate = 5490; candidate < 5500; candidate += 1) {
      if (await probePortFree(candidate)) {
        deadPort = candidate;
        break;
      }
    }
    expect(deadPort).not.toBe(0);

    await expect(
      startRuntime({
        runtimeRoot: join(dataRoot, 'runtime-unused'),
        dataRoot: join(dataRoot, 'appdata-dead'),
        pgRootOverride: PG_ROOT,
        redisRootOverride: REDIS_ROOT,
        postgres: {
          mode: 'external',
          target: { host: '127.0.0.1', port: deadPort, user: 'postgres', database: 'novel_agent' },
        },
      }),
    ).rejects.toThrow(/不可达/u);
    // 失败回滚之后，那个端口依然没人监听：附着路径根本没起过 PG，也没建过 pgdata。
    expect(await probePortFree(deadPort)).toBe(true);
  }, 90_000);
});
