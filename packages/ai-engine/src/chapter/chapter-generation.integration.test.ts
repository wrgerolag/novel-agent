/**
 * 单章生成链路端到端（S1-AI-07）——真库 novel_agent_test。
 *
 * 验的是「上下文/提示词/网关/校验/章边界事务」真的串起来：
 * 3000 字 FakeProvider 文本 → ContextManifest + PromptBundle → chapter_versions，
 * 同时写 task_steps / tasks / usage_ledger；校验耗时门 ≤30s。
 */
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRepositories, type PgPool, type RepositorySet } from '@novel/storage';
import { withTestDb } from '@novel/storage/testing';
import { createFakeGateway } from '../gateway/fake-provider';
import { generateChapter } from './generate';

// 16 字符 × 188 = 3008 字（不含空白；storage countWords 会把这 3008 计为字数）
const CHAPTER_TEXT = '雨落在瓦上，风把窗纸吹得呼呼响。'.repeat(188);

let pool: PgPool;
let repos: RepositorySet;
let dbUp = false;
let testDb: Awaited<ReturnType<typeof withTestDb>>;

beforeAll(async () => {
  testDb = await withTestDb();
  pool = testDb.pool;
  dbUp = true;
  repos = createRepositories(pool, { dataDir: join(__dirname, '../../../../data') });
});

afterAll(async () => {
  await testDb?.close();
});

