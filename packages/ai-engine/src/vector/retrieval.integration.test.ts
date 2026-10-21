/**
 * 检索集成测试（S1-AI-03）——真库 novel_agent_test。
 *
 * 覆盖只有真库才会暴露的事：
 * ① `LOAD 'vector'` + 连接级 SET/SHOW 自证（`SET LOCAL` 在这里会静默无效）；
 * ② HNSW 与精确扫描都能跑，精确计划确实是 Seq Scan；
 * ③ trgm 2 字查询、实体路、摘要粗召回、RRF 融合；
 * ④ 没配嵌入时降级为词法+实体（degraded=true），而不是静默返回空；
 * ⑤ 维度三向校验（meta/列/provider）不一致必须显式报错；
 * ⑥ 嵌入落库幂等、陈旧向量清理、HNSW 索引可重入重建。
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPgPool,
  createPoolExecutor,
  createRepositories,
  MIGRATIONS_DIR,
  runMigrations,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';

import { importReferenceBook } from '../refs/import-ref';
import { asSqlDb, type SqlDb } from '../sql/db';
import { toVectorLiteral } from '../sql/vector';
import { embedQuery, embedRefChunks } from '../embedding/embed-refs';
import { createHashEmbeddingProvider, HASH_EMBEDDING_DIM } from '../embedding/hash';
import {
  explainVectorPlan,
  rebuildVectorIndex,
  vectorIndexInfo,
  vectorSearch,
} from './chunk-vec';
import { coarseChapterSearch } from './coarse';
import { entitySearch } from './entity';
import { hybridSearch } from './hybrid';
import { trigramSearch } from './trigram';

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

const FILLER = '风从门缝里挤进来，灯芯被吹得一明一暗，他坐着没有动，像是在等一个不会来的人。';

function chapter(title: string, opening: string): string {
  return `${title}\n${opening}${FILLER.repeat(6)}\n`;
}

function makeBook(): string {
  return [
    '《检索测试本》',
    '作者：测试',
    '',
    chapter('第一章 雨夜', '沈砚在青石桥下等人，雨把檐角敲得很响。'),
    chapter('第二章 灯下', '老周把灯芯挑亮了些，低声说信已经送出去了。'),
    chapter('第三章 古塔', '归雁塔下埋着一封旧信，塔铃在风里响了整夜。'),
    chapter('第四章 来客', '阿绫推门进来时，袖口还带着未化的雪。'),
    chapter('第五章 雪铃', '琥珀铃在雪夜里响了三次，没有人敢去开门。'),
    chapter('第六章 掌柜', '掌柜的把算盘拨得很慢，眼睛却一直看着门外。'),
    chapter('第七章 归途', '沈砚再次经过青石桥，桥下的水比来时涨了些。'),
    chapter('第八章 尾声', '天快亮时，巷子里的灯一盏一盏灭了。'),
  ].join('\n');
}

let pool: PgPool;
let repos: RepositorySet;
let db: SqlDb;
let workId: string;
let refId: string;
let targetChunkId: string;
let targetChapterId: string;
const provider = createHashEmbeddingProvider();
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
  await runMigrations(pool, MIGRATIONS_DIR, 'retrieval-it');
  repos = createRepositories(pool, { dataDir: join(__dirname, '../../../../data') });
  db = asSqlDb(pool);

  const work = await repos.works.create({ title: '检索集成测试' });
  workId = work.id;

  const dir = join(__dirname, '../../../../data/tmp');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'retrieval-book.txt');
  await writeFile(path, new TextEncoder().encode(makeBook()));

  const imported = await importReferenceBook(repos, { workId, filePath: path, title: '检索测试本' });
  if (!imported.ok) throw new Error(`导入测试书失败：${imported.code} ${imported.message}`);
  refId = imported.refId;

  const embedded = await embedRefChunks(db, { refId, provider, batchSize: 4, concurrency: 2 });
  expect(embedded.chunkCount).toBeGreaterThan(8);

  const target = await pool.query<{ id: string; chapter_id: string }>(
    "SELECT id, ref_chapter_id AS chapter_id FROM ref_chunks WHERE ref_id = $1 AND body LIKE '%归雁塔%' ORDER BY idx LIMIT 1",
    [refId],
  );
  targetChunkId = target.rows[0]?.id ?? '';
  targetChapterId = target.rows[0]?.chapter_id ?? '';

  // 摘要粗召回：用每章首块前 120 字作摘要（真实摘要由摘要任务产出，这里只建基准形状）
  await pool.query(
    `UPDATE ref_chapters rch
        SET summary = (
          SELECT left(rc.body, 120) FROM ref_chunks rc
           WHERE rc.ref_chapter_id = rch.id ORDER BY rc.idx LIMIT 1
        )
      WHERE rch.ref_id = $1`,
    [refId],
  );

  const bible = await pool.query<{ id: string }>(
    'INSERT INTO story_bible (work_id) VALUES ($1) RETURNING id',
    [workId],
  );
  await pool.query('INSERT INTO bible_characters (bible_id, name) VALUES ($1, $2)', [
    bible.rows[0]?.id,
    '沈砚',
  ]);
});

afterAll(async () => {
  await bootstrapLock?.query('SELECT pg_advisory_unlock(20261020)').catch(() => undefined);
  bootstrapLock?.release();
  await pool?.end().catch(() => undefined);
});

describe('① 嵌入落库与幂等', () => {
  it('chunk_vec 行数 = ref_chunks 行数，重跑行数与 chunk_id 均不变', async () => {
    if (!dbUp) return;
    const before = await pool.query<{ id: string }>(
      'SELECT chunk_id AS id FROM chunk_vec WHERE scope_id = $1 ORDER BY chunk_id',
      [refId],
    );
    const second = await embedRefChunks(db, { refId, provider, batchSize: 4, concurrency: 2 });
    const after = await pool.query<{ id: string }>(
      'SELECT chunk_id AS id FROM chunk_vec WHERE scope_id = $1 ORDER BY chunk_id',
      [refId],
    );
    expect(second.embedded).toBe(second.chunkCount);
    expect(after.rows.map((row) => row.id)).toEqual(before.rows.map((row) => row.id));
  });

  it('陈旧向量（chunk 已不存在）会在重跑时被清理', async () => {
    if (!dbUp) return;
    const ghost = '00000000-0000-0000-0000-00000000dead';
    await pool.query(
      `INSERT INTO chunk_vec (chunk_id, embedding, dim, scope, scope_id, work_id)
         VALUES ($1::uuid, $2::vector, $3, 'ref', $4::uuid, $5::uuid)`,
      [ghost, toVectorLiteral(new Array<number>(HASH_EMBEDDING_DIM).fill(0.01)), HASH_EMBEDDING_DIM, refId, workId],
    );
    await embedRefChunks(db, { refId, provider, batchSize: 4, concurrency: 2 });
    const ghostRow = await pool.query('SELECT 1 FROM chunk_vec WHERE chunk_id = $1::uuid', [ghost]);
    expect(ghostRow.rowCount).toBe(0);
  });
});

describe('② 向量检索 / GUC 自证 / 计划断言', () => {
  it('连接级 SET 后 SHOW 自证：ef_search=40、iterative_scan=relaxed_order', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '归雁塔');
    const result = await vectorSearch(db, { workId, embedding: queryVector, limit: 5 });
    expect(result.session).toEqual({ efSearch: 40, iterativeScan: 'relaxed_order', exact: false });
    expect(result.rows.some((row) => row.chunkId === targetChunkId)).toBe(true);
    expect(result.rows[0]?.body).toContain('归雁塔');
  });

  it('精确扫描计划确实是 Seq Scan（三件套关闭索引）', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '归雁塔');
    const plan = await explainVectorPlan(db, {
      workId,
      embedding: queryVector,
      limit: 3,
      mode: 'exact',
    });
    expect(plan.session.exact).toBe(true);
    expect(plan.seqScanRelations).toContain('chunk_vec');
    expect(plan.indexNames).not.toContain('chunk_vec_hnsw');
  });

  it('精确扫描与 HNSW 的 top-5 重叠率 ≥0.9（小库上通常为 1）', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '青石桥');
    const [hnsw, exact] = await Promise.all([
      vectorSearch(db, { workId, embedding: queryVector, limit: 5 }),
      vectorSearch(db, { workId, embedding: queryVector, limit: 5, mode: 'exact' }),
    ]);
    const hnswIds = new Set(hnsw.rows.map((row) => row.chunkId));
    const intersection = exact.rows.filter((row) => hnswIds.has(row.chunkId)).length;
    const denominator = Math.min(exact.rows.length, hnsw.rows.length);
    expect(denominator).toBeGreaterThan(0);
    expect(intersection / denominator).toBeGreaterThanOrEqual(0.9);
  });
});

describe('③ 词法 / 实体 / 摘要粗召回', () => {
  it('2 字查询走 work 范围扫描并命中（word_similarity 排序）', async () => {
    if (!dbUp) return;
    const hits = await trigramSearch(db, { workId, query: '归雁', limit: 10 });
    expect(hits.some((hit) => hit.chunkId === targetChunkId)).toBe(true);
    expect(hits[0]?.score).toBeGreaterThan(0);
  });

  it('LIKE 通配符被转义：查询 % 不会变成全表匹配', async () => {
    if (!dbUp) return;
    const hits = await trigramSearch(db, { workId, query: '%', limit: 10 });
    expect(hits).toEqual([]);
  });

  it('实体路：圣经人物名 → 正文出现位置', async () => {
    if (!dbUp) return;
    const result = await entitySearch(db, { workId, query: '沈砚', limit: 10 });
    expect(result.names).toContain('沈砚');
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((hit) => hit.body.includes('沈砚'))).toBe(true);
  });

  it('摘要粗召回能选回目标章', async () => {
    if (!dbUp) return;
    const chapters = await coarseChapterSearch(db, { workId, query: '归雁塔', limit: 10 });
    expect(chapters).toContain(targetChapterId);
  });
});

describe('④ 混合检索与降级', () => {
  it('向量+词法+实体 RRF：目标块进入 top-5，GUC 有自证', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '归雁塔');
    const result = await hybridSearch(db, { workId, query: '归雁塔', queryEmbedding: queryVector });
    expect(result.degraded).toBe(false);
    expect(result.hits.some((hit) => hit.chunkId === targetChunkId)).toBe(true);
    expect(result.hits[0]?.routes.length).toBeGreaterThan(0);
    expect(result.guc).toEqual({ efSearch: 40, iterativeScan: 'relaxed_order', exact: false });
  });

  it('embedding=none：显式降级为词法与实体，degraded=true 且仍能命中', async () => {
    if (!dbUp) return;
    const result = await hybridSearch(db, { workId, query: '归雁塔', queryEmbedding: null });
    expect(result.degraded).toBe(true);
    expect(result.degradedReason).toBe('E_EMBEDDING_DEGRADED');
    expect(result.routes.vector.count).toBe(0);
    expect(result.guc).toBeNull();
    expect(result.hits.some((hit) => hit.chunkId === targetChunkId)).toBe(true);
  });

  it('requireEmbedding=true 且没有向量 → E_EMBEDDING_MISSING', async () => {
    if (!dbUp) return;
    await expect(
      hybridSearch(db, { workId, query: '归雁塔', queryEmbedding: null, requireEmbedding: true }),
    ).rejects.toMatchObject({ code: 'E_EMBEDDING_MISSING', httpStatus: 409 });
  });

  it('章纲 boost：命中词段的块标记 boosted，且分数被 ×1.2', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '归雁塔');
    const plain = await hybridSearch(db, { workId, query: '归雁塔', queryEmbedding: queryVector });
    const boosted = await hybridSearch(db, {
      workId,
      query: '归雁塔',
      queryEmbedding: queryVector,
      boostTerms: ['归雁塔'],
    });
    // 同一块的分数才可比：boost 会改变排序，不能假设两次的 top-1 是同一块
    const targetPlain = plain.hits.find((hit) => hit.chunkId === targetChunkId);
    const targetBoosted = boosted.hits.find((hit) => hit.chunkId === targetChunkId);
    expect(targetBoosted?.boosted).toBe(true);
    expect(targetBoosted?.score).toBeCloseTo((targetPlain?.score ?? 0) * 1.2, 12);
  });

  it('章节过滤：所有命中都来自候选章', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '归雁塔');
    const result = await hybridSearch(db, {
      workId,
      query: '归雁塔',
      queryEmbedding: queryVector,
      chapterIds: [targetChapterId],
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((hit) => hit.chapterId === targetChapterId)).toBe(true);
  });
});

describe('⑤ 维度守卫', () => {
  it('schema_meta 与 provider 不一致 → E_VECTOR_DIM_MISMATCH（查询与落库都拦）', async () => {
    if (!dbUp) return;
    await pool.query("UPDATE schema_meta SET value = '1536' WHERE key = 'vector_dim'");
    try {
      const queryVector = await embedQuery(provider, '归雁塔');
      await expect(vectorSearch(db, { workId, embedding: queryVector, limit: 3 })).rejects.toMatchObject({
        code: 'E_VECTOR_DIM_MISMATCH',
        httpStatus: 422,
      });
      await expect(
        embedRefChunks(db, { refId, provider, batchSize: 2, concurrency: 1 }),
      ).rejects.toMatchObject({ code: 'E_VECTOR_DIM_MISMATCH' });
    } finally {
      await pool.query("UPDATE schema_meta SET value = '1024' WHERE key = 'vector_dim'");
    }
  });
});

describe('⑥ HNSW 索引可重入重建', () => {
  it('force 重建两次都成功且 indisvalid=true', async () => {
    if (!dbUp) return;
    const executor = createPoolExecutor(pool);
    const first = await rebuildVectorIndex(executor, { concurrently: true, force: true });
    const second = await rebuildVectorIndex(executor, { concurrently: true, force: true });
    expect(first.rebuilt).toBe(true);
    expect(second.rebuilt).toBe(true);
    const info = await vectorIndexInfo(executor);
    expect(info.exists).toBe(true);
    expect(info.valid).toBe(true);
    expect(info.definition).toContain('USING hnsw');
  });
});
