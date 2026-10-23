/**
 * S3-AI-02：AI 文风风险持久化与 API 真库测试（FR-23）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildAiStyleCalibration, type AiStyleCalibration } from '@novel/ai-engine';
import type { AiStyleSample } from '@novel/ai-engine';
import { createAuthoringStore, createChapterStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('ai-style-it', 'error');
const TEXT = '雨停了。沈砚推门，檐角的水一滴一滴落在青石阶上，声音很慢。\n\n“你来了。”老周没有抬头。';

function baselineSamples(): AiStyleSample[] {
  return Array.from({ length: 6 }, (_, index) => ({
    id: `human-${String(index + 1)}`,
    label: 'human' as const,
    workId: `baseline-${String(index + 1)}`,
    text: `第${String(index + 1)}个样本。沈砚推门，檐角的水一滴一滴落在青石阶上。他站了很久。老周说：“风不对。”掌柜的又补一句。`,
  }));
}

let db: TestDb;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let dataDir = '';
let chapterId = '';
let calibration: AiStyleCalibration;

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-ai-style-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  chapters = createChapterStore(db.pool as never);
  calibration = buildAiStyleCalibration(baselineSamples(), { corpusHash: 'sha256:test' });
  const authoring = createAuthoringStore(db.pool as never);
  const work = await authoring.createWork({ title: '文风风险作品' });
  const chapter = await chapters.createChapter({ workId: work.work.id, chapterNo: 1, title: '雨停之后' });
  chapterId = chapter.id;
  await chapters.saveVersion({ chapterId, body: TEXT, origin: 'import' });
  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    store: chapters,
    aiStyleCalibrationProvider: () => calibration,
  });
});

afterAll(async () => {
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S3-AI-02 AI 文风风险接入', () => {
  it('计算并写 style_reports，同版本同 detector 幂等', async () => {
    const first = (await runtime.runAiStyleCheck(chapterId)) as {
      status: string;
      report: { score: number; band: string; confidence: string };
    };
    expect(first.status).toBe('completed');
    expect(first.report.confidence).toBe('low');
    const second = (await runtime.runAiStyleCheck(chapterId)) as {
      versionId: string;
      report: unknown;
    };
    expect(second.report).toBeDefined();
    const rows = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM style_reports s
         JOIN chapters c ON c.id = s.chapter_id
        WHERE c.id = $1 AND s.detector_version = 'ai-style-v1'`,
      [chapterId],
    );
    expect(rows.rows[0]?.n).toBe(1);
  });

  it('缺少校准文件时跳过，不改变章节状态', async () => {
    const bare = createChapterRuntime({
      config: { ...loadConfig(), fakeModel: false, dataDir },
      logger,
      pool: db.pool as never,
      store: chapters,
      aiStyleCalibrationProvider: () => null,
    });
    const result = (await bare.runAiStyleCheck(chapterId)) as { status: string; reason: string };
    expect(result).toMatchObject({ status: 'skipped', reason: 'calibration_missing' });
    const chapter = await chapters.getChapter(chapterId);
    expect(chapter?.status).not.toBe('failed');
    // PRD §10.2 把 `style_risk_computed` 定义为「完成/跳过」两态事件；EX-26 的跳过必须留痕，
    // 否则「本次未生成诊断」只在 SSE 里出现一次，事后无法回答「哪几章没算」。
    const events = await db.pool.query<{ props_json: { status?: string; reason?: string } | null }>(
      `SELECT props_json FROM events
        WHERE chapter_id = $1 AND name = 'style_risk_computed'
        ORDER BY ts DESC LIMIT 1`,
      [chapterId],
    );
    expect(events.rows[0]?.props_json).toMatchObject({ status: 'skipped', reason: 'calibration_missing' });
    await bare.drain();
  });

  it('查询已存报告', async () => {
    const result = (await runtime.getAiStyleReport(chapterId)) as {
      status: string;
      report: { score: number };
    };
    expect(result.status).toBe('completed');
    expect(typeof result.report.score).toBe('number');
  });
});
