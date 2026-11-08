#!/usr/bin/env tsx
/**
 * ops/verify-schema —— S1-DATA-01 七条验收的**可复现实证**（不是单测台词，而是真库跑）。
 *
 * 落点：novel_agent_test（先整库置空），恢复校验用 novel_agent_e2e 当临时落点。
 * 红线：只碰 novel_agent* 三库里的这两个；5432 上的 postgres/llm_helper/ashare_fund* 绝不触碰。
 *
 * 用法：pnpm db:verify-schema [--json]
 * 退出码：0 = 七条全过；1 = 有未通过项。
 */
'use strict';

import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '@novel/server';
import {
  createPgPool,
  dumpDatabase,
  MigrationChecksumError,
  MIGRATIONS_DIR,
  restoreDump,
  runMigrations,
  SCHEMA_VERSION,
  type PgPool,
} from '@novel/storage';
import { resolveTargetUrl } from './lib/db-target';

interface CheckResult {
  readonly id: string;
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
}

/**
 * 表数口径：62 张业务表 + `schema_migrations` 账本。
 * 历史增量：0024 增 `work_refs`、0032 增 `outline_candidate_batches`、
 * 0048 增 `fusion_plans`、0052 增 `ref_profiles`（书籍画像推荐层）、
 * 0053 增 `research_batches` / `research_items` / `research_providers`（大纲查资料）。
 * 0054 增 `research_verifications` / `verification_items`（大纲核实模式，FR-24.1）。
 */
const EXPECTED_TABLES = 65;

const results: CheckResult[] = [];
function record(id: string, name: string, pass: boolean, detail: string): void {
  results.push({ id, name, pass, detail });
  process.stderr.write(`${pass ? '✅' : '❌'} ${id} ${name} — ${detail}\n`);
}

/**
 * 整库置空（测试库专用）。
 *
 * 历史缺陷：只清 public + 三个扩展，非 public 的自定义 schema 会残留（例如整库 dump 里
 * 带出来的历史 t1/t99 之类）。结果是第 ⑥ 项第一次跑通过、之后每次都因「schema 已存在」
 * 假失败。这里改为**清理所有非系统 schema**，保证脚本可重复运行。
 */
async function resetDatabase(pool: PgPool): Promise<void> {
  for (const ext of ['vector', 'pg_trgm', 'pgcrypto']) {
    await pool.query(`DROP EXTENSION IF EXISTS ${ext} CASCADE`);
  }
  await pool.query(`
    DO $$
    DECLARE s record;
    BEGIN
      FOR s IN
        SELECT schema_name FROM information_schema.schemata
         WHERE schema_name NOT IN ('pg_catalog', 'information_schema', 'public', 'pg_toast')
           AND schema_name NOT LIKE 'pg_%'
      LOOP
        EXECUTE format('DROP SCHEMA %I CASCADE', s.schema_name);
      END LOOP;
    END $$;
  `);
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA IF NOT EXISTS public');
}

