/**
 * S2-API-03 真库集成测试（PG 5433 + FakeProvider，0 真实网络）。
 *
 * 覆盖任务验收 ①–⑤：
 * ① PUT /pipeline：能力不足 → 409 E_PIPELINE_ROLE_MISSING 且**不落库**；切主笔不改变运行中任务；
 * ② GET /memory 脱敏 + stale；POST /memory/refresh 幂等（30s 同 taskId）+ audit_log；DELETE 失败 502 但本地登记清空；
 * ③ POST /audits 建任务、GET /audits/{id} 返回问题 + constraintBundleHash + crossChapterRefs，章节状态不变；
 * ④ 删除作品钩子：远端清理失败登记 orphan、可重试；
 * ⑤ 响应不含 Key 明文与全书内容。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { createFakeGateway, type ChatGateway } from '@novel/ai-engine';
import {
  MemoryVault,
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { chapterRoutes } from '../routes/chapter.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('api-03-it', 'error');
const CHAPTER_TEXT = '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。她记得这封信的字迹。';

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';

let workId = '';
let chapter1 = '';
let chapter2 = '';
let memoryId = '';
let memoryNoFileId = '';
let writerId = '';
let auditorId = '';

let failDelete = false;
let uploadedHashes: string[] = [];
let deletedFiles: string[] = [];
let auditorCalls = 0;
const BUNDLE_HASH = 'a'.repeat(64);

function bodyOf(response: { body: string }): Record<string, unknown> {
  return JSON.parse(response.body) as Record<string, unknown>;
}
function dataOf(response: { body: string }): Record<string, unknown> {
  const body = bodyOf(response);
  expect(body.code, JSON.stringify(body)).toBe(0);
  return body.data as Record<string, unknown>;
}
function errorCodeOf(response: { body: string }): unknown {
  return bodyOf(response).code;
}

function auditorGateway(): ChatGateway {
  const fake = createFakeGateway(
    Array.from({ length: 6 }, () => ({
      text: JSON.stringify({
        issues: [
          {
            dimension: 'timeline',
            severity: 'warn',
            chapterNo: 2,
            quote: '第二天清晨',
            evidence: { left: '第 1 章：雨夜', right: '第 2 章：清晨却仍在雨季' },
          },
        ],
        summary: '时间线一处冲突',
      }),
    })),
    { model: 'auditor-pro', provider: 'fake' },
  );
  return {
    ...fake,
    streamChat: async (request, onChunk) => {
      auditorCalls += 1;
      return fake.streamChat(request, onChunk);
    },
  };
}

async function createModel(input: {
  name: string;
  capabilities: Record<string, unknown>;
  priority: number;
  last4: string;
}): Promise<string> {
  const model = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: input.name,
    baseUrl: 'https://example.invalid/v1',
    keyLast4: input.last4,
    capabilities: input.capabilities,
    status: 'verified',
    priority: input.priority,
  });
  return model.id;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-api03-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();

  memoryId = await createModel({
    name: 'memory-long',
    capabilities: { file_reference: true, json_schema: true },
    priority: 9,
    last4: '1111',
  });
  memoryNoFileId = await createModel({
    name: 'no-file-model',
    capabilities: { json_schema: true },
    priority: 5,
    last4: '2222',
  });
  writerId = await createModel({ name: 'writer-fast', capabilities: { stream: true }, priority: 10, last4: '3333' });
  auditorId = await createModel({ name: 'auditor-pro', capabilities: { json_schema: true }, priority: 6, last4: '4444' });
  await vault.set(memoryId, 'sk-memory-secret', 'fake');
  await vault.set(memoryNoFileId, 'sk-nofile-secret', 'fake');
  await vault.set(writerId, 'sk-writer-secret', 'fake');
  await vault.set(auditorId, 'sk-auditor-secret', 'fake');

  const work = await authoring.createWork({ title: 'API-03 作品' });
  workId = work.work.id;
  const c1 = await chapters.createChapter({ workId, chapterNo: 1 });
  chapter1 = c1.id;
  await chapters.saveVersion({ chapterId: chapter1, body: CHAPTER_TEXT, origin: 'import' });
  const c2 = await chapters.createChapter({ workId, chapterNo: 2 });
  chapter2 = c2.id;
  await chapters.saveVersion({ chapterId: chapter2, body: `${CHAPTER_TEXT}第二天清晨，雨仍未停。`, origin: 'import' });
  await chapters.saveConstraintBundle({
    chapterId: chapter2,
    bundle: { schemaVersion: 1, chapterNo: 2 },
    hash: BUNDLE_HASH,
  });

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    vault,
    auditorGatewayFactory: auditorGateway,
    memoryGatewayFactory: () =>
      createFakeGateway(
        Array.from({ length: 4 }, () => ({
          text: JSON.stringify({
            schemaVersion: 1,
            chapterNo: 1,
            mustKeep: [],
            mustNot: [],
            timeline: [],
            openForeshadows: [],
            recentEvents: [],
            voice: { pov: '第三人称', tone: '克制', samples: [] },
            confidence: 0.8,
            warnings: [],
          }),
        })),
        { model: 'memory-long', provider: 'fake' },
      ),
    fileAdapter: {
      uploadFile: async (input) => {
        uploadedHashes.push(input.contentHash);
        return { fileId: `file-upload-${String(uploadedHashes.length)}-abcd` };
      },
      deleteFile: async (fileId) => {
        if (failDelete) throw new Error('远端删除失败（模拟）');
        deletedFiles.push(fileId);
      },
    },
  });

  app = Fastify({ logger: false });
  await app.register(chapterRoutes, { prefix: '/api/v1', runtime, logger });
  await app.ready();
});

afterAll(async () => {
  await runtime.drain();
  await app.close();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-API-03 流水线 / 记忆文件 / 巡检 API', () => {
  it('① PUT /pipeline：记忆官缺 file_reference → 409 且不落库', async () => {
    const before = (await runtime.getPipeline(workId)) as { config: { roles: Record<string, string | null> } };
    expect(before.config.roles.memory).toBe(null);

    const rejected = await app.inject({
      method: 'PUT',
      url: `/api/v1/works/${workId}/pipeline`,
      payload: { roles: { memory: memoryNoFileId } },
    });
    expect(rejected.statusCode).toBe(409);
    expect(errorCodeOf(rejected)).toBe('E_PIPELINE_ROLE_MISSING');

    const after = (await runtime.getPipeline(workId)) as { config: { roles: Record<string, string | null> } };
    expect(after.config.roles.memory).toBe(null);
  });

  it('① PUT /pipeline：三角色能力齐备 → 200；切主笔不改变运行中任务状态', async () => {
    const task = await repos.tasks.create({ workId, type: 'chapter_write', totalUnits: 3, status: 'running' });
    const ok = await app.inject({
      method: 'PUT',
      url: `/api/v1/works/${workId}/pipeline`,
      payload: { roles: { memory: memoryId, writer: writerId, auditor: auditorId }, mode: 'per_chapter' },
    });
    expect(ok.statusCode).toBe(200);
    const view = dataOf(ok) as { config: { roles: Record<string, string | null> } };
    expect(view.config.roles).toEqual({ memory: memoryId, writer: writerId, auditor: auditorId });

    const running = await repos.tasks.getById(task.id);
    expect(running?.status).toBe('running');
    await db.pool.query("UPDATE tasks SET status='cancelled', finished_at=now() WHERE id=$1", [task.id]);
  });

  it('② GET /memory：fileId 脱敏、stale 与 orphan 可见；响应不含 Key 与正文', async () => {
    await repos.works.updateMemoryFile(workId, {
      fileId: 'file-abcdefgh12345678',
      contentHash: 'h-old',
      uploadedAt: new Date().toISOString(),
      status: 'active',
      lastError: null,
      orphanFileIds: ['file-orphan-9999-zzzz'],
    });
    const response = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/memory` });
    expect(response.statusCode).toBe(200);
    const view = dataOf(response) as {
      fileId: string;
      contentHash: string;
      stale: boolean;
      orphanFileIds: string[];
    };
    expect(view.fileId).toBe('file****5678');
    expect(view.fileId).not.toContain('abcdefgh1234');
    expect(view.stale).toBe(false);
    expect(view.orphanFileIds).toEqual(['file-orphan-9999-zzzz']);
    expect(response.body).not.toContain('sk-memory-secret');
    expect(response.body).not.toContain(CHAPTER_TEXT);
  });

  it('② POST /memory/refresh：同 contentHash 30s 内同一 taskId；上传成功写 audit_log', async () => {
    uploadedHashes = [];
    const first = await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/memory/refresh` });
    expect(first.statusCode).toBe(202);
    const firstData = dataOf(first) as { taskId: string; deduped: boolean; contentHash: string };
    expect(firstData.deduped).toBe(false);
    expect(firstData.contentHash).toMatch(/^[0-9a-f]{64}$/u);

    const second = await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/memory/refresh` });
    expect(second.statusCode).toBe(202);
    const secondData = dataOf(second) as { taskId: string; deduped: boolean };
    expect(secondData.deduped).toBe(true);
    expect(secondData.taskId).toBe(firstData.taskId);

    await runtime.drain();
    expect(uploadedHashes).toEqual([firstData.contentHash]);
    const log = await db.pool.query<{ action: string; detail_json: Record<string, unknown> }>(
      "SELECT action, detail_json FROM audit_log WHERE target = $1 AND action = 'memory_file_refresh' ORDER BY ts DESC LIMIT 1",
      [workId],
    );
    expect(log.rows[0]?.detail_json.status).toBe('ok');

    const task = await db.pool.query<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [firstData.taskId]);
    expect(task.rows[0]?.status).toBe('completed');
  });

  it('② DELETE /memory/file：远端失败 → 502 E_MEMORY_FILE_FAILED，本地 active 清空、orphan 保留可重试', async () => {
    failDelete = true;
    const failed = await app.inject({ method: 'DELETE', url: `/api/v1/works/${workId}/memory/file` });
    expect(failed.statusCode).toBe(502);
    expect(errorCodeOf(failed)).toBe('E_MEMORY_FILE_FAILED');

    const view = dataOf(await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/memory` })) as {
      fileId: string | null;
      stale: boolean;
      orphanFileIds: string[];
    };
    expect(view.fileId).toBe(null);
    expect(view.stale).toBe(true);
    expect(view.orphanFileIds.length).toBeGreaterThan(0);

    failDelete = false;
    deletedFiles = [];
    const retried = await app.inject({ method: 'DELETE', url: `/api/v1/works/${workId}/memory/file` });
    expect(retried.statusCode).toBe(200);
    expect(deletedFiles.length).toBeGreaterThan(0);
    const after = dataOf(await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/memory` })) as {
      fileId: string | null;
      orphanFileIds: string[];
    };
    expect(after.fileId).toBe(null);
    expect(after.orphanFileIds).toEqual([]);
  });

  it('③ POST /audits → GET /audits/{id}：问题 + constraintBundleHash + crossChapterRefs；章节状态不变', async () => {
    const before = await chapters.getChapter(chapter2);
    auditorCalls = 0;
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/audits`,
      payload: { fromChapter: 1, toChapter: 2, scope: 'fullbook' },
    });
    expect(created.statusCode).toBe(202);
    const start = dataOf(created) as { auditId: string; taskId: string };
    expect(start.auditId).toBeTruthy();

    await runtime.drain();
    expect(auditorCalls).toBe(1);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/audits/${start.auditId}?work_id=${workId}`,
    });
    expect(detail.statusCode).toBe(200);
    const payload = dataOf(detail) as {
      audit: {
        status: string;
        issueCount: number;
        constraintBundleHash: string | null;
        crossChapterRefs: number[];
        fromChapter: number;
        toChapter: number;
      };
      issues: { dimension: string; detector: string }[];
    };
    expect(payload.audit.status).toBe('completed');
    expect(payload.audit.issueCount).toBe(1);
    expect(payload.audit.constraintBundleHash).toBe(BUNDLE_HASH);
    expect(payload.audit.crossChapterRefs).toEqual([2]);
    expect(payload.audit.fromChapter).toBe(1);
    expect(payload.audit.toChapter).toBe(2);
    expect(payload.issues[0]?.dimension).toBe('timeline');
    expect(payload.issues[0]?.detector).toBe('fullbook_llm');

    const after = await chapters.getChapter(chapter2);
    expect(after?.status).toBe(before?.status);
  });

  it('④ 删除作品钩子：远端清理失败不抛错、orphan 登记可重试', async () => {
    await repos.works.updateMemoryFile(workId, {
      fileId: 'file-keepme-1234',
      contentHash: 'h2',
      uploadedAt: new Date().toISOString(),
      status: 'active',
      lastError: null,
      orphanFileIds: [],
    });
    failDelete = true;
    await expect(runtime.cleanupWorkMemory(workId)).resolves.toBeUndefined();
    const state = await repos.works.getMemoryFile(workId);
    expect(state?.fileId).toBe('');
    expect(state?.orphanFileIds).toEqual(['file-keepme-1234']);

    failDelete = false;
    await runtime.cleanupWorkMemory(workId);
    expect(await repos.works.getMemoryFile(workId)).toBeNull();
  });

  it('⑤ 巡检参数校验：fromChapter 缺失 → 400', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/audits`,
      payload: { toChapter: 2 },
    });
    expect(bad.statusCode).toBe(400);
  });
});
