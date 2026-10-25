/**
 * 生成期参考书召回（缺口 1「参考书片段从未进上下文」的回归锁）。
 *
 * 覆盖只有真库才成立的事：
 * ① 没有嵌入模型时**仍然**能通过词法+实体两路灌入参考书片段（degraded 但不空）；
 * ② 有嵌入时三路融合命中，块正文真的出现在发给模型的请求体里（不是只进 manifest）；
 * ③ `ref_chapters.summary` 有值时粗召回选到候选章；
 * ④ 作品一本参考书都没有时段落为空、生成照常完成（召回失败只降级）。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  asSqlDb,
  createFakeGateway,
  createHashEmbeddingProvider,
  embedRefChunks,
  importReferenceBook,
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

import { buildReferenceQuery, recallReferencePassages } from './ref-recall';
import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('ref-recall-it', 'error');
const WRITER_TEXT = '塔铃响了半宿，他没有回头。'.repeat(30);
/** 甲书独有短语：章纲里出现它，词法路应把这块排到最前。 */
const MARKER_A = '归雁塔下埋着一封旧信';
const MARKER_B = '银簪别在衣襟内侧';
const FILLER = '风从门缝里挤进来，灯芯被吹得一明一暗，他坐着没有动。';

function chapter(title: string, opening: string): string {
  return `${title}\n${opening}${FILLER.repeat(5)}\n`;
}

function bookA(): string {
  return [
    '《归塔》',
    '',
    chapter('第一章 雨夜', '沈砚在青石桥下等人，雨把檐角敲得很响。'),
    chapter('第二章 古塔', `沈砚推开门，${MARKER_A}，塔铃在风里响了整夜。`),
    chapter('第三章 归途', '他终于走进塔门，门轴的响声在夜里传得很远。'),
  ].join('\n');
}

function bookB(): string {
  return [
    '《簪记》',
    '',
    chapter('第一章 当铺', `${MARKER_B}，掌柜的把算盘拨得很慢。`),
    chapter('第二章 寒夜', '雪落满街，她沿着河堤一路小跑。'),
  ].join('\n');
}

let db: TestDb;
let repos: RepositorySet;
let authoring: AuthoringStore;
let chapters: ChapterStore;
let dataDir = '';
let workId = '';
let bareWorkId = '';
let refA = '';
let refB = '';
let writerId = '';
const prompts: string[] = [];
const embedding = createHashEmbeddingProvider();

function candidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    Array.from({ length: 6 }, () => ({ text: WRITER_TEXT, tokensIn: 900, tokensOut: 400 })),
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

/** 建作品 + 已确认 L0/L1/L2（生成门禁）；L2 三章都指向甲书的标志短语。 */
async function makeWork(title: string): Promise<string> {
  const created = await authoring.createWork({ title });
  const id = created.work.id;
  const l0 = await authoring.createOutline({
    workId: id,
    level: 'L0',
    payload: {
      genre: '悬疑',
      theme: '追查',
      centralConflict: '塔下旧信',
      ending: '真相保留',
      pov: '第三人称',
      pacing: '慢热',
      lengthTarget: '3 万字',
    },
  });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId: id,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ no: 1 }] },
  });
  await authoring.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId: id,
    level: 'L2',
    parentId: l1.id,
    chapters: [2, 3, 4].map((chapterNo) => ({
      chapterNo,
      title: `第 ${String(chapterNo)} 章 古塔`,
      events: ['沈砚入塔', MARKER_A],
      characters: ['沈砚'],
      hook: '塔门开启',
    })),
  });
  await authoring.confirmOutline(l2.id);
  return id;
}

/** 跑一次生成并返回（请求体, manifest）。 */
async function runGenerate(runtime: ChapterRuntime, workOfRun: string, chapterNo: number) {
  const chapter = await chapters.createChapter({
    workId: workOfRun,
    chapterNo,
    title: `第 ${String(chapterNo)} 章 古塔`,
  });
  prompts.length = 0;
  const started = await runtime.startGeneration(chapter.id, {
    idempotencyKey: `gen-${workOfRun}-${String(chapterNo)}`,
  });
  await runtime.drain();
  const generation = await chapters.getGeneration(started.generationId);
  expect(generation?.status, '章节生成必须完成（召回失败只降级）').toBe('completed');
  expect(prompts).toHaveLength(1);
  return {
    prompt: prompts[0] as string,
    manifest: (generation?.contextManifest ?? {}) as {
      segments: { kind: string; count: number; sourceId: string | null }[];
    },
  };
}

function referenceSegment(
  manifest: { segments: { kind: string; count: number; sourceId: string | null }[] },
) {
  return manifest.segments.find((segment) => segment.kind === 'reference');
}

