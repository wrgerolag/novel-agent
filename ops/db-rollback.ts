#!/usr/bin/env tsx
/**
 * ops/db-rollback —— 按迁移文件里声明的 `-- +down` 块回退（P2-5）。
 *
 * 为什么需要：迁移只进不退时，一旦某条 prompt 播种/结构变更需要撤销，
 * 只能靠「记得升级前备份过」——而恢复整库会连带丢掉之后写的内容。
 *
 * 纪律：
 * - **默认 dry-run**：只打印将要执行的 SQL 与受影响迁移，不碰库；
 * - 执行需要 `--execute --yes` 两个开关，且先做一次整库备份（kind=manual，label 带 pre_rollback）；
 * - 整批在一个事务里跑：任一条失败全部回滚；
 * - 回滚块缺一条就不执行（不做「能退多少退多少」的半途状态）。
 *
 * 用法：
 *   pnpm tsx ops/db-rollback.ts --target=dev                 # 看最近 5 条里有哪几条可回滚
 *   pnpm tsx ops/db-rollback.ts --target=dev --to=69         # 打印 70 的回滚 SQL
 *   pnpm tsx ops/db-rollback.ts --target=dev --to=69 --execute --yes
 */
'use strict';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '@novel/server';
import {
  assertNoTransactionControl,
  createPgPool,
  dumpDatabase,
  extractDownBlock,
  MIGRATIONS_DIR,
} from '@novel/storage';
import { parseTarget, resolveTargetUrl, targetDatabaseName } from './lib/db-target';

interface Args {
  readonly target: 'dev' | 'test' | 'e2e';
  readonly to: number | null;
  readonly execute: boolean;
  readonly yes: boolean;
  readonly limit: number;
}

function parseArgs(argv: readonly string[]): Args {
  const target = parseTarget([...argv], 'dev');
  const value = (name: string): string | null => {
    const hit = argv.find((arg) => arg.startsWith(`${name}=`));
    return hit === undefined ? null : hit.slice(name.length + 1);
  };
  if (value('--target') === null && argv.some((arg) => arg === '--target')) {
    throw new Error('--target 需要取值（dev|test|e2e）');
  }
  const rawTo = value('--to');
  const to = rawTo === null ? null : Number.parseInt(rawTo, 10);
  if (rawTo !== null && (!Number.isInteger(to) || (to as number) < 0)) {
    throw new Error('--to 必须是 ≥0 的迁移编号（如 --to=69）');
  }
  const rawLimit = value('--limit');
  const limit = rawLimit === null ? 5 : Math.max(1, Math.min(50, Number.parseInt(rawLimit, 10) || 5));
  return {
    target,
    to: rawTo === null ? null : (to as number),
    execute: argv.includes('--execute'),
    yes: argv.includes('--yes'),
    limit,
  };
}

interface AppliedRow {
  readonly id: string;
  readonly version: number;
}

function versionOf(id: string): number {
  const parsed = Number.parseInt(id.slice(0, 4), 10);
  return Number.isInteger(parsed) ? parsed : -1;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const url = resolveTargetUrl(config, args.target);
  const dbName = targetDatabaseName(args.target);
  const pool = createPgPool(url);

  try {
    const applied = await pool.query<AppliedRow>(
      'SELECT id FROM schema_migrations ORDER BY id DESC',
    );
    const rows: AppliedRow[] = applied.rows.map((row) => ({ id: row.id, version: versionOf(row.id) }));

    const inScope =
      args.to === null
        ? rows.slice(0, args.limit)
        : rows.filter((row) => row.version > args.to!);

    if (inScope.length === 0) {
      process.stdout.write(`没有需要回滚的迁移（库内最高 ${rows[0]?.id ?? '空库'}）。\n`);
      return;
    }

    // 先把每条的回滚块都取出来：缺一条就整体不执行，避免退到一半语法错误卡住
    const planned: { id: string; sql: string }[] = [];
    const missing: string[] = [];
    for (const row of inScope) {
      let content: string;
      try {
        content = readFileSync(join(MIGRATIONS_DIR, row.id), 'utf8');
      } catch {
        missing.push(`${row.id}（文件不存在）`);
        continue;
      }
      const down = extractDownBlock(content);
      if (down === null) {
        missing.push(`${row.id}（未声明 -- +down 块）`);
        continue;
      }
      try {
        assertNoTransactionControl(down.sql);
      } catch (error) {
        missing.push(`${row.id}（${error instanceof Error ? error.message : String(error)}）`);
        continue;
      }
      planned.push({ id: row.id, sql: down.sql });
    }

    process.stdout.write(`目标库：${dbName}（${args.target}）\n`);
    process.stdout.write(`待回滚 ${String(inScope.length)} 条：${inScope.map((row) => row.id).join(', ')}\n\n`);

    if (missing.length > 0) {
      process.stdout.write('以下迁移无法自动回滚：\n');
      for (const line of missing) process.stdout.write(`  - ${line}\n`);
      if (args.execute) {
        throw new Error('存在不可回滚的迁移，已中止（不做「能退多少退多少」的半途状态）');
      }
      process.stdout.write('\n（dry-run：以上只是提示，未执行任何 SQL）\n');
      return;
    }

    for (const item of planned) {
      process.stdout.write(`── ${item.id} ──\n${item.sql}\n\n`);
    }

    if (!args.execute) {
      process.stdout.write('dry-run：确认无误后加 --execute --yes 执行（执行前会自动整库备份）。\n');
      return;
    }
    if (!args.yes) {
      throw new Error('执行回滚需要同时加 --yes（这是不可自动撤销的数据变更）');
    }

    const dump = await dumpDatabase({
      databaseUrl: url,
      outDir: join(config.dataDir, 'backups'),
      kind: 'manual',
      label: `pre_rollback-to-${String(args.to ?? 0)}`,
    });
    process.stdout.write(`已备份：${dump.path}\n`);

    // 整批必须在**同一条连接**上：pool.query 每次可能落到不同连接，
    // BEGIN/COMMIT 就会跨连接失效（DELETE 变成无法回滚的自动提交）。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      try {
        for (const item of planned) {
          await client.query(item.sql);
          await client.query('DELETE FROM schema_migrations WHERE id = $1', [item.id]);
        }
        // 注意：不要动 schema_meta.schema_version——它是**粗粒度**版本（当前恒为 2，
        // 0001 建库时定的，只有结构性大版本才会变），和迁移序号是两回事。
        // 回滚只删账本行；schema_version 保持原值，降级保护（>2 拒绝启动）才不会误触发。
        await client.query('COMMIT');
        const remaining = await client.query<{ id: string }>(
          'SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1',
        );
        process.stdout.write(`回滚完成：库内最高迁移为 ${remaining.rows[0]?.id ?? '空'}。\n`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

await main();
