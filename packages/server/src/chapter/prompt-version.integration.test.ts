/**
 * 提示词版本库 / 回滚 / 按模型校准 / A-B 真库集成测试（S2-AI-02）。
 *
 * 验收：
 * - 改模板 → 新版本，current 切换；历史生成仍保存当时的 prompt_versions_json + bundleHash；
 * - 回滚 → 后续生成使用旧版本；
 * - 同章两版本生成 → 可对比、可选用（写 prompt_ab_tests.chosen）；
 * - 按模型校准的 temperature 传到网关请求。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import {
  type ChatGateway,
  type ChatRequest,
  type ChatResult,
  type FailoverCandidate,
} from '@novel/ai-engine';
import {
  L4_FUSION_PLAN_TEMPLATE_V1,
  L4_SEQUEL_RECAP_TEMPLATE_V1,
  L4_SEQUEL_SUMMARY_TEMPLATE_V1,
  L4_SEQUEL_THREADS_TEMPLATE_V1,
} from '@novel/prompt-kit';
import {
  createAuthoringStore,
  createChapterStore,
  createPromptStore,
  createRepositories,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { promptRoutes } from '../routes/prompt.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('prompt-it', 'error');
const WRITER_TEXT = [
  '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉，纸角在袖口里硌着手腕。',
  '她坐下。',
  '茶凉了，她也没喝一口，只是把那张借阅单翻来覆去地看了好几遍，像是要从字缝里看出点别的什么来。',
].join('').repeat(60);

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let prompts: ReturnType<typeof createPromptStore>;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';

let writerId = '';
let workId = '';
let chapterIds: string[] = [];
const writerRequests: ChatRequest[] = [];

/** 根据 L4 版本标记返回不同正文（用于 A/B 对比）。 */
function writerGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'writer-fast',
    async streamChat(request: ChatRequest): Promise<ChatResult> {
      writerRequests.push(request);
      const text = request.messages.map((message) => message.content).join('\n');
      const body = text.includes('版本甲')
        ? '甲版本正文。'.repeat(180)
        : text.includes('版本乙')
          ? '乙版本正文。'.repeat(180)
          : WRITER_TEXT;
      return {
        text: body,
        usage: { tokensIn: 100, tokensOut: 50, cacheHitInputTokens: 10 },
        finishReason: 'stop',
        model: 'writer-fast',
        ttftMs: null,
        durationMs: 1,
      };
    },
  };
}

function candidates(): readonly FailoverCandidate[] {
  return [{ gateway: writerGateway(), modelId: writerId, modelName: 'writer-fast', mode: 'byok' }];
}

async function createWork(title: string, chapterCount: number): Promise<string> {
  const work = await authoring.createWork({ title });
  await db.pool.query(
    `INSERT INTO outlines (work_id, level, status, payload_json, confirmed_at)
     VALUES ($1, 'L2', 'confirmed', '{"chapters":[]}'::jsonb, now())`,
    [work.work.id],
  );
  for (let no = 1; no <= chapterCount; no += 1) {
    const chapter = await chapters.createChapter({ workId: work.work.id, chapterNo: no });
    chapterIds.push(chapter.id);
  }
  return work.work.id;
}

async function generate(chapterId: string): Promise<string> {
  const started = await runtime.startGeneration(chapterId, {});
  await runtime.drain();
  return started.generationId;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-prompt-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  prompts = createPromptStore(db.pool as never);

  writerId = (
    await repos.models.create({
      mode: 'byok',
      provider: 'fake',
      kind: 'chat',
      modelName: 'writer-fast',
      baseUrl: 'https://example.invalid/v1',
      keyLast4: '2222',
      capabilities: { stream: true },
      status: 'verified',
      priority: 10,
    })
  ).id;
  await repos.prices.upsert({
    modelName: 'writer-fast',
    inputPer1mMicro: 2_000_000n,
    outputPer1mMicro: 4_000_000n,
  });

  await authoring.putAppSettings({ exfiltrationAck: true });
  workId = await createWork('提示词版本作品', 4);

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    candidateFactory: candidates,
    promptStore: prompts,
  });
  app = Fastify({ logger: false });
  await app.register(promptRoutes, { prefix: '/api/v1', runtime, logger });
  await app.ready();
});

