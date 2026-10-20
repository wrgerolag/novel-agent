/**
 * 仓储层集成测试（S1-DATA-02 验收②③④⑤⑥）——**真库**，不是 mock。
 *
 * 落点：`DATABASE_URL_TEST`（novel_agent_test）；测试前跑一次迁移（幂等），
 * 每个用例自建数据、互不污染（works 级联清理）。
 *
 * 为什么必须真库：这四条口径的对象都是**PG 的行为**——row_version 影响行数、
 * 事务回滚、partial unique、连接池回收。用 mock 测它们等于测自己写的假设。
 */
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgPool, type PgPool } from './drivers/pg/pool';
import { createPgUnitOfWork } from './drivers/pg/unit-of-work';
import { MIGRATIONS_DIR, runMigrations } from './migrator';
import { FakeDiskProbe } from './probes/fakes';
import { createRepositories } from './repositories';
import { ActiveConflictError, DiskFullError, RowVersionConflictError } from './repository/errors';
import type { RepositorySet } from './repository/ports';

/** 从仓库根 .env 取一个键（vitest 不会自动加载 .env）。 */
function envFromFile(key: string): string | undefined {
  for (const candidate of ['.env', '../../.env']) {
    if (!existsSync(candidate)) continue;
    const line = readFileSync(candidate, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith(`${key}=`));
    if (line !== undefined) return line.slice(key.length + 1).trim();
  }
  return undefined;
}

const TEST_URL =
  process.env.DATABASE_URL_TEST ??
  envFromFile('DATABASE_URL_TEST') ??
  'postgres://postgres:1234@127.0.0.1:5432/novel_agent_test';

const DATA_DIR = join(tmpdir(), 'novel-uow-test');

let pool: PgPool;
let repos: RepositorySet;
let dbUp = false;
/** 跨文件引导锁：两个集成文件都会 DROP/CREATE public，必须串行（PG 会话级咨询锁）。 */
let bootstrapLock: { query(sql: string): Promise<unknown>; release(): void } | null = null;

beforeAll(async () => {
  pool = createPgPool(TEST_URL, 4);
  try {
    await pool.query('SELECT 1');
    dbUp = true;
  } catch {
    dbUp = false;
    return;
  }
  bootstrapLock = await pool.connect();
  // 第二个文件若并发启动会在此阻塞，直到前一个文件跑完释放
  await bootstrapLock.query('SELECT pg_advisory_lock(20261020)');
  // 测试库是可丢弃的：先整库置空再迁移（空库不需要升级前备份，§5.4-2）
  for (const ext of ['vector', 'pg_trgm', 'pgcrypto']) {
    await pool.query(`DROP EXTENSION IF EXISTS ${ext} CASCADE`);
  }
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA IF NOT EXISTS public');
  await runMigrations(pool, MIGRATIONS_DIR, 'test');
  repos = createRepositories(pool, { dataDir: DATA_DIR });
  // 清空业务数据（works 级联 chapters/versions/tasks/steps/generations/ledger）
  await pool.query('TRUNCATE works, model_configs, price_table, app_settings CASCADE');
});

afterAll(async () => {
  await bootstrapLock?.query('SELECT pg_advisory_unlock(20261020)').catch(() => undefined);
  bootstrapLock?.release();
  await pool?.end().catch(() => undefined);
});

/** 建一套「作品 + 章节 + 运行中任务 + 检查点」。 */
async function seed(suffix = 'A'): Promise<{
  workId: string;
  chapterId: string;
  chapterRowVersion: number;
  taskId: string;
}> {
  const work = await repos.works.create({ title: `集成测试作品-${suffix}` });
  const chapter = await repos.chapters.create({ workId: work.id, chapterNo: 1, title: '第一章' });
  const task = await repos.tasks.create({
    workId: work.id,
    type: 'chapter_batch',
    totalUnits: 1,
    status: 'running',
  });
  await repos.tasks.addStep({ taskId: task.id, unitKey: '1', status: 'running' });
  return {
    workId: work.id,
    chapterId: chapter.id,
    chapterRowVersion: chapter.rowVersion,
    taskId: task.id,
  };
}

async function countRows(table: string, where: string, params: readonly unknown[]): Promise<number> {
  const result = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
    [...params],
  );
  return result.rows[0]?.n ?? -1;
}

