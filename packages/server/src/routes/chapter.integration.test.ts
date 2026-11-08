/**
 * S1-API-02 集成测试：章节/版本/生成/SSE（真库 5433 + 慢速 FakeGateway）。
 *
 * 关键断言：
 * - meta 首帧、done/error 末帧互斥、id 严格递增；
 * - Last-Event-ID 补发后 token 拼接 == 落库版本正文；
 * - 同 Idempotency-Key 并发 → 200 deduped，同一 generationId；
 * - 出域未确认 409 E_EXFIL_UNACKED；L2 未确认 409。
 */
'use strict';

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import type { ChatGateway } from '@novel/ai-engine';
import {
  createAuthoringStore,
  createChapterStore,
  type AuthoringStore,
  type ChapterStore,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { chapterRoutes } from './chapter.route';
import { createChapterRuntime, type ChapterRuntime } from '../chapter/runtime';
import { loadConfig, type AppConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('chapter-api-test', 'error');

interface SseEvent {
  readonly id: string;
  readonly event: string;
  readonly data: unknown;
}

function parseSseBlock(block: string): SseEvent | null {
  let id = '';
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('id:')) id = line.slice(3).trim();
    else if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return null;
  return { id, event, data: JSON.parse(dataLines.join('\n')) as unknown };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return new Promise((resolve) => setImmediate(resolve));
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CHAPTER_TEXT =
  '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。她记得这封信的字迹，却记不起写信的人。'.repeat(24);

let gate: { promise: Promise<void>; release: () => void } | null = null;

function slowGateway(text = CHAPTER_TEXT, delayMs = 0): ChatGateway {
  return {
    provider: 'fake-slow',
    model: 'fake-slow',
    async streamChat(_request, onChunk) {
      const pending = gate?.promise;
      if (pending !== undefined) await pending;
      const startedAt = Date.now();
      let out = '';
      let index = 0;
      for (let offset = 0; offset < text.length; offset += 4) {
        await sleep(delayMs);
        const delta = text.slice(offset, offset + 4);
        out += delta;
        onChunk?.(delta, { index });
        index += 1;
      }
      return {
        text: out,
        usage: { tokensIn: 120, tokensOut: out.length },
        finishReason: 'stop',
        model: 'fake-slow',
        ttftMs: delayMs,
        durationMs: Date.now() - startedAt,
      };
    },
  };
}

function failingGateway(): ChatGateway {
  return {
    provider: 'fake-slow',
    model: 'fake-slow',
    async streamChat() {
      const error = new Error('FakeGateway：模拟上游失败') as Error & { code: string };
      error.code = 'E_MODEL_5XX';
      throw error;
    },
  };
}

describe('S1-API-02 章节/生成/SSE（真库）', () => {
  let db: TestDb;
  let app: FastifyInstance;
  let runtime: ChapterRuntime;
  let authoring: AuthoringStore;
  let chapters: ChapterStore;
  let dataDir = '';
  let baseUrl = '';
  let workId = '';
  let chapter1 = '';
  let chapter2 = '';
  let gatewayMode: 'ok' | 'error' = 'ok';
  let firstGenerationId = '';
  let firstVersionId = '';

  const api = async (
    method: string,
    path: string,
    body?: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: { code: number | string; data: unknown; message: string; detail?: Record<string, unknown> } }> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      body: (await response.json()) as { code: number | string; data: unknown; message: string },
    };
  };

  const dataOf = (result: { body: { data: unknown } }): Record<string, unknown> =>
    result.body.data as Record<string, unknown>;

  const readSse = async (
    path: string,
    options: { lastEventId?: string; abortAfterTokens?: number } = {},
  ): Promise<readonly SseEvent[]> => {
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}${path}`, {
      headers: {
        accept: 'text/event-stream',
        ...(options.lastEventId === undefined ? {} : { 'last-event-id': options.lastEventId }),
      },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('SSE 响应没有 body');
    const decoder = new TextDecoder();
    const events: SseEvent[] = [];
    let buffer = '';
    let tokenCount = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const event = parseSseBlock(block);
          if (event !== null) {
            events.push(event);
            if (event.event === 'token') tokenCount += 1;
            if (
              event.event === 'done' ||
              event.event === 'error' ||
              (options.abortAfterTokens !== undefined && tokenCount >= options.abortAfterTokens)
            ) {
              await reader.cancel();
              return events;
            }
          }
          index = buffer.indexOf('\n\n');
        }
      }
    } catch (error) {
      if ((error as { name?: string }).name !== 'AbortError') throw error;
    }
    return events;
  };

  beforeAll(async () => {
    db = await withTestDb();
    const base = loadConfig();
    dataDir = await mkdtemp(join(tmpdir(), 'novel-chapter-api-'));
    const config: AppConfig = { ...base, fakeModel: true, dataDir };
    authoring = createAuthoringStore(db.pool as never);
    chapters = createChapterStore(db.pool as never);
    const created = await authoring.createWork({ title: 'API-02 作品' });
    workId = created.work.id;

    const l0 = await authoring.createOutline({
      workId,
      level: 'L0',
      payload: {
        genre: '悬疑',
        theme: '记忆',
        centralConflict: '追查记忆',
        ending: '保留真实',
        pov: '第三人称',
        pacing: '慢热',
        lengthTarget: '80 万字',
        mainCharacters: ['林晚'],
        worldHook: '记忆可存档',
        sellingPoint: '档案馆悬疑',
      },
    });
    await authoring.confirmOutline(l0.id);
    const l1 = await authoring.createOutline({
      workId,
      level: 'L1',
      parentId: l0.id,
      payload: { volumes: [{ no: 1 }] },
    });
    await authoring.confirmOutline(l1.id);
    const l2 = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: l1.id,
      chapters: [
        { chapterNo: 1, title: '雨停之后', hook: '档案上是她自己的名字' },
        { chapterNo: 2, title: '匿名档案' },
      ],
    });
    await authoring.confirmOutline(l2.id);

    chapter1 = (
      await chapters.createChapter({ workId, chapterNo: 1, title: '雨停之后' })
    ).id;
    chapter2 = (
      await chapters.createChapter({ workId, chapterNo: 2, title: '匿名档案' })
    ).id;

    runtime = createChapterRuntime({
      config,
      logger,
      pool: db.pool,
      gatewayFactory: () => (gatewayMode === 'error' ? failingGateway() : slowGateway()),
    });
    app = Fastify({ logger: false });
    await app.register(chapterRoutes, { prefix: '/api/v1', runtime, logger });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${String(address.port)}/api/v1`;
  });

  afterAll(async () => {
    await runtime.drain();
    await app.close();
    await db.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('门禁：出域未确认 409 E_EXFIL_UNACKED；L2 未确认 409', async () => {
    const unacked = await api('POST', `/chapters/${chapter1}/generations`, {});
    expect(unacked.status).toBe(409);
    expect(unacked.body.code).toBe('E_EXFIL_UNACKED');
    expect(unacked.body.detail).toMatchObject({ actionUrl: '/settings/data' });

    await authoring.putAppSettings({ exfiltrationAck: true });

    const noOutlineWork = await authoring.createWork({ title: '无大纲作品' });
    const noOutlineChapter = await chapters.createChapter({
      workId: noOutlineWork.work.id,
      chapterNo: 1,
    });
    const noL2 = await api('POST', `/chapters/${noOutlineChapter.id}/generations`, {});
    expect(noL2.status).toBe(409);
    expect(noL2.body.code).toBe('E_STATE_CONFLICT');
    expect(noL2.body.detail).toMatchObject({ actionUrl: `/works/${noOutlineWork.work.id}/outline` });

    const missing = await api('POST', `/chapters/${randomUUID()}/generations`, {});
    expect(missing.status).toBe(404);
  });

  it('生成：同 key 并发 deduped、不同 key 409、SSE meta/token/done、token==正文', async () => {
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    gate = {
      promise: blocked,
      release: () => {
        release();
        gate = null;
      },
    };
    const first = await api(
      'POST',
      `/chapters/${chapter1}/generations`,
      { autonomy: 'auto_after_outline' },
      { 'idempotency-key': 'click-1' },
    );
    expect(first.status).toBe(202);
    firstGenerationId = String(dataOf(first).generationId);
    expect(typeof dataOf(first).taskId).toBe('string');

    const sameKey = await api(
      'POST',
      `/chapters/${chapter1}/generations`,
      {},
      { 'idempotency-key': 'click-1' },
    );
    expect(sameKey.status).toBe(200);
    expect(dataOf(sameKey).deduped).toBe(true);
    expect(dataOf(sameKey).generationId).toBe(firstGenerationId);

    const otherKey = await api(
      'POST',
      `/chapters/${chapter1}/generations`,
      {},
      { 'idempotency-key': 'click-other' },
    );
    expect(otherKey.status).toBe(409);
    expect(otherKey.body.code).toBe('E_ACTIVE_TASK_EXISTS');

    gate?.release();
    const events = await readSse(`/generations/${firstGenerationId}/stream`);
    expect(events[0]?.event).toBe('meta');
    expect(events[events.length - 1]?.event).toBe('done');
    expect(events.some((event) => event.event === 'error')).toBe(false);
    const eventNames = events.map((event) => event.event);
    expect(eventNames).toContain('consistency');
    expect(eventNames).toContain('cost');
    expect(eventNames.lastIndexOf('done')).toBe(events.length - 1);
    const cost = events.find((event) => event.event === 'cost')?.data as {
      tokensIn: number;
      costMicro: string;
    };
    expect(cost.tokensIn).toBeGreaterThan(0);
    expect(typeof cost.costMicro).toBe('string');
    const ids = events.map((event) => Number(event.id));
    expect(ids.every((id, index) => index === 0 || id > (ids[index - 1] ?? 0))).toBe(true);

    const meta = events[0]?.data as { promptBundleHash?: string; pipeline?: { writerModel?: string } };
    expect(meta.promptBundleHash).toHaveLength(64);
    expect(meta.pipeline?.writerModel).toBe('fake-slow');

    // 超出缓冲的 Last-Event-ID → 只发 resync，前端改拉 GET /generations/{id}
    const resync = await readSse(`/generations/${firstGenerationId}/stream`, {
      lastEventId: '99999',
    });
    expect(resync).toHaveLength(1);
    expect(resync[0]?.event).toBe('resync');
    expect((resync[0]?.data as { reason: string }).reason).toBe('buffer_overflow');

    const done = events[events.length - 1]?.data as {
      versionId: string;
      versionNo: number;
      words: number;
    };
    firstVersionId = done.versionId;
    const tokenText = events
      .filter((event) => event.event === 'token')
      .map((event) => (event.data as { text: string }).text)
      .join('');
    const version = await api('GET', `/versions/${firstVersionId}`);
    expect(version.status).toBe(200);
    expect(tokenText).toBe(String(dataOf(version).body));
    expect(done.words).toBe(String(dataOf(version).body).replace(/\s+/gu, '').length);

    const generation = await api('GET', `/generations/${firstGenerationId}`);
    expect(generation.status).toBe(200);
    const generationData = dataOf(generation);
    expect(generationData.status).toBe('completed');
    expect((generationData.version as { id: string }).id).toBe(firstVersionId);
    expect((generationData.usage as { calls: number }).calls).toBe(1);
    expect((generationData.usage as { tokensIn: number }).tokensIn).toBeGreaterThan(0);

    const detail = await api('GET', `/chapters/${chapter1}`);
    expect((dataOf(detail).currentVersion as { id: string }).id).toBe(firstVersionId);

    // #36 单章重生成：保留旧版本，新生成走同一条 SSE
    const regenerated = await api('POST', `/chapters/${chapter1}/regenerate`, {});
    expect(regenerated.status).toBe(202);
    const regenId = String(dataOf(regenerated).generationId);
    const regenEvents = await readSse(`/generations/${regenId}/stream`);
    expect(regenEvents[regenEvents.length - 1]?.event).toBe('done');
    const versions = await api('GET', `/chapters/${chapter1}/versions`);
    expect((dataOf(versions).items as unknown[]).length).toBeGreaterThanOrEqual(2);
  });

  it('SSE 断线重连：Last-Event-ID 只补发后续 token，拼接仍等于正文', async () => {
    const started = await api(
      'POST',
      `/chapters/${chapter2}/generations`,
      {},
      { 'idempotency-key': 'click-2' },
    );
    expect(started.status).toBe(202);
    const generationId = String(dataOf(started).generationId);

    const firstPart = await readSse(`/generations/${generationId}/stream`, {
      abortAfterTokens: 3,
    });
    const lastId = firstPart[firstPart.length - 1]?.id;
    expect(lastId).toBeDefined();
    const firstTokenIds = new Set(
      firstPart.filter((event) => event.event === 'token').map((event) => event.id),
    );

    const secondPart = await readSse(`/generations/${generationId}/stream`, {
      ...(lastId === undefined ? {} : { lastEventId: lastId }),
    });
    expect(secondPart[0]?.event).not.toBe('meta');
    expect(secondPart[secondPart.length - 1]?.event).toBe('done');
    for (const event of secondPart) {
      if (event.event === 'token') expect(firstTokenIds.has(event.id)).toBe(false);
    }

    const allTokens = [...firstPart, ...secondPart]
      .filter((event) => event.event === 'token')
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((event) => (event.data as { text: string }).text)
      .join('');
    const generation = await api('GET', `/generations/${generationId}`);
    const versionId = (dataOf(generation).version as { id: string }).id;
    const version = await api('GET', `/versions/${versionId}`);
    expect(allTokens).toBe(String(dataOf(version).body));
  });

  it('章节 #25–#28 与版本 #29–#31：列表/新建/乐观锁/手动版本/回退/采纳', async () => {
    const list = await api('GET', `/works/${workId}/chapters?limit=1`);
    expect(list.status).toBe(200);
    expect((dataOf(list).items as unknown[]).length).toBe(1);
    expect(dataOf(list).nextCursor).not.toBeNull();
    expect((dataOf(list).volumes as { volumeNo: number }[])[0]?.volumeNo).toBe(1);

    const created = await api('POST', '/chapters', {
      workId,
      title: '第三封档案',
    });
    expect(created.status).toBe(201);
    const chapter3 = String(dataOf(created).id);
    expect(dataOf(created).chapterNo).toBe(3);

    const patched = await api('PATCH', `/chapters/${chapter3}`, {
      title: '第三封档案（修订）',
      row_version: 0,
    });
    expect(patched.status).toBe(200);
    expect(dataOf(patched).rowVersion).toBe(1);

    const conflict = await api('PATCH', `/chapters/${chapter3}`, {
      title: '并发修改',
      row_version: 0,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('E_STATE_CONFLICT');

    const manual = await api('POST', `/chapters/${chapter1}/versions`, {
      body: '人工修订后的第一章正文。',
      origin: 'human',
    });
    expect(manual.status).toBe(201);
    const manualVersionId = String((dataOf(manual).version as { id: string }).id);

    const versions = await api('GET', `/chapters/${chapter1}/versions`);
    expect(versions.status).toBe(200);
    expect((dataOf(versions).items as unknown[]).length).toBeGreaterThanOrEqual(2);

    const rollback = await api('POST', `/chapters/${chapter1}/rollback`, {
      versionId: firstVersionId,
    });
    expect(rollback.status).toBe(201);
    const rollbackBody = String((dataOf(rollback).version as { body: string }).body);
    const original = await api('GET', `/versions/${firstVersionId}`);
    expect(rollbackBody).toBe(String(dataOf(original).body));
    expect(rollbackBody).not.toBe('人工修订后的第一章正文。');

    const adoptTarget = String((dataOf(rollback).version as { id: string }).id);
    const adopted = await api('POST', `/chapters/${chapter1}/adopt`, {
      versionId: adoptTarget,
    });
    expect(adopted.status).toBe(200);
    expect(dataOf(adopted).status).toBe('adopted');
    expect(dataOf(adopted).adoptedVersionId).toBe(adoptTarget);

    const missingVersion = await api('GET', `/versions/${randomUUID()}`);
    expect(missingVersion.status).toBe(404);
    const missingChapter = await api('GET', `/chapters/${randomUUID()}`);
    expect(missingChapter.status).toBe(404);
    expect(manualVersionId).not.toBe(firstVersionId);
  });

  it('任务 #42–#43：列表/详情与四个控制动作（幂等）', async () => {
    const tasks = await api('GET', `/tasks?work_id=${workId}`);
    expect(tasks.status).toBe(200);
    const items = dataOf(tasks).items as { id: string; type: string; status: string }[];
    const writeTask = items.find((task) => task.type === 'chapter_write');
    expect(writeTask).toBeDefined();
    const taskId = writeTask?.id ?? '';

    const detail = await api('GET', `/tasks/${taskId}`);
    expect(detail.status).toBe(200);
    expect((dataOf(detail).task as { id: string }).id).toBe(taskId);

    const paused = await api('POST', `/tasks/${taskId}/pause`);
    expect(paused.status).toBe(200);
    const resumed = await api('POST', `/tasks/${taskId}/resume`);
    expect(resumed.status).toBe(200);
    const cancelled = await api('POST', `/tasks/${taskId}/cancel`);
    expect(cancelled.status).toBe(200);
    const retried = await api('POST', `/tasks/${taskId}/retry`);
    expect(retried.status).toBe(409);

    const queued = await db.pool.query<{ id: string }>(
      `INSERT INTO tasks (work_id, type, status, total_units) VALUES ($1, 'chapter_write', 'queued', 1) RETURNING id`,
      [workId],
    );
    const queuedId = queued.rows[0]?.id ?? '';
    const firstPause = await api('POST', `/tasks/${queuedId}/pause`);
    expect(dataOf(firstPause).status).toBe('paused');
    const secondPause = await api('POST', `/tasks/${queuedId}/pause`);
    expect(dataOf(secondPause).status).toBe('paused');
    const resumedQueued = await api('POST', `/tasks/${queuedId}/resume`);
    expect(dataOf(resumedQueued).status).toBe('running');
    const firstCancel = await api('POST', `/tasks/${queuedId}/cancel`);
    expect(dataOf(firstCancel).status).toBe('cancelled');
    const secondCancel = await api('POST', `/tasks/${queuedId}/cancel`);
    expect(dataOf(secondCancel).status).toBe('cancelled');

    const missing = await api('GET', `/tasks/${randomUUID()}`);
    expect(missing.status).toBe(404);
  });

  it('SSE 错误末帧：模型失败发 error、无 done，生成 failed、章节复位 draft', async () => {
    gatewayMode = 'error';
    const started = await api(
      'POST',
      `/chapters/${chapter1}/generations`,
      {},
      { 'idempotency-key': 'click-error' },
    );
    expect(started.status).toBe(202);
    const generationId = String(dataOf(started).generationId);

    const events = await readSse(`/generations/${generationId}/stream`);
    expect(events[0]?.event).toBe('meta');
    expect(events[events.length - 1]?.event).toBe('error');
    expect(events.some((event) => event.event === 'done')).toBe(false);
    const error = events[events.length - 1]?.data as { code: string; retryable: boolean };
    expect(error.code).toBe('E_MODEL_5XX');
    expect(error.retryable).toBe(true);

    const generation = await api('GET', `/generations/${generationId}`);
    expect(dataOf(generation).status).toBe('failed');
    const chapter = await api('GET', `/chapters/${chapter1}`);
    expect((dataOf(chapter).chapter as { status: string }).status).toBe('draft');
    gatewayMode = 'ok';

    // 失败后 paused 任务不能永久挡住重试：startGeneration 先取消同作品 paused 章任务
    const retry = await api(
      'POST',
      `/chapters/${chapter1}/generations`,
      {},
      { 'idempotency-key': 'retry-after-fail' },
    );
    expect(retry.status).toBe(202);
    const retryId = String(dataOf(retry).generationId);
    const retryEvents = await readSse(`/generations/${retryId}/stream`);
    expect(retryEvents[retryEvents.length - 1]?.event).toBe('done');
  });

  it('预算：pause + 超限 → 409；用量接口与账本一致；提高预算后恢复', async () => {
    const saved = await api('PUT', `/works/${workId}/budget`, { limitYuan: 0.000001, action: 'pause' });
    expect(saved.status).toBe(200);
    expect((dataOf(saved) as { limitMicro: string }).limitMicro).toBe('1');

    // 本文件前面的用例已产生 0 成本账本行；这里清空后精确断言（测试库独立，安全）
    await db.pool.query('DELETE FROM usage_ledger WHERE work_id = $1', [workId]);
    await db.pool.query(
      `INSERT INTO usage_ledger (work_id, role, mode, tokens_in, tokens_out, cost_micro)
       VALUES ($1, 'writer', 'platform', 100, 50, 10)`,
      [workId],
    );

    const blocked = await api(
      'POST',
      `/chapters/${chapter2}/generations`,
      {},
      { 'idempotency-key': 'budget-block' },
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('E_BUDGET_EXCEEDED');
    const detail = (blocked.body as unknown as { detail: { limitMicro: string; usedMicro: string } })
      .detail;
    expect(detail.limitMicro).toBe('1');
    expect(detail.usedMicro).toBe('10');

    const usage = await api('GET', `/works/${workId}/usage`);
    expect(usage.status).toBe(200);
    const usageData = dataOf(usage) as {
      totals: { costMicro: string; calls: number };
      byRole: { role: string; costMicro: string }[];
    };
    expect(usageData.totals.costMicro).toBe('10');
    expect(usageData.totals.calls).toBe(1);
    expect(usageData.byRole.find((item) => item.role === 'writer')?.costMicro).toBe('10');

    const budgetView = await api('GET', `/works/${workId}/budget`);
    const view = dataOf(budgetView) as { pct: number; level: string; blockNew: boolean };
    expect(view.pct).toBe(1000);
    expect(view.level).toBe('warn100');
    expect(view.blockNew).toBe(true);

    const raised = await api('PUT', `/works/${workId}/budget`, { limitYuan: 100, action: 'warn' });
    const raisedView = dataOf(raised) as { blockNew: boolean; limitMicro: string; alert100Sent: boolean };
    expect(raisedView.limitMicro).toBe('100000000');
    expect(raisedView.alert100Sent).toBe(false);
    expect(raisedView.blockNew).toBe(false);

    await db.pool.query('DELETE FROM usage_ledger WHERE work_id = $1', [workId]);
    await db.pool.query('DELETE FROM budgets WHERE work_id = $1', [workId]);
  });
});
