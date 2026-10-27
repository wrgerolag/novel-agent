/**
 * 随包运行时装配（架构 §4 / ADR-21 路径 A 的 `ops/bundle-pg-redis`）。
 *
 * 只做「把清单里的二进制拷到目标目录 + 生成首启模板配置」这一件事：
 * 清单与体积口径在 `@novel/desktop-runtime`（`planBundle`），这里不另写一份。
 *
 * 用法：
 *   pnpm bundle:runtime --out=D:/build/runtime --pg-root="C:/Program Files/PostgreSQL/16" --redis-root=D:/RedisGo/...
 * 产物布局：
 *   <out>/pg/bin|lib|share     随包 PostgreSQL（pg_ctl 子进程起停）
 *   <out>/redis/               redis-server/cli + cygwin 运行库 + redis.conf 模板
 *   <out>/runtime.json         端口与目录决策的落点（首启写入，后续启动沿用）
 */
'use strict';

import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PG_BUNDLE_BINS,
  PG_BUNDLE_DIRS,
  PG_BUNDLE_DLLS,
  REDIS_BUNDLE_BINS,
  REDIS_BUNDLE_DLLS,
  firstLaunchPostgresConf,
  firstLaunchRedisConf,
  planPorts,
  portNotice,
  toCygdrivePath,
} from '@novel/desktop-runtime';
import { REDIS_863_DIR } from './lib/redis-dev';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name: string): string | undefined {
  const hit = process.argv.slice(2).find((item) => item.startsWith(`--${name}=`));
  return hit === undefined ? undefined : hit.slice(name.length + 3);
}

function main(): void {
  const pgRoot = arg('pg-root') ?? process.env.NOVEL_PG_ROOT ?? 'C:/Program Files/PostgreSQL/16';
  const redisRoot = arg('redis-root') ?? REDIS_863_DIR;
  const out = resolve(arg('out') ?? join(ROOT, 'build', 'runtime'));

  const missing: string[] = [];
  for (const bin of PG_BUNDLE_BINS) {
    if (!existsSync(join(pgRoot, 'bin', bin))) missing.push(`pg/bin/${bin}`);
  }
  // exe 齐了不等于能跑：缺 DLL 时 Windows 只给一个 0xC0000135、stderr 全空，
  // 现场看到的是「连接数据库失败」而不是「随包二进制跑不起来」，所以清单缺件必须在出包时就拦下。
  for (const dll of PG_BUNDLE_DLLS) {
    if (!existsSync(join(pgRoot, 'bin', dll))) missing.push(`pg/bin/${dll}`);
  }
  for (const dir of PG_BUNDLE_DIRS) {
    if (!existsSync(join(pgRoot, dir))) missing.push(`pg/${dir}`);
  }
  for (const file of [...REDIS_BUNDLE_BINS, ...REDIS_BUNDLE_DLLS]) {
    if (!existsSync(join(redisRoot, file))) missing.push(`redis/${file}`);
  }
  if (missing.length > 0) throw new Error(`随包清单缺件：${missing.join('、')}`);

  mkdirSync(join(out, 'pg', 'bin'), { recursive: true });
  mkdirSync(join(out, 'redis'), { recursive: true });
  for (const bin of PG_BUNDLE_BINS) cpSync(join(pgRoot, 'bin', bin), join(out, 'pg', 'bin', bin));
  for (const dll of PG_BUNDLE_DLLS) cpSync(join(pgRoot, 'bin', dll), join(out, 'pg', 'bin', dll));
  for (const dir of PG_BUNDLE_DIRS) cpSync(join(pgRoot, dir), join(out, 'pg', dir), { recursive: true });
  for (const file of [...REDIS_BUNDLE_BINS, ...REDIS_BUNDLE_DLLS]) {
    cpSync(join(redisRoot, file), join(out, 'redis', file));
  }

  const runtimeDir = join(out, 'runtime-data');
  const portPlan = planPorts(new Set<number>());
  writeFileSync(
    join(out, 'pg', 'postgresql.first-launch.conf.append'),
    `${firstLaunchPostgresConf(portPlan.pg)}\n`,
    'utf8',
  );
  writeFileSync(
    join(out, 'redis', 'redis.conf.template'),
    `${firstLaunchRedisConf(portPlan.redis, toCygdrivePath(join(runtimeDir, 'redis')))}\n`,
    'utf8',
  );
  writeFileSync(
    join(out, 'runtime.json'),
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        pgRoot,
        redisRoot,
        ports: { pg: portPlan.pg, redis: portPlan.redis },
        notice: portNotice(portPlan),
        dataDirs: {
          pgData: 'pgdata',
          redisData: 'redis',
          backups: 'backups',
          logs: 'logs',
        },
        note: '首启向导读取本文件；端口被占时按 desktop-runtime.planPorts 的阶梯重算并回写',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        out,
        files:
          PG_BUNDLE_BINS.length +
          PG_BUNDLE_DLLS.length +
          PG_BUNDLE_DIRS.length +
          REDIS_BUNDLE_BINS.length +
          REDIS_BUNDLE_DLLS.length,
        missing,
        note: '体积合计以 pnpm desktop:preflight 的 bundle 段为准（本脚本不重复测量）',
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('bundle-pg-redis.ts')) {
  if (!existsSync(ROOT)) throw new Error('仓库根不可达');
  main();
}
