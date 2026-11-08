/**
 * 大纲候选真库集成测试（PG 5433 + FakeGateway，0 次真实网络）。
 *
 * 覆盖：参考书档案/提示词确实进入模型请求；3 份候选落库；采用生成 L0 草稿；
 * 重复采用 409；L1 候选读取上一级已确认 L0。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  createHashEmbeddingProvider,
  type ChatRequest,
  type ChunkHandler,
} from '@novel/ai-engine';
import { createAuthoringStore, type PgPool } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthoringRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('outline-candidates-it', 'error');

const L0 = {
  genre: '悬疑',
  theme: '记忆与身份',
  centralConflict: '档案员追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '慢热',
  lengthTarget: '80 万字',
  mainCharacters: ['林晚', '周沉'],
  worldHook: '记忆可以实体化存档',
  sellingPoint: '档案员视角的悬疑',
};

const PROMPT = '写一个档案员追查被机构篡改记忆的冷峻悬疑长篇。';

let db: TestDb;
let authoring: ReturnType<typeof createAuthoringStore>;
let runtime: ReturnType<typeof createAuthoringRuntime>;
let workId = '';
const requests: ChatRequest[] = [];

function l0Turn(theme: string): { text: string } {
  return {
    text: JSON.stringify({
      payload: { ...L0, theme },
      chapters: [],
    }),
  };
}

function l1Turn(theme: string): { text: string } {
  return {
    text: JSON.stringify({
      payload: {
        volumes: [
          { no: 1, title: `${theme}·上`, coreEvent: '档案馆出现第一份假档案', chapterFrom: 1, chapterTo: 12 },
          { no: 2, title: `${theme}·下`, coreEvent: '追到记忆黑市', chapterFrom: 13, chapterTo: 24 },
        ],
      },
      chapters: [],
    }),
  };
}

beforeAll(async () => {
  db = await withTestDb();
  authoring = createAuthoringStore(db.pool as never);
  const work = await authoring.createWork({ title: '候选大纲作品', genre: '悬疑' });
  workId = work.work.id;
  await authoring.putAppSettings({ exfiltrationAck: true });

  const ref = await db.pool.query<{ id: string }>(
    `INSERT INTO refs (title, format, file_path, file_hash, status)
     VALUES ('参考书甲', 'txt', '/tmp/ref-a.txt', 'outline-candidate-ref-a', 'ready')
     RETURNING id`,
  );
  const refId = ref.rows[0]?.id ?? '';
  expect(refId).not.toBe('');
  await db.pool.query('INSERT INTO work_refs (work_id, ref_id, participate) VALUES ($1,$2,true)', [
    workId,
    refId,
  ]);
  await authoring.createArchive(workId, {
    refId,
    sourceKind: 'reference',
    plotSummary: '一个档案员追查被机构篡改的记忆，最后发现自己的身份也是档案的一部分。',
    characters: [
      { name: '林晚', aliases: [], role: '主角', identity: '档案员', traits: '冷静', speech: null, firstChapterNo: 1, confidence: 0.9, evidence: null },
      { name: '周沉', aliases: [], role: '对手', identity: '档案馆主任', traits: '温和', speech: null, firstChapterNo: 1, confidence: 0.8, evidence: null },
    ],
    world: [{ name: '记忆档案馆', rule: '记忆可以实体化存档并被改写', taboo: '不能读取自己的档案', evidence: null }],
    style: {
      avgSentenceLen: 18,
      sentenceCv: 0.4,
      dialogueRatio: 0.3,
      metaphorDensity: null,
      idiomDensity: null,
      pov: '第三人称限知',
      paragraphRhythm: '短段推进',
      features: ['短句', '少成语'],
      samples: [],
    },
  });

  const raw = createFakeGateway([
    l0Turn('主题甲'),
    l0Turn('主题乙'),
    l0Turn('主题丙'),
    l1Turn('卷纲甲'),
    l1Turn('卷纲乙'),
  ]);
  const gateway = {
    provider: raw.provider,
    model: raw.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      requests.push(request);
      return raw.streamChat(request, onChunk);
    },
  };
  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir: join(tmpdir(), 'novel-outline-candidates') },
    logger,
    pool: db.pool as unknown as PgPool,
    gatewayFactory: () => gateway,
    embedding: createHashEmbeddingProvider(),
  });
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
});

describe('大纲候选（参考书 + 提示词）', () => {
  it('生成 3 份 L0 候选：请求带参考书/提示词，候选落库', async () => {
    const started = await runtime.startOutlineCandidates(workId, {
      level: 'L0',
      count: 3,
      prompt: PROMPT,
    });
    await runtime.drain();
    const batch = await authoring.getLatestOutlineCandidateBatch(workId, 'L0');
    expect(batch?.id).toBe(started.batchId);
    expect(batch?.status).toBe('proposed');
    expect(batch?.candidates).toHaveLength(3);
    expect(batch?.candidates.map((item) => item.payload?.['theme'])).toEqual([
      '主题甲',
      '主题乙',
      '主题丙',
    ]);
    expect(requests).toHaveLength(3);
    const sent = requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(sent).toContain(PROMPT);
    expect(sent).toContain('参考书甲');
    expect(sent).toContain('记忆档案馆');
    expect(sent).toContain('稳健商业向');
    expect(sent).toContain('L0');

    // 大纲族第一次真的进了成本账本（此前候选/修订/展开都不写 usage_ledger，
    // 成本看板对它们完全瞎）。三次调用 → 三条 writer 账。
    const ledger = await db.pool.query<{ n: number; tokens_in: number; tokens_out: number }>(
      `SELECT count(*)::int AS n,
              coalesce(sum(tokens_in), 0)::int AS tokens_in,
              coalesce(sum(tokens_out), 0)::int AS tokens_out
         FROM usage_ledger WHERE work_id = $1 AND role = 'writer'`,
      [workId],
    );
    expect(ledger.rows[0]?.n).toBe(3);
    expect(ledger.rows[0]?.tokens_in ?? 0).toBeGreaterThan(0);
    expect(ledger.rows[0]?.tokens_out ?? 0).toBeGreaterThan(0);
  });

  it('采用第 2 份 → 生成 L0 草稿；重复采用 409', async () => {
    const batch = await authoring.getLatestOutlineCandidateBatch(workId, 'L0');
    expect(batch).not.toBeNull();
    const adopted = await runtime.selectOutlineCandidate(batch?.id ?? '', 2);
    expect(adopted.outline.level).toBe('L0');
    expect(adopted.outline.status).toBe('draft');
    expect(adopted.outline.payload?.['theme']).toBe('主题乙');
    expect(adopted.batch.status).toBe('selected');
    expect(adopted.batch.selectedOrdinal).toBe(2);

    const outlines = await authoring.listOutlines(workId, 'L0');
    expect(outlines.some((item) => item.id === adopted.outline.id)).toBe(true);

    await expect(runtime.selectOutlineCandidate(batch?.id ?? '', 1)).rejects.toThrow(/已采用/);
  });

  it('确认 L0 后可生成 L1 候选：请求带上一级大纲', async () => {
    const l0 = (await authoring.listOutlines(workId, 'L0')).find((item) => item.status === 'draft');
    expect(l0).toBeDefined();
    await authoring.confirmOutline(l0?.id ?? '');

    requests.length = 0;
    const started = await runtime.startOutlineCandidates(workId, {
      level: 'L1',
      count: 2,
      prompt: PROMPT,
    });
    await runtime.drain();
    const batch = await authoring.getLatestOutlineCandidateBatch(workId, 'L1');
    expect(batch?.id).toBe(started.batchId);
    expect(batch?.candidates).toHaveLength(2);
    expect(requests).toHaveLength(2);
    const sent = requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(sent).toContain('主题乙');
    expect(sent).toContain('L1');
    expect(
      (batch?.candidates[0]?.payload?.['volumes'] as readonly Record<string, unknown>[] | undefined)?.[0]?.['title'],
    ).toBe('卷纲甲·上');

    const adopted = await runtime.selectOutlineCandidate(batch?.id ?? '', 1);
    expect(adopted.outline.level).toBe('L1');
    expect(adopted.outline.parentId).toBe(l0?.id);
  });
});