describe('单章生成端到端', () => {
  it('3000 字生成并落 chapter_versions；任务/账本/校验结果一致', async () => {
    if (!dbUp) return;
    const work = await repos.works.create({ title: 'AI-07 集成作品' });
    const chapter = await repos.chapters.create({
      workId: work.id,
      chapterNo: 1,
      title: '雨夜',
      status: 'planned',
    });
    const task = await repos.tasks.create({
      workId: work.id,
      type: 'chapter_write',
      totalUnits: 1,
      status: 'running',
    });
    await repos.tasks.addStep({ taskId: task.id, unitKey: 'ch-1' });

    const gateway = createFakeGateway([{ text: CHAPTER_TEXT }]);
    const result = await generateChapter(repos, {
      workId: work.id,
      chapterId: chapter.id,
      taskId: task.id,
      unitKey: 'ch-1',
      gateway,
      context: {
        modelWindow: 128_000,
        bible: [{ id: 'bible-1', content: '世界观：长街在雨里。', tokens: 200 }],
        outline: [{ id: 'outline-1', content: '本章：沈砚在桥下等人。', tokens: 100 }],
        summaryDetail: [],
        recall: [],
        reference: [],
        samples: [],
        promptCore: [],
        sourceIds: { bible: 'bible-v1', outline: 'outline-v1' },
      },
      prompt: {
        taskKind: 'chapter_draft',
        layers: {
          L1: { versionId: 'l1-v1', content: '你是小说主笔，只写当前章节。' },
          L2: { versionId: 'l2-v1', content: '风格：短句为主，少用形容词。' },
          L5: { versionId: 'l5-v1', content: '负面清单：避免套话与总结句。' },
          L3: { versionId: 'l3-v1', content: '样本：雨落在瓦上，他把信收进袖中。' },
          L4: { versionId: 'l4-v1', content: '任务：写第 1 章，目标 3000 字。' },
        },
        vars: { chapterNo: 1, wordTarget: 3000 },
        budget: { window: 128_000, reservedTokens: 10_000 },
      },
      ruleContext: {
        chapterNo: 1,
        characterFacts: [],
        timelineConstraints: [],
        foreshadows: [],
        outlineEvents: [],
      },
      negativePhrases: [],
      modelId: null,
      mode: 'byok',
      role: 'writer',
      costMicro: 0n,
    });

    expect(gateway.calls()).toBe(1);
    const request = gateway.lastRequest();
    expect(request?.messages[0]?.role).toBe('system');
    expect(request?.messages[0]?.content).toContain('你是小说主笔');
    expect(request?.messages[1]?.role).toBe('user');
    expect(request?.messages[1]?.content).toContain('写第 1 章');

    // 回归护栏：组装出来的上下文必须真的进请求。
    // 曾经 parts 只用于 manifest，导致设定/章纲被预算与记录却从未发送——上面的「写第 1 章」断言抓不到它。
    const userContent = request?.messages[1]?.content ?? '';
    expect(userContent).toContain('【设定圣经】');
    expect(userContent).toContain('世界观：长街在雨里。');
    expect(userContent).toContain('【章纲】');
    expect(userContent).toContain('本章：沈砚在桥下等人。');
    // 优先级顺序与 manifest 同源：设定(1) 早于 章纲(2) 早于 任务层。
    expect(userContent.indexOf('【设定圣经】')).toBeLessThan(userContent.indexOf('【章纲】'));
    expect(userContent.indexOf('【章纲】')).toBeLessThan(userContent.indexOf('写第 1 章'));
    // 稳定层仍在 system，上下文接在其后：前缀缓存的稳定前缀不因注入而改变。
    expect(request?.messages[0]?.content).not.toContain('【设定圣经】');
    // output_reserve 是预留位，不能作为内容发给模型。
    expect(userContent).not.toContain('output_reserve');
    // 提示词这次真的进了预算表（此前生产链路 promptCore 恒空，提示词在预算之外）
    const promptSegment = result.contextManifest.segments.find((segment) => segment.kind === 'prompt');
    expect(promptSegment).toBeDefined();
    expect(promptSegment?.tokens ?? 0).toBeGreaterThan(0);
    // 而且只发送一次：prompt 段只做计量，正文仍由 bundle 拼进 messages，
    // 若 contextBlock 没把它排除，整份提示词会在 user 消息里再出现一遍。
    expect(userContent).not.toContain('你是小说主笔');

    expect(result.versionNo).toBe(1);
    expect(result.text).toBe(CHAPTER_TEXT);
    expect(result.chapter.status).toBe('draft');
    expect(result.chapter.currentVersionId).toBe(result.versionId);
    expect(result.durationMs).toBeLessThan(30_000);

    const versions = await repos.chapters.listVersions(chapter.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.wordCount ?? 0).toBeGreaterThanOrEqual(3000);
    const versionBody = await pool.query<{ body: string }>(
      'SELECT body FROM chapter_versions WHERE id = $1',
      [result.versionId],
    );
    expect(versionBody.rows[0]?.body).toBe(CHAPTER_TEXT);

    const after = await repos.tasks.getById(task.id);
    expect(after?.doneUnits).toBe(1);
    const step = await repos.tasks.getStep(task.id, 'ch-1');
    expect(step?.status).toBe('done');
    expect(step?.resultVersionId).toBe(result.versionId);

    expect(await repos.usage.countByGeneration(result.generationId)).toBe(1);
    const generation = await repos.generations.getById(result.generationId);
    expect(generation?.status).toBe('completed');

    expect(result.contextManifest.totalTokens).toBeLessThanOrEqual(102_400);
    expect(result.contextManifest.inputTokens).toBeGreaterThan(0);
    expect(result.promptBundle.bundleHash).toHaveLength(64);
    expect(result.promptBundle.cachePrefixHash).toHaveLength(64);
    expect(result.promptBundle.segments.filter((segment) => segment.stable)).toHaveLength(3);
    expect(result.style.metrics.charCount).toBeGreaterThan(0);
    expect(result.rules.ok).toBe(true);
  });

  it('上下文超限在调用模型前失败：不产生生成记录/版本', async () => {
    if (!dbUp) return;
    const work = await repos.works.create({ title: 'AI-07 溢出作品' });
    const chapter = await repos.chapters.create({
      workId: work.id,
      chapterNo: 1,
      status: 'planned',
    });
    const task = await repos.tasks.create({
      workId: work.id,
      type: 'chapter_write',
      totalUnits: 1,
      status: 'running',
    });
    await repos.tasks.addStep({ taskId: task.id, unitKey: 'ch-1' });
    const gateway = createFakeGateway([{ text: '不应被调用' }]);

    await expect(
      generateChapter(repos, {
        workId: work.id,
        chapterId: chapter.id,
        taskId: task.id,
        unitKey: 'ch-1',
        gateway,
        context: {
          modelWindow: 128_000,
          // 单段已超 80% 窗口
          bible: [{ id: 'huge-bible', content: '设定', tokens: 120_000 }],
          outline: [],
          summaryDetail: [],
          recall: [],
          reference: [],
          samples: [],
          promptCore: [],
        },
        prompt: {
          taskKind: 'chapter_draft',
          layers: { L1: { versionId: 'l1', content: '系统提示。' } },
        },
        ruleContext: {
          chapterNo: 1,
          characterFacts: [],
          timelineConstraints: [],
          foreshadows: [],
          outlineEvents: [],
        },
      }),
    ).rejects.toMatchObject({ code: 'E_CONTEXT_OVERFLOW', httpStatus: 413 });

    expect(gateway.calls()).toBe(0);
    expect(await repos.chapters.listVersions(chapter.id)).toHaveLength(0);
    const generations = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM generations WHERE chapter_id = $1',
      [chapter.id],
    );
    expect(generations.rows[0]?.n).toBe(0);
  });
});