afterAll(async () => {
  await runtime.drain();
  await app.close();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-AI-02 提示词版本库', () => {
  it('内置模板已播种：七层主模板 + L4 的任务模板（章纲/候选/修订/展开/续写/三种局部建议）', async () => {
    const view = (await runtime.listPrompts(workId)) as {
      items: {
        key: string;
        layer: string;
        currentVersion: { versionNo: number; content?: string } | null;
        versions: unknown[];
      }[];
    };
    const keys = view.items.map((item) => item.key).sort();
    expect(keys).toEqual([
      'L1.system',
      'L2.style',
      'L3.samples',
      'L4.chapter_draft',
      'L4.continuation',
      'L4.fusion_plan',
      'L4.outline',
      'L4.outline_candidates',
      'L4.outline_expand',
      'L4.outline_refine',
      'L4.sequel_recap',
      'L4.sequel_summary',
      'L4.sequel_threads',
      'L4.suggest_add_action',
      'L4.suggest_next_beats',
      'L4.suggest_rewrite_dialogue',
      'L5.negative',
      'L6.detection',
      'L7.eval',
    ]);
    // 0047 播种的四条（续写三条 + 仿写一条）：库里的正文必须与内置常量**逐字一致**，
    // 否则"库优先、常量兜底"两条路径会跑出两套提示词，A/B 与回滚都失去意义。
    const seeded: Readonly<Record<string, string>> = {
      'L4.sequel_summary': L4_SEQUEL_SUMMARY_TEMPLATE_V1,
      'L4.sequel_threads': L4_SEQUEL_THREADS_TEMPLATE_V1,
      'L4.sequel_recap': L4_SEQUEL_RECAP_TEMPLATE_V1,
      'L4.fusion_plan': L4_FUSION_PLAN_TEMPLATE_V1,
    };
    for (const [key, content] of Object.entries(seeded)) {
      const item = view.items.find((entry) => entry.key === key);
      expect(item?.currentVersion?.versionNo, `${key} 首播种应为 v1`).toBe(1);
      expect(item?.currentVersion?.content, `${key} 与内置常量逐字一致`).toBe(content);
    }
    for (const item of view.items) {
      expect(item.currentVersion, `${item.key} 必须有生效版本`).not.toBeNull();
      expect(item.versions.length).toBeGreaterThanOrEqual(1);
    }
    // 四个大纲模板：0039 补「一律简体中文 + 单章 4000 字」、0040 去公式化 → v3；
    // 0041 补 L0 字段形状 → 三条升 v4（展开模板不写 L0 payload，仍 v3）；
    // 0042 把 L0 的字段清单换成 JSON 骨架（本地小模型稳定漏 pacing/lengthTarget）→ 候选/修订升 v5。
    // 只新增版本不删历史，所以这里钉当前版本号与当前内容。
    const outlineVersions: Readonly<Record<string, number>> = {
      'L4.outline': 4,
      'L4.outline_candidates': 5,
      'L4.outline_refine': 5,
      'L4.outline_expand': 3,
    };
    for (const [key, expectedVersion] of Object.entries(outlineVersions)) {
      const item = view.items.find((entry) => entry.key === key);
      expect(item?.currentVersion?.versionNo, `${key} 当前应为 v${String(expectedVersion)}`).toBe(expectedVersion);
      expect(item?.currentVersion?.content).toContain('简体中文');
      expect(item?.currentVersion?.content).toContain('4000');
    }
    // 0040 去套路化：续写与下文走向建议各升一版。
    for (const key of ['L4.continuation', 'L4.suggest_next_beats']) {
      const item = view.items.find((entry) => entry.key === key);
      expect(item?.currentVersion?.versionNo, `${key} 0040 后应为 v2`).toBe(2);
    }
    // L2 文风 0043 的正向句长锚 → v3；0056 追加「均匀性即失败」条款 → v4。
    const l2 = view.items.find((entry) => entry.key === 'L2.style');
    expect(l2?.currentVersion?.versionNo, 'L2.style 0056 后应为 v4').toBe(4);
    expect(l2?.currentVersion?.content).toContain('句长随场景走');
    expect(l2?.currentVersion?.content).toContain('连续几段长短相近、密度相同就是失败');
    for (const key of ['L1.system', 'L4.chapter_draft']) {
      const item = view.items.find((entry) => entry.key === key);
      expect(item?.currentVersion?.versionNo, `${key} 未受 0039/0040 影响，仍是 v1`).toBe(1);
    }
  });

  it('改模板 → 新版本 + 后续生成记录新版本；回滚 → 记录旧版本；历史生成不变', async () => {
    const list = (await runtime.listPrompts(workId)) as {
      items: { id: string; layer: string; key: string; currentVersionId: string }[];
    };
    const l4 = list.items.find((item) => item.key === 'L4.chapter_draft');
    expect(l4).toBeDefined();
    const v1Id = l4?.currentVersionId as string;

    const created = (await runtime.createPromptVersion(l4?.id as string, {
      content: '任务：写当前章节。（版本甲 v2）',
    })) as { version: { id: string; versionNo: number } };
    expect(created.version.versionNo).toBe(2);

    const g1 = await generate(chapterIds[0] as string);
    const gen1 = await chapters.getGeneration(g1);
    expect(gen1?.promptVersions?.L4).toBe(created.version.id);
    expect(gen1?.promptBundleHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(gen1?.version).not.toBeNull();

    // 回滚到 v1
    await runtime.rollbackPrompt(l4?.id as string, v1Id);
    const afterRollback = (await runtime.listPrompts(workId)) as {
      items: { layer: string; key: string; currentVersionId: string }[];
    };
    expect(afterRollback.items.find((item) => item.key === 'L4.chapter_draft')?.currentVersionId).toBe(v1Id);

    const g2 = await generate(chapterIds[1] as string);
    const gen2 = await chapters.getGeneration(g2);
    expect(gen2?.promptVersions?.L4).toBe(v1Id);

    // 历史生成仍关联它当时用的版本（不可变）
    const gen1Again = await chapters.getGeneration(g1);
    expect(gen1Again?.promptVersions?.L4).toBe(created.version.id);
  }, 60_000);

  it('按模型校准：temperature 写入并在生成请求中生效', async () => {
    await runtime.putCalibration(writerId, 'L4', { temperature: 0.3 });
    const calibrations = (await runtime.listCalibrations(writerId)) as {
      items: { layer: string; temperature: number | null }[];
    };
    expect(calibrations.items.find((item) => item.layer === 'L4')?.temperature).toBe(0.3);

    writerRequests.length = 0;
    await generate(chapterIds[2] as string);
    expect(writerRequests[0]?.temperature).toBe(0.3);
  }, 60_000);

  it('A/B：两版本各生成一次，可对比并可选用（写 prompt_ab_tests）', async () => {
    const list = (await runtime.listPrompts(workId)) as {
      items: { id: string; layer: string; key: string; currentVersionId: string }[];
    };
    // P0-3：A/B 只针对章节主笔模板；按 layer 取第一条会拿到拍点模板，
    // 且其变量契约要求 6 个占位符，保存纯文本会被 422 拒绝。
    const l4 = list.items.find((item) => item.key === 'L4.chapter_draft');
    const v1Id = l4?.currentVersionId as string;
    const vA = (await runtime.createPromptVersion(l4?.id as string, {
      content: '任务：写当前章节。（版本甲 A/B）',
    })) as { version: { id: string } };
    const vB = (await runtime.createPromptVersion(l4?.id as string, {
      content: '任务：写当前章节。（版本乙 A/B）',
    })) as { version: { id: string } };

    const started = (await runtime.startAbTest(chapterIds[3] as string, {
      versionA: vA.version.id,
      versionB: vB.version.id,
    })) as { abTestId: string; taskId: string };
    await runtime.drain();

    const detail = (await runtime.getAbTest(started.abTestId)) as {
      abTest: { resultAGenerationId: string | null; resultBGenerationId: string | null; chosen: boolean | null };
      a: { body: string | null; versionId: string } | null;
      b: { body: string | null; versionId: string } | null;
      promptA: { content: string } | null;
      promptB: { content: string } | null;
    };
    expect(detail.a?.body).toContain('甲版本正文');
    expect(detail.b?.body).toContain('乙版本正文');
    expect(detail.promptA?.content).toContain('版本甲');
    expect(detail.promptB?.content).toContain('版本乙');
    expect(detail.abTest.resultAGenerationId).not.toBeNull();
    expect(detail.abTest.resultBGenerationId).not.toBeNull();

    const chosen = (await runtime.chooseAbTest(started.abTestId, {
      chosen: 'a',
      reason: '甲版本节奏更稳',
    })) as { adoptedVersionId: string | null; abTest: { chosen: boolean | null } };
    expect(chosen.adoptedVersionId).toBe(detail.a?.versionId);
    expect(chosen.abTest.chosen).toBe(false); // false = A

    const row = await prompts.getAbTest(started.abTestId);
    expect(row?.reason).toBe('甲版本节奏更稳');
    const chapter = await chapters.getChapter(chapterIds[3] as string);
    expect(chapter?.adoptedVersionId).toBe(detail.a?.versionId);
    // 未使用的 v1 仍存在（历史版本不可变）
    expect(await prompts.getVersion(v1Id)).not.toBeNull();
  }, 90_000);

  it('HTTP 契约：模板列表 / 版本 / 回滚 / 校准 / A/B 路由可用', async () => {
    const listRes = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/prompts` });
    expect(listRes.statusCode).toBe(200);
    const body = JSON.parse(listRes.body) as {
      code: number;
      data: { items: { id: string; layer: string; key: string }[] };
    };
    expect(body.code).toBe(0);
    const l4 = body.data.items.find((item) => item.key === 'L4.chapter_draft');
    expect(l4).toBeDefined();

    const versionRes = await app.inject({
      method: 'POST',
      url: `/api/v1/prompt-templates/${l4?.id as string}/versions`,
      payload: { content: '任务：写当前章节。（HTTP 版本）' },
    });
    expect(versionRes.statusCode).toBe(201);

    const calibrateRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/models/${writerId}/calibrations/L4`,
      payload: { temperature: 0.6, topP: 0.9 },
    });
    expect(calibrateRes.statusCode).toBe(200);
    const calibrated = JSON.parse(calibrateRes.body) as { data: { temperature: number } };
    expect(calibrated.data.temperature).toBe(0.6);
  });
});
