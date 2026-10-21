/**
 * 档案抽取运行 / 逐章收据 / 实体提案真库集成测试（S1-AI-04 / PRD FR-02 v1.3）。
 *
 * 覆盖：
 * - 运行创建 → 逐章收据 upsert → 读取 → 结束；
 * - 实体提案：待确认 → 审批 → 写入新版本设定圣经（角色/世界观）；重复提案幂等；
 * - 驳回：不进圣经，状态 rejected。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuthoringStore } from './pg-store';
import type { AuthoringStore } from './types';
import { createRepositories } from '../repositories';
import { withTestDb } from '../testing/index';
import type { PgPool } from '../drivers/pg/pool';
import type { RepositorySet } from '../repository/ports';

const DATA_DIR = join(tmpdir(), 'novel-archive-extraction-test');

let pool: PgPool;
let store: AuthoringStore;
let repos: RepositorySet;
let testDb: Awaited<ReturnType<typeof withTestDb>>;

beforeAll(async () => {
  testDb = await withTestDb();
  pool = testDb.pool;
  store = createAuthoringStore(pool);
  repos = createRepositories(pool, { dataDir: DATA_DIR });
});

afterAll(async () => {
  await testDb?.close();
});

async function seedWork(): Promise<string> {
  const work = await repos.works.create({ title: `抽取测试-${String(Date.now())}-${Math.random().toString(36).slice(2, 6)}` });
  return work.id;
}

describe('抽取运行与逐章收据', () => {
  it('创建运行、upsert 收据、读取并按章返回、结束运行', async () => {
    const workId = await seedWork();
    const task = await repos.tasks.create({ workId, type: 'archive_extract', totalUnits: 2 });
    const run = await store.createExtractionRun({ workId, taskId: task.id, totalChapters: 2 });
    expect(run.status).toBe('running');
    expect(run.totalChapters).toBe(2);

    await store.recordExtractionStep({
      runId: run.id,
      refId: null,
      chapterNo: 1,
      status: 'done',
      attempt: 1,
      items: { characters: 2, relations: 1, world: 0 },
      tokensIn: 120,
      tokensOut: 60,
      durationMs: 900,
    });
    // 同章重跑：upsert 而不是插两行
    await store.recordExtractionStep({
      runId: run.id,
      refId: null,
      chapterNo: 1,
      status: 'done',
      attempt: 2,
      items: { characters: 3, relations: 2, world: 1 },
      tokensIn: 200,
      tokensOut: 90,
      durationMs: 1200,
    });
    await store.recordExtractionStep({
      runId: run.id,
      refId: null,
      chapterNo: 2,
      status: 'skipped',
      attempt: 2,
      errorCode: 'E_ARCHIVE_PARSE',
    });

    const detail = await store.getExtractionRun(run.id);
    expect(detail).not.toBeNull();
    expect(detail?.steps).toHaveLength(2);
    expect(detail?.steps.find((step) => step.chapterNo === 1)?.attempt).toBe(2);
    expect(detail?.steps.find((step) => step.chapterNo === 1)?.items).toMatchObject({ characters: 3 });
    expect(detail?.steps.find((step) => step.chapterNo === 2)?.errorCode).toBe('E_ARCHIVE_PARSE');

    const finished = await store.finishExtractionRun(run.id, {
      status: 'completed',
      doneChapters: 1,
      skippedChapters: 1,
    });
    expect(finished.status).toBe('completed');
    expect(finished.skippedChapters).toBe(1);
    expect(finished.finishedAt).not.toBeNull();
  });
});

describe('实体提案 → 审批 → 设定圣经', () => {
  it('审批角色与世界观后，最新圣经包含两者；重复提案幂等', async () => {
    const workId = await seedWork();
    const run = await store.createExtractionRun({ workId, totalChapters: 3 });

    const created = await store.createEntityProposals({
      workId,
      runId: run.id,
      characters: [
        {
          name: '沈鸦',
          payload: { name: '沈鸦', aliases: ['鸦哥'], role: '情报贩子', identity: '林晚旧识', traits: '多疑' },
        },
      ],
      world: [{ name: '档案馆', payload: { name: '档案馆', rule: '只在夜间开放', taboo: '禁止火种' } }],
    });
    expect(created).toHaveLength(2);
    expect(await store.listEntityProposals(workId)).toHaveLength(2);

    // 同一实体重复提案：不新增行，更新 payload
    const again = await store.createEntityProposals({
      workId,
      runId: run.id,
      characters: [{ name: '沈鸦', payload: { name: '沈鸦', role: '情报贩子（修订）' } }],
      world: [],
    });
    expect(again).toHaveLength(1);
    expect(await store.listEntityProposals(workId)).toHaveLength(2);

    const characterProposal = created.find((item) => item.kind === 'character');
    const worldProposal = created.find((item) => item.kind === 'world');
    if (characterProposal === undefined || worldProposal === undefined) throw new Error('提案缺失');

    const approvedCharacter = await store.decideEntityProposal(characterProposal.id, 'approve');
    expect(approvedCharacter.proposal.status).toBe('approved');
    expect(approvedCharacter.bible?.characters.some((character) => character.name === '沈鸦')).toBe(true);
    expect(approvedCharacter.bible?.characters.find((character) => character.name === '沈鸦')?.notes).toContain('别名');

    const approvedWorld = await store.decideEntityProposal(worldProposal.id, 'approve');
    const bible = approvedWorld.bible;
    expect(bible?.world.some((item) => item.name === '档案馆')).toBe(true);
    expect(bible?.characters.some((character) => character.name === '沈鸦')).toBe(true);

    expect(await store.listEntityProposals(workId)).toHaveLength(0);

    // 已处理提案不能重复审批
    let rejected: unknown = null;
    try {
      await store.decideEntityProposal(characterProposal.id, 'approve');
    } catch (error) {
      rejected = error;
    }
    expect(rejected).not.toBeNull();
  });

  it('驳回的提案不进圣经', async () => {
    const workId = await seedWork();
    const run = await store.createExtractionRun({ workId, totalChapters: 1 });
    const created = await store.createEntityProposals({
      workId,
      runId: run.id,
      characters: [{ name: '路人甲', payload: { name: '路人甲' } }],
      world: [],
    });
    const proposal = created[0];
    if (proposal === undefined) throw new Error('提案缺失');
    const result = await store.decideEntityProposal(proposal.id, 'reject');
    expect(result.proposal.status).toBe('rejected');
    expect(result.bible).toBeNull();
    const bible = await store.getLatestBible(workId);
    expect(bible).toBeNull();
    expect(await store.listEntityProposals(workId, 'rejected')).toHaveLength(1);
  });
});
