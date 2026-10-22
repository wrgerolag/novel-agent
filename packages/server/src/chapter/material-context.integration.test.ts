/**
 * S3-UI-02 链路级验收：素材真的进发给模型的请求，且优先级低于作品档案（FR-20）。
 *
 * 断言对象是 ChatRequest 正文，不是落库字段——上下文类需求只看 manifest/哈希会漏掉
 * 「组装了但没发送」这一类缺陷（S3-UI-01 期间已踩过一次）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  type ChatRequest,
  type ChunkHandler,
  type FailoverCandidate,
} from '@novel/ai-engine';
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
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('material-context-it', 'error');
const WRITER_TEXT = '河风掀开半页稿纸，她把玉佩按在灯下看。'.repeat(40);

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let dataDir = '';
let workId = '';
let chapterId = '';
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

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-material-context-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();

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

  const work = await authoring.createWork({ title: '素材注入作品' });
  workId = work.work.id;
  await authoring.putAppSettings({ exfiltrationAck: true });

  const l0 = await authoring.createOutline({
    workId,
    level: 'L0',
    payload: {
      genre: '悬疑',
      theme: '记忆',
      centralConflict: '追查一封信',
      ending: '保留真实',
      pov: '第三人称',
      pacing: '慢热',
      lengthTarget: '5 万字',
      mainCharacters: ['她'],
      worldHook: '旧档案馆',
      sellingPoint: '信与灯影',
    },
  });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({ workId, level: 'L1', parentId: l0.id, payload: { volumes: [{ no: 1 }] } });
  await authoring.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    chapters: [{ chapterNo: 1, title: '灯下' }],
  });
  await authoring.confirmOutline(l2.id);
  chapterId = (await chapters.createChapter({ workId, chapterNo: 1 })).id;

  const bible = await db.pool.query<{ id: string }>(
    'INSERT INTO story_bible (work_id, version) VALUES ($1, 1) RETURNING id',
    [workId],
  );
  await db.pool.query('INSERT INTO bible_characters (bible_id, name, role, traits) VALUES ($1, $2, $3, $4)', [
    bible.rows[0]?.id as string,
    '她',
    '主角',
    '随身带玉佩',
  ]);

  await authoring.createMaterial({
    workId,
    kind: 'excerpt',
    title: '玉佩的刻痕',
    content: '玉佩内侧有一枚被指甲磨平的编号。',
    tags: ['道具', '开场'],
    source: { from: '参考书《旧档钩沉》第 3 章', refId: 'ref-1' },
  });
  await authoring.createMaterial({
    workId,
    kind: 'idea',
    title: '灯的用法',
    content: '把灯芯爆响用作章节收束的提示音。',
    tags: ['节奏'],
  });

  runtime = createChapterRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    candidateFactory: candidates,
  });
});

afterAll(async () => {
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S3-UI-02 素材注入链路', () => {
  it('素材带标签与来源进入请求，且排在设定圣经之后', async () => {
    const started = await runtime.startGeneration(chapterId, { idempotencyKey: 'material-1' });
    await runtime.drain();
    const generation = await chapters.getGeneration(started.generationId);
    expect(generation?.status, '生成应完成').toBe('completed');
    expect(prompts).toHaveLength(1);

    const prompt = prompts[0] as string;
    expect(prompt).toContain('【灵感素材】');
    expect(prompt).toContain('素材「玉佩的刻痕」（标签：道具、开场）：玉佩内侧有一枚被指甲磨平的编号。［来源：参考书《旧档钩沉》第 3 章］');
    expect(prompt).toContain('素材「灯的用法」（标签：节奏）');
    // 优先级低于作品档案：圣经段先出现。
    expect(prompt.indexOf('【设定圣经】')).toBeLessThan(prompt.indexOf('【灵感素材】'));

    // manifest 与实际发送同源：material 段在 manifest 里且排在 bible 之后。
    const manifest = (generation?.contextManifest ?? {}) as {
      segments: { kind: string; count: number; priority: number; trimmed: boolean }[];
    };
    const material = manifest.segments.find((segment) => segment.kind === 'material');
    const bible = manifest.segments.find((segment) => segment.kind === 'bible');
    expect(material?.count).toBe(2);
    expect(bible).toBeDefined();
    expect((material?.priority ?? 0)).toBeGreaterThan(bible?.priority ?? 0);
  });

  it('仿写强度决定 L5 内置兜底条数（light=8 / heavy=15），不再是停在设置页的死字段', async () => {
    const l5Items = (prompt: string): number => {
      const start = prompt.indexOf('负面清单（只约束文学表达层）：');
      if (start < 0) return -1;
      return prompt.slice(start).split('\n').filter((line) => /^\d+\. /u.test(line)).length;
    };

    for (const [strength, expected] of [['light', 8], ['heavy', 15]] as const) {
      await authoring.updateWorkSettings(workId, { imitationStrength: strength });
      const no = strength === 'light' ? 3 : 4;
      const chapter = await chapters.createChapter({ workId, chapterNo: no, title: `强度章 ${no}` });
      const outline = await authoring.createOutline({
        workId,
        level: 'L2',
        parentId: null,
        chapters: [{ chapterNo: no, title: `强度章 ${no}` }],
      });
      await authoring.confirmOutline(outline.id);
      prompts.length = 0;
      const started = await runtime.startGeneration(chapter.id, { idempotencyKey: `l5-${strength}` });
      await runtime.drain();
      const generation = await chapters.getGeneration(started.generationId);
      expect(generation?.status, `${strength} 档应完成生成`).toBe('completed');
      expect(l5Items(prompts[0] ?? ''), strength).toBe(expected);
      // 生成记录要能回溯到具体是哪一档 L5（版本 id 带变体名）。
      const versions = (generation?.promptVersions ?? {}) as Record<string, string>;
      expect(versions.L5).toBe(strength === 'light' ? 'builtin-l5:basic' : 'builtin-l5:strong');
    }
  });

  it('没有素材时请求里不出现素材段（不给模型添噪声）', async () => {
    const secondChapter = await chapters.createChapter({ workId, chapterNo: 2, title: '空素材章' });
    const second = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: null,
      chapters: [{ chapterNo: 2, title: '空素材章' }],
    });
    await authoring.confirmOutline(second.id);
    for (const material of (await authoring.listMaterials({ workId, limit: 20 })).items) {
      await authoring.deleteMaterial(material.id);
    }
    prompts.length = 0;
    const started = await runtime.startGeneration(secondChapter.id, { idempotencyKey: 'material-2' });
    await runtime.drain();
    // 删空素材后本章仍要正常生成（少一段不是失败条件）。
    const generation = await chapters.getGeneration(started.generationId);
    expect(generation?.status).toBe('completed');
    expect(prompts.length).toBeGreaterThan(0);
    expect((prompts[0] ?? '')).not.toContain('【灵感素材】');
  });
});
