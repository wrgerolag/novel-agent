/**
 * 生成期「召回片段」段（PRD 7.3-B）的真库回归锁。
 *
 * 此前 `chapter/runtime.ts` 把 `recall` 写死成空数组，根因是「没有写入方」：
 * `chunk_vec.scope='work'` 一直没人填。这几条用例把两侧都钉住——
 * ① 向量确实被生产者补上（当前版本、每章一条）；
 * ② 片段真的出现在发给模型的请求体里（不是只进 manifest）；
 * ③ 排除本章与上一章（上一章已按必需段全文注入）；
 * ④ 没有嵌入模型时仍走词法+实体两路。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  createHashEmbeddingProvider,
  type ChatRequest,
  type ChunkHandler,
  type FailoverCandidate,
} from '@novel/ai-engine';
import {
  MemoryVault,
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type AuthoringStore,
  type ChapterStore,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('own-recall-it', 'error');
const WRITER_TEXT = '塔门的轴声在夜里传得很远，他没有回头。'.repeat(25);
const EMBEDDING = createHashEmbeddingProvider();

/** 每章正文都带自己的标志串，用来判断「进上下文的是哪一章」。 */
function bodyOf(chapterNo: number, marker: string): string {
  return `第 ${String(chapterNo)} 章正文。${marker}。${'灯芯被风吹得一明一暗，坐着的人没有动。'.repeat(12)}`;
}

const MARKERS: Record<number, string> = {
  1: '青石桥下的等待',
  2: '归雁塔下的旧信',
  3: '渡口那盏没灭的灯',
  4: '本章自己写的句子',
};

let db: TestDb;
let repos: RepositorySet;
let authoring: AuthoringStore;
let chapters: ChapterStore;
let dataDir = '';
let workId = '';
let writerId = '';
const prompts: string[] = [];

function candidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    Array.from({ length: 8 }, () => ({ text: WRITER_TEXT, tokensIn: 900, tokensOut: 500 })),
    { model: 'writer-fast', provider: 'fake' },
  );
  const recorder = {
    provider: gateway.provider,
    model: gateway.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      prompts.push(request.messages.map((message) => message.content).join('\n'));
      return gateway.streamChat(request, onChunk);
    },
  } as const;
  return [{ gateway: recorder, modelId: writerId, modelName: 'writer-fast', mode: 'byok' }];
}

/** 建章节 + 当前版本（直接写库，跳过写作流程，只造召回该有的前文）。 */
async function seedChapter(chapterNo: number): Promise<{ chapterId: string; versionId: string }> {
  const chapter = await chapters.createChapter({ workId, chapterNo, title: `第 ${String(chapterNo)} 章` });
  const body = bodyOf(chapterNo, MARKERS[chapterNo] ?? '');
  const version = await db.pool.query<{ id: string }>(
    `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
     VALUES ($1, 1, $2, $3, 'ai') RETURNING id`,
    [chapter.id, body, body.length],
  );
  const versionId = version.rows[0]?.id ?? '';
  await db.pool.query('UPDATE chapters SET current_version_id = $2 WHERE id = $1', [chapter.id, versionId]);
  return { chapterId: chapter.id, versionId };
}

async function generate(chapterNo: number) {
  const chapter = await chapters.createChapter({ workId, chapterNo, title: `第 ${String(chapterNo)} 章` });
  prompts.length = 0;
  const started = await runtimeWithEmbedding.startGeneration(chapter.id, {
    idempotencyKey: `own-recall-${String(chapterNo)}-${String(Date.now())}`,
  });
  await runtimeWithEmbedding.drain();
  const generation = await chapters.getGeneration(started.generationId);
  expect(generation?.status, '章节生成必须完成（召回失败只降级）').toBe('completed');
  return {
    chapterId: chapter.id,
    prompt: prompts[0] ?? '',
    manifest: (generation?.contextManifest ?? {}) as {
      segments: { kind: string; count: number; sourceId: string | null }[];
    },
  };
}

