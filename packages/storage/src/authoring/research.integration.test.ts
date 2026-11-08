/**
 * 大纲查资料存储层真库集成测试（FR-24 / ADR-25；迁移 0053）。
 *
 * 重心是批生命周期与裁决口径：活跃唯一、新批过期旧未采纳、采纳取最新、
 * keep/discard 全有或全无、开关默认 false、提供方 Key 永不回明文。
 * 0 次真实网络（存储层不碰搜索适配器）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ResearchBrief } from '@novel/shared-types';

import { createAuthoringStore } from './pg-store';
import type { AuthoringStore } from './types';
import { StateConflictError } from '../repository/errors';
import { withTestDb } from '../testing/index';
import type { PgPool } from '../drivers/pg/pool';

let pool: PgPool;
let store: AuthoringStore;
let testDb: Awaited<ReturnType<typeof withTestDb>>;

beforeAll(async () => {
  testDb = await withTestDb();
  pool = testDb.pool;
  store = createAuthoringStore(pool);
});

afterAll(async () => {
  await testDb?.close();
});

async function seedWork(): Promise<string> {
  const { work } = await store.createWork({
    title: `查资料测试-${String(Date.now())}-${Math.random().toString(36).slice(2, 6)}`,
  });
  return work.id;
}

const BRIEF: ResearchBrief = {
  topics: [
    {
      topic: '宋代官制',
      facts: [
        { fact: '知县为一县之长', sourceIdx: [0] },
        { fact: '通判有监察之责', sourceIdx: [1], contested: true },
      ],
    },
  ],
};

describe('作品级开关', () => {
  it('research_enabled 默认 false，可经 updateWorkSettings 打开/关闭', async () => {
    const workId = await seedWork();
    const initial = await store.getWorkSettings(workId);
    expect(initial?.researchEnabled).toBe(false);
    const on = await store.updateWorkSettings(workId, { researchEnabled: true });
    expect(on.researchEnabled).toBe(true);
    const off = await store.updateWorkSettings(workId, { researchEnabled: false });
    expect(off.researchEnabled).toBe(false);
    // 不传 researchEnabled 时不动它（COALESCE 口径）
    const untouched = await store.updateWorkSettings(workId, { autoRevise: false });
    expect(untouched.researchEnabled).toBe(false);
  });
});

describe('查资料批：创建与回读', () => {
  it('创建后为 pending，查询串原样回读，getLatest 认回它', async () => {
    const workId = await seedWork();
    const batch = await store.createResearchBatch({
      workId,
      provider: 'bing-html',
      queries: ['宋代 官制 知县', '宋代 通判 职权'],
      fingerprint: 'fp-a',
    });
    expect(batch.status).toBe('pending');
    expect(batch.provider).toBe('bing-html');
    expect(batch.queries).toEqual(['宋代 官制 知县', '宋代 通判 职权']);
    expect(batch.brief).toBeNull();
    expect(batch.adoptedAt).toBeNull();
    const latest = await store.getLatestResearchBatch(workId);
    expect(latest?.id).toBe(batch.id);
  });

  it('updateResearchBatch 写入简报后回读一致', async () => {
    const workId = await seedWork();
    const batch = await store.createResearchBatch({ workId, provider: 'bing-html', queries: ['q'] });
    const updated = await store.updateResearchBatch(batch.id, { brief: BRIEF });
    expect(updated.brief).toEqual(BRIEF);
    const fetched = await store.getResearchBatch(batch.id);
    expect(fetched?.brief).toEqual(BRIEF);
  });
});

describe('搜索结果与裁决', () => {
  it('批量插入按 idx 排序、kept 默认 true；裁决 keep/discard 生效', async () => {
    const workId = await seedWork();
    const batch = await store.createResearchBatch({ workId, provider: 'bing-html', queries: ['q'] });
    const items = await store.addResearchItems(batch.id, [
      { idx: 0, query: 'q', title: '甲', url: 'https://a.example', snippet: '摘要甲' },
      { idx: 1, query: 'q', title: '乙', url: 'https://b.example', snippet: '摘要乙' },
    ]);
    expect(items.map((item) => item.idx)).toEqual([0, 1]);
    expect(items.every((item) => item.kept)).toBe(true);

    const decided = await store.decideResearchItems(batch.id, [{ idx: 1, kept: false }]);
    expect(decided.find((item) => item.idx === 0)?.kept).toBe(true);
    expect(decided.find((item) => item.idx === 1)?.kept).toBe(false);
  });

  it('任一 idx 不存在则整批拒绝（全有或全无），不留下半改状态', async () => {
    const workId = await seedWork();
    const batch = await store.createResearchBatch({ workId, provider: 'bing-html', queries: ['q'] });
    await store.addResearchItems(batch.id, [
      { idx: 0, query: 'q', title: '甲', url: 'https://a.example', snippet: '摘要甲' },
    ]);
    await expect(
      store.decideResearchItems(batch.id, [
        { idx: 0, kept: false },
        { idx: 99, kept: false },
      ]),
    ).rejects.toThrow(StateConflictError);
    // idx 0 没有被改（事务回滚）
    const items = await store.listResearchItems(batch.id);
    expect(items[0]?.kept).toBe(true);
  });
});

describe('采纳与过期', () => {
  it('采纳置 adopted + adoptedAt，同作品其它 pending 作废；重复采纳抛错', async () => {
    const workId = await seedWork();
    const older = await store.createResearchBatch({ workId, provider: 'bing-html', queries: ['old'] });
    const batch = await store.createResearchBatch({ workId, provider: 'bing-html', queries: ['new'] });
    await store.updateResearchBatch(batch.id, { brief: BRIEF });
    const adopted = await store.adoptResearchBatch(batch.id);
    expect(adopted.status).toBe('adopted');
    expect(adopted.adoptedAt).not.toBeNull();
    expect((await store.getResearchBatch(older.id))?.status).toBe('expired');
    await expect(store.adoptResearchBatch(batch.id)).rejects.toThrow(/已采纳/);
  });

  it('getAdoptedResearchBatch 取最新采纳批；指纹命中复用', async () => {
    const workId = await seedWork();
    const first = await store.createResearchBatch({ workId, provider: 'bing-html', queries: ['a'], fingerprint: 'fp-1' });
    await store.adoptResearchBatch(first.id);
    const second = await store.createResearchBatch({ workId, provider: 'bing-html', queries: ['b'], fingerprint: 'fp-2' });
    await store.adoptResearchBatch(second.id);
    const latest = await store.getAdoptedResearchBatch(workId);
    expect(latest?.id).toBe(second.id);
    const byFp = await store.getAdoptedResearchBatchByFingerprint(workId, 'fp-1');
    expect(byFp?.id).toBe(first.id);
    expect(await store.getAdoptedResearchBatchByFingerprint(workId, 'missing')).toBeNull();
  });

  it('expireResearchBatches 把旧未采纳批置 expired（新批触发时收口）', async () => {
    const workId = await seedWork();
    const older = await store.createResearchBatch({ workId, provider: 'bing-html', queries: ['old'] });
    const newer = await store.createResearchBatch({ workId, provider: 'bing-html', queries: ['new'] });
    const count = await store.expireResearchBatches(workId, newer.id);
    expect(count).toBe(1);
    expect((await store.getResearchBatch(older.id))?.status).toBe('expired');
    expect((await store.getResearchBatch(newer.id))?.status).toBe('pending');
  });
});

describe('提供方配置（Key 安全视图）', () => {
  it('upsert 后只回 hasKey/last4，绝不回密文；无 Key 提供方 hasKey=false', async () => {
    await store.upsertResearchProvider({ provider: 'tavily', keyCipher: 'cipher-blob', keyLast4: '1234' });
    const tavily = await store.getResearchProvider('tavily');
    expect(tavily?.hasKey).toBe(true);
    expect(tavily?.keyLast4).toBe('1234');
    expect(JSON.stringify(tavily)).not.toContain('cipher-blob');

    await store.upsertResearchProvider({ provider: 'bing-html' });
    const bing = await store.getResearchProvider('bing-html');
    expect(bing?.hasKey).toBe(false);
    expect(bing?.keyLast4).toBeNull();

    const all = await store.listResearchProviders();
    expect(all.map((row) => row.provider)).toContain('tavily');
    expect(all.map((row) => row.provider)).toContain('bing-html');
  });
});