/** 复制真实迁移文件到临时目录（用于构造坏迁移/篡改用例）。 */
async function copyMigrations(dest: string): Promise<string[]> {
  await mkdir(dest, { recursive: true });
  const names = (await readdir(MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql'));
  for (const name of names) await copyFile(join(MIGRATIONS_DIR, name), join(dest, name));
  return names;
}

async function countTables(pool: PgPool): Promise<number> {
  const result = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name NOT IN ('__drizzle_migrations')`,
  );
  return result.rows[0]?.n ?? -1;
}

async function indexDef(pool: PgPool, name: string): Promise<string | null> {
  const result = await pool.query<{ indexdef: string }>(
    'SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1',
    [name],
  );
  return result.rows[0]?.indexdef ?? null;
}

async function extVersion(pool: PgPool, ext: string): Promise<string | null> {
  const result = await pool.query<{ extversion: string }>(
    'SELECT extversion FROM pg_extension WHERE extname = $1',
    [ext],
  );
  return result.rows[0]?.extversion ?? null;
}

async function tableCount(pool: PgPool, table: string): Promise<number> {
  const result = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return result.rows[0]?.n ?? -1;
}

/** 主流程。 */
async function main(): Promise<void> {
  const config = loadConfig();
  const testUrl = resolveTargetUrl(config, 'test');
  const restoreUrl = resolveTargetUrl(config, 'e2e');
  const pool = createPgPool(testUrl);
  const workDirs: string[] = [];

  try {
    await resetDatabase(pool);

    // ── ① 空库迁移成功 + 版本/账本 ──
    const files = (await readdir(MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql'));
    const report = await runMigrations(pool, MIGRATIONS_DIR, config.version);
    const meta = await pool.query<{ key: string; value: string }>(
      "SELECT key, value FROM schema_meta WHERE key IN ('schema_version','vector_dim')",
    );
    const metaMap = new Map(meta.rows.map((r) => [r.key, r.value]));
    const ledger = await pool.query<{ id: string; checksum: string }>(
      'SELECT id, checksum FROM schema_migrations ORDER BY id',
    );
    const checksumOk = ledger.rows.every((r) => /^[0-9a-f]{64}$/.test(r.checksum));
    const pass1 =
      metaMap.get('schema_version') === String(SCHEMA_VERSION) &&
      ledger.rows.length === files.length &&
      checksumOk &&
      report.applied.length === files.length;
    record(
      '①',
      `空库迁移成功 + schema_version=${SCHEMA_VERSION} + 账本含 checksum`,
      pass1,
      `applied=${report.applied.join(',')}；schema_version=${metaMap.get('schema_version')}；` +
        `vector_dim=${metaMap.get('vector_dim')}；账本 ${ledger.rows.length}/${files.length} 行，checksum 格式 ${checksumOk ? '全部合法' : '存在非法'}` +
        `（口径：§5.4-3 一条文件一件事 → 账本行数 = 迁移文件数；变更边界最小、定位最快）`,
    );

    // ── ② 表数（62 业务表 + schema_migrations 账本）──
    const tables = await countTables(pool);
    record('②', `表数 = ${EXPECTED_TABLES}（62 业务表 + schema_migrations）`, tables === EXPECTED_TABLES, `information_schema 计数=${tables}（已排除 __drizzle_migrations）`);

    // ── ③ 索引逐条比对 ──
    const hnsw = await indexDef(pool, 'chunk_vec_hnsw');
    const trgm = await indexDef(pool, 'ref_chunks_body_trgm');
    const uxGen = await indexDef(pool, 'ux_active_generation');
    const uxTask = await indexDef(pool, 'ux_active_task');
    const hnswOk =
      hnsw !== null &&
      /USING\s+hnsw/i.test(hnsw) &&
      /halfvec_cosine_ops/i.test(hnsw) &&
      /m='?16'?/.test(hnsw) &&
      /ef_construction='?128'?/.test(hnsw);
    const trgmOk = trgm !== null && /USING\s+gin/i.test(trgm) && /gin_trgm_ops/i.test(trgm);
    const uxGenOk = uxGen !== null && /WHERE/i.test(uxGen) && /kind\s*=\s*'chapter'/i.test(uxGen);
    const uxTaskOk = uxTask !== null && /WHERE/i.test(uxTask) && /queued/.test(uxTask);
    record(
      '③',
      'HNSW / trigram / 两个 partial unique 索引存在且参数正确',
      hnswOk && trgmOk && uxGenOk && uxTaskOk,
      `chunk_vec_hnsw: ${hnswOk ? 'hnsw halfvec_cosine_ops m=16 ef_construction=128' : String(hnsw)}；` +
        `ref_chunks_body_trgm: ${trgmOk ? 'gin_trgm_ops' : String(trgm)}；` +
        `ux_active_generation: ${uxGenOk ? 'partial(kind=chapter)' : String(uxGen)}；` +
        `ux_active_task: ${uxTaskOk ? 'partial(active)' : String(uxTask)}`,
    );

    // ── ④ vector 扩展版本 ──
    const vec = await extVersion(pool, 'vector');
    const vecOk = vec !== null && Number.parseFloat(vec) >= 0.8;
    record('④', 'vector 扩展 ≥ 0.8.0', vecOk, `extversion=${vec}`);

    // ── 样本数据（⑤⑥ 复用）──
    const work = await pool.query<{ id: string }>(
      "INSERT INTO works (title, status) VALUES ('验收样本作品', 'writing') RETURNING id",
    );
    const workId = work.rows[0]?.id ?? '';
    const chapter = await pool.query<{ id: string }>(
      "INSERT INTO chapters (work_id, chapter_no, title, status) VALUES ($1, 1, '第一章', 'draft') RETURNING id",
      [workId],
    );
    const chapterId = chapter.rows[0]?.id ?? '';
    await pool.query(
      `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
       VALUES ($1, 1, '验收样本正文', 6, 'ai')`,
      [chapterId],
    );

    // ── ⑤ 坏迁移：升级前备份已产出 + 该条整体回滚 ──
    const dirBad = await mkdtemp(join(tmpdir(), 'novel-mig-bad-'));
    workDirs.push(dirBad);
    await copyMigrations(dirBad);
    await writeFile(
      join(dirBad, '9999_bad.sql'),
      `-- 9999_bad.sql\n-- down: 无（坏迁移，仅用于 S1-DATA-01 验收⑤）\nCREATE TABLE broken_partial (id integer);\nSELECT 1 / 0;\n`,
      'utf8',
    );
    const backupDir = await mkdtemp(join(tmpdir(), 'novel-backup-'));
    workDirs.push(backupDir);
    let badThrew: unknown = null;
    let backupPath = '';
    let backupBytes = 0;
    try {
      await runMigrations(pool, dirBad, config.version, {
        beforeUpgrade: async () => {
          const dump = await dumpDatabase({ databaseUrl: testUrl, outDir: backupDir, kind: 'pre_upgrade' });
          backupPath = dump.path;
          backupBytes = dump.sizeBytes;
        },
      });
    } catch (error) {
      badThrew = error;
    }
    const brokenExists = await pool.query<{ exists: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'broken_partial') AS exists",
    );
    const pass5 =
      badThrew !== null &&
      backupPath !== '' &&
      backupBytes > 0 &&
      (await stat(backupPath)).size > 0 &&
      brokenExists.rows[0]?.exists === false;
    record(
      '⑤',
      '坏迁移自动回滚 + 升级前已产出 pg_dump -Fc 备份',
      pass5,
      `抛错=${badThrew === null ? '否（不应如此）' : (badThrew as Error).message.slice(0, 60)}；` +
        `备份=${backupPath === '' ? '未产出' : `${backupPath} (${backupBytes}B)`}；` +
        `broken_partial 残留=${brokenExists.rows[0]?.exists === true ? '是（事务未回滚）' : '否'}`,
    );

    // ── ⑥ 备份可恢复 + 3 张核心表行数一致 ──
    const coreTables = ['works', 'chapters', 'chapter_versions'] as const;
    const before: Record<string, number> = {};
    for (const t of coreTables) before[t] = await tableCount(pool, t);
    const restorePool = createPgPool(restoreUrl);
    let pass6 = false;
    let detail6 = '';
    try {
      await resetDatabase(restorePool);
      if (backupPath === '') throw new Error('缺少⑤产出的备份文件，无法验证恢复');
      await restoreDump({ dumpPath: backupPath, targetUrl: restoreUrl });
      const after: Record<string, number> = {};
      for (const t of coreTables) after[t] = await tableCount(restorePool, t);
      pass6 = coreTables.every((t) => before[t] === after[t] && (before[t] ?? 0) > 0);
      detail6 = coreTables.map((t) => `${t} ${String(before[t])}→${String(after[t])}`).join('；');
    } catch (error) {
      // 截断会丢掉 pg_restore 的真实 stderr（诊断 #1：每次都只能看到半条命令，定位不了）。
      const err = error as Error & { stderr?: string; stdout?: string };
      const reason = (err.stderr ?? err.stdout ?? err.message).trim();
      detail6 = `恢复失败：${reason.replace(/\s+/gu, ' ').slice(0, 300)}`;
    } finally {
      await restorePool.end().catch(() => undefined);
    }
    record('⑥', '备份可被 pg_restore 恢复且 3 张核心表行数一致', pass6, detail6);

    // ── ⑦ 篡改已应用迁移的 checksum → 必须失败 ──
    const dirTamper = await mkdtemp(join(tmpdir(), 'novel-mig-tamper-'));
    workDirs.push(dirTamper);
    const copied = await copyMigrations(dirTamper);
    const target = copied.at(-1) ?? '';
    const original = await readFile(join(dirTamper, target), 'utf8');
    await writeFile(join(dirTamper, target), `${original}\n-- tampered\n`, 'utf8');
    let tamperError: unknown = null;
    try {
      await runMigrations(pool, dirTamper, config.version);
    } catch (error) {
      tamperError = error;
    }
    const pass7 =
      tamperError instanceof MigrationChecksumError && tamperError.id === target;
    record(
      '⑦',
      '篡改已应用迁移的 checksum → 启动必须失败',
      pass7,
      `${target}：${tamperError === null ? '未抛错（不应如此）' : `${(tamperError as Error).name}: ${(tamperError as Error).message.slice(0, 80)}`}`,
    );

    const allPass = results.every((r) => r.pass);
    process.stdout.write(
      `${JSON.stringify(
        {
          task: 'S1-DATA-01',
          database: new URL(testUrl).pathname.slice(1),
          at: new Date().toISOString(),
          allPass,
          passed: results.filter((r) => r.pass).length,
          total: results.length,
          checks: results,
        },
        null,
        2,
      )}\n`,
    );
    process.exit(allPass ? 0 : 1);
  } finally {
    await pool.end().catch(() => undefined);
    for (const dir of workDirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`verify-schema 失败：${(error as Error).message}\n`);
  process.exit(1);
});
