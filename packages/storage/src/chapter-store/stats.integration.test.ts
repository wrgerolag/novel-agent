/**
 * 统计看板聚合真库测试（S2-UI-01）。
 *
 * 固定数据集，逐项断言与 `chapter_versions` / `generations` / `style_reports` 聚合一致（容差 0）；
 * 同时验证 `saveVersion` 写入的修改率与 FR-09 diff 统计口径（segment-lcs-v1）。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChapterStore } from './pg-store';
import type { ChapterStore } from './types';
import type { PgPool } from '../drivers/pg/pool';
import { createRepositories } from '../repositories';
import { withTestDb } from '../testing/index';
import type { RepositorySet } from '../repository/ports';

const DATA_DIR = join(tmpdir(), 'novel-stats-test');

let pool: PgPool;
let chapters: ChapterStore;
let repos: RepositorySet;
let db: Awaited<ReturnType<typeof withTestDb>>;

beforeAll(async () => {
  db = await withTestDb();
  pool = db.pool;
  chapters = createChapterStore(pool);
  repos = createRepositories(pool, { dataDir: DATA_DIR });
});

afterAll(async () => {
  await db?.close();
});

/** 直接落一个当前版本（固定值，便于逐项断言聚合）。 */
async function seedVersion(input: {
  workId: string;
  chapterNo: number;
  volumeNo: number;
  wordCount: number;
  aiCharCount: number;
  humanEditChars: number;
}): Promise<string> {
  const chapter = await chapters.createChapter({
    workId: input.workId,
    chapterNo: input.chapterNo,
    volumeNo: input.volumeNo,
  });
  const version = await pool.query<{ id: string }>(
    `INSERT INTO chapter_versions
       (chapter_id, version_no, body, word_count, origin, ai_char_count, human_edit_chars, human_edit_ratio, diff_stats_json)
     VALUES ($1, 1, $2, $3, 'mixed', $4, $5, $6, '{"algorithm":"segment-lcs-v1"}'::jsonb)
     RETURNING id`,
    [
      chapter.id,
      '正文'.repeat(input.wordCount),
      input.wordCount,
      input.aiCharCount,
      input.humanEditChars,
      input.aiCharCount + input.humanEditChars === 0
        ? 0
        : input.humanEditChars / (input.aiCharCount + input.humanEditChars),
    ],
  );
  await pool.query(
    `UPDATE chapters SET current_version_id = $2, word_count = $3 WHERE id = $1`,
    [chapter.id, version.rows[0]?.id, input.wordCount],
  );
  return chapter.id;
}

async function seedGeneration(input: {
  workId: string;
  chapterId: string;
  durationMs: number;
  status: string;
  kind: string;
}): Promise<void> {
  await pool.query(
    `INSERT INTO generations (work_id, chapter_id, kind, role, mode, status, duration_ms)
     VALUES ($1, $2, $3, 'writer', 'byok', $4, $5)`,
    [input.workId, input.chapterId, input.kind, input.status, input.durationMs],
  );
}