let runtimeNoEmbedding: ChapterRuntime;
let runtimeWithEmbedding: ChapterRuntime;

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-ref-recall-'));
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

  workId = await makeWork('参考书召回作品');
  bareWorkId = await makeWork('没有参考书的作品');
  // 实体路要求圣经里有名字：没有嵌入模型时，这一路是参考书召回的主通道。
  const bible = await db.pool.query<{ id: string }>(
    `INSERT INTO story_bible (work_id, version) VALUES ($1, 1) RETURNING id`,
    [workId],
  );
  const bibleId = bible.rows[0]?.id ?? '';
  await db.pool.query('INSERT INTO bible_characters (bible_id, name) VALUES ($1, $2)', [
    bibleId,
    '沈砚',
  ]);

  const dir = join(dataDir, 'books');
  await mkdir(dir, { recursive: true });
  for (const [name, text] of [
    ['a.txt', bookA()],
    ['b.txt', bookB()],
  ] as const) {
    const path = join(dir, name);
    await writeFile(path, new TextEncoder().encode(text));
    const imported = await importReferenceBook(repos, { workId, filePath: path, title: name });
    if (!imported.ok) throw new Error(`导入 ${name} 失败：${imported.code} ${imported.message}`);
    if (name === 'a.txt') refA = imported.refId;
    else refB = imported.refId;
    await embedRefChunks(asSqlDb(db.pool as never), {
      refId: imported.refId,
      provider: embedding,
      batchSize: 4,
      concurrency: 2,
    });
  }

  const config = { ...loadConfig(), fakeModel: false, dataDir };
  // 库里没有 kind='embedding' 的配置 → 运行时解析得到 null → 检索只剩词法+实体两路。
  runtimeNoEmbedding = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    vault,
    candidateFactory: candidates,
  });
  runtimeWithEmbedding = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    vault,
    candidateFactory: candidates,
    embedding,
  });
});

