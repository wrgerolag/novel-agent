/**
 * 确认层真库集成测试（PRD v1.3 / Pagekin 对标）：
 * - FR-08 修订稿 pending → 逐段合并 → 新版本推进指针，源版本标 merged；
 * - FR-09 源稿冻结：commitChapter(pending) 不推进 current_version_id，并回填 word_count_unit；
 * - FR-07 审稿快照不可变：UPDATE 被触发器拒绝；
 * - FR-16 恢复候选：open → discarded，不进入草稿。
 *
 * 为什么必须真库：pending 语义、触发器、CHECK 约束、级联都是 PG 行为，mock 测不到。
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

const DATA_DIR = join(tmpdir(), 'novel-confirm-layer-test');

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

async function seed(): Promise<{ workId: string; chapterId: string; taskId: string; unitKey: string }> {
  const work = await repos.works.create({ title: `确认层测试-${String(Date.now())}` });
  const chapter = await repos.chapters.create({ workId: work.id, chapterNo: 1, title: '第一章' });
  const task = await repos.tasks.create({
    workId: work.id,
    type: 'chapter_write',
    totalUnits: 1,
    status: 'running',
  });
  const unitKey = 'ch-1';
  await repos.tasks.addStep({ taskId: task.id, unitKey, status: 'running' });
  return { workId: work.id, chapterId: chapter.id, taskId: task.id, unitKey };
}

async function commitPending(input: {
  workId: string;
  chapterId: string;
  taskId: string;
  unitKey: string;
  body: string;
  pending: boolean;
}): Promise<{ versionId: string; pending: boolean }> {
  const chapter = await store.getChapter(input.chapterId);
  if (chapter === null) throw new Error('chapter missing');
  const result = await repos.uow.run((tx) =>
    repos.chapters.commitChapter(tx, {
      workId: input.workId,
      chapterId: input.chapterId,
      expectedChapterRowVersion: chapter.rowVersion,
      body: input.body,
      origin: 'ai',
      taskId: input.taskId,
      unitKey: input.unitKey,
      pending: input.pending,
      wordCountUnit: 'cjk-v1',
      usage: { modelId: null, mode: 'byok', role: 'writer', tokensIn: 10, tokensOut: 20, costMicro: 0n },
    }),
  );
  return { versionId: result.versionId, pending: result.pending };
}

describe('FR-08/09 修订稿 pending 与合并', () => {
  it('pending 提交不推进 current_version_id，合并后推进并标记源版本 merged', async () => {
    const { workId, chapterId, taskId, unitKey } = await seed();
    const before = await store.getChapter(chapterId);
    expect(before?.currentVersionId).toBeNull();

    const pending = await commitPending({
      workId,
      chapterId,
      taskId,
      unitKey,
      body: '第一版正文（修订候选）。',
      pending: true,
    });
    const afterPending = await store.getChapter(chapterId);
    expect(afterPending?.currentVersionId).toBeNull();
    expect(afterPending?.status).not.toBe('generating');

    const revisions = await store.listPendingRevisions(chapterId);
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.id).toBe(pending.versionId);
    expect(revisions[0]?.wordCountUnit).toBe('cjk-v1');

    const merged = await store.mergeRevision({
      chapterId,
      sourceVersionId: pending.versionId,
      body: '第一版正文（逐段确认后的合并稿）。',
    });
    expect(merged.chapter.currentVersionId).toBe(merged.version.id);
    expect(merged.version.origin).toBe('mixed');
    expect(await store.listPendingRevisions(chapterId)).toHaveLength(0);

    const source = await store.getVersion(pending.versionId);
    expect(source?.state).toBe('merged');
  });

  it('discard 只改 state、不删行', async () => {
    const { workId, chapterId, taskId, unitKey } = await seed();
    const pending = await commitPending({
      workId,
      chapterId,
      taskId,
      unitKey,
      body: '待丢弃的修订稿。',
      pending: true,
    });
    await store.discardRevision(chapterId, pending.versionId);
    expect(await store.listPendingRevisions(chapterId)).toHaveLength(0);
    const row = await store.getVersion(pending.versionId);
    expect(row?.state).toBe('discarded');
  });
});

describe('FR-07 审稿快照不可变', () => {
  it('创建后可查，UPDATE 被触发器拒绝', async () => {
    const { workId, chapterId } = await seed();
    const chapter = await store.getChapter(chapterId);
    const snapshot = await store.createReviewSnapshot({
      workId,
      chapterId,
      sourceVersionId:
        chapter?.currentVersionId ?? (await pool.query<{ id: string }>(
          `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
           VALUES ($1, 1, '源稿', 2, 'ai') RETURNING id`,
          [chapterId],
        )).rows[0]!.id,
      sourceReviewIds: ['issue-1', 'issue-2'],
      items: [
        { issueId: 'issue-1', description: '人物右眼失明与左眼受伤冲突', decision: 'apply', origin: 'ai' },
        { description: '节奏偏慢，压缩回忆段', decision: 'apply', origin: 'author' },
        { issueId: 'issue-2', description: '伏笔提前回收', decision: 'waive', origin: 'ai' },
      ],
      guidance: '只处理勾选项',
    });
    expect(snapshot.items).toHaveLength(3);
    const list = await store.listReviewSnapshots(chapterId);
    expect(list[0]?.id).toBe(snapshot.id);

    let rejected: unknown = null;
    try {
      await pool.query('UPDATE review_snapshots SET guidance = $1 WHERE id = $2', ['篡改', snapshot.id]);
    } catch (error) {
      rejected = error;
    }
    expect(rejected).not.toBeNull();
    expect(String((rejected as Error).message)).toContain('不可变');

    const reread = await store.listReviewSnapshots(chapterId);
    expect(reread[0]?.guidance).toBe('只处理勾选项');
  });
});

describe('FR-16 恢复候选', () => {
  it('新建为 open；resume/discard 后离开 open 列表且正文保留', async () => {
    const { workId, chapterId } = await seed();
    const candidate = await store.createRecoveryCandidate({
      workId,
      chapterId,
      kind: 'draft',
      partialText: '断流前的半章正文……',
      sourceHash: 'hash-1',
    });
    expect(candidate.status).toBe('open');
    expect((await store.listRecoveryCandidates(workId)).map((item) => item.id)).toContain(candidate.id);

    const discarded = await store.resolveRecoveryCandidate(candidate.id, 'discard');
    expect(discarded.status).toBe('discarded');
    expect(await store.listRecoveryCandidates(workId)).toHaveLength(0);

    const rows = await pool.query<{ partial_text: string }>(
      'SELECT partial_text FROM recovery_candidates WHERE id = $1',
      [candidate.id],
    );
    expect(rows.rows[0]?.partial_text).toContain('半章正文');
  });
});
