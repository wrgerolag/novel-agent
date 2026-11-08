/**
 * 「本章最近一次主笔生成」真库集成测试（#68 上下文清单的数据源）。
 *
 * 为什么必须真库：取哪一条由 `generations` 的 kind 过滤与 created_at 排序决定，
 * mock 里这两件事都不存在；而这条查询的正确与否直接决定上下文页会不会拿
 * 上一章／上一次修订的清单冒充本章的发送记录。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChapterStore } from './pg-store';
import type { ChapterStore } from './types';
import type { PgPool } from '../drivers/pg/pool';
import { withTestDb } from '../testing/index';
import { createRepositories } from '../repositories';
import type { RepositorySet } from '../repository/ports';

const DATA_DIR = join(tmpdir(), 'novel-latest-context-test');

let pool: PgPool;
let repos: RepositorySet;
let store: ChapterStore;
let testDb: Awaited<ReturnType<typeof withTestDb>>;

beforeAll(async () => {
  testDb = await withTestDb();
  pool = testDb.pool;
  repos = createRepositories(pool, { dataDir: DATA_DIR });
  store = createChapterStore(pool);
});

afterAll(async () => {
  await testDb?.close();
});

const manifestOf = (marker: string): Record<string, unknown> => ({
  version: 1,
  segments: [{ kind: 'bible', sourceId: marker, tokens: 120, originalTokens: 120, count: 3, originalCount: 3, trimmed: false, priority: 100, cacheable: true }],
  totalTokens: 120,
  inputTokens: 120,
  usableTokens: 1000,
  reservedOutputTokens: 200,
  ratio: 0.12,
  modelWindow: 1200,
  calibratedK: 1.7,
  memoryDegraded: false,
  trimmed: false,
  budget: { modelWindow: 1200, usableTokens: 1000, reservedOutputTokens: 200, inputBudget: 800, inputTokens: 120, totalTokens: 120, ratio: 0.1, lines: [] },
  trimLog: [],
});

async function seedChapter(): Promise<{ workId: string; chapterId: string }> {
  const work = await repos.works.create({ title: `上下文清单测试-${String(Date.now())}-${Math.random().toString(36).slice(2, 6)}` });
  const chapter = await repos.chapters.create({ workId: work.id, chapterNo: 1, title: '第一章' });
  return { workId: work.id, chapterId: chapter.id };
}

async function writeGenerationManifest(
  workId: string,
  chapterId: string,
  marker: string,
): Promise<string> {
  const created = await store.createChapterGeneration({ workId, chapterId, mode: 'byok' });
  await store.updateGenerationMeta(created.generationId, {
    promptBundleHash: `bundle-${marker}`,
    cachePrefixHash: `cache-${marker}`,
    contextManifest: manifestOf(marker),
  });
  // 一条生成挂一条 chapter_write 任务，而 ux_active_task 只允许同作品同类型一条活跃任务：
  // 想连发两次生成，必须把上一条的任务和生成都落成 completed，否则第二次直接撞唯一索引。
  await pool.query('UPDATE generations SET status = $2 WHERE id = $1', [created.generationId, 'completed']);
  await pool.query('UPDATE tasks SET status = $2 WHERE id = $1', [created.taskId, 'completed']);
  return created.generationId;
}

describe('latestChapterGeneration（#68 数据源）', () => {
  it('本章还没有生成记录时返回 null，不抛错', async () => {
    const { chapterId } = await seedChapter();
    expect(await store.latestChapterGeneration(chapterId)).toBeNull();
  });

  it('取带 manifest 的那条，并把清单原样交出去', async () => {
    const { workId, chapterId } = await seedChapter();
    const generationId = await writeGenerationManifest(workId, chapterId, 'a');

    const found = await store.latestChapterGeneration(chapterId);
    expect(found?.id).toBe(generationId);
    expect((found?.contextManifest as Record<string, unknown>).segments).toHaveLength(1);
    expect(found?.promptBundleHash).toBe('bundle-a');
    expect(found?.cachePrefixHash).toBe('cache-a');
  });

  it('两次生成取最近一次；作者手改正文（新版本没有 generationId）也照样取得到', async () => {
    const { workId, chapterId } = await seedChapter();
    const older = await writeGenerationManifest(workId, chapterId, 'old');
    await pool.query('UPDATE generations SET created_at = now() - interval \'2 hour\' WHERE id = $1', [older]);
    const newer = await writeGenerationManifest(workId, chapterId, 'new');

    const first = await store.latestChapterGeneration(chapterId);
    expect(first?.id).toBe(newer);
    expect((first?.contextManifest as Record<string, unknown>).segments).toBeDefined();

    // 手改正文会产一条 origin=human 的新版本，它的 generationId 是空的：
    // 界面若改从 currentVersion.generationId 取清单，这里就会退化成「没有清单」。
    await store.saveVersion({ chapterId, body: '作者自己补了一句。', origin: 'human' });
    const detail = await store.getChapterDetail(chapterId);
    expect(detail?.currentVersion?.generationId ?? null).toBeNull();
    expect((await store.latestChapterGeneration(chapterId))?.id).toBe(newer);
  });

  it('别的 kind 的记录（修订/大纲）不得冒充本章主笔生成', async () => {
    const { workId, chapterId } = await seedChapter();
    const writer = await writeGenerationManifest(workId, chapterId, 'writer');
    await pool.query(
      `INSERT INTO generations (work_id, chapter_id, kind, status, context_manifest_json, created_at)
       VALUES ($1, $2, 'revise', 'completed', $3::jsonb, now() + interval '1 day')`,
      [workId, chapterId, JSON.stringify(manifestOf('revise'))],
    );

    const found = await store.latestChapterGeneration(chapterId);
    expect(found?.id).toBe(writer);
  });

  it('清单为空的生成记录也算最近一次生成，交出去由界面明说「没有可读清单」', async () => {
    const { workId, chapterId } = await seedChapter();
    const created = await store.createChapterGeneration({ workId, chapterId, mode: 'byok' });

    const found = await store.latestChapterGeneration(chapterId);
    expect(found?.id).toBe(created.generationId);
    expect(found?.contextManifest).toBeNull();
  });
});