afterAll(async () => {
  await runtimeNoEmbedding?.drain();
  await runtimeWithEmbedding?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('① 无嵌入模型时的降级召回', () => {
  it('词法+实体两路仍能把参考书原文送进请求体，且标志块排在最前', async () => {
    const { prompt, manifest } = await runGenerate(runtimeNoEmbedding, workId, 2);
    expect(prompt).toContain('【参考书片段】');
    expect(prompt, '章纲里的短语应命中甲书分块').toContain(MARKER_A);
    const segment = referenceSegment(manifest);
    expect((segment?.count ?? 0), '参考书段条数应写进 manifest').toBeGreaterThan(0);
    expect(segment?.sourceId, '来源应是甲乙两本 id').toContain(refA);

    const outcome = await recallReferencePassages(
      { db: asSqlDb(db.pool as never), embedding: null },
      { refIds: [refA, refB], workId, query: MARKER_A },
    );
    expect(outcome.degraded, '无查询向量必须标降级，而不是假装三路跑过').toBe(true);
    expect(outcome.passages[0]?.content, '字面命中的块应排第一').toContain(MARKER_A);
  });
});

describe('② 有嵌入模型时的三路召回', () => {
  it('参考书段进请求体，priority 递减且条数不超组装器上限', async () => {
    const { prompt } = await runGenerate(runtimeWithEmbedding, workId, 3);
    expect(prompt).toContain('【参考书片段】');

    const outcome = await recallReferencePassages(
      { db: asSqlDb(db.pool as never), embedding },
      { refIds: [refA, refB], workId, query: `${MARKER_A}\n塔门开启` },
    );
    expect(outcome.passages.length).toBeLessThanOrEqual(12);
    expect(outcome.degraded).toBe(false);
    const priorities = outcome.passages.map((passage) => passage.priority);
    expect([...priorities].sort((a, b) => b - a)).toEqual(priorities);
    for (const passage of outcome.passages) {
      expect(passage.id).toBe(`ref-${passage.chunkId}`);
    }
  });
});

describe('③ 章节摘要粗召回（架构 §8.1 第一层）', () => {
  it('填了 summary 后粗召回选到候选章，目标块仍在结果里', async () => {
    await db.pool.query(
      `UPDATE ref_chapters rch SET summary = (
         SELECT left(rc.body, 120) FROM ref_chunks rc
          WHERE rc.ref_chapter_id = rch.id ORDER BY rc.idx LIMIT 1
       ) WHERE rch.ref_id = $1`,
      [refA],
    );
    const outcome = await recallReferencePassages(
      { db: asSqlDb(db.pool as never), embedding: null },
      { refIds: [refA, refB], workId, query: MARKER_A },
    );
    expect(outcome.coarseChapters, '有摘要的章应被粗召回选中').toBeGreaterThan(0);
    expect(outcome.passages.some((passage) => passage.content.includes(MARKER_A))).toBe(true);
  });

  it('长章纲查询靠词项命中摘要（整串永远不会是摘要的子串）', async () => {
    const longQuery = buildReferenceQuery({
      outline: `第 2 章 古塔\n事件：["沈砚入塔","${MARKER_A}"]\n钩子：塔门开启`,
    });
    const withoutTerms = await recallReferencePassages(
      { db: asSqlDb(db.pool as never), embedding: null },
      { refIds: [refA, refB], workId, query: longQuery },
    );
    const withTerms = await recallReferencePassages(
      { db: asSqlDb(db.pool as never), embedding: null },
      { refIds: [refA, refB], workId, query: longQuery, terms: [MARKER_A, '塔门开启'] },
    );
    expect(withoutTerms.coarseChapters, '整串匹配对长查询必然为 0').toBe(0);
    expect(withTerms.coarseChapters, '词项匹配应选出候选章').toBeGreaterThan(0);
  });
});

describe('④ 没有参考书时不阻塞生成', () => {
  it('空书作品生成照常完成，参考书段不写 manifest', async () => {
    const { prompt, manifest } = await runGenerate(runtimeNoEmbedding, bareWorkId, 2);
    expect(prompt).not.toContain('【参考书片段】');
    expect(referenceSegment(manifest)).toBeUndefined();
  });
});

describe('⑤ 参与融合的书集合（PRD FR-05「参考书数量」的执行位）', () => {
  it('refIds 收窄后另一本不进入结果；空集合直接不检索', async () => {
    const onlyB = await recallReferencePassages(
      { db: asSqlDb(db.pool as never), embedding: null },
      { refIds: [refB], workId, query: MARKER_A, terms: [MARKER_A] },
    );
    expect(onlyB.refIds.every((id) => id === refB), '命中只能来自被允许的那本').toBe(true);
    expect(onlyB.passages.some((passage) => passage.content.includes(MARKER_A))).toBe(false);

    const none = await recallReferencePassages(
      { db: asSqlDb(db.pool as never), embedding: null },
      { refIds: [], workId, query: MARKER_A },
    );
    expect(none.passages).toEqual([]);
  });

  it('ref_count 限制实际参与的本数（超出上限的书不参与，程序不替用户改开关）', async () => {
    await authoring.updateWorkSettings(workId, { refCount: 1 });
    const ids = await authoring.listParticipatingRefIds(workId);
    expect(ids).toHaveLength(1);
    expect(ids[0], '按导入顺序取前 N 本').toBe(refA);

    await authoring.updateWorkSettings(workId, { refCount: 3 });
    const widened = await authoring.listParticipatingRefIds(workId);
    expect(widened).toHaveLength(2);

    // 关掉一本：集合立刻变窄，生成期召回不再看到它
    await authoring.setRefParticipate(workId, refB, false);
    const afterOff = await authoring.listParticipatingRefIds(workId);
    expect(afterOff).toEqual([refA]);
    const outcome = await recallReferencePassages(
      { db: asSqlDb(db.pool as never), embedding: null },
      { refIds: afterOff, workId, query: MARKER_B, terms: [MARKER_B] },
    );
    expect(outcome.passages.some((passage) => passage.content.includes(MARKER_B))).toBe(false);
    await authoring.setRefParticipate(workId, refB, true);
  });
});

describe('⑥ 重排层（召回 50 → 重排 → top-12）', () => {
  const scope = () => ({ db: asSqlDb(db.pool as never), embedding });

  it('注入重排器后顺序由重排分数决定，reranked=true', async () => {
    const outcome = await recallReferencePassages(
      {
        ...scope(),
        // 把「含 MARKER_B 的块」打满分、其余 0 分：顺序必须由 cross-encoder 说了算
        rerank: {
          name: 'fake',
          model: 'fake',
          rerank: async ({ documents }) =>
            documents.map((doc, index) => ({
              index,
              score: doc.includes(MARKER_B) ? 1 : 0,
            })),
        },
      },
      { refIds: [refA, refB], workId, query: `${MARKER_A}\n塔门开启` },
    );
    expect(outcome.reranked).toBe(true);
    expect(outcome.passages[0]?.content).toContain(MARKER_B);
    // 仍然受组装器上限约束
    expect(outcome.passages.length).toBeLessThanOrEqual(12);
  });

  it('重排报错/超时 → 回退 RRF 顺序、留痕，且不抛错', async () => {
    const plain = await recallReferencePassages(scope(), {
      refIds: [refA, refB],
      workId,
      query: `${MARKER_A}\n塔门开启`,
    });
    const failed = await recallReferencePassages(
      {
        ...scope(),
        rerank: {
          name: 'broken',
          model: 'broken',
          rerank: async () => {
            throw new Error('connect ECONNREFUSED 127.0.0.1:8080');
          },
        },
      },
      { refIds: [refA, refB], workId, query: `${MARKER_A}\n塔门开启` },
    );
    expect(failed.reranked).toBe(false);
    expect(failed.note).toContain('重排失败');
    expect(failed.passages.map((passage) => passage.chunkId)).toEqual(
      plain.passages.map((passage) => passage.chunkId),
    );
  });
});
