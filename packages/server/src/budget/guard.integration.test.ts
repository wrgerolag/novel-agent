/**
 * 预算闸门真库集成测试（S2-API-02，PG 5433）。
 *
 * 验收对应：
 * - 80%/100% 各告警一次（`markAlert` 原子置位，重复调用返回空）；
 * - `action=pause` 且预计将超 → 409 `E_BUDGET_EXCEEDED`（不取消已有进度）；
 * - 预算变更后告警标记重置；
 * - 用量按角色/模型聚合与账本一致（容差 0）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRepositories, type PgPool, type RepositorySet } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBudgetGuard, type BudgetGuard } from './guard';
import { createLogger } from '../logger';

let db: TestDb;
let repos: RepositorySet;
let guard: BudgetGuard;
let workId = '';
let dataDir = '';

const logger = createLogger('budget-test', 'error');

async function spend(costMicro: bigint, role: 'memory' | 'writer' | 'auditor' = 'writer'): Promise<void> {
  await repos.usage.record({
    workId,
    tokensIn: Number(costMicro / 10n),
    tokensOut: Number(costMicro / 20n),
    role,
    mode: 'platform',
    costMicro,
  });
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-budget-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  const work = await repos.works.create({ title: '预算测试作品' });
  workId = work.id;
  guard = createBudgetGuard({ repos, pool: db.pool as unknown as PgPool, logger });
});

afterAll(async () => {
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-API-02 预算闸门', () => {
  it('未设预算 → 不阻断、pct=0', async () => {
    await spend(500n);
    const state = await guard.snapshot(workId);
    expect(state.hasBudget).toBe(false);
    expect(state.blockNew).toBe(false);
    expect(state.pct).toBe(0);
  });

  it('80% 只告警一次（重复调用不重复告警）', async () => {
    await repos.budgets.upsert({ workId, limitMicro: 1000n, action: 'pause' });
    await spend(300n); // 累计 800
    const first = await guard.recordAlerts(workId);
    expect(first.map((alert) => alert.threshold)).toEqual([80]);
    const second = await guard.recordAlerts(workId);
    expect(second).toEqual([]);
    const events = await db.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM events WHERE name = 'budget_alert' AND work_id = $1",
      [workId],
    );
    expect(events.rows[0]?.n).toBe(1);
  });

  it('action=pause 且预计将超 → 409 E_BUDGET_EXCEEDED（保留进度）', async () => {
    await expect(guard.assertCanStart(workId, { estimatedMicro: 300n })).rejects.toMatchObject({
      code: 'E_BUDGET_EXCEEDED',
      httpStatus: 409,
    });
    // 进度（已记账的章）没被取消：用量仍在
    expect(await repos.usage.sumCostMicro(workId)).toBe(800n);
  });

  it('100% 告警与 pause 阻断；不重复告警', async () => {
    await spend(200n); // 累计 1000
    const alerts = await guard.recordAlerts(workId);
    expect(alerts.map((alert) => alert.threshold)).toEqual([100]);
    expect(await guard.recordAlerts(workId)).toEqual([]);
    await expect(guard.assertCanStart(workId)).rejects.toMatchObject({ code: 'E_BUDGET_EXCEEDED' });
  });

  it('预算变更后标记重置（新额度可再次告警）', async () => {
    await repos.budgets.upsert({ workId, limitMicro: 2000n, action: 'warn' });
    const state = await guard.snapshot(workId);
    expect(state.alert80Sent).toBe(false);
    expect(state.alert100Sent).toBe(false);
    expect(state.pct).toBe(50);
    expect(state.blockNew).toBe(false);
  });

  it('按角色/模型聚合与账本一致（容差 0）', async () => {
    const aggregate = await repos.usage.aggregate(workId);
    expect(aggregate.costMicro).toBe(1000n);
    expect(aggregate.calls).toBe(3);
    const byRole = await repos.usage.aggregateByRole(workId);
    expect(byRole.find((item) => item.role === 'writer')?.costMicro).toBe(1000n);
    const byModel = await repos.usage.aggregateByModel(workId);
    expect(byModel.reduce((sum, item) => sum + item.costMicro, 0n)).toBe(1000n);
  });
});
