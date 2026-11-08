/**
 * 记忆官与巡检官「未绑定也自动触发」的真库测试（PRD FR-22 规则 9）。
 *
 * 改前的行为是：角色没绑定就直接不跑。作者的路由里明明配着能力齐全的长上下文模型
 * （本机实测 `memory_extract` 与 `fullbook_audit` 都指向 qwen-long，三项能力全 true），
 * 作品也从没在流水线面板绑过角色，于是全书巡检一次也没跑过。
 *
 * 这条测试用环回端口（127.0.0.1:9，立即拒绝）当模型地址：
 * 真去调用 → 记忆官落 `degraded`（证明确实触发了）；
 * 判定不跑 → 落 `skipped` 且不发警告。两者可区分，且不碰外网、0 次真实网络。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  type ChatGateway,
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

const logger = createLogger('auto-trigger-it', 'error');
const WRITER_TEXT =
  '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。她记得这封信的字迹，却记不起写信的人。'.repeat(12);
const LOOPBACK = 'http://127.0.0.1:9/v1';

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let dataDir = '';
let workId = '';
let chapterId = '';
let capableId = '';
let streamOnlyId = '';

function writerCandidates(): readonly FailoverCandidate[] {
  const fake = createFakeGateway([{ text: WRITER_TEXT }, { text: WRITER_TEXT }, { text: WRITER_TEXT }], {
    model: 'fake-writer',
    provider: 'fake',
  });
  return [{ gateway: fake as unknown as ChatGateway, modelId: capableId, modelName: 'fake-writer', mode: 'byok' }];
}

function framesOf(generationId: string): { event: string; data: Record<string, unknown> }[] {
  return runtime.hub.frames(generationId).map((frame) => ({
    event: frame.event,
    data: JSON.parse(frame.data) as Record<string, unknown>,
  }));
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-auto-trigger-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  repos = createRepositories(db.pool as never, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();

  // 能力齐全的「长上下文」模型：三项都在，等价于作者本机路由里那个 qwen-long。
  capableId = (
    await repos.models.create({
      mode: 'byok',
      provider: 'openai-compatible',
      kind: 'chat',
      modelName: 'loopback-long',
      baseUrl: LOOPBACK,
      keyLast4: '0001',
      capabilities: { stream: true, json_schema: true, file_reference: true },
      status: 'verified',
      priority: 20,
    })
  ).id;
  streamOnlyId = (
    await repos.models.create({
      mode: 'byok',
      provider: 'openai-compatible',
      kind: 'chat',
      modelName: 'loopback-flash',
      baseUrl: LOOPBACK,
      keyLast4: '0002',
      capabilities: { stream: true },
      status: 'verified',
      priority: 10,
    })
  ).id;
  await vault.set(capableId, 'sk-capable', 'openai-compatible');
  await vault.set(streamOnlyId, 'sk-flash', 'openai-compatible');

  await authoring.putAppSettings({ exfiltrationAck: true });
  workId = (await authoring.createWork({ title: '自动触发作品' })).work.id;
  const l0 = await authoring.createOutline({ workId, level: 'L0', payload: { theme: '记忆' } });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ no: 1, chapterFrom: 1, chapterTo: 1 }] },
  });
  await authoring.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    chapters: [{ chapterNo: 1, title: '雨停之后', events: ['林晚收信'], hook: '档案上的名字' }],
  });
  await authoring.confirmOutline(l2.id);
  // 作品不 putPipeline：pipeline_json 为空 = 三个角色都没绑定，走默认值。
  const materialized = await authoring.materializeChaptersFromOutline(l2.id);
  chapterId = (materialized.created[0] as { id: string }).id;

  // 主笔仍是注入的假网关；记忆官/巡检官刻意不注入，才走得到真实的路由回落。
  runtime = createChapterRuntime({ config, logger, pool: db.pool as never, candidateFactory: writerCandidates });
});

afterAll(async () => {
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('未绑定角色的自动触发', () => {
  it('出厂默认就是「会巡检」：postAudit 开、巡检每 10 章一次', async () => {
    const view = await runtime.getPipeline(workId);
    const cfg = view.config as Record<string, unknown>;
    expect(cfg.postAudit).toBe(true);
    expect(cfg.auditEvery).toBe(10);
    expect(cfg.checkpointEvery).toBe(5);
    expect(view.auditInterval).toBe(10);
    // 没绑定不等于没得用：视图仍给出可用间隔，作者看得见生效值。
    expect((cfg.roles as Record<string, unknown>).memory).toBeNull();
  });

  it('角色没绑定、路由里有能力齐全的模型 → 记忆官真的被调用（不是静默跳过）', async () => {
    await repos.modelRoutes.upsert({ taskType: 'memory_extract', primaryModelId: capableId });
    await repos.modelRoutes.upsert({ taskType: 'fullbook_audit', primaryModelId: capableId });

    const started = await runtime.startGeneration(chapterId, { idempotencyKey: 'auto-trigger-1' });
    await runtime.drain();
    const frames = framesOf(started.generationId);
    const memoryPhase = frames.find(
      (frame) => frame.event === 'phase' && frame.data.role === 'memory',
    );

    expect(memoryPhase, '未绑定角色时记忆官应当进入调用路径').toBeDefined();
    // 环回端口连不上 → degraded 证明「发出了请求」；改前这里是 skipped（reason not_configured）。
    expect(memoryPhase?.data.status).toBe('degraded');
    const warning = frames.find(
      (frame) => frame.event === 'warning' && frame.data.code === 'E_MEMORY_DEGRADED',
    );
    expect(warning).toBeDefined();

    // 任何记忆失败都不许把章节置失败（PRD FR-22 规则 6）。
    const chapter = await chapters.getChapterDetail(chapterId);
    expect(['draft', 'adopted']).toContain(chapter?.chapter.status ?? '');
  }, 120_000);

  it('路由里只有缺能力的模型 → 静默跳过，不发每章一次的降级噪音', async () => {
    // 必须连兜底候选一起排除：resolveChatCandidates 会「主→备→兜底」列出所有可用 chat 模型，
    // 只改路由主模型仍会让那个能力齐全的模型被兜底进来，测不到「无胜任候选」这一档。
    await db.pool.query(`UPDATE model_configs SET status = 'disabled' WHERE id = $1`, [capableId]);
    await repos.modelRoutes.upsert({ taskType: 'memory_extract', primaryModelId: streamOnlyId });
    await chapters.rollback(chapterId, (await chapters.getChapterDetail(chapterId))?.currentVersion?.id ?? '');

    const started = await runtime.startGeneration(chapterId, { idempotencyKey: 'auto-trigger-2' });
    await runtime.drain();
    const frames = framesOf(started.generationId);

    const memoryPhase = frames.find((frame) => frame.event === 'phase' && frame.data.role === 'memory');
    const degraded = frames.find(
      (frame) => frame.event === 'warning' && frame.data.code === 'E_MEMORY_DEGRADED',
    );
    // 没有胜任的候选：宁可不跑也不跑一次假的动作，因此既无调用帧也无警告。
    expect(memoryPhase?.data.status ?? 'skipped').toBe('skipped');
    expect(degraded).toBeUndefined();
    const chapter = await chapters.getChapterDetail(chapterId);
    expect(['draft', 'adopted']).toContain(chapter?.chapter.status ?? '');
  }, 120_000);
});
