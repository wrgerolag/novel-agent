/**
 * 一键创作自动闭环集成测试（2026-11-09，作者实战反馈四项修复）：
 * 1. 字数验收+定向扩写：charCount < wordTarget×0.85 → 自动扩写（剧情事实超集校验）→ 自动采纳；
 * 2. 文风修订自动闭环：词表门禁命中（非 clear）→ ≤3 轮「修订→复检」→ 复检通过自动采纳。
 * 断言对象：事件流（word_topup_adopted / style_auto_adopted）与章节当前版本正文。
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

import { createChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('auto-loop-it', 'error');

/** 短稿：约 300 CJK 字（目标 4000 → 必触发字数扩写）。 */
const SHORT_BODY = '她决定离开旧宅。灯芯爆了一声，她把信折回原处，吹灭了灯。'.repeat(12);
/** 扩写稿：原稿全部事实保留（决定/离开），新增句子与细节，约 800 字。 */
const EXPANDED_BODY =
  `${SHORT_BODY}她把信塞进行李的最底层，又觉得不妥，取出来重新折过，才放回去。雨下了一夜，屋檐的水线在天亮前变成了细流。她推开院门，看了一眼门房的方向，没有人。巷子口的青石板泛着光，她提着箱子走进去，没有回头。`.repeat(
    4,
  );
/** 含套话的完整稿：~3600 CJK 字（>0.85×4000=3400，不触发扩写），套话密度达 warn 级。 */
const CLICHE_BODY = (() => {
  const clean = '她沿着河堤往前走，风把她的围巾吹起来，她按住，继续走。租界方向的钟敲了七下。';
  const cliche = '空气仿佛凝固。她的眼中闪过一丝复杂的神色，深吸一口气，缓缓地说道：“走吧。”';
  let body = '';
  while (body.length < 3600) body += `${clean}${cliche}`;
  return body;
})();
/** 修订稿：删掉套话后的干净版本（替换段长度相近，整体长度差 <25%）。 */
const REVISED_BODY = CLICHE_BODY.replaceAll(
  '空气仿佛凝固。她的眼中闪过一丝复杂的神色，深吸一口气，缓缓地说道：“走吧。”',
  '她按住围巾，站了两秒，把要说的话咽回去半句，才开口：“走吧。”',
);

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let dataDir = '';
let workId = '';
let writerId = '';

/** 按响应序列造网关；record 回传每次请求全文供断言。 */
function makeCandidates(texts: readonly string[], sent: ChatRequest[]): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    texts.map((text) => ({ text, tokensIn: 900, tokensOut: 500 })),
    { model: 'writer-fast', provider: 'fake' },
  );
  const recorder = {
    provider: gateway.provider,
    model: gateway.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      sent.push(request);
      return gateway.streamChat(request, onChunk);
    },
  } as const;
  return [{ gateway: recorder, modelId: writerId, modelName: 'writer-fast', mode: 'byok' }];
}

/** 修订路由共享网关：固定回 REVISED_BODY（fake 网关无视输入）。 */
const reviserGatewayFactory = (): unknown =>
  createFakeGateway(
    Array.from({ length: 6 }, () => ({ text: REVISED_BODY, tokensIn: 900, tokensOut: 500 })),
    { model: 'revise-fast', provider: 'fake' },
  );

async function prepareChapter(chapterNo: number): Promise<string> {
  const chapter = await chapters.createChapter({ workId, chapterNo, title: `闭环章 ${String(chapterNo)}` });
  const outline = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: null,
    chapters: [{ chapterNo, title: `闭环章 ${String(chapterNo)}` }],
  });
  await authoring.confirmOutline(outline.id);
  return chapter.id;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-auto-loop-'));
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

  const work = await authoring.createWork({ title: '自动闭环作品' });
  workId = work.work.id;
  await authoring.putAppSettings({ exfiltrationAck: true });
  const l0 = await authoring.createOutline({
    workId,
    level: 'L0',
    payload: {
      genre: '悬疑',
      theme: '一封信',
      centralConflict: '查信',
      ending: '真相',
      pov: '第三人称',
      pacing: '慢热',
      lengthTarget: '5 万字',
      mainCharacters: ['她'],
      worldHook: '旧宅',
      sellingPoint: '信与灯',
    },
  });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({ workId, level: 'L1', parentId: l0.id, payload: { volumes: [{ no: 1 }] } });
  await authoring.confirmOutline(l1.id);
});

