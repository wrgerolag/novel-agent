/**
 * 库来源判定测试。核心是那条反直觉的规则：**任何「配置说要用外部库却不能用」的情况，
 * 都必须停下来报错，而不是回落到随包**——回落 = initdb 一个新空库 = 用户以为书丢了。
 */
import { describe, expect, it } from 'vitest';

import { parseDatabaseUrl, planDatabaseSource, DEFAULT_TARGET } from './database-plan';

const NO_CONFIG = { saved: undefined, bundledClusterExists: false, defaultPortReachable: false };

describe('planDatabaseSource', () => {
  it('默认端口上有实例在听 → 问一次，默认选外部', () => {
    expect(planDatabaseSource({ ...NO_CONFIG, defaultPortReachable: true })).toEqual({
      kind: 'ask',
      suggested: 'external',
      prefill: DEFAULT_TARGET,
    });
  });

  it('没有可连的实例 → 问一次，默认选随包', () => {
    expect(planDatabaseSource({ ...NO_CONFIG })).toEqual({
      kind: 'ask',
      suggested: 'bundled',
      prefill: DEFAULT_TARGET,
    });
  });

  it('已有随包集群时不再打扰（沿用装到陌生实例上太危险）', () => {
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
