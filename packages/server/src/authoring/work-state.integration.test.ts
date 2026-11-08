/**
 * 作品状态机接线（PRD §9.2）在真库上的端到端行为。
 *
 * 为什么必须真库：这条链的判定输入全在库里——archives.status、outlines(L2).status、
 * tasks 活跃数、works.row_version。jsdom 与纯函数都只能验「函数被调了」，
 * 验不了「状态真的从 draft 走到了 planning」。
 *
 * 接线之前的事实（取证见 work-state.ts 头注）：core-domain 那台状态机生产零消费者，
 * works.status 只有 archived/draft 两个值写得进去，作品库的徽章与「进行中」计数一直在读
 * 永远不变的字段。这组用例就是把「三个不可达状态现在可达」钉住。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFakeGateway, createHashEmbeddingProvider } from '@novel/ai-engine';
import { createAuthoringStore, type PgPool } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthoringRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('work-state-it', 'error');

const L0_PAYLOAD = {
  genre: '悬疑',
  theme: '记忆与身份',
  centralConflict: '档案员追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '慢热',
  lengthTarget: '80 万字',
  mainCharacters: ['林晚', '周沉'],
  worldHook: '记忆可以实体化存档',
  sellingPoint: '档案员视角的悬疑',
};

let db: TestDb;
let authoring: ReturnType<typeof createAuthoringStore>;
let runtime: ReturnType<typeof createAuthoringRuntime>;

async function statusOf(workId: string): Promise<string> {
  const work = await authoring.getWork(workId);
  return work?.status ?? '<读不到>';
}

async function newWork(title: string): Promise<string> {
  const created = await authoring.createWork({ title, genre: '悬疑' });
  return created.work.id;
}

beforeAll(async () => {
  db = await withTestDb();
  authoring = createAuthoringStore(db.pool as never);
  await authoring.putAppSettings({ exfiltrationAck: true });
  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir: join(tmpdir(), 'novel-work-state') },
    logger,
    pool: db.pool as unknown as PgPool,
    gatewayFactory: () => createFakeGateway([]),
    embedding: createHashEmbeddingProvider(),
  });
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
});

describe('① 确认档案：draft → planning', () => {
  it('档案存在但没确认时作品停在草稿；确认后才进规划中', async () => {
    const workId = await newWork('状态机·档案确认');
    expect(await statusOf(workId)).toBe('draft');

    const archive = await authoring.createArchive(workId, {
      sourceKind: 'own_manuscript',
      plotSummary: '一座把记忆存档的档案馆，馆长发现自己的档案被改过。',
    });
    expect(archive.status).toBe('draft');
    expect(await statusOf(workId)).toBe('draft');

    const result = await runtime.confirmArchive(archive.id, true);
    expect(result.archive.status).toBe('confirmed');
    expect(result.workStatusTransitioned).toBe(true);
    expect(await statusOf(workId)).toBe('planning');
  });

  it('撤回确认不再把已走到规划中的作品倒回草稿（倒推会连带否定用户的章纲）', async () => {
    const workId = await newWork('状态机·撤回确认');
    const archive = await authoring.createArchive(workId, { sourceKind: 'own_manuscript', plotSummary: '甲' });
    await runtime.confirmArchive(archive.id, true);
    expect(await statusOf(workId)).toBe('planning');

    const reverted = await runtime.confirmArchive(archive.id, false);
    expect(reverted.archive.status).toBe('draft');
    expect(reverted.workStatusTransitioned).toBe(false);
    expect(await statusOf(workId)).toBe('planning');
  });
});

describe('② 确认章纲：planning → writing', () => {
  it('确认 L0/L1 不改作品状态，确认 L2 才进创作中', async () => {
    const workId = await newWork('状态机·章纲确认');
    const archive = await authoring.createArchive(workId, { sourceKind: 'own_manuscript', plotSummary: '乙' });
    await runtime.confirmArchive(archive.id, true);

    const l0 = await authoring.createOutline({ workId, level: 'L0', payload: L0_PAYLOAD });
    await runtime.confirmOutline(l0.id);
    expect(await statusOf(workId)).toBe('planning');

    const l1 = await authoring.createOutline({
      workId,
      level: 'L1',
      parentId: l0.id,
      payload: { volumes: [{ name: '卷一', chapterFrom: 1, chapterTo: 2 }] },
    });
    await runtime.confirmOutline(l1.id);
    expect(await statusOf(workId)).toBe('planning');

    const l2 = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: l1.id,
      payload: { note: '章纲' },
      chapters: [
        { chapterNo: 1, title: '第一章', hook: '开场' },
        { chapterNo: 2, title: '第二章', hook: '推进' },
      ],
    });
    await runtime.confirmOutline(l2.id);
    expect(await statusOf(workId)).toBe('writing');
  });

  it('重复确认 L2 不报错也不打断主流程（自动推进用 strict:false）', async () => {
    const workId = await newWork('状态机·重复确认');
    const archive = await authoring.createArchive(workId, { sourceKind: 'own_manuscript', plotSummary: '丙' });
    await runtime.confirmArchive(archive.id, true);
    const l0 = await authoring.createOutline({ workId, level: 'L0', payload: L0_PAYLOAD });
    await runtime.confirmOutline(l0.id);
    const l1 = await authoring.createOutline({
      workId,
      level: 'L1',
      parentId: l0.id,
      payload: { volumes: [{ name: '卷一', chapterFrom: 1, chapterTo: 1 }] },
    });
    await runtime.confirmOutline(l1.id);
    const l2 = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: l1.id,
      payload: {},
      chapters: [{ chapterNo: 1, title: '第一章', hook: '开场' }],
    });
    await runtime.confirmOutline(l2.id);
    expect(await statusOf(workId)).toBe('writing');
    // 再确认一次新的 L2 版本：状态已经是 writing，这一步必须安静通过
    const l2Again = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: l1.id,
      payload: {},
      chapters: [{ chapterNo: 1, title: '第一章·改', hook: '换写法' }],
    });
    await runtime.confirmOutline(l2Again.id);
    expect(await statusOf(workId)).toBe('writing');
  });
});

describe('③ 标记完成 / 重新打开', () => {
  it('创作中 ⇄ 已完成来回得动；草稿状态点「标记完成」被拦并说明当前能做什么', async () => {
    const workId = await newWork('状态机·完成与重开');
    const archive = await authoring.createArchive(workId, { sourceKind: 'own_manuscript', plotSummary: '丁' });
    await runtime.confirmArchive(archive.id, true);
    const l0 = await authoring.createOutline({ workId, level: 'L0', payload: L0_PAYLOAD });
    await runtime.confirmOutline(l0.id);
    const l1 = await authoring.createOutline({
      workId,
      level: 'L1',
      parentId: l0.id,
      payload: { volumes: [{ name: '卷一', chapterFrom: 1, chapterTo: 1 }] },
    });
    await runtime.confirmOutline(l1.id);
    const l2 = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: l1.id,
      payload: {},
      chapters: [{ chapterNo: 1, title: '第一章', hook: '开场' }],
    });
    await runtime.confirmOutline(l2.id);

    await runtime.completeWork(workId);
    expect(await statusOf(workId)).toBe('completed');
    await runtime.reopenWork(workId);
    expect(await statusOf(workId)).toBe('writing');

    const draftWorkId = await newWork('状态机·非法完成');
    await expect(runtime.completeWork(draftWorkId)).rejects.toThrow(/这一步只能做/);
  });
});

describe('④ 归档守卫：有活跃任务不许归档', () => {
  it('running 任务存在时归档 409，任务结束后才放行；恢复回到草稿', async () => {
    const workId = await newWork('状态机·归档守卫');
    const task = await db.pool.query<{ id: string }>(
      `INSERT INTO tasks (work_id, type, status, total_units)
       VALUES ($1, 'chapter_write', 'running', 3) RETURNING id`,
      [workId],
    );
    const taskId = task.rows[0]?.id as string;

    await expect(runtime.archiveWork(workId, true)).rejects.toThrow(/活跃任务/);
    expect(await statusOf(workId)).toBe('draft');

    await db.pool.query(`UPDATE tasks SET status = 'completed', finished_at = now() WHERE id = $1`, [taskId]);
    await runtime.archiveWork(workId, true);
    expect(await statusOf(workId)).toBe('archived');

    await runtime.archiveWork(workId, false);
    expect(await statusOf(workId)).toBe('draft');
  });
});

describe('⑤ 直接改状态这条路已经堵死', () => {
  it('updateWork 传 status 报校验错，而不是静默写库', async () => {
    const workId = await newWork('状态机·拒绝直写');
    const work = await authoring.getWork(workId);
    await expect(
      runtime.updateWork(workId, (work as { rowVersion: number }).rowVersion, { status: 'completed' }),
    ).rejects.toThrow(/状态不能直接改/);
    expect(await statusOf(workId)).toBe('draft');
  });
});
