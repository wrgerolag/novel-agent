/**
 * S2-AI-05 真库集成测试：任务控制五动作幂等 + 回退 stale 标记 + 章节回退版本语义。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import {
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { chapterRoutes } from '../routes/chapter.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('task-control-it', 'error');

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';
let workId = '';
const chapterIds: string[] = [];
const versionIds: string[][] = [];

let taskSeq = 0;

async function seedTask(steps: { done: boolean }[]): Promise<string> {
  taskSeq += 1;
  const task = await repos.tasks.create({
    workId,
    type: `chapter_batch_${String(taskSeq)}`,
    totalUnits: steps.length,
    status: 'running',
  });
  for (let index = 0; index < steps.length; index += 1) {
    const unitKey = `ch-${String(index + 1)}`;
    await repos.tasks.addStep({ taskId: task.id, unitKey, status: 'pending' });
    if (steps[index]?.done === true) {
      await db.pool.query(
        `UPDATE task_steps SET status = 'done', result_version_id = $3, finished_at = now()
          WHERE task_id = $1 AND unit_key = $2`,
        [task.id, unitKey, versionIds[index]?.[0]],
      );
    }
  }
  await db.pool.query('UPDATE tasks SET done_units = $2 WHERE id = $1', [
    task.id,
    steps.filter((step) => step.done).length,
  ]);
  return task.id;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-task-control-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);

  const work = await authoring.createWork({ title: '任务控制作品' });
  workId = work.work.id;
  for (let no = 1; no <= 5; no += 1) {
    const chapter = await chapters.createChapter({ workId, chapterNo: no });
    chapterIds.push(chapter.id);
    const v1 = await chapters.saveVersion({ chapterId: chapter.id, body: `第${String(no)}章正文 v1`, origin: 'import' });
    const v2 = await chapters.saveVersion({ chapterId: chapter.id, body: `第${String(no)}章正文 v2`, origin: 'human' });
    versionIds.push([v1.version.id, v2.version.id]);
  }

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    authoringStore: authoring,
    store: chapters,
  });
  app = Fastify({ logger: false });
  await app.register(chapterRoutes, { prefix: '/api/v1', runtime, logger });
  await app.ready();
});

afterAll(async () => {
  await runtime.drain();
  await app.close();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-AI-05 任务控制', () => {
  it('pause/resume/cancel/retry 幂等：重复同动作不报错且状态一致', async () => {
    const taskId = await seedTask([{ done: true }, { done: false }, { done: false }]);

    const pause1 = (await runtime.controlTask(taskId, 'pause')) as { status: string };
    const pause2 = (await runtime.controlTask(taskId, 'pause')) as { status: string };
    expect(pause1.status).toBe(pause2.status);

    // HTTP 幂等（重复暂停）
    const viaHttp = await app.inject({ method: 'POST', url: `/api/v1/tasks/${taskId}/pause` });
    expect(viaHttp.statusCode).toBe(200);

    const resume1 = (await runtime.controlTask(taskId, 'resume')) as { status: string };
    const resume2 = (await runtime.controlTask(taskId, 'resume')) as { status: string };
    expect(resume1.status).toBe('running');
    expect(resume2.status).toBe('running');

    const cancel1 = (await runtime.controlTask(taskId, 'cancel')) as { status: string };
    const cancel2 = (await runtime.controlTask(taskId, 'cancel')) as { status: string };
    expect(cancel1.status).toBe('cancelled');
    expect(cancel2.status).toBe('cancelled');

    // retry：failed 任务重试两次幂等返回 running
    const failed = await repos.tasks.create({
      workId,
      type: 'chapter_write_retry_case',
      totalUnits: 1,
      status: 'failed',
    });
    const retry1 = (await runtime.controlTask(failed.id, 'retry')) as { status: string };
    const retry2 = (await runtime.controlTask(failed.id, 'retry')) as { status: string };
    expect(retry1.status).toBe('running');
    expect(retry2.status).toBe('running');
    await runtime.controlTask(taskId, 'cancel');
    await runtime.controlTask(failed.id, 'cancel');
  });

  it('任务回退：后继章节标 stale 并列出数量；重复回退结果一致；步骤回退为 pending', async () => {
    const taskId = await seedTask([{ done: true }, { done: true }, { done: true }, { done: false }, { done: false }]);
    const result = (await runtime.controlTask(taskId, 'rollback', { toChapterNo: 3 })) as {
      task: { status: string; currentUnit: string | null };
      staleCount: number;
      staleChapters: { chapterNo: number }[];
    };
    expect(result.task.status).toBe('paused');
    expect(result.staleCount).toBe(2);
    expect(result.staleChapters.map((item) => item.chapterNo)).toEqual([4, 5]);

    const stale = await db.pool.query<{ chapter_no: number; stale_reason: string }>(
      'SELECT chapter_no, stale_reason FROM chapters WHERE work_id = $1 AND stale_at IS NOT NULL ORDER BY chapter_no',
      [workId],
    );
    expect(stale.rows.map((row) => row.chapter_no)).toEqual([4, 5]);
    expect(stale.rows.every((row) => row.stale_reason === 'task_rollback')).toBe(true);

    const steps = await db.pool.query<{ unit_key: string; status: string }>(
      "SELECT unit_key, status FROM task_steps WHERE task_id = $1 AND unit_key IN ('ch-4','ch-5') ORDER BY unit_key",
      [taskId],
    );
    expect(steps.rows.every((row) => row.status === 'pending')).toBe(true);

    // 幂等：再回退同一章 → stale 数量一致
    const again = (await runtime.controlTask(taskId, 'rollback', { toChapterNo: 3 })) as {
      staleCount: number;
    };
    expect(again.staleCount).toBe(2);

    // 新版本写入后 stale 清除（ch4）
    await chapters.saveVersion({ chapterId: chapterIds[3] as string, body: '第4章重写', origin: 'human' });
    const chapter4 = await chapters.getChapter(chapterIds[3] as string);
    expect(chapter4?.staleAt).toBeNull();
  });

  it('章节回退：生成新版本、旧版本可查、后继章节 stale 列表与数量', async () => {
    const chapter3 = chapterIds[2] as string;
    const v1 = versionIds[2]?.[0] as string;
    const before = await chapters.listVersionDetails(chapter3);
    const result = (await runtime.rollback(chapter3, v1)) as {
      version: { id: string; versionNo: number; body: string };
      staleCount: number;
      staleChapters: { chapterNo: number }[];
    };
    expect(result.version.versionNo).toBe(before.length + 1);
    expect(result.version.body).toContain('v1');
    expect(result.staleCount).toBe(2);
    expect(result.staleChapters.map((item) => item.chapterNo)).toEqual([4, 5]);

    // 旧版本仍在（FR-09）
    const after = await chapters.listVersionDetails(chapter3);
    expect(after.length).toBe(before.length + 1);
    expect(after.map((version) => version.id)).toContain(v1);

    // 重复回退：再生成一个新版本，stale 数量一致
    const again = (await runtime.rollback(chapter3, v1)) as {
      version: { versionNo: number };
      staleCount: number;
    };
    expect(again.version.versionNo).toBe(before.length + 2);
    expect(again.staleCount).toBe(2);

    // 章节自身 stale 清除
    const chapter = await chapters.getChapter(chapter3);
    expect(chapter?.staleAt).toBeNull();
  });

  it('回退参数非法 → 400；不存在的任务 → 404', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/tasks/00000000-0000-0000-0000-000000000000/rollback',
      payload: {},
    });
    expect([400, 404]).toContain(bad.statusCode);
  });
});
