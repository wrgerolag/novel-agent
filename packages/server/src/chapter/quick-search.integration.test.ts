/**
 * S3-UI-01 后端侧验收：#18 编辑设定 → 复制新圣经版本 → 后续生成读到新值。
 *
 * 「仅对后续章节生效」不是文案：已生成章节的正文不回改，
 * 但下一次 buildGenerationInput 必须取到最新圣经。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  type ChatGateway,
  type ChatRequest,
  type ChunkHandler,
  type FailoverCandidate,
} from '@novel/ai-engine';
import {
  MemoryVault,
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('quick-search-it', 'error');
const WRITER_TEXT = '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。'.repeat(24);

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let dataDir = '';
let workId = '';
let writerId = '';
let chapterOne = '';
let chapterTwo = '';
let characterId = '';
const prompts: string[] = [];

function candidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    Array.from({ length: 12 }, () => ({ text: WRITER_TEXT, tokensIn: 900, tokensOut: 500 })),
    { model: 'writer-fast', provider: 'fake' },
  );
  // 记录每次生成的提示词，用来断言「新值进了下一次生成」；onChunk 必须透传，否则流式回调丢失。
  const recorder: ChatGateway = {
    provider: gateway.provider,
    model: gateway.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      prompts.push(request.messages.map((message) => message.content).join('\n'));
      return gateway.streamChat(request, onChunk);
    },
  };
  return [{ gateway: recorder, modelId: writerId, modelName: 'writer-fast', mode: 'byok' }];
}

async function generationFailure(generationId: string): Promise<string> {
  const row = await chapters.getGeneration(generationId);
  return row === null ? 'generation 不存在' : `${row.status}/${row.errorCode ?? 'null'}`;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-quick-search-'));
  repos = createRepositories(db.pool as unknown as import('@novel/storage').PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();

  const writer = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'writer-fast',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '6666',
    capabilities: { stream: true },
    status: 'verified',
    priority: 10,
  });
  writerId = writer.id;
  await vault.set(writerId, 'sk-writer', 'fake');

  const work = await authoring.createWork({ title: '速查生效作品' });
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
      lengthTarget: '8 万字',
      mainCharacters: ['林晚'],
      worldHook: '记忆可存档',
      sellingPoint: '档案馆悬疑',
    },
  });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({ workId, level: 'L1', parentId: l0.id, payload: { volumes: [{ no: 1 }] } });
  await authoring.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    chapters: [
      { chapterNo: 1, title: '雨停之后' },
      { chapterNo: 2, title: '第二封信' },
    ],
  });
  await authoring.confirmOutline(l2.id);

  chapterOne = (await chapters.createChapter({ workId, chapterNo: 1 })).id;
  chapterTwo = (await chapters.createChapter({ workId, chapterNo: 2 })).id;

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

describe('S3-UI-01 设定速查的后端生效路径', () => {
  it('首次生成读到旧特质', async () => {
    const bible = await db.pool.query<{ id: string }>(
      "INSERT INTO story_bible (work_id, version) VALUES ($1, 1) RETURNING id",
      [workId],
    );
    const bibleId = bible.rows[0]?.id as string;
    const inserted = await db.pool.query<{ id: string }>(
      "INSERT INTO bible_characters (bible_id, name, role, identity, traits) VALUES ($1, '林晚', '主角', '档案员', '执拗') RETURNING id",
      [bibleId],
    );
    characterId = inserted.rows[0]?.id as string;

    const started = await runtime.startGeneration(chapterOne, { idempotencyKey: 'qs-1' });
    await runtime.drain();
    expect(await generationFailure(started.generationId), '第一次生成应完成').toBe('completed/null');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('【设定圣经】\n人物 林晚：主角 / 档案员 / 执拗');
  });

  it('#18 保存设定后复制新圣经版本，第二次生成读到新值且旧章正文不回改', async () => {
    const before = await authoring.getLatestBible(workId);
    expect(before?.version).toBe(1);

    // 返回值是 {bible, entity}；且整棵圣经按版本复制，实体 id 会变（新版本另起一套行）。
    const updated = (await authoring.updateBibleEntity(workId, 'characters', characterId, {
      traits: '执拗，不肯认账，随身带玉佩',
    })) as unknown as { bible: { version: number }; entity: Record<string, unknown> };
    expect(updated.bible.version).toBe(2);
    expect(updated.entity.traits).toBe('执拗，不肯认账，随身带玉佩');

    const after = await authoring.getLatestBible(workId);
    expect(after?.version).toBe(2);
    const copied = after?.characters.find((item) => item.name === '林晚');
    expect(copied?.traits).toBe('执拗，不肯认账，随身带玉佩');
    // 旧 id 不再属于最新圣经：这就是保存后必须重新检索取新 id 的原因。
    expect(after?.characters.some((item) => item.id === characterId)).toBe(false);

    await runtime.startGeneration(chapterTwo, { idempotencyKey: 'qs-2' });
    await runtime.drain();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('【设定圣经】\n人物 林晚：主角 / 档案员 / 执拗，不肯认账，随身带玉佩');
    // 旧特质值不再出现（新圣经版本已覆盖）。
    expect(prompts[1]).not.toContain('/ 执拗\n');

    // 「仅对后续章节生效」：第一章正文仍是第一次生成的产物，没有被回写。
    const first = await chapters.getChapterDetail(chapterOne);
    expect(first?.currentVersion?.body).toBe(WRITER_TEXT);
  });
});
