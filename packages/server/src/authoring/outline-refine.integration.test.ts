/**
 * 大纲修订真库集成测试（PG 5433 + FakeGateway）。
 *
 * 覆盖：修订请求带当前大纲/建议/参考书；kind=refine 与 base_outline_id 落库；
 * 采用生成新草稿并让 L1 失效；放弃不新增大纲版本。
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

const logger = createLogger('outline-refine-it', 'error');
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
const FEEDBACK = '把主题改得更冷峻，并补强第一章的钩子。';

let db: TestDb;
let authoring: ReturnType<typeof createAuthoringStore>;
let runtime: ReturnType<typeof createAuthoringRuntime>;
let workId = '';
let l0Id = '';
let l1Id = '';
let refId = '';
const requests: ChatRequest[] = [];

function refineTurn(theme: string): { text: string } {
  return {
    text: JSON.stringify({
      payload: { ...L0, theme },
      chapters: [],
      warnings: theme === '记忆与身份·修订' ? ['保留了原有结局方向。'] : [],
    }),
  };
}

function expandTurn(): { text: string } {
  return {
    text: JSON.stringify({
      payload: {
        volumes: [
          { no: 1, title: '第一卷', coreEvent: '档案出现', chapterFrom: 1, chapterTo: 12, goal: '建立悬念' },
        ],
      },
      chapters: [],
      warnings: [],
    }),
  };
}

beforeAll(async () => {
  db = await withTestDb();
  authoring = createAuthoringStore(db.pool as never);
  const work = await authoring.createWork({ title: '大纲修订作品', genre: '悬疑' });
  workId = work.work.id;
  await authoring.putAppSettings({ exfiltrationAck: true });

  const l0 = await authoring.createOutline({ workId, level: 'L0', payload: L0 });
  l0Id = l0.id;
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ no: 1, title: '上卷', chapterFrom: 1, chapterTo: 12 }] },
  });
  l1Id = l1.id;
  await authoring.confirmOutline(l1.id);

  const ref = await db.pool.query<{ id: string }>(
    `INSERT INTO refs (title, format, file_path, file_hash, status)
     VALUES ('参考书乙', 'txt', '/tmp/ref-b.txt', 'outline-refine-ref-b', 'ready')
     RETURNING id`,
  );
  refId = ref.rows[0]?.id ?? '';
  expect(refId).not.toBe('');
  await db.pool.query('INSERT INTO work_refs (work_id, ref_id, participate) VALUES ($1,$2,true)', [
    workId,
    refId,
  ]);
  await authoring.createArchive(workId, {
    refId,
    sourceKind: 'reference',
    plotSummary: '档案员在记忆档案馆里发现自己的档案。',
    characters: [{ name: '林晚', aliases: [], role: '主角', identity: '档案员', traits: null, speech: null, firstChapterNo: 1, confidence: 0.9, evidence: null }],
    world: [{ name: '档案馆', rule: '记忆可实体化', taboo: null, evidence: null }],
    style: null,
  });

  const raw = createFakeGateway([
    refineTurn('记忆与身份·修订'),
    refineTurn('记忆与身份·二次'),
    expandTurn(),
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
    config: { ...loadConfig(), fakeModel: false, dataDir: join(tmpdir(), 'novel-outline-refine') },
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

describe('大纲 AI 修改与细化', () => {
  it('按建议生成修订稿：请求带当前大纲/建议/参考书，采用后 L1 失效', async () => {
    const started = await runtime.startOutlineRefinement(l0Id, {
      feedback: FEEDBACK,
      mode: 'elaborate',
      refIds: [refId],
    });
    await runtime.drain();
    const batch = await authoring.getLatestOutlineRefinement(l0Id);
    expect(batch?.id).toBe(started.batchId);
    expect(batch?.kind).toBe('refine');
    expect(batch?.baseOutlineId).toBe(l0Id);
    expect(batch?.level).toBe('L0');
    expect(batch?.candidates).toHaveLength(1);
    expect(batch?.candidates[0]?.payload?.['theme']).toBe('记忆与身份·修订');
    expect(requests).toHaveLength(1);
    const sent = requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(sent).toContain(FEEDBACK);
    expect(sent).toContain('记忆与身份');
    expect(sent).toContain('参考书乙');
    expect(sent).toContain('修改并细化');

    const adopted = await runtime.selectOutlineCandidate(batch?.id ?? '', 1);
    expect(adopted.outline.level).toBe('L0');
    expect(adopted.outline.status).toBe('draft');
    expect(adopted.outline.payload?.['theme']).toBe('记忆与身份·修订');
    const l1 = await authoring.getOutline(l1Id);
    expect(l1?.status).toBe('invalidated');
  });

  it('只补全模式可留空；放弃修订稿不新增大纲版本', async () => {
    const currentL0 = (await authoring.listOutlines(workId, 'L0')).find((item) => item.status === 'draft');
    expect(currentL0).toBeDefined();
    const before = (await authoring.listOutlines(workId, 'L0')).length;
    const started = await runtime.startOutlineRefinement(currentL0?.id ?? '', {
      mode: 'complete',
    });
    await runtime.drain();
    const batch = await authoring.getLatestOutlineRefinement(currentL0?.id ?? '');
    expect(batch?.id).toBe(started.batchId);
    expect(batch?.status).toBe('proposed');
    const discarded = await runtime.discardOutlineCandidate(batch?.id ?? '');
    expect(discarded.status).toBe('expired');
    const after = (await authoring.listOutlines(workId, 'L0')).length;
    expect(after).toBe(before);
    await expect(runtime.selectOutlineCandidate(batch?.id ?? '', 1)).rejects.toThrow(/失效/);
  });

  it('已确认 L0 展开到 L1：候选落库、采用生成 L1 草稿并可确认', async () => {
    const currentL0 = (await authoring.listOutlines(workId, 'L0')).find((item) => item.status === 'draft');
    expect(currentL0).toBeDefined();
    await authoring.confirmOutline(currentL0?.id ?? '');
    requests.length = 0;
    const started = await runtime.startOutlineExpansion(currentL0?.id ?? '', {
      feedback: '先交代档案馆规则。',
      refIds: [refId],
    });
    await runtime.drain();
    const batch = await authoring.getLatestOutlineExpansion(currentL0?.id ?? '');
    expect(batch?.id).toBe(started.batchId);
    expect(batch?.kind).toBe('expand');
    expect(batch?.level).toBe('L1');
    expect(batch?.baseOutlineId).toBe(currentL0?.id);
    expect(batch?.parentOutlineId).toBe(currentL0?.id);
    expect(batch?.candidates).toHaveLength(1);
    expect(batch?.candidates[0]?.payload?.['volumes']).toHaveLength(1);
    const sent = requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(sent).toContain('先交代档案馆规则。');
    expect(sent).toContain('记忆与身份·修订');
    expect(sent).toContain('参考书乙');
    expect(sent).toContain('L1');

    const adopted = await runtime.selectOutlineCandidate(batch?.id ?? '', 1);
    expect(adopted.outline.level).toBe('L1');
    expect(adopted.outline.status).toBe('draft');
    expect(adopted.outline.parentId).toBe(currentL0?.id);
    const confirmed = await authoring.confirmOutline(adopted.outline.id);
    expect(confirmed.status).toBe('confirmed');
  });
});
