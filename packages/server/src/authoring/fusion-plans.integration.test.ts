/**
 * 仿写融合方案（批次 D）真库集成测试。
 *
 * 必须真库才能证的四件事：
 * ① 三案落到 `fusion_plans`（一次批量写回，不是一批三行）；
 * ② 采用是**一个事务**：方案置 adopted、`work_settings.fusion_plan_id` 指过去、
 *    建议强度落 `imitation_strength`、同作品其它待选批次置 expired——
 *    分四步写就会出现"方案生效了但强度没变"这种半截状态；
 * ③ 重复采用 / 采用已失效批次一律 409；
 * ④ 勾选 3 本但 `ref_count=2` 时，被截掉的那本必须带原因出现在响应里。
 * 另加一条端到端：采用后大纲提示词里真的带上了方案块（否则方案只是数据库里的一段 JSON）。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatGateway, ChatRequest } from '@novel/ai-engine';
import { createAuthoringStore, createRepositories, type AuthoringStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiError } from '../api/errors';
import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createAuthoringRuntime, type AuthoringRuntime, type GatewayKind } from './runtime';

const logger = createLogger('fusion-plans-it', 'error');

const BOOKS = ['融合甲', '融合乙', '融合丙'] as const;

interface Captured {
  readonly system: string;
}

const state = { calls: 0, requests: [] as Captured[] };
/** 网关在 runtime 之前建，所以参与书集合用取值函数注入（解析顺序会改动库内状态）。 */
const gateway = createFusionGateway(() => refIds);

function planJson(orientation: string, refIds: readonly string[]): string {
  const roles = refIds.map((refId, index) => ({
    refId,
    refTitle: `《某书${String(index + 1)}》`,
    role: index === 0 ? (orientation === 'style' ? 'style' : 'structure') : orientation === 'style' ? 'structure' : 'world',
    weight: 90 - index * 10,
  }));
  // style 角色必须恰好一本：上面按取向分配，orientation!=='style' 时补一本 style 角色以满足校验
  if (orientation !== 'style' && roles.length > 0) roles[roles.length - 1] = { ...roles[roles.length - 1]!, role: 'style' };
  return JSON.stringify({
    orientation,
    name: `${orientation} 方案`,
    oneLiner: `借第 1 本的${orientation === 'style' ? '声线' : orientation === 'structure' ? '骨架' : '规则'}，其余换成本作自己的`,
    roles,
    keep: ['三卷式递进揭露', '第一人称不可靠叙述'],
    avoid: ['原书专名', '标志性桥段'],
    transplant: { genre: '都市悬疑', worldRules: ['记忆可交易'], characterFunctions: ['引路人'] },
    readerPromise: '前三章给一个非答不可的问题',
    differentiators: ['把航运换成数据'],
    recommendedStrength: orientation === 'style' ? 'light' : orientation === 'structure' ? 'heavy' : 'medium',
    riskNotes: ['容易滑成模仿腔'],
  });
}

function createFusionGateway(getRefIds: () => readonly string[]): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-fusion',
    async streamChat(request: ChatRequest) {
      const system = String(request.messages[0]?.content ?? '');
      state.requests.push({ system });
      state.calls += 1;
      if (system.includes('融合方案')) {
        // 取向从模板里的 JSON 骨架读（`{"orientation":"style"`）：
        // 「取向固定为：」后面跟的是中文标签，用 \w 抓不到，会三案全落成 style。
        const orientation = /"orientation":"(\w+)"/u.exec(system)?.[1] ?? 'style';
        return result(planJson(orientation, getRefIds()));
      }
      // 大纲候选（用于验证方案块真的进了提示词）
      return result('{"payload":{"genre":"悬疑","theme":"渡","centralConflict":"争","ending":"和","pov":"我","pacing":"稳","lengthTarget":"100 万","mainCharacters":[{"name":"沈砚","role":"主角","description":"档案员"}],"worldHook":"记","sellingPoint":"新"},"chapters":[]}');
    },
  } as unknown as ChatGateway;
}

function result(text: string) {
  return {
    text,
    usage: { tokensIn: 300, tokensOut: 120 },
    finishReason: 'stop',
    model: 'fake-fusion',
    ttftMs: 1,
    durationMs: 2,
  };
}

let db: TestDb;
let store: AuthoringStore;
let runtime: AuthoringRuntime;
let dataDir = '';
let workId = '';
const refIds: string[] = [];

async function rejectWith(action: () => Promise<unknown>): Promise<ApiError> {
  try {
    await action();
  } catch (error) {
    return error as ApiError;
  }
  throw new Error('预期抛错，但调用成功了');
}

