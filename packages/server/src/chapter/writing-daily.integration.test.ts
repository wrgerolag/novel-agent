/**
 * 写作日报真库测试（批次 2.4 今日目标条）：`GET /works/:id/writing-daily`。
 *
 * 口径：当日每章取最后一个版本，与该章「当天开始前的最后一版」比字数，正差求和。
 * 该口径保证「首次写一章」算全部字数，而「昨天 500 字、今天改到 600 字」只算 100 字。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import {
  createAuthoringStore,
  createChapterStore,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { chapterRoutes } from '../routes/chapter.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('writing-daily-api-it', 'error');

let db: TestDb;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';
let workId = '';
let emptyWorkId = '';

/** 本地日期键，与后端 to_char(day) 同口径。 */
function dayKey(offsetDays = 0): string {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + offsetDays);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${String(date.getFullYear())}-${month}-${day}`;
}

function daysAgo(days: number): Date {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date;
}

async function addVersion(chapterId: string, versionNo: number, words: number, createdAt: Date): Promise<void> {
  await db.pool.query(
    `INSERT INTO chapter_versions
       (chapter_id, version_no, body, word_count, origin, created_at)
     VALUES ($1, $2, $3, $4, 'human', $5)`,
    [chapterId, versionNo, '字'.repeat(words), words, createdAt],
  );
  await db.pool.query(
    `UPDATE chapters SET word_count = $2, current_version_id = (
       SELECT id FROM chapter_versions WHERE chapter_id = $1 ORDER BY version_no DESC LIMIT 1
     ) WHERE id = $1`,
    [chapterId, words],
  );
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-writing-daily-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  const authoring = createAuthoringStore(db.pool as never);
  const chapters = createChapterStore(db.pool as never);

  const work = await authoring.createWork({ title: '日报作品' });
  workId = work.work.id;
  const emptyWork = await authoring.createWork({ title: '空作品' });
  emptyWorkId = emptyWork.work.id;

  // 第 1 章：前天初版 60 字 → 今天改到 100 字（今日净增 40）
  const first = await chapters.createChapter({ workId, chapterNo: 1, volumeNo: 1 });
  await addVersion(first.id, 1, 60, daysAgo(2));
  await addVersion(first.id, 2, 100, daysAgo(0));

  // 第 2 章：今天首次写 30 字（今日净增 30，无前版）
  const second = await chapters.createChapter({ workId, chapterNo: 2, volumeNo: 1 });
  await addVersion(second.id, 1, 30, daysAgo(0));

  runtime = createChapterRuntime({ config, logger, pool: db.pool as never, authoringStore: authoring, store: chapters });
  app = Fastify({ logger: false });
  await app.register(chapterRoutes, { prefix: '/api/v1', runtime, logger });
  await app.ready();
});

afterAll(async () => {
  await runtime.drain();
  await app.close();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('写作日报（批次 2.4）', () => {
  it('今日净增 = 新增章节全算 + 改稿只算差额；连续天数从今日数', async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/writing-daily` });
    expect(response.statusCode).toBe(200);
    const data = (JSON.parse(response.body) as {
      data: { points: { date: string; words: number }[]; todayWords: number; streakDays: number };
    }).data;

    const byDate = new Map(data.points.map((point) => [point.date, point.words]));
    expect(byDate.get(dayKey(-2))).toBe(60);
    expect(byDate.get(dayKey(0))).toBe(70); // 第 1 章 100−60 + 第 2 章 30
    expect(data.todayWords).toBe(70);
    // 昨天没写 → 连续天数只算今天这一天
    expect(data.streakDays).toBe(1);
  });

  it('没有版本的作品 → 0 字 0 天', async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/works/${emptyWorkId}/writing-daily` });
    expect(response.statusCode).toBe(200);
    const data = (JSON.parse(response.body) as {
      data: { points: unknown[]; todayWords: number; streakDays: number };
    }).data;
    expect(data.points).toEqual([]);
    expect(data.todayWords).toBe(0);
    expect(data.streakDays).toBe(0);
  });

  it('days 参数非法 → 400', async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/writing-daily?days=abc` });
    expect(response.statusCode).toBe(400);
  });

  it('过程仪表：章节维度全量、时/日维度按窗口，目标字数缺失为 null', async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/process-metrics?days=7` });
    expect(response.statusCode).toBe(200);
    const data = (JSON.parse(response.body) as {
      data: {
        daily: { date: string; words: number }[];
        hours: { hour: number; words: number }[];
        chapters: { chapterNo: number; versions: number; generations: number; firstAt: string | null }[];
        editRatio: unknown[];
        targetLength: number | null;
        writtenWords: number;
      };
    }).data;

    // 章节维度不按时间窗裁：两章都在
    expect(data.chapters.map((chapter) => chapter.chapterNo)).toEqual([1, 2]);
    expect(data.chapters[0]?.versions).toBe(2);
    expect(data.chapters[1]?.versions).toBe(1);
    expect(data.chapters[0]?.generations).toBe(0);
    // chapters.firstAt 走 ISO 字符串，前端不用猜格式
    expect(data.chapters[0]?.firstAt).toMatch(/T/u);

    // 时/日两个桶的总量一致（同一套净增口径）
    const dayTotal = data.daily.reduce((sum, point) => sum + point.words, 0);
    const hourTotal = data.hours.reduce((sum, point) => sum + point.words, 0);
    expect(hourTotal).toBe(dayTotal);
    expect(data.hours).toHaveLength(24);

    expect(data.editRatio).toEqual([]);
    expect(data.targetLength).toBeNull();
    expect(data.writtenWords).toBe(130);
  });
});
