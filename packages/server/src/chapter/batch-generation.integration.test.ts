/**
 * 批量串行生成与批量采纳的真库测试（PRD FR-06.8 + 批量定稿）。
 *
 * 重心不在「能不能连着写完」，而在三条容易被含糊掉的边界：
 * ①暂停必须在**当前章写完后**生效（不能中途掐掉正在流式输出的正文）；
 * ②未开始的章必须回到原状态，不能挂着 generating 骗界面；
 * ③批量采纳要么全成，要么整批不动——绝不能「点 5 章实际定了 3 章」。
 *
 * 每个用例自己建作品：`ux_active_task` 决定同作品同时只能有一条活跃批量，
 * 共用在跑批会把自己上一轮的 paused 残留变成下一轮的 409，测不到东西。
 * 0 次真实网络：主笔走 FakeGateway，并用一次性闸门卡住第一章。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFakeGateway, type ChatGateway, type FailoverCandidate } from '@novel/ai-engine';
import {
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { BATCH_CHAPTER_MAX } from '@novel/shared-types';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('batch-it', 'error');
const WRITER_TEXT =
  '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。她记得这封信的字迹，却记不起写信的人。'.repeat(12);

/** 章号 → 章节 id */
type IdMap = Record<number, string>;

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let dataDir = '';
let writerId = '';

/**
 * 一次性闸门：只卡住「本用例装备之后」的第一次 streamChat，用来把暂停精确落在第一章正在输出的时刻。
 *
 * 不能靠「睡 30 毫秒再断言」：`startBatchGeneration` 返回时模型还没被碰——每章开始前要先过预算门禁、
 * 解析路由、组装上下文（含嵌入与召回）。固定 sleep 在慢机器上会读到 0 次调用，而且断言一抛，
 * 卡住的闸门就没人放开：后台批量永远挂在 `drain()` 上，把后面每条用例的调用次数一起带歪。
 */
interface WriterGate {
  readonly hold: Promise<void>;
  readonly release: () => void;
  /** 已有 streamChat 挂上来：这一批真的进到了模型调用。 */
  attached: boolean;
}

let writerCalls = 0;
let gate: WriterGate | null = null;
/** 批量质量闸用：巡检/修订的注入网关计数。 */
let auditCalls = 0;
let reviseCalls = 0;
let auditorId = '';

function auditJson(): string {
  return JSON.stringify({
    issues: [
      {
        dimension: 'timeline',
        severity: 'warn',
        chapterNo: 2,
        quote: '第二天清晨',
        evidence: { left: '第 1 章：雨夜', right: '第 2 章：第二天清晨却仍是雨季' },
      },
    ],
    summary: '时间线存在一处冲突',
  });
}

function auditorGateway(): ChatGateway {
  const fake = createFakeGateway(Array.from({ length: 200 }, () => ({ text: auditJson() })), {
    model: 'auditor-pro',
    provider: 'fake',
  });
  return {
    ...fake,
    streamChat: async (request, onChunk) => {
      auditCalls += 1;
      return fake.streamChat(request, onChunk);
    },
  };
}

function reviserGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'reviser',
    async streamChat() {
      reviseCalls += 1;
      return {
        text: WRITER_TEXT,
        usage: { tokensIn: 500, tokensOut: 600 },
        finishReason: 'stop',
        model: 'reviser',
        ttftMs: null,
        durationMs: 2,
      };
    },
  };
}

function armGate(): WriterGate {
  let release: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  gate = { hold, release: () => release(), attached: false };
  return gate;
}

function writerCandidates(): readonly FailoverCandidate[] {
  const fake = createFakeGateway(Array.from({ length: 24 }, () => ({ text: WRITER_TEXT })), {
    model: 'fake-writer',
    provider: 'fake',
  });
  const gated: ChatGateway = {
    provider: fake.provider,
    model: fake.model,
    async streamChat(request, onChunk) {
      writerCalls += 1;
      const armed = gate;
      if (armed !== null && !armed.attached) {
        armed.attached = true;
        await armed.hold;
      }
      return fake.streamChat(request, onChunk);
    },
  };
  return [{ gateway: gated, modelId: writerId, modelName: 'fake-writer', mode: 'byok' }];
}