describe('S2-UI-01 统计聚合（固定数据集，容差 0）', () => {
  let workId = '';
  let chapter1 = '';
  let chapter2 = '';
  let chapter3 = '';

  beforeAll(async () => {
    const work = await repos.works.create({ title: `统计测试-${String(Date.now())}` });
    workId = work.id;
    chapter1 = await seedVersion({ workId, chapterNo: 1, volumeNo: 1, wordCount: 100, aiCharCount: 100, humanEditChars: 0 });
    chapter2 = await seedVersion({ workId, chapterNo: 2, volumeNo: 1, wordCount: 100, aiCharCount: 80, humanEditChars: 20 });
    chapter3 = await seedVersion({ workId, chapterNo: 3, volumeNo: 2, wordCount: 100, aiCharCount: 50, humanEditChars: 50 });

    await seedGeneration({ workId, chapterId: chapter1, durationMs: 8_000, status: 'completed', kind: 'chapter' });
    await seedGeneration({ workId, chapterId: chapter2, durationMs: 12_000, status: 'completed', kind: 'chapter' });
    // 干扰项：失败生成与大纲生成不计入平均耗时
    await seedGeneration({ workId, chapterId: chapter2, durationMs: 99_999, status: 'failed', kind: 'chapter' });
    await seedGeneration({ workId, chapterId: chapter3, durationMs: 77_777, status: 'completed', kind: 'outline' });

    // 文风：第 1 章两条，取最新（2.0）；第 2 章 0.5；第 3 章无记录
    await pool.query(
      `INSERT INTO style_reports (chapter_id, metrics_json, detector_version, created_at)
       VALUES ($1, $2::jsonb, 'style-v1', now() - interval '2 days'),
              ($1, $3::jsonb, 'style-v1', now() - interval '1 day')`,
      [
        chapter1,
        JSON.stringify({ charCount: 1000, negativeHits: 99 }),
        JSON.stringify({ charCount: 1000, negativeHits: 2 }),
      ],
    );
    await pool.query(
      `INSERT INTO style_reports (chapter_id, metrics_json, detector_version)
       VALUES ($1, $2::jsonb, 'style-v1')`,
      [chapter2, JSON.stringify({ charCount: 2000, negativeHits: 1 })],
    );
  });

  it('全量：7 项指标与三表聚合一致', async () => {
    const stats = await chapters.getWorkspaceStats({ workId });
    expect(stats.content).toEqual({
      chapterCount: 3,
      wordCount: 300,
      aiCharCount: 230,
      humanEditChars: 70,
      humanEditRatio: 0.2333,
    });
    expect(stats.duration).toEqual({ generations: 2, avgDurationMs: 10_000 });
    expect(stats.styleTrend).toEqual([
      expect.objectContaining({ chapterNo: 1, charCount: 1000, negativeHits: 2, clicheDensity: 2 }),
      expect.objectContaining({ chapterNo: 2, charCount: 2000, negativeHits: 1, clicheDensity: 0.5 }),
    ]);
    expect(stats.byVolume).toEqual([
      { volumeNo: 1, chapterCount: 2, wordCount: 200 },
      { volumeNo: 2, chapterCount: 1, wordCount: 100 },
    ]);
  });

  it('按卷筛选：卷 1 只含两章与对应文风点', async () => {
    const stats = await chapters.getWorkspaceStats({ workId, volumeNo: 1 });
    expect(stats.content).toEqual({
      chapterCount: 2,
      wordCount: 200,
      aiCharCount: 180,
      humanEditChars: 20,
      humanEditRatio: 0.1,
    });
    expect(stats.styleTrend.map((point) => point.chapterNo)).toEqual([1, 2]);
    expect(stats.byVolume).toEqual([{ volumeNo: 1, chapterCount: 2, wordCount: 200 }]);
  });

  it('按时间筛选：未来时间窗 → 内容/耗时/文风全为 0', async () => {
    const stats = await chapters.getWorkspaceStats({
      workId,
      from: new Date(Date.now() + 3600_000),
    });
    expect(stats.content.chapterCount).toBe(0);
    expect(stats.content.wordCount).toBe(0);
    expect(stats.duration.generations).toBe(0);
    expect(stats.duration.avgDurationMs).toBe(null);
    expect(stats.styleTrend).toEqual([]);
  });

  it('saveVersion 写入修改率：与 FR-09 diff 统计一致（segment-lcs-v1）', async () => {
    const chapter = await chapters.createChapter({ workId, chapterNo: 10 });
    const first = await chapters.saveVersion({ chapterId: chapter.id, body: '第一句。第二句。' });
    // 无父版本 → 全人工
    expect(first.version.origin).toBe('human');
    const firstRow = await pool.query<{ ai_char_count: number; human_edit_chars: number; human_edit_ratio: string }>(
      'SELECT ai_char_count, human_edit_chars, human_edit_ratio FROM chapter_versions WHERE id = $1',
      [first.version.id],
    );
    expect(firstRow.rows[0]).toMatchObject({ ai_char_count: 0, human_edit_chars: 8 });

    const second = await chapters.saveVersion({ chapterId: chapter.id, body: '第一句。改写第二句。' });
    // 匹配 4 字（第一句。），人工 6 字 / 总计 10 字 = 0.6 → mixed
    expect(second.version.origin).toBe('mixed');
    const secondRow = await pool.query<{
      ai_char_count: number;
      human_edit_chars: number;
      human_edit_ratio: string;
      diff_stats_json: Record<string, unknown>;
    }>(
      'SELECT ai_char_count, human_edit_chars, human_edit_ratio, diff_stats_json FROM chapter_versions WHERE id = $1',
      [second.version.id],
    );
    expect(Number(secondRow.rows[0]?.ai_char_count)).toBe(4);
    expect(Number(secondRow.rows[0]?.human_edit_chars)).toBe(6);
    expect(Number(secondRow.rows[0]?.human_edit_ratio)).toBeCloseTo(0.6, 4);
    expect(secondRow.rows[0]?.diff_stats_json.algorithm).toBe('segment-lcs-v1');
  });
});