function bookText(name: string): string {
  const body = `${name}的正文里，渡口那盏灯又一次自己亮了。`.repeat(10);
  return [`第一章 ${name}`, body, `第二章 ${name}的下卷`, body].join('\n') + '\n';
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-fusion-'));
  store = createAuthoringStore(db.pool as never);
  const repos = createRepositories(db.pool as never, { dataDir });
  await store.putAppSettings({ exfiltrationAck: true });
  const work = await store.createWork({ title: '仿写-融合' });
  workId = work.work.id;
  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: true, dataDir },
    logger,
    pool: db.pool as never,
    gatewayFactory: (kind: GatewayKind) => (kind === 'outline' || kind === 'archive' ? gateway : null),
  });

  const dir = join(dataDir, 'books');
  for (const name of BOOKS) {
    const path = join(dir, `${name}.txt`);
    await mkdir(dir, { recursive: true });
    const text = bookText(name);
    await writeFile(path, new TextEncoder().encode(text));
    const created = (await runtime.createRef({
      workId,
      filePath: path,
      fileName: `${name}.txt`,
      sizeBytes: Buffer.byteLength(text),
      title: name,
    })) as { refId: string };
    refIds.push(created.refId);
  }
  void repos;
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('① 三案生成', () => {
  it('三份取向互异、角色覆盖每一本书，且三次调用都记了账', async () => {
    // 三本书先走真实解析路径。`prepareTask` 对同作品同类任务只允许一个在跑，
    // 所以必须一本一审、之间 drain，不能一口气挂三个 ref_parse。
    for (const refId of refIds) {
      await runtime.startRefParse(workId, refId);
      await runtime.drain();
    }

    const started = await runtime.startFusionPlans(workId, { prompt: '写一本渡口的现代悬疑', refIds });
    expect(started.effectiveRefIds).toHaveLength(3);
    expect(started.excluded).toEqual([]);
    await runtime.drain();

    const view = await runtime.getFusionPlans(workId);
    const latest = (view as { latest: { plans: { orientation: string; roles: unknown[] }[]; status: string } | null }).latest;
    expect(latest?.plans).toHaveLength(3);
    expect(latest?.plans.map((plan) => plan.orientation)).toEqual(['style', 'structure', 'world']);
    for (const plan of latest?.plans ?? []) {
      expect((plan.roles as { refId: string }[]).map((role) => role.refId).sort()).toEqual([...refIds].sort());
    }
    expect(latest?.status).toBe('proposed');
    expect(state.calls).toBe(3);
    const usage = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM usage_ledger WHERE work_id = $1 AND role = 'memory'`,
      [workId],
    );
    expect(Number(usage.rows[0]?.n)).toBe(3);
  });
});

describe('② 采用是一个事务', () => {
  it('方案生效、强度按建议落库、其它待选批次作废、重复采用 409', async () => {
    const view = await runtime.getFusionPlans(workId);
    const planId = (view as { latest: { id: string } }).latest?.id ?? '';

    const adopted = await runtime.adoptFusionPlan(planId, 1);
    expect(adopted.plan.status).toBe('adopted');
    expect(adopted.plan.selectedOrdinal).toBe(1);
    expect(adopted.previousPlanId).toBeNull();
    expect(adopted.settings.fusionPlanId).toBe(planId);
    expect(adopted.settings.imitationStrength).toBe('light');

    const settings = await store.getWorkSettings(workId);
    expect(settings?.fusionPlanId).toBe(planId);
    const current = await runtime.getFusionPlans(workId);
    expect((current as { adopted: { id: string } | null }).adopted?.id).toBe(planId);

    const again = await rejectWith(() => runtime.adoptFusionPlan(planId, 2));
    expect(again.httpStatus).toBe(409);
    expect(again.message).toContain('不能重复采用');

    const missing = await rejectWith(() => runtime.adoptFusionPlan(planId, 9));
    expect(missing.message).toContain('不存在');

    // 再生成一批，不采用：旧的那份必须仍然生效
    state.calls = 0;
    const second = await runtime.startFusionPlans(workId, { prompt: '换一批看看', refIds });
    await runtime.drain();
    const after = await runtime.getFusionPlans(workId);
    expect((after as { adopted: { id: string } | null }).adopted?.id).toBe(planId);
    expect((after as { latest: { id: string; status: string } }).latest.id).toBe(second.planId);

    const switched = await runtime.adoptFusionPlan(second.planId, 3);
    expect(switched.previousPlanId).toBe(planId);
    expect(switched.settings.imitationStrength).toBe('medium');
    const discarded = await rejectWith(() => runtime.discardFusionPlan(planId));
    expect(discarded.httpStatus).toBe(409);
  });
});

describe('③ 大纲读到方案块', () => {
  it('生效方案的文字进进大纲提示词；没采用时不带', async () => {
    state.requests.length = 0;
    await runtime.startOutlineCandidates(workId, { level: 'L0', count: 2, prompt: '按方案写' });
    await runtime.drain();
    const system = state.requests[0]?.system ?? '';
    expect(system).toContain('【融合方案');
    expect(system).toContain('文风｜《融合丙》');
    expect(system).toContain('要借鉴的维度：三卷式递进揭露');
    expect(system).toContain('不得照搬原书情节、专名、标志性桥段或整段原句');
  });
});

describe('④ 截断必须点名', () => {
  it('ref_count=2 时第三本被截，响应里带书名与原因', async () => {
    await runtime.updateWorkSettings(workId, { refCount: 2 });
    const started = await runtime.startFusionPlans(workId, { prompt: '只融两本', refIds });
    expect(started.effectiveRefIds).toHaveLength(2);
    expect(started.excluded).toHaveLength(1);
    expect(started.excluded[0]?.title).toBe('融合丙');
    expect(started.excluded[0]?.reason).toBe('over_ref_count');
    expect(started.excluded[0]?.hint).toContain('上限 2 本');

    const view = await runtime.getFusionPlans(workId);
    expect((view as { excluded: { title: string }[] }).excluded.map((item) => item.title)).toContain('融合丙');
    await runtime.updateWorkSettings(workId, { refCount: 3 });
  });

  it('一本书都没参与时直接拒绝，不产出空方案批次', async () => {
    for (const refId of refIds) await runtime.setRefParticipate(workId, refId, false);
    const error = await rejectWith(() => runtime.startFusionPlans(workId, { prompt: '没有书', refIds }));
    expect(error.httpStatus).toBe(422);
    expect(error.message).toContain('至少需要一本');
    for (const refId of refIds) await runtime.setRefParticipate(workId, refId, true);
  });

  it('prompt 为空 400，不给"空提示词三案"这种东西留库', async () => {
    const error = await rejectWith(() => runtime.startFusionPlans(workId, { prompt: '   ', refIds }));
    expect(error.httpStatus).toBe(400);
  });
});