/** L0→L1→L2 逐级确认，再按章纲物化出待写章节；章号→章节 id 写进 into。 */
async function seedConfirmedChapters(id: string, count: number, into: IdMap): Promise<void> {
  const l0 = await authoring.createOutline({ workId: id, level: 'L0', payload: { theme: '记忆' } });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId: id,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ no: 1, chapterFrom: 1, chapterTo: count }] },
  });
  await authoring.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId: id,
    level: 'L2',
    parentId: l1.id,
    chapters: Array.from({ length: count }, (_, index) => ({
      chapterNo: index + 1,
      title: `第 ${String(index + 1)} 章`,
      events: [`事件 ${String(index + 1)}`],
      hook: `钩子 ${String(index + 1)}`,
    })),
  });
  await authoring.confirmOutline(l2.id);
  const materialized = await authoring.materializeChaptersFromOutline(l2.id);
  for (const unit of materialized.created) into[unit.chapterNo] = unit.id;
}

async function freshWork(count: number): Promise<{ workId: string; ids: IdMap }> {
  const id = (
    await authoring.createWork({ title: `批量测试-${String(Date.now())}-${Math.random().toString(36).slice(2, 7)}` })
  ).work.id;
  const map: IdMap = {};
  await seedConfirmedChapters(id, count, map);
  return { workId: id, ids: map };
}

async function stepRows(
  taskId: string,
): Promise<readonly { unit_key: string; status: string; result_version_id: string | null }[]> {
  const result = await db.pool.query<{ unit_key: string; status: string; result_version_id: string | null }>(
    'SELECT unit_key, status, result_version_id FROM task_steps WHERE task_id = $1 ORDER BY unit_key',
    [taskId],
  );
  return result.rows;
}

/** getTask 的返回是宽类型；测试要断哪几个字段就显式收窄，别靠 unknown 索引混过去。 */
interface TaskView {
  readonly status: string;
  readonly type: string;
  readonly doneUnits: number;
  readonly totalUnits: number;
}

function taskView(task: unknown): TaskView {
  return task as TaskView;
}

