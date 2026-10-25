/**
 * 自有作品召回（`recall` 段）真库集成测试。
 *
 * 覆盖只有真库才成立的事：
 * ① `embedCurrentVersions` 把「每章当前版本」写进 `chunk_vec(scope='work')`，
 *    只补缺口、不重复烧嵌入；
 * ② 换稿后旧版本的向量被清掉——被回退的草稿不能被当成前文召回；
 * ③ 三轨召回：有嵌入走向量，没嵌入仍能靠词法+实体捞回相关章；
 * ④ 排除本章与上一章；片段按章尾确定性截断。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRepositories, type RepositorySet } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';

import { createHashEmbeddingProvider } from '../embedding/hash';
import { embedCurrentVersions, listVersionsMissingVectors } from '../embedding/embed-versions';
import { asSqlDb, type SqlDb } from '../sql/db';
import { workRecallSearch } from './work-recall';
import { tailSnippet } from './work-recall';

const provider = createHashEmbeddingProvider();

let db: TestDb;
let sql: SqlDb;
let repos: RepositorySet;
let workId = '';
const chapterIds = new Map<number, string>();
let versionOldOfChapter3 = '';

/** 建一章并让指定版本成为当前版本。 */
async function seedChapter(chapterNo: number, body: string): Promise<string> {
  const chapter = await (await db.pool.query<{ id: string }>(
    `INSERT INTO chapters (work_id, chapter_no, title, order_index, status)
     VALUES ($1, $2, $3, $2, 'draft') RETURNING id`,
    [workId, chapterNo, `第 ${String(chapterNo)} 章`],
  )).rows[0];
  const id = chapter?.id ?? '';
  const version = await db.pool.query<{ id: string }>(
    `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
     VALUES ($1, 1, $2, $3, 'ai') RETURNING id`,
    [id, body, body.length],
  );
  const versionId = version.rows[0]?.id ?? '';
  await db.pool.query('UPDATE chapters SET current_version_id = $2 WHERE id = $1', [id, versionId]);
  chapterIds.set(chapterNo, id);
  return versionId;
}

beforeAll(async () => {
  db = await withTestDb();
  sql = asSqlDb(db.pool as never);
  repos = createRepositories(db.pool as never, { dataDir: '.' });
  const work = await repos.works.create({ title: '召回段集成测试' });
  workId = work.id;

  await seedChapter(1, '第一章：沈砚在青石桥下等人，雨把檐角敲得很响。'.repeat(20));
  await seedChapter(2, '第二章：老周把灯芯挑亮，说信已经送出去了。'.repeat(20));
  versionOldOfChapter3 = await seedChapter(
    3,
    '第三章旧稿：归雁塔下埋着一封旧信，塔铃响了整夜。'.repeat(20),
  );
  await seedChapter(4, '第四章：阿绫推门进来，袖口还带着未化的雪。'.repeat(20));
});

afterAll(async () => {
  await db?.close();
});

describe('① 当前版本嵌入', () => {
  it('写入 scope=work、只补缺口，第二次运行 scanned=0', async () => {
    const missing = await listVersionsMissingVectors(sql, { workId, limit: 10 });
    expect(missing).toHaveLength(4);

    const result = await embedCurrentVersions(sql, { workId, provider, batchSize: 2, concurrency: 2, limit: 10 });
    expect(result.embedded).toBe(4);
    expect(result.dim).toBe(provider.dim);

    const rows = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chunk_vec WHERE work_id = $1 AND scope = 'work'`,
      [workId],
    );
    expect(rows.rows[0]?.n).toBe(4);

    const second = await embedCurrentVersions(sql, { workId, provider, limit: 10 });
    expect(second.scanned, '已有向量的章不重复嵌入（不重复烧 API）').toBe(0);
    expect(second.embedded).toBe(0);
  });
});

describe('② 换稿后清陈旧向量', () => {
  it('新当前版本入库、旧版本向量被删', async () => {
    const chapter3 = chapterIds.get(3) ?? '';
    const newVersion = await db.pool.query<{ id: string }>(
      `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
       VALUES ($1, 2, $2, 300, 'human') RETURNING id`,
      [chapter3, '第三章新稿：归雁塔的门开了，塔下的土是新翻的。'.repeat(20)],
    );
    const newId = newVersion.rows[0]?.id ?? '';
    await db.pool.query('UPDATE chapters SET current_version_id = $2 WHERE id = $1', [chapter3, newId]);

    const result = await embedCurrentVersions(sql, { workId, provider, limit: 10 });
    expect(result.embedded).toBe(1);
    expect(result.staleDeleted, '被换掉的旧版本向量必须清掉').toBe(1);

    const kept = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chunk_vec WHERE scope = 'work' AND chunk_id = $1`,
      [versionOldOfChapter3],
    );
    expect(kept.rows[0]?.n).toBe(0);
    const now = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chunk_vec WHERE scope = 'work' AND work_id = $1`,
      [workId],
    );
    expect(now.rows[0]?.n).toBe(4);
  });
});

describe('③④ 三轨召回与排除', () => {
  it('有嵌入时按向量召回，命中归雁塔那一章并带章号', async () => {
    const queryEmbedding = await provider.embed(['归雁塔 旧信 塔铃']);
    const result = await workRecallSearch(sql, {
      workId,
      query: '归雁塔 旧信 塔铃',
      terms: ['归雁塔', '旧信'],
      queryEmbedding: queryEmbedding.vectors[0] ?? null,
      excludeChapterIds: [chapterIds.get(1) ?? ''],
      k: 3,
    });
    expect(result.degraded).toBe(false);
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.some((hit) => hit.chapterNo === 3), '第三章新稿应被召回').toBe(true);
    expect(result.hits.some((hit) => hit.chapterNo === 1), '本章必须被排除').toBe(false);
    for (const hit of result.hits) {
      expect(hit.body.length).toBeLessThanOrEqual(600);
    }
  });

  it('没有嵌入时仍走词法+实体两路，并标 degraded', async () => {
    const result = await workRecallSearch(sql, {
      workId,
      query: '归雁塔',
      terms: ['归雁塔'],
      queryEmbedding: null,
      excludeChapterIds: [...chapterIds.values()],
      k: 5,
    });
    expect(result.degraded, '没给查询向量必须显式标降级').toBe(true);
    expect(result.hits, '排除全部章节后不该有结果').toEqual([]);

    const open = await workRecallSearch(sql, {
      workId,
      query: '灯芯',
      terms: ['灯芯'],
      queryEmbedding: null,
      k: 5,
    });
    expect(open.hits.some((hit) => hit.chapterNo === 2), '词法路应命中「灯芯」所在章').toBe(true);
    expect(open.hits[0]?.routes).toContain('trigram');
  });

  it('空查询不检索', async () => {
    const result = await workRecallSearch(sql, { workId, query: '   ', queryEmbedding: null });
    expect(result.hits).toEqual([]);
  });
});

describe('tailSnippet 纯函数口径', () => {
  it('短正文原样返回（去首尾空白），长正文取末尾固定窗口', () => {
    expect(tailSnippet('  abc  ', 10)).toBe('abc');
    expect(tailSnippet('甲'.repeat(100), 10)).toBe('甲'.repeat(10));
  });
});
