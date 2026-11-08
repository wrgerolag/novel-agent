/**
 * 库来源判定测试。核心是那条反直觉的规则：**任何「配置说要用外部库却不能用」的情况，
 * 都必须停下来报错，而不是回落到随包**——回落 = initdb 一个新空库 = 用户以为书丢了。
 */
import { describe, expect, it } from 'vitest';

import { parseDatabaseUrl, planDatabaseSource, withAttachedPassword, DEFAULT_TARGET } from './database-plan';

const NO_CONFIG = { saved: undefined, bundledClusterExists: false, defaultPortReachable: false };

describe('planDatabaseSource', () => {
  it('没写过配置且本机 PG 在听 → 直接附着本机（不问、不沿用随包，2026-11-07 用户裁决）', () => {
    expect(planDatabaseSource({ ...NO_CONFIG, defaultPortReachable: true })).toEqual({
      kind: 'external',
      target: DEFAULT_TARGET,
    });
  });

  it('已有随包集群但本机 PG 可达 → 仍附着本机（书留在随包集群里，选回 bundled 就能看到）', () => {
    expect(
      planDatabaseSource({ ...NO_CONFIG, bundledClusterExists: true, defaultPortReachable: true }),
    ).toEqual({ kind: 'external', target: DEFAULT_TARGET });
  });

  it('没有可连的实例 → 问一次，默认选随包', () => {
    expect(planDatabaseSource({ ...NO_CONFIG })).toEqual({
      kind: 'ask',
      suggested: 'bundled',
      prefill: DEFAULT_TARGET,
    });
  });

  it('已有随包集群且本机不在听 → 沿用随包（不打扰）', () => {
    expect(planDatabaseSource({ ...NO_CONFIG, bundledClusterExists: true })).toEqual({ kind: 'bundled' });
  });

  it('显式写了 bundled 就绝不走外部', () => {
    expect(
      planDatabaseSource({
        ...NO_CONFIG,
        defaultPortReachable: true,
        saved: { source: 'bundled' },
      }),
    ).toEqual({ kind: 'bundled' });
  });

  it('NOVEL_DESKTOP_DB_SOURCE=bundled 压过一切：全局配置写着外部、连接串也在，也不许碰真库', () => {
    const forced = {
      ...NO_CONFIG,
      defaultPortReachable: true,
      saved: {
        source: 'external' as const,
        host: '127.0.0.1',
        port: 5432,
        user: 'postgres',
        database: 'novel_agent',
      },
      envUrl: 'postgres://postgres:pw@127.0.0.1:5432/novel_agent',
      envSource: 'bundled',
    };
    expect(planDatabaseSource(forced)).toEqual({ kind: 'bundled' });
    expect(planDatabaseSource({ ...forced, envSource: ' bundled ' })).toEqual({ kind: 'bundled' });
  });

  it('NOVEL_DESKTOP_DB_SOURCE 只认 bundled，别的值当没写（不静默改变库来源）', () => {
    expect(planDatabaseSource({ ...NO_CONFIG, defaultPortReachable: true, envSource: 'external' })).toEqual({
      kind: 'external',
      target: DEFAULT_TARGET,
    });
  });

  it('external 缺端口/用户/库名时用默认值补齐', () => {
    const plan = planDatabaseSource({
      ...NO_CONFIG,
      saved: { source: 'external', host: '127.0.0.1', database: 'my_novels' },
    });
    expect(plan).toEqual({
      kind: 'external',
      target: { host: '127.0.0.1', port: 5432, user: 'postgres', database: 'my_novels' },
    });
  });

  it('external 但库名为空时报错，不回落脚本', () => {
    const plan = planDatabaseSource({
      ...NO_CONFIG,
      bundledClusterExists: true,
      saved: { source: 'external', host: '127.0.0.1', database: '' },
    });
    expect(plan.kind).toBe('error');
  });

  it('NOVEL_DATABASE_URL 优先于配置与探测', () => {
    const plan = planDatabaseSource({
      ...NO_CONFIG,
      bundledClusterExists: true,
      saved: { source: 'bundled' },
      envUrl: 'postgres://novel:pw@localhost:5435/library',
    });
    expect(plan).toEqual({
      kind: 'external',
      target: { host: 'localhost', port: 5435, user: 'novel', database: 'library', password: 'pw' },
    });
  });

  it('NOVEL_DATABASE_URL 写坏时报错而不是回落', () => {
    const plan = planDatabaseSource({ ...NO_CONFIG, envUrl: 'mysql://localhost/db' });
    expect(plan.kind).toBe('error');
    if (plan.kind === 'error') expect(plan.reason).toContain('NOVEL_DATABASE_URL');
  });
});

describe('parseDatabaseUrl', () => {
  it('解析常规连接串并解开 percent-encode 的凭证', () => {
    expect(parseDatabaseUrl('postgres://us%40er:p%40ss@127.0.0.1:5432/novel_agent')).toEqual({
      target: { host: '127.0.0.1', port: 5432, user: 'us@er', database: 'novel_agent', password: 'p@ss' },
    });
  });

  it('postgresql:// 也认，缺端口补 5432，无密码不留属性', () => {
    expect(parseDatabaseUrl('postgresql://postgres@db.example/novel')).toEqual({
      target: { host: 'db.example', port: 5432, user: 'postgres', database: 'novel' },
    });
  });

  it.each([
    ['not a url', '合法 URL'],
    ['mysql://localhost/db', '协议'],
    ['postgres:///novel', '缺少主机'],
  ])('拒绝 %s', (url, reason) => {
    const result = parseDatabaseUrl(url);
    expect('error' in result).toBe(true);
    if ('error' in result) expect(result.error).toContain(reason);
  });
});

describe('withAttachedPassword', () => {
  const base = { host: '127.0.0.1', port: 5432, user: 'postgres', database: 'novel_agent' };

  it('DPAPI 里的密码必须并进 target——attach 的 psql 只认 target 上的字段', () => {
    // 回归本事的现场：这里没合进去时，附着永远卡在「等密码」直到超时，
    // 而报错只有一句 `Command failed: …psql.exe…`，看不出是密码没送到。
    expect(withAttachedPassword(base, 'pw-from-dpapi')).toEqual({ ...base, password: 'pw-from-dpapi' });
  });

  it('没有密码时不写这个字段（trust 实例本来就不需要，塞空串会让连接串多一个空段）', () => {
    expect(withAttachedPassword(base, undefined)).toEqual(base);
    expect(withAttachedPassword(base, '')).toEqual(base);
    expect('password' in withAttachedPassword(base, '')).toBe(false);
  });

  it('不改原对象：密码只在内存里这一次启动活着的纪律', () => {
    const frozen = Object.freeze(base);
    expect(withAttachedPassword(frozen, 'x').password).toBe('x');
    expect('password' in frozen).toBe(false);
  });
});
