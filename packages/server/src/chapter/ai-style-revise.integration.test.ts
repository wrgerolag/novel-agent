/**
 * S3-AI-02 ⑤⑦：文风风险接入生成链路的真库测试（FR-23 / ADR-23）。
 *
 * 验收：
 * - `high/very_high` + 具体证据才触发定向修订；产物是**待合并稿**，正文未被覆盖；
 * - `autoRevise` 开关已接线：关闭时只出证据、不调修订模型；
 * - 校准缺失 → 只发 `E_STYLE_RISK_SKIPPED`，`done` 照发，章节不得置 failed。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildAiStyleCalibration,
  createFakeGateway,
  type AiStyleCalibration,
  type AiStyleSample,
  type ChatGateway,
  type ChatRequest,
  type ChatResult,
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

const logger = createLogger('ai-style-revise-it', 'error');

// 齐整复读 + 套话堆叠：相对多变的人类基线必然落 very_high（与剧情无关，只作文风样本）。
const WRITER_TEXT = `她看见雨落在青石板上。她看见风吹过长巷里。她看见灯影落在桌边。她看见灰尘落在信纸。她看见夜色落在窗前。

就在这时，她心中五味杂陈。空气仿佛凝固了。她感到一阵难以言喻的悲伤。她知道，从这一刻起，一切都不同了。

她向前走了一步。她停住了脚步。她转过身去。她低下了头。她闭上了眼睛。

综上所述，这是一次艰难的抉择。毫无疑问，她必须做出决定。命运的车轮开始转动。`.repeat(8);

// 与 WRITER_TEXT 同剧情事实（`plot-invariant-v1` 的人物/事件/数字集合一致），只改文风。
const REVISED_TEXT = `雨在青石板上停了很久。风穿过长巷，把灯影推歪半寸，又放回桌边。

她没有数自己站了多久。信纸上的灰尘被袖口带走一层，露出下面干掉的墨。远处有人劈柴，声音一下一下，隔着两堵墙。

决定是她自己做的。她把信折回去，手指在封口压了两次，才松开。`.repeat(8);

const OPENERS = ['老周把信推到桌边', '沈砚数着檐下的水', '掌柜的熄了第二盏灯', '河风掀开半页稿纸', '她把玉佩搁在盐罐旁'];
const MIDS = ['指尖沿着潮湿的木面滑了半寸', '门外那条巷子被雨洗得发白', '碗底剩一层冷茶', '有人在隔壁说话', '灯芯爆了一下又稳住'];

function humanText(index: number): string {
  const sentences = 2 + (index % 5);
  const parts: string[] = [];
  for (let s = 0; s < sentences; s += 1) {
    parts.push(`${OPENERS[(index + s) % OPENERS.length]}，${MIDS[(index * 3 + s * 2) % MIDS.length]}。`);
  }
  if (index % 3 === 0) parts.push('“风不对？”她问。');
  if (index % 4 === 0) parts.push('盐味、湿木味，还有灯油烧久了的苦味混在一起。');
  const chunks: string[] = [];
  for (let p = 0; p < 1 + (index % 3); p += 1) chunks.push(parts.slice(p * 2, p * 2 + 2).join(''));
  return chunks.filter((chunk) => chunk !== '').join('\n\n');
}

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let dataDir = '';
let workId = '';
let writerId = '';
let calibration: AiStyleCalibration;
let reviserCalls = 0;

function writerCandidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    Array.from({ length: 40 }, () => ({ text: WRITER_TEXT, tokensIn: 1_000, tokensOut: 600 })),
    { model: 'writer-fast', provider: 'fake' },
  );
  return [{ gateway, modelId: writerId, modelName: 'writer-fast', mode: 'byok' }];
}

function reviserGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'reviser',
    async streamChat(_request: ChatRequest): Promise<ChatResult> {
      reviserCalls += 1;
      return {
        text: REVISED_TEXT,
        usage: { tokensIn: 700, tokensOut: 650 },
        finishReason: 'stop',
        model: 'reviser',
        ttftMs: null,
        durationMs: 2,
      };
    },
  };
}

function framesOf(runtime: ChapterRuntime, generationId: string): { event: string; data: Record<string, unknown> }[] {
  return runtime.hub.frames(generationId).map((frame) => ({
    event: frame.event,
    data: JSON.parse(frame.data) as Record<string, unknown>,
  }));
}

async function makeRuntime(options: {
  readonly calibration: AiStyleCalibration | null;
}): Promise<ChapterRuntime> {
  return createChapterRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    store: chapters,
    candidateFactory: writerCandidates,
    reviserGatewayFactory: reviserGateway,
    aiStyleCalibrationProvider: () => options.calibration,
  });
}

async function newChapter(no: number): Promise<string> {
  const chapter = await chapters.createChapter({ workId, chapterNo: no, title: `第 ${String(no)} 章` });
  return chapter.id;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-ai-style-revise-'));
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
    keyLast4: '4444',
    capabilities: { stream: true },
    status: 'verified',
    priority: 10,
  });
  writerId = writer.id;
  await vault.set(writerId, 'sk-writer', 'fake');
  await repos.prices.upsert({
    modelName: 'writer-fast',
    inputPer1mMicro: 2_000_000n,
    outputPer1mMicro: 4_000_000n,
  });

  const work = await authoring.createWork({ title: '文风风险接入作品' });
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
      lengthTarget: '10 万字',
      mainCharacters: ['她'],
      worldHook: '旧档案馆',
      sellingPoint: '信与灯影',
    },
  });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ no: 1 }] },
  });
  await authoring.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    chapters: [
      { chapterNo: 1, title: '雨停之后' },
      { chapterNo: 2, title: '第二封信' },
      { chapterNo: 3, title: '灯影' },
    ],
  });
  await authoring.confirmOutline(l2.id);

  calibration = buildAiStyleCalibration(
    Array.from({ length: 8 }, (_, index): AiStyleSample => ({
      id: `human-${String(index)}`,
      label: 'human',
      workId: `baseline-${String(index)}`,
      text: humanText(index + 1),
    })),
    { corpusHash: 'sha256:revise-it' },
  );
});

afterAll(async () => {
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S3-AI-02 文风风险接入生成链路', () => {
  it('开关关闭：风险入 style 帧，但不调用修订模型', async () => {
    await authoring.updateWorkSettings(workId, { autoRevise: false });
    const chapterId = await newChapter(1);
    const runtime = await makeRuntime({ calibration });
    try {
      const started = await runtime.startGeneration(chapterId, { idempotencyKey: 'style-off-1' });
      await runtime.drain();
      const frames = framesOf(runtime, started.generationId);
      const style = frames.filter((frame) => frame.event === 'style');
      expect(style.length).toBeGreaterThan(0);
      const risk = style[0]?.data.risk as { band: string; evidence: unknown[] } | undefined;
      expect(risk?.band === 'high' || risk?.band === 'very_high').toBe(true);
      expect((risk?.evidence ?? []).length).toBeGreaterThan(0);
      expect(reviserCalls).toBe(0);
      expect(await chapters.listPendingRevisions(chapterId)).toHaveLength(0);
    } finally {
      await runtime.drain();
    }
  });

  it('开关打开：high/very_high + 证据 → 产出待合并稿，正文与章节状态不变', async () => {
    await authoring.updateWorkSettings(workId, { autoRevise: true });
    const chapterId = await newChapter(2);
    const before = reviserCalls;
    const runtime = await makeRuntime({ calibration });
    try {
      const started = await runtime.startGeneration(chapterId, { idempotencyKey: 'style-on-1' });
      await runtime.drain();

      expect(reviserCalls).toBe(before + 1);
      const pending = await chapters.listPendingRevisions(chapterId);
      expect(pending).toHaveLength(1);

      const detail = await chapters.getChapterDetail(chapterId);
      expect(detail?.currentVersion?.body).toBe(WRITER_TEXT);
      expect(detail?.chapter.status).not.toBe('failed');

      // `style` 帧契约是 0..1 次：风险与修订结果必须合并进同一帧。
      const style = framesOf(runtime, started.generationId).filter((frame) => frame.event === 'style');
      expect(style).toHaveLength(1);
      expect(style[0]?.data.risk).toBeDefined();
      const revision = style[0]?.data.revision as {
        autoReviseOn: boolean;
        pendingVersionId?: string;
        rounds?: number;
        adopted?: boolean;
        abortReason?: string | null;
      };
      expect(revision.autoReviseOn).toBe(true);
      expect(revision.pendingVersionId).toBe(pending[0]?.id);
      // 2026-11-09 起为自动闭环：triggeredBy 被 rounds/adopted/abortReason 取代；
      // 修订稿复检不过（本用例 reviser mock 的产物仍含套话）时不自动采纳，保留待合并稿。
      // 轮数不卡死：reviser mock 的产物与源稿长度差可能触发 overchanged（第 1 轮即停，rounds=0）
      expect(revision.adopted).toBe(false);
    } finally {
      await runtime.drain();
    }
  });

  it('校准缺失：只发 E_STYLE_RISK_SKIPPED，done 照发，章节不 failed', async () => {
    await authoring.updateWorkSettings(workId, { autoRevise: true });
    const chapterId = await newChapter(3);
    const runtime = await makeRuntime({ calibration: null });
    try {
      const started = await runtime.startGeneration(chapterId, { idempotencyKey: 'style-skip-1' });
      await runtime.drain();
      const frames = framesOf(runtime, started.generationId);
      const warning = frames.find((frame) => frame.event === 'warning' && frame.data.code === 'E_STYLE_RISK_SKIPPED');
      expect(warning?.data.reason).toBe('calibration_missing');
      expect(frames.some((frame) => frame.event === 'done')).toBe(true);
      expect(frames.some((frame) => frame.event === 'style')).toBe(true);
      const detail = await chapters.getChapterDetail(chapterId);
      expect(detail?.chapter.status).not.toBe('failed');
    } finally {
      await runtime.drain();
    }
  });

  it('dataDir 校准文件缺省加载：无需注入 provider 也能出报告', async () => {
    await mkdir(join(dataDir, 'style'), { recursive: true });
    await writeFile(join(dataDir, 'style', 'calibration-v1.json'), JSON.stringify(calibration), 'utf8');
    const chapterId = await newChapter(4);
    const runtime = createChapterRuntime({
      config: { ...loadConfig(), fakeModel: false, dataDir },
      logger,
      pool: db.pool as never,
      store: chapters,
    });
    // 本章尚无正文 → 明确 409，而不是静默跳过（不把「没正文」误报成「没校准」）。
    await expect(runtime.runAiStyleCheck(chapterId)).rejects.toMatchObject({ code: 'E_STATE_CONFLICT' });
    await chapters.saveVersion({ chapterId, body: WRITER_TEXT, origin: 'import' });
    const result = (await runtime.runAiStyleCheck(chapterId)) as {
      status: string;
      report: { band: string };
    };
    expect(result.status).toBe('completed');
    expect(result.report.band === 'high' || result.report.band === 'very_high').toBe(true);
    await runtime.drain();
  });
});
