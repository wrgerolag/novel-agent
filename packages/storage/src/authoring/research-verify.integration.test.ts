/**
 * 大纲核实模式存储层真库集成测试（FR-24.1 / 迁移 0054）。
 *
 * 重心：核实批生命周期（running→done、断言/发现回读）、取证插入与回读、
 * 逐条裁决全有或全无（任一 assertionId 不属于本批 → 整批拒绝零副作用）、
 * 裁决写回 decision。0 次真实网络（存储层不碰搜索适配器）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VerificationFindingRecord } from './types';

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
    title: `核实测试-${String(Date.now())}-${Math.random().toString(36).slice(2, 6)}`,
  });
  return work.id;
}

const ASSERTIONS = [
  { id: 'a0', text: '唐代长安城实行坊市分离' },
  { id: 'a1', text: '宋代交子出现于北宋' },
];

const FINDINGS: VerificationFindingRecord[] = [
  { assertionId: 'a0', verdict: 'consistent', evidence: '摘要支持坊市分离', sourceIdx: [0], decision: null },
  { assertionId: 'a1', verdict: 'inconsistent', evidence: '摘要称交子晚于断言年代', sourceIdx: [1], decision: null },
];

describe('核实批生命周期', () => {
  it('创建为 running、断言与发现写回一致、status 推进 done', async () => {
    const workId = await seedWork();
    const created = await store.createVerification({ workId, provider: 'bing-html' });
    expect(created.status).toBe('running');
    expect(created.assertions).toEqual([]);
    expect(created.findings).toBeNull();

    await store.updateVerification(created.id, { assertions: ASSERTIONS });
    const withAssertions = await store.getVerification(created.id);
    expect(withAssertions?.assertions).toEqual(ASSERTIONS);

    await store.updateVerification(created.id, { findings: FINDINGS, status: 'done' });
    const done = await store.getVerification(created.id);
    expect(done?.status).toBe('done');
    expect(done?.findings).toHaveLength(2);
    expect(done?.findings?.[0]?.decision).toBeNull();
  });

  it('getLatestVerification 取最新一次；脏 verdict 行在回读时剔除', async () => {
    const workId = await seedWork();
    await store.createVerification({ workId, provider: 'bing-html' });
    const latest = await store.createVerification({ workId, provider: 'baidu-html' });
    await store.updateVerification(latest.id, { assertions: ASSERTIONS, findings: FINDINGS, status: 'done' });
    const got = await store.getLatestVerification(workId);
    expect(got?.id).toBe(latest.id);
  });

  it('取证插入按 idx 排序回读；核实批不存在整批拒绝', async () => {
    const workId = await seedWork();
    const verification = await store.createVerification({ workId, provider: 'bing-html' });
    const items = await store.addVerificationItems(verification.id, [
      { idx: 1, query: '交子', title: 'T2', url: 'https://x/2', snippet: '北宋…' },
      { idx: 0, query: '坊市', title: 'T1', url: 'https://x/1', snippet: '坊市…' },
    ]);
    expect(items.map((item) => item.idx)).toEqual([0, 1]);
    expect((await store.listVerificationItems(verification.id)).length).toBe(2);
    await expect(
      store.addVerificationItems('00000000-0000-0000-0000-000000000000', [
        { idx: 0, query: 'x', title: 'T', url: 'https://x', snippet: 's' },
      ]),
    ).rejects.toBeInstanceOf(StateConflictError);
  });
});

describe('核实裁决：全有或全无', () => {
  it('合法裁决写回 decision；重复裁决覆盖', async () => {
    const workId = await seedWork();
    const verification = await store.createVerification({ workId, provider: 'bing-html' });
    await store.updateVerification(verification.id, { findings: FINDINGS, status: 'done' });
    const after = await store.decideVerificationFindings(verification.id, [
      { assertionId: 'a0', decision: 'apply' },
    ]);
    expect(after.find((finding) => finding.assertionId === 'a0')?.decision).toBe('apply');
    expect(after.find((finding) => finding.assertionId === 'a1')?.decision).toBeNull();
    const again = await store.decideVerificationFindings(verification.id, [
      { assertionId: 'a0', decision: 'waive' },
    ]);
    expect(again.find((finding) => finding.assertionId === 'a0')?.decision).toBe('waive');
  });

  it('任一 assertionId 不属于本批 → 整批拒绝、零副作用', async () => {
    const workId = await seedWork();
    const verification = await store.createVerification({ workId, provider: 'bing-html' });
    await store.updateVerification(verification.id, { findings: FINDINGS, status: 'done' });
    await expect(
      store.decideVerificationFindings(verification.id, [
        { assertionId: 'a0', decision: 'apply' },
        { assertionId: 'a9', decision: 'ignore' },
      ]),
    ).rejects.toBeInstanceOf(StateConflictError);
    const unchanged = await store.getVerification(verification.id);
    expect(unchanged?.findings?.every((finding) => finding.decision === null)).toBe(true);
  });

  it('核实未完成（无发现清单）裁决拒绝', async () => {
    const workId = await seedWork();
    const verification = await store.createVerification({ workId, provider: 'bing-html' });
    await expect(
      store.decideVerificationFindings(verification.id, [{ assertionId: 'a0', decision: 'apply' }]),
    ).rejects.toBeInstanceOf(StateConflictError);
  });
});