describe('S1-DATA-02 仓储层', () => {
  it('数据库可达（不可达则后续用例无意义，明确失败而不是静默跳过）', () => {
    expect(dbUp).toBe(true);
  });

  it('⑤ StorageCapabilities = {hnsw, jsonb, trigram, maxConns:10}', () => {
    expect(repos.capabilities).toEqual({
      vectorIndex: 'hnsw',
      jsonb: true,
      trigram: true,
      maxConns: 10,
    });
  });

  it('② row_version 冲突抛 409（E_STATE_CONFLICT + RowVersionConflictError）', async () => {
    const work = await repos.works.create({ title: '并发写用例' });
    const first = await repos.works.updateStatus(work.id, work.rowVersion, 'planning');
    expect(first.status).toBe('planning');
    expect(first.rowVersion).toBe(work.rowVersion + 1);

    // 用旧版本号再写一次 → 影响 0 行 → 409
    await expect(repos.works.updateStatus(work.id, work.rowVersion, 'writing')).rejects.toBeInstanceOf(
      RowVersionConflictError,
    );
    try {
      await repos.works.updateStatus(work.id, work.rowVersion, 'writing');
    } catch (error) {
      const e = error as RowVersionConflictError;
      expect(e.code).toBe('E_STATE_CONFLICT');
      expect(e.httpStatus).toBe(409);
      expect(e.expectedRowVersion).toBe(work.rowVersion);
    }
  });

  it('③ 章边界事务 5 条语句同一 client 提交（章节/版本/检查点/游标/账本全部落地）', async () => {
    const s = await seed('commit');
    const result = await repos.uow.run((tx) =>
      repos.chapters.commitChapter(tx, {
        workId: s.workId,
        chapterId: s.chapterId,
        expectedChapterRowVersion: s.chapterRowVersion,
        body: '这是一章正文。',
        origin: 'ai',
        taskId: s.taskId,
        unitKey: '1',
        usage: { tokensIn: 100, tokensOut: 200, costMicro: 1234n, role: 'writer', mode: 'byok' },
      }),
    );

    expect(result.versionNo).toBe(1);
    const chapter = await repos.chapters.getById(s.chapterId);
    expect(chapter?.currentVersionId).toBe(result.versionId);
    expect(chapter?.status).toBe('draft');
    expect(chapter?.wordCount).toBe(7);

    const step = await repos.tasks.getStep(s.taskId, '1');
    expect(step?.status).toBe('done');
    expect(step?.resultVersionId).toBe(result.versionId);

    const task = await repos.tasks.getById(s.taskId);
    expect(task?.doneUnits).toBe(1);
    expect(task?.currentUnit).toBe('1');

    expect(await countRows('usage_ledger', 'chapter_id = $1', [s.chapterId])).toBe(1);
  });

  it('③ 第 2 条写入遇 ENOSPC → 整章回滚，无半成品版本', async () => {
    const s = await seed('enospc');
    const fakeDisk = new FakeDiskProbe();
    fakeDisk.failNextWrite('ENOSPC');
    const uow = createPgUnitOfWork(pool, { dataDir: DATA_DIR, disk: fakeDisk });

    await expect(
      uow.run((tx) =>
        repos.chapters.commitChapter(tx, {
          workId: s.workId,
          chapterId: s.chapterId,
          expectedChapterRowVersion: s.chapterRowVersion,
          body: '磁盘满时不该落库的正文。',
          origin: 'ai',
          taskId: s.taskId,
          unitKey: '1',
          usage: { tokensIn: 10, tokensOut: 20, costMicro: 99n },
        }),
      ),
    ).rejects.toBeInstanceOf(DiskFullError);

    // 回滚断言：五条语句全部无痕
    expect(await countRows('chapter_versions', 'chapter_id = $1', [s.chapterId])).toBe(0);
    const chapter = await repos.chapters.getById(s.chapterId);
    expect(chapter?.currentVersionId).toBeNull();
    expect(chapter?.status).toBe('planned');
    expect(chapter?.rowVersion).toBe(s.chapterRowVersion);

    const step = await repos.tasks.getStep(s.taskId, '1');
    expect(step?.status).toBe('running');
    expect(step?.resultVersionId).toBeNull();

    const task = await repos.tasks.getById(s.taskId);
    expect(task?.doneUnits).toBe(0);
    expect(await countRows('usage_ledger', 'chapter_id = $1', [s.chapterId])).toBe(0);
    expect(fakeDisk.writeCount()).toBe(0);
  });

  it('④ 连接不泄漏：100 个事务后连接数回到基线，且无 idle in transaction', async () => {
    const countConns = async (): Promise<number> => {
      const r = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE application_name = 'novel-agent' AND datname = current_database()`,
      );
      return r.rows[0]?.n ?? -1;
    };

    await repos.uow.run((tx) => tx.executor.query('SELECT 1')); // 预热，避免把「首次建连」当泄漏
    const baseline = await countConns();

    for (let i = 0; i < 100; i += 1) {
      await repos.uow.run(async (tx) => {
        await tx.executor.query('SELECT $1::int AS n', [i]);
      });
    }

    expect(await countConns()).toBe(baseline);
    const stuck = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE application_name = 'novel-agent' AND datname = current_database()
          AND state = 'idle in transaction'`,
    );
    expect(stuck.rows[0]?.n).toBe(0);
  });

  it('⑥ partial unique：一章一活跃正文生成；kind=memory_extract/audit 可与正文并存', async () => {
    const s = await seed('gen');
    await repos.generations.create({
      workId: s.workId,
      chapterId: s.chapterId,
      kind: 'chapter',
    });

    // 同章第二个活跃正文生成 → 违反 ux_active_generation
    await expect(
      repos.generations.create({ workId: s.workId, chapterId: s.chapterId, kind: 'chapter' }),
    ).rejects.toBeInstanceOf(ActiveConflictError);

    // 记忆官/巡检不受该唯一索引限制（ADR-14 的 kind='chapter' 谓词）
    const memory = await repos.generations.create({
      workId: s.workId,
      chapterId: s.chapterId,
      kind: 'memory_extract',
      role: 'memory',
    });
    const audit = await repos.generations.create({
      workId: s.workId,
      chapterId: s.chapterId,
      kind: 'audit',
      role: 'auditor',
    });
    expect(memory.kind).toBe('memory_extract');
    expect(audit.kind).toBe('audit');

    // 正文生成转为终态后，可再开一个
    const active = await pool.query<{ id: string }>(
      `SELECT id FROM generations WHERE chapter_id = $1 AND kind = 'chapter' LIMIT 1`,
      [s.chapterId],
    );
    await repos.generations.finish(active.rows[0]?.id ?? '', 'completed');
    const next = await repos.generations.create({
      workId: s.workId,
      chapterId: s.chapterId,
      kind: 'chapter',
    });
    expect(next.status).toBe('queued');
  });

  it('⑥ partial unique：一作品一活跃任务；不同类型可并存', async () => {
    const work = await repos.works.create({ title: '任务唯一性用例' });
    await repos.tasks.create({ workId: work.id, type: 'chapter_batch', status: 'queued' });
    await expect(
      repos.tasks.create({ workId: work.id, type: 'chapter_batch', status: 'queued' }),
    ).rejects.toBeInstanceOf(ActiveConflictError);

    const other = await repos.tasks.create({ workId: work.id, type: 'export', status: 'queued' });
    expect(other.type).toBe('export');
  });

  it('重复提交同一章检查点 → 拒绝（防重复扣费，§9.3）', async () => {
    const s = await seed('dup');
    const commit = (expectedChapterRowVersion: number): Promise<unknown> =>
      repos.uow.run((tx) =>
        repos.chapters.commitChapter(tx, {
          workId: s.workId,
          chapterId: s.chapterId,
          expectedChapterRowVersion,
          body: '第一次提交。',
          origin: 'ai',
          taskId: s.taskId,
          unitKey: '1',
          usage: { tokensIn: 1, tokensOut: 1, costMicro: 1n },
        }),
      );

    await commit(s.chapterRowVersion);

    // 第二次刻意用**最新** row_version（越过乐观锁），让检查点位拦住它：
    // step 已 done → 0 行 → 整章回滚，版本与账本都不增加（不重复扣费）
    const latest = await repos.chapters.getById(s.chapterId);
    await expect(commit(latest?.rowVersion ?? 0)).rejects.toThrow(/检查点|重复/);
    expect(await countRows('chapter_versions', 'chapter_id = $1', [s.chapterId])).toBe(1);
    expect(await countRows('usage_ledger', 'chapter_id = $1', [s.chapterId])).toBe(1);
  });
});