let runtimeWithEmbedding: ChapterRuntime;
let runtimeNoEmbedding: ChapterRuntime;
let versionIds: Record<number, string> = {};
let chapterIds: Record<number, string> = {};

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-own-recall-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();
  await authoring.putAppSettings({ exfiltrationAck: true });

  const writer = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'writer-fast',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '7777',
    capabilities: { stream: true },
    status: 'verified',
    priority: 10,
  });
  writerId = writer.id;
  await vault.set(writerId, 'sk-writer', 'fake');

  const created = await authoring.createWork({ title: '召回片段作品' });
  workId = created.work.id;
  const l0 = await authoring.createOutline({
    workId,
    level: 'L0',
    payload: { genre: '悬疑', theme: '旧信', centralConflict: '追查', ending: '保留真实', pov: '第三人称' },
  });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({ workId, level: 'L1', parentId: l0.id, payload: { volumes: [{ no: 1 }] } });
  await authoring.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    chapters: [2, 3, 4, 5, 6].map((chapterNo) => ({
      chapterNo,
      // 词法与实体两路靠「词项是正文的连续子串」命中：章纲里直接写前文的原词
      title: '归雁塔',
      events: [MARKERS[2] ?? '', '沈砚翻信'],
      characters: ['沈砚'],
      hook: MARKERS[2] ?? '',
    })),
  });
  await authoring.confirmOutline(l2.id);

  for (const chapterNo of [1, 2, 3, 4]) {
    const seeded = await seedChapter(chapterNo);
    versionIds[chapterNo] = seeded.versionId;
    chapterIds[chapterNo] = seeded.chapterId;
  }

  const config = { ...loadConfig(), fakeModel: false, dataDir };
  runtimeWithEmbedding = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    vault,
    candidateFactory: candidates,
    embedding: EMBEDDING,
  });
  // 没有 kind='embedding' 配置 → 运行时解析为 null → 前文召回只剩词法+实体两路
  runtimeNoEmbedding = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    vault,
    candidateFactory: candidates,
  });
});

afterAll(async () => {
  await runtimeWithEmbedding?.drain();
  await runtimeNoEmbedding?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('①②③ 生产者补齐 + 召回片段进请求体', () => {
  let first: Awaited<ReturnType<typeof generate>> | null = null;

  it('写第 5 章前，1–4 章当前版本各拿到一条 work 向量', async () => {
    first = await generate(5);
    const vectors = await db.pool.query<{ n: number; chunk_ids: string[] }>(
      `SELECT count(*)::int AS n, array_agg(chunk_id) AS chunk_ids
         FROM chunk_vec WHERE work_id = $1 AND scope = 'work'`,
      [workId],
    );
    const row = vectors.rows[0];
    expect(row?.n, '前四章的当前版本都应被嵌入（第 5 章此刻还没有正文）').toBe(4);
    expect(row?.chunk_ids).toContain(versionIds[2]);

    const usage = await db.pool.query<{ calls: number; tokens: number }>(
      `SELECT count(*)::int AS calls, COALESCE(SUM(tokens_in), 0)::int AS tokens
         FROM usage_ledger WHERE work_id = $1 AND role = 'embedding'`,
      [workId],
    );
    expect(Number(usage.rows[0]?.calls ?? 0), '补嵌前文要记 usage，否则成本看板看不到').toBeGreaterThan(0);
    expect(Number(usage.rows[0]?.tokens ?? 0)).toBeGreaterThan(0);
  });

  it('召回第 1–3 章的章尾进请求体，且排除上一章第 4 章', async () => {
    const run = first ?? (await generate(5));
    const { prompt, manifest } = run;
    const recall = manifest.segments.find((segment) => segment.kind === 'recall');
    expect(recall, '召回片段段应写进 manifest').toBeDefined();
    expect((recall?.count ?? 0)).toBeGreaterThan(0);
    expect(prompt).toContain('【召回片段】');
    expect(prompt).toContain('已写正文·章尾');
    expect(prompt, '命中的前文片段应进请求体').toContain(MARKERS[2] ?? '');

    // 上一章（第 4 章）作为必需段全文注入，但不得再作为「召回片段」重复出现
    const sourceIds = String(recall?.sourceId ?? '').split(',');
    expect(sourceIds).not.toContain(versionIds[4]);
    expect(sourceIds).toContain(versionIds[2]);
  });
});

describe('④ 没有嵌入模型时仍走两路', () => {
  it('词法路能按章纲里的词捞回前文章节', async () => {
    const chapter = await chapters.createChapter({ workId, chapterNo: 6, title: '第 6 章' });
    prompts.length = 0;
    const started = await runtimeNoEmbedding.startGeneration(chapter.id, {
      idempotencyKey: `own-recall-noembed-${String(Date.now())}`,
    });
    await runtimeNoEmbedding.drain();
    const generation = await chapters.getGeneration(started.generationId);
    expect(generation?.status).toBe('completed');

    const prompt = prompts[0] ?? '';
    const manifest = (generation?.contextManifest ?? {}) as {
      segments: { kind: string; count: number }[];
    };
    const recall = manifest.segments.find((segment) => segment.kind === 'recall');
    expect(recall?.count ?? 0, '无嵌入时词法/实体两路仍应有候选').toBeGreaterThan(0);
    expect(prompt).toContain('【召回片段】');
  });
});
