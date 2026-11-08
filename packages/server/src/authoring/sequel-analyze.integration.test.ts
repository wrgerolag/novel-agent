/**
 * 续写分析（批次 C）真库集成测试：三本账是否真落了地，以及大纲是否真读到它们。
 *
 * 必须真库才能证的事：
 * ① 逐章梗概落进 `chapter_summaries`（这张表此前全仓无写入方，生成期 `summary` 段一直空）；
 * ② 前情账本的硬事实落进 `bible_timeline`、线索落进 `bible_foreshadows`
 *    （`origin='sequel'` + `confirmed=false`），游标落进 `works`；
 * ③ 每次模型调用都记一条 `usage_ledger(role='memory')`——候选生成那条路径至今不计量，
 *    这条几十分钟级的新链路不能再沿袭；
 * ④ 第二轮不重烧已有梗概，线索按 label 去重；
 * ⑤ 大纲提示词里真的出现「章号从 N 开始」与**已确认**的线索：
 *    未确认的草稿不许进提示词，否则模型会把自己的猜测当既定事实往下编。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatGateway, ChatRequest } from '@novel/ai-engine';
import { createAuthoringStore, createChapterStore, type AuthoringStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { ApiError } from '../api/errors';
import { createAuthoringRuntime, type AuthoringRuntime, type GatewayKind } from './runtime';

const logger = createLogger('sequel-analyze-it', 'error');

interface Captured {
  readonly system: string;
  readonly user: string;
}

function createSequelGateway(state: { calls: number; summaries: number[]; requests: Captured[] }): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-sequel',
    async streamChat(request: ChatRequest) {
      const system = String(request.messages[0]?.content ?? '');
      const user = String(request.messages[1]?.content ?? '');
      state.requests.push({ system, user });
      state.calls += 1;
      // 三条模板靠各自的开头句区分（这是内置常量的稳定前缀，不是模型行为的猜测）
      if (system.includes('把这一章正文压成一段剧情梗概')) {
        const chapterNo = /第(\d+)章/u.exec(system)?.[1] ?? '0';
        state.summaries.push(Number(chapterNo));
        return result(`第${chapterNo}章：沈砚在渡口查到一封没有落款的信，并认出了信纸上的字。`);
      }
      if (system.includes('未回收线索')) {
        return result(
          JSON.stringify({
            threads: [
              { label: '信纸上的字是谁写的', setChapterNo: 1, note: '第1章埋下' },
              { label: '渡口那盏灯为何自亮', setChapterNo: 2, note: null },
            ],
          }),
        );
      }
      return result(
        JSON.stringify({
          summary: '沈砚在渡口接手一封无落款的信，认出血字后决定隐瞒。',
          facts: ['第1章：信上没有落款', '第2章：沈砚认出了信纸上的字'],
          characters: [{ name: '沈砚', role: '主角', state: '决定隐瞒，仍留在渡口', lastChapterNo: 3 }],
          openQuestions: ['写信人是谁'],
        }),
      );
    },
  } as unknown as ChatGateway;
}

function result(text: string) {
  return {
    text,
    usage: { tokensIn: 200, tokensOut: 60 },
    finishReason: 'stop',
    model: 'fake-sequel',
    ttftMs: 1,
    durationMs: 2,
  };
}

let db: TestDb;
let store: AuthoringStore;
let runtime: AuthoringRuntime;
let dataDir = '';
let workId = '';
const state = { calls: 0, summaries: [] as number[], requests: [] as Captured[] };
const gateway = createSequelGateway(state);

async function usageRows(role: string): Promise<number> {
  const rows = await db.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM usage_ledger WHERE work_id = $1 AND role = $2`,
    [workId, role],
  );
  return Number(rows.rows[0]?.n ?? '0');
}

async function rejectWith(action: () => Promise<unknown>): Promise<ApiError> {
  try {
    await action();
  } catch (error) {
    return error as ApiError;
  }
  throw new Error('预期抛错，但调用成功了');
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-sequel-analyze-'));
  store = createAuthoringStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });
  const chapters = createChapterStore(db.pool as never);
  const work = await store.createWork({ title: '续写-分析' });
  workId = work.work.id;
  for (const [chapterNo, title] of [[1, '第一章 渡口'], [2, '第二章 信'], [3, '第三章 隐瞒']] as const) {
    const created = await chapters.createChapter({ workId, chapterNo, title });
    await chapters.saveVersion({
      chapterId: created.id,
      body: `${title}的正文内容。`.repeat(40),
      origin: 'import',
    });
  }
  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    gatewayFactory: (kind: GatewayKind) => (kind === 'archive' || kind === 'outline' ? gateway : null),
  });
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('① 一轮分析落齐三本账', () => {
  it('梗概、时间线事实、待确认线索、游标与账本快照都到位，并且全部记账', async () => {
    const started = await runtime.startSequelAnalyze(workId, { summaryBudget: 10 });
    expect(started.pendingChapters).toBe(3);
    expect(started.nextChapterNo).toBe(4);
    await runtime.drain();

    const summaries = await store.listChapterSummaries(workId, { limit: 10 });
    expect(summaries.map((item) => item.chapterNo)).toEqual([1, 2, 3]);

    const progress = await runtime.getSequelProgress(workId);
    expect(progress).toMatchObject({
      originKind: 'new',
      chapterCount: 3,
      maxChapterNo: 3,
      nextChapterNo: 4,
      summarizedChapters: 3,
      pendingSummaryChapters: 0,
    });
    const recap = (progress as { recap: { summary?: string; facts?: unknown[] } }).recap;
    expect(recap?.summary).toContain('沈砚在渡口接手');
    expect((recap?.facts ?? []).length).toBeGreaterThan(0);
    expect((progress as { threads: { total: number; pending: number } }).threads).toEqual({ total: 2, pending: 2 });

    const bible = await store.getLatestBible(workId);
    expect(bible?.timeline.length).toBeGreaterThanOrEqual(2);
    expect(
      bible?.foreshadows.every((item) => item.origin === 'sequel' && item.confirmed === false && item.status === 'open'),
    ).toBe(true);
    expect(bible?.foreshadows.map((item) => item.setChapterNo)).toEqual([1, 2]);

    const work = await store.getWork(workId);
    expect((work?.sequelAnalyzedChapterNo ?? 0)).toBeGreaterThanOrEqual(3);

    // 3 次梗概 + 1 次账本 + 1 次线索 = 5 次调用，每次一条账
    expect(state.calls).toBe(5);
    expect(await usageRows('memory')).toBe(5);

    // 任务中心必须报得出进度：总数 = 本轮梗概章数 + 账本批数 + 线索批数（3 章 → 3+1+1）
    const taskRow = await db.pool.query<{ done_units: number; total_units: number }>(
      'SELECT done_units, total_units FROM tasks WHERE id = $1',
      [started.taskId],
    );
    expect(taskRow.rows[0]?.total_units).toBe(5);
    // 跑完就是满的：总数按本轮计划估，收尾时把 done 归到 total，不留半满
    expect(taskRow.rows[0]?.done_units).toBe(5);
  });
});

describe('② 第二轮不重烧', () => {
  it('梗概已有就不再调用模型，线索按 label 去重', async () => {
    const before = state.calls;
    const started = await runtime.startSequelAnalyze(workId);
    expect(started.pendingChapters).toBe(0);
    await runtime.drain();
    const after = state.calls;
    // 没有新章、游标也没动：这一轮一次模型都不该调。旧实现每轮把同一批梗概重新喂给
    // 账本与线索，长书上等于每轮白烧一轮钱。
    expect(state.summaries).toHaveLength(3);
    expect(after).toBe(before);

    const bible = await store.getLatestBible(workId);
    const labels = (bible?.foreshadows ?? []).map((item) => item.label);
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('③ 大纲读到续写约束', () => {
  it('提示词含「章号从 4 开始」，未确认的线索不进提示词，确认后立刻进', async () => {
    state.requests.length = 0;
    const first = await runtime.startOutlineCandidates(workId, { level: 'L0', count: 2, prompt: '续写渡口之后' });
    await runtime.drain();
    const system = state.requests[0]?.system ?? '';
    expect(system).toContain('【续写约束（必须逐条遵守）】');
    expect(system).toContain('章号从 4 开始连续递增');
    expect(system).toContain('前 3 章是已完成的正文');
    expect(system).toContain('第三章 隐瞒的正文内容');
    // 草稿阶段：作者还没确认，模型不许拿自己的猜测当既定事实
    expect(system).not.toContain('信纸上的字是谁写的');

    const bible = await store.getLatestBible(workId);
    const target = bible?.foreshadows.find((item) => item.label === '信纸上的字是谁写的');
    expect(target).toBeDefined();
    await store.updateBibleEntity(workId, 'foreshadows', target?.id ?? '', { confirmed: true });

    state.requests.length = 0;
    await runtime.startOutlineCandidates(workId, { level: 'L0', count: 2, prompt: '续写渡口之后' });
    await runtime.drain();
    const second = state.requests[0]?.system ?? '';
    expect(second).toContain('【原文留下、尚未回收的线索】');
    expect(second).toContain('- 第1章埋：信纸上的字是谁写的');
    // 另一条仍未确认，不能顺带混进来
    expect(second).not.toContain('渡口那盏灯为何自亮');
    expect(first.taskId).toBeTruthy();
  });
});

describe('④ 前置条件', () => {
  it('没有正文的作品直接 409，不建任务', async () => {
    const empty = await store.createWork({ title: '续写-没正文' });
    const error = await rejectWith(() => runtime.startSequelAnalyze(empty.work.id));
    expect(error.httpStatus).toBe(409);
    expect(error.message).toContain('还没有正文');
  });
});

describe('⑤ 长书：进度按真实计数、账本按游标窗口推进', () => {
  async function usageOf(work: string, role: string): Promise<number> {
    const rows = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM usage_ledger WHERE work_id = $1 AND role = $2`,
      [work, role],
    );
    return Number(rows.rows[0]?.n ?? '0');
  }

  it('250 章的书不会永远卡在「已扫 200」；账本第一轮吃 1–200，第二轮接着吃 201 以后', async () => {
    const chapters = createChapterStore(db.pool as never);
    const longWork = await store.createWork({ title: '续写-长书' });
    const id = longWork.work.id;
    for (let no = 1; no <= 250; no += 1) {
      const created = await chapters.createChapter({ workId: id, chapterNo: no, title: `第 ${String(no)} 章` });
      await chapters.saveVersion({
        chapterId: created.id,
        body: `第 ${String(no)} 章的正文内容。`.repeat(20),
        origin: 'import',
      });
    }
    await store.saveChapterSummaries(
      id,
      Array.from({ length: 250 }, (_, index) => ({
        chapterNo: index + 1,
        summary: `第 ${String(index + 1)} 章梗概`,
        wordCount: 200,
      })),
    );

    // 进度必须是真计数：列表接口有 200 条上限，拿它的长度会永远显示 200/250
    const progress = await runtime.getSequelProgress(id);
    expect(progress.summarizedChapters).toBe(250);
    expect(progress.pendingSummaryChapters).toBe(0);

    await runtime.startSequelAnalyze(id, { summaryBudget: 5 });
    await runtime.drain();
    expect((await store.getWork(id))?.sequelAnalyzedChapterNo).toBe(200);
    expect(await usageOf(id, 'memory')).toBeGreaterThan(0);

    // 第二轮从 201 接着算：窗口按游标取，不是每轮都把全书前 200 章重吃一遍
    await runtime.startSequelAnalyze(id, { summaryBudget: 5 });
    await runtime.drain();
    expect((await store.getWork(id))?.sequelAnalyzedChapterNo).toBe(250);

    // 上一轮结果能读到（界面靠它说清哪几章失败、窗口是否用满）
    const after = await runtime.getSequelProgress(id);
    const lastRun = after.lastRun as { result?: Record<string, unknown> } | null;
    expect(lastRun?.result?.ledgerWindowFull).toBe(false);
    expect(lastRun?.result?.recapFailedBatches).toBe(0);
  }, 120_000);
});

describe('⑥ 账本整段失败要说实话', () => {
  it('梗概能抽、账本与线索全失败时任务判失败，错误里点名是哪一段', async () => {
    const chapters = createChapterStore(db.pool as never);
    const brokenWork = await store.createWork({ title: '续写-账本失败' });
    for (const no of [1, 2]) {
      const created = await chapters.createChapter({ workId: brokenWork.work.id, chapterNo: no });
      await chapters.saveVersion({
        chapterId: created.id,
        body: `第 ${String(no)} 章正文内容。`.repeat(20),
        origin: 'import',
      });
    }
    const broken: ChatGateway = {
      provider: 'fake',
      model: 'fake-broken',
      async streamChat(request: ChatRequest) {
        const system = String(request.messages[0]?.content ?? '');
        if (system.includes('把这一章正文压成一段剧情梗概')) return result('第1章：一句梗概。');
        throw new Error('上游模型 5xx');
      },
    } as unknown as ChatGateway;
    const local = createAuthoringRuntime({
      config: { ...loadConfig(), fakeModel: false, dataDir },
      logger,
      pool: db.pool as never,
      gatewayFactory: (kind: GatewayKind) => (kind === 'archive' || kind === 'outline' ? broken : null),
    });
    const started = await local.startSequelAnalyze(brokenWork.work.id, { summaryBudget: 5 });
    await local.drain();

    const row = await db.pool.query<{ status: string; error_code: string | null; error_message_json: unknown }>(
      'SELECT status, error_code, error_message_json FROM tasks WHERE id = $1',
      [started.taskId],
    );
    // 本项目的失败语义是「paused + 错误码」（可恢复，FR-17/EX-12），关键是**不再报 completed**
    expect(row.rows[0]?.status).toBe('paused');
    // 失败原因要能被作者读到（任务卡/错误详情里），不能只留在日志
    expect(JSON.stringify(row.rows[0])).toContain('前情账本');
    await local.drain();
  }, 120_000);
});
