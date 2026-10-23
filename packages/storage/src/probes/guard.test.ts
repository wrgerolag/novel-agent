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

    // S2-QA-03 起唯一例外：ops/fault/redis-stop.ts 必须显式打 6380 测试实例且经护栏；
    // 其他任何源码仍禁止出现 SHUTDOWN。
    const SHUTDOWN_ALLOWED = new Set(['ops/fault/redis-stop.ts', 'ops/fault/guard.ts']);
    const shutdownHits = files
      .filter((file) => /\bSHUTDOWN\b/.test(stripComments(readFileSync(file, 'utf8'))))
      .map((file) => file.split(/[\\/]/).join('/'))
      .filter((file) => !SHUTDOWN_ALLOWED.has(file));
    expect(shutdownHits).toEqual([]);

    // 例外文件必须自带护栏证据（防止把 SHUTDOWN 挪到别处绕过）
    const redisStop = readFileSync('ops/fault/redis-stop.ts', 'utf8');
    expect(redisStop).toContain('assertRedisTestTarget');
    expect(redisStop).toContain('6380');
    expect(redisStop).toContain('planLines');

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

  it('pg_ctl 只允许 PgProbe 与带护栏的 ops/fault/pg-stop（仍只打 5433）', () => {
    // 判据只看「谁在发/组装 pg_ctl 命令」；文案里点名 5432 是护栏的一部分，不算违规。
    // S2-QA-03 的 pg-stop 允许出现，但必须：① 走 assertSafeCommand；② stop-immediate 经 PgProbe；
    // guard.ts 只做正则检测（不执行），允许出现。
    const pgCtlFiles = files
      .filter((file) => /\bpg_ctl\b/.test(readFileSync(file, 'utf8')))
      .map((file) => file.split(/[\\/]/).join('/'));
    expect(pgCtlFiles.sort()).toEqual(
      [
        'ops/fault/guard.ts',
        'ops/fault/pg-stop.ts',
        'ops/desktop-preflight.ts',
        'packages/desktop-runtime/src/plan.ts',
        'packages/desktop-runtime/src/supervisor.ts',
        'ops/bundle-pg-redis.ts',
        'packages/storage/src/probes/pg-cluster-probe.ts',
      ].sort(),
    );
    const pgStop = readFileSync('ops/fault/pg-stop.ts', 'utf8');
    expect(pgStop).toContain('assertSafeCommand');
    expect(pgStop).toContain('new PgProbe');
    expect(pgStop).toContain('TEST_CLUSTER_PORT');

    // 随包相关文件按「不同性质的允许」收进白名单，并各带可机检的约束：
    // - plan.ts / bundle-pg-redis.ts 只做清单、配置生成或拷文件，**不得含任何子进程能力**；
    // - desktop-preflight.ts 与 desktop-runtime/supervisor.ts 真起 postgres，但只允许操作
    //   调用方/临时目录给的数据目录，**绝不引用系统 PG 的数据目录**（否则等于能停用户的服务）。
    for (const copierOnly of ['packages/desktop-runtime/src/plan.ts', 'ops/bundle-pg-redis.ts']) {
      const source = readFileSync(copierOnly, 'utf8');
      expect(source, copierOnly).not.toMatch(/child_process|execFileSync|execFile\(|spawn\(/);
    }
    const supervisorSource = readFileSync('packages/desktop-runtime/src/supervisor.ts', 'utf8');
    expect(supervisorSource).not.toMatch(/PostgreSQL\/16\/data|postgresql-x64-16/);
    expect(supervisorSource).toContain('dataDirs(options.dataRoot)');
    const preflightSource = readFileSync('ops/desktop-preflight.ts', 'utf8');
    expect(preflightSource).toMatch(/mkdtemp\(join\(tmpdir\(\)/);
    expect(preflightSource).not.toMatch(/PostgreSQL\/16\/data/);
    // 一次性实例不许抢默认端口（否则用户装正式版时会看到「端口已被占用」）
    expect(preflightSource).toMatch(/sparePort\('pg'/);
    expect(preflightSource).toMatch(/sparePort\('redis'/);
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

  it('EX-22 池守卫不可丢：createPgPool 必须同时接住池级与已 checkout 客户端的 error', () => {
    const source = readFileSync('packages/storage/src/drivers/pg/pool.ts', 'utf8');
    // 架构 §10 EX-22 的捕获层写着「全局 pool.on('error')」，此前代码里没有：
    // 空闲连接被杀即 uncaughtException，与「进程不退出」的降级语义相反。
    expect(source).toMatch(/pool\.on\('error'/);
    // pg 的 idleListener 只覆盖池内空闲客户端；事务/请求中的客户端要单独挂，同样不能裸抛。
    expect(source).toMatch(/pool\.on\('connect'/);
    expect(source).toMatch(/client\.on\('error'/);
  });

  it('12 项冒烟套件的备份/恢复只能打 5433 的 novel_agent_e2e', () => {
    const source = readFileSync('packages/e2e/src/desktop-smoke.e2e.test.ts', 'utf8');
    // 备份/恢复跑真 pg_dump/pg_restore --clean；误连开发库等于清掉用户真实的书，
    // 所以「先校验连接串再动手」必须留在源码里，而不只写在注释上。
    expect(source).toMatch(/assertE2eDatabase\(e2eUrl\)/);
    expect(source).toMatch(/DATABASE_URL_E2E=/);
    expect(source).toMatch(/novel_agent_e2e/u);
    expect(source).toMatch(/port !== '5433'/u);
    expect(source).not.toMatch(/DATABASE_URL=/);
  });
});
