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

  it('批量批准 N 条只产一个圣经版本（逐条批准会克隆 N 遍）', async () => {
    const workId = await seedWork();
    const run = await store.createExtractionRun({ workId, totalChapters: 2 });
    const countVersions = async (): Promise<number> => {
      const rows = await pool.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM story_bible WHERE work_id = $1', [workId]);
      return Number(rows.rows[0]?.n ?? 0);
    };
    const maxVersion = async (): Promise<number> => {
      const rows = await pool.query<{ v: number | null }>(
        'SELECT MAX(version)::int AS v FROM story_bible WHERE work_id = $1',
        [workId],
      );
      return rows.rows[0]?.v ?? 0;
    };
    expect(await countVersions()).toBe(0);

    const created = await store.createEntityProposals({
      workId,
      runId: run.id,
      characters: [
        { name: '林晚', payload: { name: '林晚', role: '档案管理员', aliases: ['小晚'] } },
        { name: '沈鸦', payload: { name: '沈鸦', role: '情报贩子' } },
      ],
      world: [{ name: '夜间档案馆', payload: { name: '夜间档案馆', rule: '只在夜间开放' } }],
    });
    expect(created).toHaveLength(3);

    const first = await store.decideEntityProposals(created.map((item) => item.id), 'approve');
    expect(first.approved).toBe(3);
    expect(first.rejected).toBe(0);
    // 三条提案 → 一版圣经，不是三版
    expect(await countVersions()).toBe(1);
    expect(first.bible?.version).toBe(1);
    expect(first.bible?.characters.map((character) => character.name).sort()).toEqual(['林晚', '沈鸦']);
    expect(first.bible?.characters.find((character) => character.name === '林晚')?.notes).toContain('别名');
    expect(first.bible?.world.map((item) => item.name)).toEqual(['夜间档案馆']);
    expect(await store.listEntityProposals(workId)).toHaveLength(0);

    // 第二批：仍只加一版，且前一版的内容被带过来（克隆一次，不是逐条各抄一遍）
    const secondBatch = await store.createEntityProposals({
      workId,
      runId: run.id,
      characters: [{ name: '周递', payload: { name: '周递', role: '快递员' } }],
      world: [{ name: '旧城区', payload: { name: '旧城区', rule: '禁飞' } }],
    });
    const second = await store.decideEntityProposals(secondBatch.map((item) => item.id), 'approve');
    expect(await countVersions()).toBe(2);
    expect(await maxVersion()).toBe(2);
    expect(second.bible?.characters.map((character) => character.name).sort()).toEqual(['周递', '林晚', '沈鸦']);
    expect(second.bible?.world.map((item) => item.name).sort()).toEqual(['夜间档案馆', '旧城区']);

    // 重复提交同一批 id：已处理的那几条算 skipped，不抛错、不再产版本
    const repeat = await store.decideEntityProposals(secondBatch.map((item) => item.id), 'approve');
    expect(repeat.approved).toBe(0);
    expect(repeat.skipped).toBe(2);
    expect(await countVersions()).toBe(2);
  });

  it('批量驳回不产圣经版本', async () => {
    const workId = await seedWork();
    const run = await store.createExtractionRun({ workId, totalChapters: 1 });
    const created = await store.createEntityProposals({
      workId,
      runId: run.id,
      characters: [{ name: '甲', payload: { name: '甲' } }, { name: '乙', payload: { name: '乙' } }],
      world: [],
    });
    const before = await pool.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM story_bible WHERE work_id = $1', [workId]);
    const result = await store.decideEntityProposals(created.map((item) => item.id), 'reject');
    const after = await pool.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM story_bible WHERE work_id = $1', [workId]);
    expect(result.rejected).toBe(2);
    expect(result.approved).toBe(0);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    expect(await store.listEntityProposals(workId)).toHaveLength(0);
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
