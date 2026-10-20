/**
 * 故障注入护栏（S1-QA-06 验收）：静态断言仓库脚本/源码不包含
 * 对用户实例的危险指令——`SHUTDOWN` / `FLUSHDB` 一律不得出现
 * （Redis 6379 是用户手工实例；测试只能打 6380，真停只允许 5433）。
 */
'use strict';

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOTS = ['ops', 'packages', 'scripts'];

function collectTsFiles(dir: string, acc: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir, { recursive: true }) as string[];
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry);
    if (path.includes('node_modules') || path.includes('.git')) continue;
    if (!path.endsWith('.ts') && !path.endsWith('.js') && !path.endsWith('.cjs')) continue;
    if (path.endsWith('.test.ts')) continue; // 测试文件允许在断言文案里提到禁令
    acc.push(path);
  }
}

describe('故障注入护栏', () => {
  const files: string[] = [];
  for (const root of ROOTS) collectTsFiles(root, files);

  it('FLUSHDB 只允许出现在队列层与它的替身里；SHUTDOWN 一律禁止', () => {
    // 判据分两层：
    // ① SHUTDOWN（会把 Redis 关掉）——任何源码都不许出现；
    // ② FLUSHDB（清空键空间）——本项目**确实需要**（redis-rebuild / POC），但只能经
    //    QueueStore.reset() 走，因此只在队列实现与其替身里允许出现命令调用。
    // 注释里提到 FLUSHDB 不算违规（否则文案与代码不能互相解释），故先剥注释再判。
    const stripComments = (source: string): string =>
      source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    const FLUSH_ALLOWED = new Set([
      'packages/storage/src/redis/queue.ts',
      'packages/storage/src/probes/fakes/fake-redis-commands.ts',
    ]);

    const shutdownHits = files.filter((file) => /\bSHUTDOWN\b/.test(stripComments(readFileSync(file, 'utf8'))));
    expect(shutdownHits).toEqual([]);

    const flushHits = files
      .filter((file) => {
        const code = stripComments(readFileSync(file, 'utf8'));
        if (!/\bflushdb\s*\(/i.test(code)) return false;
        return !FLUSH_ALLOWED.has(file.split(/[\\/]/).join('/'));
      })
      .map((file) => file.split(/[\\/]/).join('/'));
    expect(flushHits).toEqual([]);
  });

  it('ops 脚本不得绕过 QueueStore 直接建 Redis 客户端', () => {
    // redis-rebuild 必须走 queue.reset()/rebuildWake()，否则「只清一个键空间」的纪律会失守
    const source = readFileSync('ops/redis-rebuild.ts', 'utf8');
    expect(source).not.toMatch(/from 'ioredis'/);
    expect(source).toMatch(/queue\.reset\(\)/);
    expect(source).toMatch(/queue\.rebuildWake\(/);
  });

  it('pg_ctl 只允许出现在 PgProbe 一处（5433 语境）', () => {
    // 判据只看「谁在发 pg_ctl 命令」，而不是「谁在文案里提到 5432」——
    // PgProbe 的拒绝消息必须点名 5432 是用户服务，这是护栏的一部分，不算违规。
    const pgCtlFiles = files
      .filter((file) => /\bpg_ctl\b/.test(readFileSync(file, 'utf8')))
      .map((file) => file.split(/[\\/]/).join('/'));
    expect(pgCtlFiles).toEqual(['packages/storage/src/probes/pg-cluster-probe.ts']);
  });

  it('任何源码都不得把 5432 构造为端口参数（-p 5432 / --port=5432）', () => {
    const portArg = /(--port[=\s]+5432|['"]-p['"]\s*,\s*['"]5432['"]|(?:^|\s)-p\s+5432\b)/;
    const offenders = files.filter((file) => portArg.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('PgProbe 源码保留 assertTestClusterPort 调用（构造期即拒绝非 5433）', () => {
    const source = readFileSync('packages/storage/src/probes/pg-cluster-probe.ts', 'utf8');
    expect(source).toMatch(/constructor\([\s\S]{0,200}assertTestClusterPort\(/);
  });
});
