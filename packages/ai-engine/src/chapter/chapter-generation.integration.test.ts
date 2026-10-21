/**
 * 单章生成链路端到端（S1-AI-07）——真库 novel_agent_test。
 *
 * 验的是「上下文/提示词/网关/校验/章边界事务」真的串起来：
 * 3000 字 FakeProvider 文本 → ContextManifest + PromptBundle → chapter_versions，
 * 同时写 task_steps / tasks / usage_ledger；校验耗时门 ≤30s。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPgPool,
  createRepositories,
  MIGRATIONS_DIR,
  runMigrations,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { createFakeGateway } from '../gateway/fake-provider';
import { generateChapter } from './generate';

function envFromFile(key: string): string | undefined {
  for (const candidate of ['.env', '../../.env', '../../../.env']) {
    if (!existsSync(candidate)) continue;
    const line = readFileSync(candidate, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith(`${key}=`));
    if (line !== undefined) return line.slice(key.length + 1).trim();
  }
  return undefined;
}

const TEST_URL =
  process.env.DATABASE_URL_TEST ??
  envFromFile('DATABASE_URL_TEST') ??
  'postgres://postgres:1234@127.0.0.1:5432/novel_agent_test';

// 16 字符 × 188 = 3008 字（不含空白；storage countWords 会把这 3008 计为字数）
const CHAPTER_TEXT = '雨落在瓦上，风把窗纸吹得呼呼响。'.repeat(188);

let pool: PgPool;
let repos: RepositorySet;
let dbUp = false;
let bootstrapLock: { query(sql: string): Promise<unknown>; release(): void } | null = null;

beforeAll(async () => {
  pool = createPgPool(TEST_URL, 4);
  try {
    await pool.query('SELECT 1');
    dbUp = true;
  } catch {
    dbUp = false;
    return;
  }
  bootstrapLock = await pool.connect();
  await bootstrapLock.query('SELECT pg_advisory_lock(20261020)');
  for (const ext of ['vector', 'pg_trgm', 'pgcrypto']) {
    await pool.query(`DROP EXTENSION IF EXISTS ${ext} CASCADE`);
  }
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA IF NOT EXISTS public');
  await runMigrations(pool, MIGRATIONS_DIR, 'chapter-generation-it');
  repos = createRepositories(pool, { dataDir: join(__dirname, '../../../../data') });
});

afterAll(async () => {
  await bootstrapLock?.query('SELECT pg_advisory_unlock(20261020)').catch(() => undefined);
  bootstrapLock?.release();
  await pool?.end().catch(() => undefined);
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