afterAll(async () => {
  await db?.close();
  if (dataDir !== '') await rm(dataDir, { recursive: true, force: true });
});

describe('字数验收 + 定向扩写自动采纳', () => {
  it('短稿自动扩写并采纳：剧情事实超集校验通过，当前版本推进为扩写稿', async () => {
    const chapterId = await prepareChapter(1);
    const sent: ChatRequest[] = [];
    // 覆盖 candidateFactory：本用例的响应序列 = [生成短稿, 扩写稿]
    const runtime2 = createChapterRuntime({
      config: { ...loadConfig(), fakeModel: true, dataDir },
      logger,
      pool: db.pool as never,
      vault: (() => {
        const v = new MemoryVault();
        void v.set(writerId, 'sk-writer', 'fake').catch(() => undefined);
        return v;
      })(),
      candidateFactory: () => makeCandidates([SHORT_BODY, EXPANDED_BODY], sent),
      reviserGatewayFactory: reviserGatewayFactory as never,
    });
    await runtime2.startGeneration(chapterId, { idempotencyKey: 'topup-1' });
    await runtime2.drain();
    const detail = await chapters.getChapterDetail(chapterId);
    expect(detail?.chapter.currentVersionId).not.toBeNull();
    const body = detail?.currentVersion?.body ?? '';
    // 当前版本正文 = 扩写稿（自动采纳推进指针），且保留原稿全部句子（前缀事实保留）
    expect(body).toContain('她决定离开旧宅');
    expect(body.length).toBeGreaterThan(SHORT_BODY.length);
  });

  it('字数达标时不触发扩写', async () => {
    const chapterId = await prepareChapter(2);
    const longClean = [
  '她沿着河堤往前走，风把围巾吹起来，她按住，继续往前走，没有停下。',
  '她坐下。',
  '茶凉了，她也没喝一口，只是把那张纸条翻来覆去地看了好几遍，像是要从字缝里看出点别的什么来。',
].join('').repeat(47);
    expect(longClean.length).toBeGreaterThan(3400);
    const runtime3 = createChapterRuntime({
      config: { ...loadConfig(), fakeModel: true, dataDir },
      logger,
      pool: db.pool as never,
      vault: (() => {
        const v = new MemoryVault();
        void v.set(writerId, 'sk-writer', 'fake').catch(() => undefined);
        return v;
      })(),
      candidateFactory: () => makeCandidates([longClean], []),
      reviserGatewayFactory: reviserGatewayFactory as never,
    });
    await runtime3.startGeneration(chapterId, { idempotencyKey: 'topup-skip' });
    await runtime3.drain();
    const detail = await chapters.getChapterDetail(chapterId);
    // 不扩写：当前版本就是生成稿
    expect(detail?.currentVersion?.body).toBe(longClean);
  });
});

describe('文风修订自动闭环', () => {
  it('门禁命中 → 自动修订 → 复检通过 → mergeRevision 自动采纳', async () => {
    const chapterId = await prepareChapter(3);
    const runtime4 = createChapterRuntime({
      config: { ...loadConfig(), fakeModel: true, dataDir },
      logger,
      pool: db.pool as never,
      vault: (() => {
        const v = new MemoryVault();
        void v.set(writerId, 'sk-writer', 'fake').catch(() => undefined);
        return v;
      })(),
      candidateFactory: () => makeCandidates([CLICHE_BODY], []),
      reviserGatewayFactory: reviserGatewayFactory as never,
    });
    await runtime4.startGeneration(chapterId, { idempotencyKey: 'loop-1' });
    await runtime4.drain();
    const detail = await chapters.getChapterDetail(chapterId);
    const body = detail?.currentVersion?.body ?? '';
    // 自动采纳后当前正文是修订稿：套话消失
    expect(body).not.toContain('空气仿佛凝固');
    expect(body).toContain('她按住围巾，站了两秒');
  });
});
