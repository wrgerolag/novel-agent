/**
 * 修改层真库测试（批次 6.1 / 6.2）：
 * - 校对：错字 + 相邻重复进 style_findings；忽略后重算不再提示（回流口径）；
 * - 替换：预览给精确 span → 逐处应用**产新版本**（不 UPDATE 正文）；旧坐标再用必须 409。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { createAuthoringStore, createChapterStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { chapterRoutes } from '../routes/chapter.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('editing-layer-it', 'error');

const BODY = '他迫不急待地推开门。门轴响了一声门轴响了一声。他站在门口，没有说话。';

let db: TestDb;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';
let workId = '';
let chapterId = '';

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-editing-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  const authoring = createAuthoringStore(db.pool as never);
  const chapters = createChapterStore(db.pool as never);

  const work = await authoring.createWork({ title: '修改层作品' });
  workId = work.work.id;
  const chapter = await chapters.createChapter({ workId, chapterNo: 1, volumeNo: 1 });
  chapterId = chapter.id;
  const version = await db.pool.query<{ id: string }>(
    `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
     VALUES ($1, 1, $2, 26, 'human') RETURNING id`,
    [chapterId, BODY],
  );
  await db.pool.query('UPDATE chapters SET current_version_id = $2, word_count = 26 WHERE id = $1', [
    chapterId,
    version.rows[0]?.id,
  ]);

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

function dataOf(response: { body: string }): Record<string, unknown> {
  return (JSON.parse(response.body) as { data: Record<string, unknown> }).data;
}

describe('6.1 确定性校对', () => {
  it('错字与相邻重复都进 style_findings，span 能在正文里对上', async () => {
    const response = await app.inject({ method: 'POST', url: `/api/v1/chapters/${chapterId}/proofread` });
    expect(response.statusCode).toBe(200);
    const data = dataOf(response) as {
      detectorVersion: string;
      items: { id: string; kind: string; spanStart: number; spanEnd: number; quote: string; suggestion: string | null }[];
    };
    expect(data.detectorVersion).toBe('deterministic-proofread-v1');
    const typo = data.items.find((item) => item.kind === 'typo');
    expect(typo?.suggestion).toBe('迫不及待');
    expect(BODY.slice(typo?.spanStart ?? 0, typo?.spanEnd ?? 0)).toBe('迫不急待');
    expect(data.items.some((item) => item.kind === 'adjacent_repeat')).toBe(true);

    const rows = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM style_findings
        WHERE chapter_id = $1 AND detector_version = 'deterministic-proofread-v1'`,
      [chapterId],
    );
    expect(rows.rows[0]?.n).toBeGreaterThanOrEqual(2);
  });

  it('忽略后重算不再提示（复用 style_findings 的 ignoring 回流）', async () => {
    const first = dataOf(await app.inject({ method: 'POST', url: `/api/v1/chapters/${chapterId}/proofread` })) as {
      items: { id: string; kind: string }[];
    };
    const typo = first.items.find((item) => item.kind === 'typo');
    expect(typo).toBeDefined();

    const ignored = await app.inject({
      method: 'POST',
      url: `/api/v1/style-findings/${typo?.id as string}/feedback`,
      payload: { status: 'ignored', reason: '角色故意写错' },
    });
    expect(ignored.statusCode).toBe(200);

    const again = dataOf(await app.inject({ method: 'POST', url: `/api/v1/chapters/${chapterId}/proofread` })) as {
      items: { kind: string }[];
    };
    expect(again.items.some((item) => item.kind === 'typo')).toBe(false);
    // 其它类不受影响
    expect(again.items.length).toBeGreaterThan(0);
  });
});

describe('6.2 全文受控替换', () => {
  it('预览给每处命中与上下文；应用后产新版本而不是改旧版本', async () => {
    const preview = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/replacements/preview`,
      payload: { query: '门轴' },
    });
    expect(preview.statusCode).toBe(200);
    const found = dataOf(preview) as { items: { start: number; end: number; context: string }[]; total: number };
    expect(found.total).toBe(2);
    expect(found.items[0]?.context).toContain('门轴');

    const applied = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/replacements/apply`,
      payload: {
        query: '门轴',
        replacement: '门框',
        spans: found.items.map((item) => ({ start: item.start, end: item.end })),
      },
    });
    expect(applied.statusCode).toBe(200);
    const data = dataOf(applied) as { replaced: number; version: { versionNo: number; body: string } };
    expect(data.replaced).toBe(2);
    expect(data.version.versionNo).toBe(2);
    expect(data.version.body).toContain('门框响了一声门框响了一声');
    expect(data.version.body).not.toContain('门轴');

    // 旧版本原样保留（FR-09 底线）
    const old = await db.pool.query<{ body: string }>(
      'SELECT body FROM chapter_versions WHERE chapter_id = $1 AND version_no = 1',
      [chapterId],
    );
    expect(old.rows[0]?.body).toBe(BODY);
  });

  it('用旧坐标再替换 → 409 E_STALE_SELECTION', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/replacements/apply`,
      payload: { query: '门轴', replacement: '门框', spans: [{ start: 10, end: 12 }] },
    });
    expect(response.statusCode).toBe(409);
    expect((JSON.parse(response.body) as { code: string }).code).toBe('E_STALE_SELECTION');
  });

  it('空 query / 重叠 span → 400', async () => {
    const empty = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/replacements/preview`,
      payload: { query: '  ' },
    });
    expect(empty.statusCode).toBe(400);

    const doors = dataOf(
      await app.inject({
        method: 'POST',
        url: `/api/v1/chapters/${chapterId}/replacements/preview`,
        payload: { query: '门' },
      }),
    ) as { items: { start: number; end: number }[] };
    const span = doors.items[0] as { start: number; end: number };
    const overlap = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/replacements/apply`,
      payload: { query: '门', replacement: '门', spans: [span, span] },
    });
    expect(overlap.statusCode).toBe(400);
  });
});