async function stateOf(map: IdMap, no: number) {
  const detail = await chapters.getChapterDetail(map[no] as string);
  return {
    status: detail?.chapter.status ?? '',
    wordCount: detail?.chapter.wordCount ?? 0,
    versionId: detail?.chapter.currentVersionId ?? null,
    rowVersion: detail?.chapter.rowVersion ?? -1,
  };
}

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 等到条件真的成立，代替「睡固定毫秒再断言」。超时就把等的是什么写清楚。 */
async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`);
    await settle(20);
  }
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-batch-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  await authoring.putAppSettings({ exfiltrationAck: true });

  // generations.model_id 是 uuid 列：注入的假模型也必须给真 id，否则先炸在写库校验上。
  writerId = (
    await repos.models.create({
      mode: 'byok',
      provider: 'fake',
      kind: 'chat',
      modelName: 'fake-writer',
      baseUrl: 'https://example.invalid/v1',
      keyLast4: '1111',
      capabilities: { stream: true },
      status: 'verified',
      priority: 10,
    })
  ).id;
  auditorId = (
    await repos.models.create({
      mode: 'byok',
      provider: 'fake',
      kind: 'chat',
      modelName: 'auditor-pro',
      baseUrl: 'https://example.invalid/v1',
      keyLast4: '5555',
      capabilities: { json_schema: true },
      status: 'verified',
      priority: 6,
    })
  ).id;

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    candidateFactory: writerCandidates,
    auditorGatewayFactory: auditorGateway,
    reviserGatewayFactory: reviserGateway,
  });
});

afterEach(async () => {
  // 断言中途抛错时也会留下「卡住的闸门 + 还在跑的批量」。不放开、不排空，
  // 下一条用例读到的 writerCalls 就是上一条的尾巴，红的绿的全不可信。
  gate?.release();
  gate = null;
  await runtime.drain();
  writerCalls = 0;
});

afterAll(async () => {
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('批量串行生成', () => {
  it('四章串行跑完：一条任务四个检查点，每章留草稿而不自动定稿', async () => {
    const { workId, ids } = await freshWork(4);

    const started = await runtime.startBatchGeneration(workId, { chapterNos: [1, 2, 3, 4] });
    await runtime.drain();

    expect(started.deduped).toBe(false);
    expect(started.queued.map((row) => row.chapterNo)).toEqual([1, 2, 3, 4]);

    const task = taskView((await runtime.getTask(started.taskId)).task);
    expect(task.type).toBe('chapter_write_batch');
    expect(task.totalUnits).toBe(4);
    expect(task.doneUnits).toBe(4);
    expect(task.status).toBe('completed');

    const steps = await stepRows(started.taskId);
    expect(steps.map((row) => row.unit_key)).toEqual(['ch-1', 'ch-2', 'ch-3', 'ch-4']);
    expect(steps.every((row) => row.status === 'done')).toBe(true);
    expect(steps.every((row) => row.result_version_id !== null)).toBe(true);

    for (const no of [1, 2, 3, 4]) {
      const state = await stateOf(ids, no);
      expect(state.status).toBe('draft');
      expect(state.versionId).not.toBeNull();
      expect(state.wordCount).toBeGreaterThan(0);
    }
    expect(writerCalls).toBe(4);
  }, 120_000);

  it('任务还在跑时同幂等键回同一批，不再多写一章', async () => {
    const { workId } = await freshWork(3);
    const held = armGate();

    const first = await runtime.startBatchGeneration(workId, {
      chapterNos: [1, 2],
      idempotencyKey: 'dup-batch',
    });
    await waitUntil(() => held.attached, '第一批发起模型调用');
    expect(writerCalls).toBe(1);

    const again = await runtime.startBatchGeneration(workId, {
      chapterNos: [1, 2],
      idempotencyKey: 'dup-batch',
    });
    expect(again.deduped).toBe(true);
    expect(again.taskId).toBe(first.taskId);
    expect(again.queued.map((row) => row.chapterNo)).toEqual([1, 2]);

    held.release();
    await runtime.drain();
    // 重复提交没多起一批：进模型的仍然只有原批那两章。
    expect(writerCalls).toBe(2);
  }, 120_000);

  it('上一章写完才生效：暂停不掐掉正在输出的正文，没开始的章不挂着生成中', async () => {
    const { workId, ids } = await freshWork(3);
    const held = armGate();

    const started = await runtime.startBatchGeneration(workId, { chapterNos: [1, 2, 3] });
    await waitUntil(() => held.attached, '第一章正在输出');
    expect(writerCalls).toBe(1);
    // 暂停点在第一张检查点**已经挂住**之后：这时任务仍是 running，只置了 pause_requested。
    await runtime.controlTask(started.taskId, 'pause');
    held.release();
    await runtime.drain();

    const task = taskView((await runtime.getTask(started.taskId)).task);
    expect(task.doneUnits).toBe(1);
    expect(task.status).toBe('paused');

    const first = await stateOf(ids, 1);
    expect(first.status).toBe('draft');
    expect(first.versionId).not.toBeNull();

    const steps = await stepRows(started.taskId);
    expect(steps.find((row) => row.unit_key === 'ch-2')?.status).toBe('pending');
    expect(writerCalls).toBe(1);

    // 没开始的章绝不能停在 generating，否则章节树一直显示「生成中」。
    const second = await stateOf(ids, 2);
    expect(['planned', 'draft']).toContain(second.status);
    expect(second.status).not.toBe('generating');
    expect(second.versionId).toBeNull();
  }, 120_000);

  it('断档没正文、超上限、缺章纲都在发起模型调用之前拒绝', async () => {
    // 三章作品：跳过第 2 章写第 3 章（第 2 章存在但还没有正文）
    const { workId } = await freshWork(3);
    const { workId: sparseId, ids: sparseIds } = await freshWork(3);
    // 第 4 章有章节行但没章纲：批量要点名拒绝，而不是悄悄少写一章。
    sparseIds[4] = (await chapters.createChapter({ workId: sparseId, chapterNo: 4 })).id;

    // 第 2 章还没有正文（freshWork 只建章不写稿）：跳过它写第 3 章会拿着错章的结尾。
    await expect(runtime.startBatchGeneration(workId, { chapterNos: [1, 3] })).rejects.toThrow(/还没有正文/);
    // 章行不存在时报「还不存在，先按章纲补齐」，不能报成「没有正文」（2026-11-08 修）
    const { workId: gapId } = await freshWork(2);
    await expect(runtime.startBatchGeneration(gapId, { chapterNos: [1, 3] })).rejects.toThrow(/还不存在/);
    await expect(
      runtime.startBatchGeneration(workId, {
        chapterNos: Array.from({ length: BATCH_CHAPTER_MAX + 1 }, (_, i) => i + 1),
      }),
    ).rejects.toThrow(/最多/);
    await expect(runtime.startBatchGeneration(sparseId, { chapterNos: [3, 4] })).rejects.toThrow(/第 4 章缺章纲/);
    expect(writerCalls).toBe(0);
  }, 120_000);

  it('断档处的章已有正文：全书批量可以跳过已写完的章', async () => {
    const { workId, ids } = await freshWork(3);
    // 第 2 章先写一稿（模拟已写过），批量选 1、3 章跳过它。
    await chapters.saveVersion({ chapterId: ids[2] as string, body: '第二章正文，用于断档放行。' });

    const started = await runtime.startBatchGeneration(workId, { chapterNos: [1, 3], autoAudit: false });
    expect(started.queued.map((row) => row.chapterNo)).toEqual([1, 3]);
    await runtime.drain();
    expect(writerCalls).toBe(2);
    expect((await stateOf(ids, 2)).versionId).not.toBeNull();
  }, 120_000);

  it('批量质量闸：每 2 章强制巡检一次，发现问题对批次内的章自动出待合并修订稿', async () => {
    const { workId, ids } = await freshWork(5);
    // 巡检官可调用（注入网关 + postAudit）；auditEvery=2：第 2、4 章后各巡一次，收尾再巡一次。
    await authoring.putPipeline(workId, {
      roles: { memory: null, writer: writerId, auditor: auditorId },
      mode: 'checkpoint',
      checkpointEvery: 5,
      auditEvery: 2,
      postAudit: true,
    });

    const auditsBefore = auditCalls;
    const started = await runtime.startBatchGeneration(workId, {
      chapterNos: [1, 2, 3, 4, 5],
      autoAudit: true,
      auditEvery: 2,
    });
    await runtime.drain();

    const task = taskView((await runtime.getTask(started.taskId)).task);
    expect(task.status).toBe('completed');
    expect(writerCalls).toBe(5);
    // 批量接管巡检节奏：章内按频率的巡检被 skipAudit 跳过，只剩批量的 2+1 次强制巡检。
    expect(auditCalls - auditsBefore).toBe(3);

    // 巡检产出的时间线冲突（第 2 章）落 consistency_issues，第 2 章自动出了待合并修订稿。
    const issues = await chapters.listConsistencyIssues({ workId, detector: 'fullbook_llm' });
    expect(issues.length).toBeGreaterThanOrEqual(1);
    const revisions = await chapters.listStyleRevisions(ids[2] as string, 20);
    expect(revisions.length).toBeGreaterThanOrEqual(1);
    expect(revisions[0]?.resultVersionId).not.toBeNull();
    expect(reviseCalls).toBeGreaterThanOrEqual(1);
    // 修订是「待合并」，绝不自动覆盖正文：第 2 章的当前版本仍是主笔的草稿版本。
    const second = await stateOf(ids, 2);
    expect(second.status).toBe('draft');
    const pending = await runtime.listPendingRevisions(ids[2] as string);
    expect((pending as { items: unknown[] }).items.length).toBeGreaterThanOrEqual(1);
  }, 120_000);

  it('已有未跑完的批量时拒绝再开一批，并给出已有任务号', async () => {
    const { workId } = await freshWork(4);
    const held = armGate();

    const first = await runtime.startBatchGeneration(workId, { chapterNos: [1, 2] });
    await waitUntil(() => held.attached, '第一批在跑');

    await expect(runtime.startBatchGeneration(workId, { chapterNos: [3, 4] })).rejects.toThrow(
      new RegExp(first.taskId.slice(0, 8)),
    );
    await expect(
      runtime.startBatchGeneration(workId, { chapterNos: [3, 4], idempotencyKey: 'another-key' }),
    ).rejects.toThrow(/还在跑/);

    held.release();
    await runtime.controlTask(first.taskId, 'cancel');
  }, 120_000);

  it('暂停后重开剩下的章能续写完，已写完的那章不被重写', async () => {
    const { workId, ids } = await freshWork(3);
    const held = armGate();

    const first = await runtime.startBatchGeneration(workId, { chapterNos: [1, 2, 3] });
    await waitUntil(() => held.attached, '第一章正在输出');
    await runtime.controlTask(first.taskId, 'pause');
    held.release();
    await runtime.drain();

    const paused = taskView((await runtime.getTask(first.taskId)).task);
    expect(paused.status).toBe('paused');
    expect(paused.doneUnits).toBe(1);
    const firstVersion = (await stateOf(ids, 1)).versionId;
    expect(firstVersion).not.toBeNull();

    // 旧批停在半途没人接手，重新选「没写完的 2、3 章」即续跑：第 1 章不该再烧一次。
    gate = null;
    writerCalls = 0;
    const second = await runtime.startBatchGeneration(workId, { chapterNos: [2, 3] });
    await runtime.drain();

    expect(second.taskId).not.toBe(first.taskId);
    expect(writerCalls).toBe(2);
    expect((await stateOf(ids, 1)).versionId).toBe(firstVersion);
    for (const no of [1, 2, 3]) expect((await stateOf(ids, no)).status).toBe('draft');

    const superseded = taskView((await runtime.getTask(first.taskId)).task);
    expect(superseded.status).toBe('cancelled');
    expect(taskView((await runtime.getTask(second.taskId)).task).doneUnits).toBe(2);
  }, 120_000);
});

describe('批量采纳草稿定稿', () => {
  it('把所选三章定稿，没选的仍留草稿', async () => {
    const { workId, ids } = await freshWork(4);

    const started = await runtime.startBatchGeneration(workId, { chapterNos: [1, 2, 3, 4] });
    await runtime.drain();
    expect(started.queued).toHaveLength(4);

    const result = await runtime.adoptChapters(workId, [ids[1] as string, ids[2] as string, ids[3] as string]);

    expect(result.adoptedCount).toBe(3);
    expect(result.skippedCount).toBe(0);
    expect((await stateOf(ids, 1)).status).toBe('adopted');
    expect((await stateOf(ids, 2)).status).toBe('adopted');
    expect((await stateOf(ids, 3)).status).toBe('adopted');
    expect((await stateOf(ids, 4)).status).toBe('draft');
  }, 120_000);

  it('掺进别的工作的章节就整批不动，绝不出现定了一半', async () => {
    const { workId: mine, ids: mineIds } = await freshWork(2);
    const { workId: other } = await freshWork(2);
    await runtime.startBatchGeneration(mine, { chapterNos: [1, 2] });
    await runtime.drain();
    const foreign = await chapters.createChapter({ workId: other, chapterNo: 98, title: '串台章' });

    await expect(runtime.adoptChapters(mine, [mineIds[1] as string, foreign.id])).rejects.toThrow(
      /不属于本作品/,
    );

    // 事务回滚：第一条也没被定稿。
    const first = await stateOf(mineIds, 1);
    expect(first.status).not.toBe('adopted');
  }, 120_000);

  it('重复提交同一批算跳过，不报错也不改版本', async () => {
    const { workId, ids } = await freshWork(2);
    await runtime.startBatchGeneration(workId, { chapterNos: [1, 2] });
    await runtime.drain();
    const before = await stateOf(ids, 1);

    const adopted = await runtime.adoptChapters(workId, [ids[1] as string]);
    expect(adopted.adoptedCount).toBe(1);
    const afterFirstAdopt = await stateOf(ids, 1);
    expect(afterFirstAdopt.status).toBe('adopted');

    const again = await runtime.adoptChapters(workId, [ids[1] as string]);
    expect(again.adoptedCount).toBe(0);
    expect(again.skippedCount).toBe(1);

    const after = await stateOf(ids, 1);
    expect(after.versionId).toBe(afterFirstAdopt.versionId);
    expect(after.rowVersion).toBe(afterFirstAdopt.rowVersion);
    expect(before.status).toBe('draft');
  }, 120_000);

  it('空列表与超上限都在写库前拦下', async () => {
    const { workId } = await freshWork(1);
    await expect(runtime.adoptChapters(workId, [])).rejects.toThrow(/非空数组/);
    // 201 个互不相同的合法 uuid：先去重再判上限，重复提交同一章不该撑爆闸门。
    const padded = Array.from(
      { length: 201 },
      (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    await expect(runtime.adoptChapters(workId, padded)).rejects.toThrow(/最多/);
  }, 120_000);
});

/**
 * 续跑暂停的批量任务（2026-11-08 修）。
 *
 * 用户现场：暂停 → 退出程序 → 重启 → 点「继续」→ 一小段时间后自动暂停。
 * 根因：resume 只把任务状态改回 running，**没有任何执行体被唤起**（批量执行体只活在
 * 发起它的进程里），心跳停在 resume 那一刻，60 秒后被对账按 `E_QUEUE_LOST` 暂停。
 * 修法：续跑 = 重新发起剩余章（原任务章号 − 已有正文的章），旧任务收口。
 */
describe('续跑暂停的批量任务', () => {
  it('续跑只重发没写完的章：旧任务收口、已写完的章不重写、新任务真的跑起来', async () => {
    const { workId, ids } = await freshWork(3);
    // 造一个 paused 的旧批：payload 3 章，第 1 章已写完（有正文）
    const paused = await db.pool.query<{ id: string }>(
      `INSERT INTO tasks (work_id, type, status, total_units, payload_json)
       VALUES ($1, 'chapter_write_batch', 'paused', 3, $2::jsonb) RETURNING id`,
      [workId, JSON.stringify({ chapterNos: [1, 2, 3], autoAudit: false })],
    );
    const oldTaskId = paused.rows[0]?.id ?? '';
    expect(oldTaskId).not.toBe('');
    // 第 1 章已写完（有正文 + 版本）：steps 里标 done 必须带 result_version_id（表约束）
    await db.pool.query(`UPDATE chapters SET status = 'draft', word_count = 2000 WHERE id = $1`, [ids[1]]);
    const firstVersion = await db.pool.query<{ id: string }>(
      `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
       VALUES ($1, 1, '第 1 章正文（作者已验收）。', 2000, 'ai') RETURNING id`,
      [ids[1]],
    );
    await db.pool.query(`UPDATE chapters SET current_version_id = $2 WHERE id = $1`, [
      ids[1],
      firstVersion.rows[0]?.id,
    ]);
    await db.pool.query(
      `INSERT INTO task_steps (task_id, unit_key, status, result_version_id)
       VALUES ($1, 'ch-1', 'done', $2), ($1, 'ch-2', 'pending', NULL), ($1, 'ch-3', 'pending', NULL)`,
      [oldTaskId, firstVersion.rows[0]?.id],
    );
    const writerBefore = writerCalls;

    const result = (await runtime.controlTask(oldTaskId, 'resume')) as unknown as {
      taskId: string;
      previousTaskId: string;
      resumedChapterNos: readonly number[];
    };

    // 只续跑第 2、3 章；旧任务被新批接替
    expect(result.previousTaskId).toBe(oldTaskId);
    expect(result.resumedChapterNos).toEqual([2, 3]);
    expect(result.taskId).not.toBe(oldTaskId);
    await runtime.drain();

    // 旧任务收口
    const oldRow = await db.pool.query<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [oldTaskId]);
    expect(oldRow.rows[0]?.status).toBe('cancelled');

    // 新任务的步骤只有 2、3 两章，且都写完了
    const newSteps = await stepRows(result.taskId);
    expect(newSteps.map((row) => row.unit_key)).toEqual(['ch-2', 'ch-3']);
    expect(newSteps.every((row) => row.status === 'done')).toBe(true);
    expect(writerCalls - writerBefore).toBe(2);

    // 第 1 章没有被重写（版本数仍是 1，正文没变）
    const versions = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM chapter_versions WHERE chapter_id = $1',
      [ids[1]],
    );
    expect(versions.rows[0]?.n).toBe(1);
    const firstState = await stateOf(ids, 1);
    expect(firstState.wordCount).toBe(2000);
  }, 120_000);

  it('没有剩余章可续跑时明确拒绝（不空烧任务）', async () => {
    const { workId, ids } = await freshWork(1);
    const paused = await db.pool.query<{ id: string }>(
      `INSERT INTO tasks (work_id, type, status, total_units, payload_json)
       VALUES ($1, 'chapter_write_batch', 'paused', 1, $2::jsonb) RETURNING id`,
      [workId, JSON.stringify({ chapterNos: [1] })],
    );
    const taskId = paused.rows[0]?.id ?? '';
    await db.pool.query(`UPDATE chapters SET status = 'draft', word_count = 1000 WHERE id = $1`, [ids[1]]);
    const version = await db.pool.query<{ id: string }>(
      `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
       VALUES ($1, 1, '正文。', 1000, 'ai') RETURNING id`,
      [ids[1]],
    );
    await db.pool.query(`UPDATE chapters SET current_version_id = $2 WHERE id = $1`, [ids[1], version.rows[0]?.id]);

    await expect(runtime.controlTask(taskId, 'resume')).rejects.toMatchObject({
      code: 'E_STATE_CONFLICT',
    });
  }, 60_000);
});
