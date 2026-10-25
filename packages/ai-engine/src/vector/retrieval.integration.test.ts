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
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPoolExecutor,
  createRepositories,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb } from '@novel/storage/testing';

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
let testDb: Awaited<ReturnType<typeof withTestDb>>;

beforeAll(async () => {
  testDb = await withTestDb();
  pool = testDb.pool;
  dbUp = true;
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
  await testDb?.close();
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
         VALUES ($1::uuid, $2::halfvec(2560), $3, 'ref', $4::uuid, NULL)`,
      [ghost, toVectorLiteral(new Array<number>(HASH_EMBEDDING_DIM).fill(0.01)), HASH_EMBEDDING_DIM, refId],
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
    const result = await vectorSearch(db, { refIds: [refId], embedding: queryVector, limit: 5 });
    expect(result.session).toEqual({ efSearch: 40, iterativeScan: 'relaxed_order', exact: false });
    expect(result.rows.some((row) => row.chunkId === targetChunkId)).toBe(true);
    expect(result.rows[0]?.body).toContain('归雁塔');
  });

  it('精确扫描计划确实是 Seq Scan（三件套关闭索引）', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '归雁塔');
    const plan = await explainVectorPlan(db, {
      refIds: [refId],
      embedding: queryVector,
      limit: 3,
      mode: 'exact',
    });
    expect(plan.session.exact).toBe(true);
    expect(plan.seqScanRelations).toContain('chunk_vec');
    expect(plan.indexNames).not.toContain('chunk_vec_hnsw');
  });

  it('HNSW 计划真能选中 chunk_vec_hnsw（cast 与 halfvec opclass 匹配）', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '归雁塔');
    // 小表上 planner 会理性地选 Seq Scan；关掉它才能证明「索引真的可用」。
    // 写错 opclass（如 halfvec 列配 vector_cosine_ops）或 cast 不匹配时，这里会退化成 Seq Scan。
    const plan = await explainVectorPlan(db, {
      refIds: [refId],
      embedding: queryVector,
      limit: 3,
      forceIndex: true,
    });
    expect(plan.indexNames).toContain('chunk_vec_hnsw');
  });

  it('HNSW 与精确扫描排序一致：top-1 相同、分数序列偏差 ≤0.02', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '青石桥');
    // 对拍口径：iterative_scan 关掉（relaxed_order 允许返回近似顺序，
    // 会把「召回率」测成「排序抖动」）；ef_search 放大到覆盖全库，排除截断因素。
    const [hnsw, exact] = await Promise.all([
      vectorSearch(db, { refIds: [refId], embedding: queryVector, limit: 5, efSearch: 200, iterativeScan: 'off' }),
      vectorSearch(db, { refIds: [refId], embedding: queryVector, limit: 5, mode: 'exact' }),
    ]);
    // 语料里 FILLER 段落整段重复，多个块向量逐字相同 → 距离并列。
    // 用 id 集合比较尾部名次，测的是「并列怎么破」而不是召回质量（1024 维时曾侥幸通过），
    // 所以这里比 **top-1 与分数序列**：索引坏掉/opclass 不匹配时分数会明显偏离。
    expect(hnsw.rows[0]?.chunkId).toBe(exact.rows[0]?.chunkId);
    const width = Math.min(hnsw.rows.length, exact.rows.length);
    expect(width).toBeGreaterThan(0);
    for (let i = 0; i < width; i += 1) {
      expect(Math.abs((hnsw.rows[i]?.score ?? 0) - (exact.rows[i]?.score ?? 0))).toBeLessThan(0.02);
    }
  });
});

describe('③ 词法 / 实体 / 摘要粗召回', () => {
  it('2 字查询走 work 范围扫描并命中（word_similarity 排序）', async () => {
    if (!dbUp) return;
    const hits = await trigramSearch(db, { refIds: [refId], query: '归雁', limit: 10 });
    expect(hits.some((hit) => hit.chunkId === targetChunkId)).toBe(true);
    expect(hits.length).toBeGreaterThan(0);
  });

  it('LIKE 通配符被转义：查询 % 不会变成全表匹配', async () => {
    if (!dbUp) return;
    const hits = await trigramSearch(db, { refIds: [refId], query: '%', limit: 10 });
    expect(hits).toEqual([]);
  });

  it('实体路：圣经人物名 → 正文出现位置', async () => {
    if (!dbUp) return;
    const result = await entitySearch(db, { refIds: [refId], workId, query: '沈砚', limit: 10 });
    expect(result.names).toContain('沈砚');
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((hit) => hit.body.includes('沈砚'))).toBe(true);
  });

  it('摘要粗召回能选回目标章', async () => {
    if (!dbUp) return;
    const chapters = await coarseChapterSearch(db, { refIds: [refId], query: '归雁塔', limit: 10 });
    expect(chapters).toContain(targetChapterId);
  });
});

describe('④ 混合检索与降级', () => {
  it('向量+词法+实体 RRF：目标块进入 top-5，GUC 有自证', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '归雁塔');
    const result = await hybridSearch(db, { refIds: [refId], workId, query: '归雁塔', queryEmbedding: queryVector });
    expect(result.degraded).toBe(false);
    expect(result.hits.some((hit) => hit.chunkId === targetChunkId)).toBe(true);
    expect(result.hits[0]?.routes.length).toBeGreaterThan(0);
    expect(result.guc).toEqual({ efSearch: 40, iterativeScan: 'relaxed_order', exact: false });
  });

  it('embedding=none：显式降级为词法与实体，degraded=true 且仍能命中', async () => {
    if (!dbUp) return;
    const result = await hybridSearch(db, { refIds: [refId], workId, query: '归雁塔', queryEmbedding: null });
    expect(result.degraded).toBe(true);
    expect(result.degradedReason).toBe('E_EMBEDDING_DEGRADED');
    expect(result.routes.vector.count).toBe(0);
    expect(result.guc).toBeNull();
    expect(result.hits.some((hit) => hit.chunkId === targetChunkId)).toBe(true);
  });

  it('requireEmbedding=true 且没有向量 → E_EMBEDDING_MISSING', async () => {
    if (!dbUp) return;
    await expect(
      hybridSearch(db, { refIds: [refId], workId, query: '归雁塔', queryEmbedding: null, requireEmbedding: true }),
    ).rejects.toMatchObject({ code: 'E_EMBEDDING_MISSING', httpStatus: 409 });
  });

  it('章纲 boost：命中词段的块标记 boosted，且分数被 ×1.2', async () => {
    if (!dbUp) return;
    const queryVector = await embedQuery(provider, '归雁塔');
    const plain = await hybridSearch(db, { refIds: [refId], workId, query: '归雁塔', queryEmbedding: queryVector });
    const boosted = await hybridSearch(db, {
      refIds: [refId],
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
      refIds: [refId],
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
      await expect(vectorSearch(db, { refIds: [refId], embedding: queryVector, limit: 3 })).rejects.toMatchObject({
        code: 'E_VECTOR_DIM_MISMATCH',
        httpStatus: 422,
      });
      await expect(
        embedRefChunks(db, { refId, provider, batchSize: 2, concurrency: 1 }),
      ).rejects.toMatchObject({ code: 'E_VECTOR_DIM_MISMATCH' });
    } finally {
      await pool.query("UPDATE schema_meta SET value = '2560' WHERE key = 'vector_dim'");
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

describe('⑦ 章节角色过滤：非正文不进召回', () => {
  it('上架感言 / 扉页元数据被标记，且四路都搜不到', async () => {
    if (!dbUp) return;
    const dir = join(__dirname, '../../../../data/tmp');
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'roles-book.txt');
    const text = [
      '书籍信息',
      '书名：角色过滤测试',
      '作者：测试',
      '字数：2000 字',
      '章节数：3 章',
      '【简介】一份用于验证的样本。',
      '',
      '第一章 雨夜',
      '雨落在青瓷盏沿上，他把盏子推回桌心。',
      '上架感言',
      '本书明天上架，求首订与月票。',
      '第二章 灯下',
      '铁锁挂在门上，钥匙在他手里。',
    ].join('\n');
    await writeFile(path, new TextEncoder().encode(text));

    const imported = await importReferenceBook(repos, {
      workId,
      filePath: path,
      title: '角色过滤测试本',
    });
    if (!imported.ok) throw new Error(`导入失败：${imported.code} ${imported.message}`);
    const rolesRefId = imported.refId;

    const roles = await pool.query<{ idx: number; title: string | null; role: string }>(
      'SELECT idx, title, role FROM ref_chapters WHERE ref_id = $1 ORDER BY idx',
      [rolesRefId],
    );
    expect(roles.rows.map((row) => row.role)).toEqual([
      'front_matter',
      'content',
      'notice',
      'content',
    ]);

    // 仍然照常嵌入（标记只控制召回，不改数据；误判可逆）
    await embedRefChunks(db, { refId: rolesRefId, provider, batchSize: 4, concurrency: 1 });
    const vectors = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chunk_vec WHERE scope = 'ref' AND scope_id = $1",
      [rolesRefId],
    );
    expect(vectors.rows[0]?.n ?? 0).toBeGreaterThan(0);

    // 词法：notice 独有词搜不到，正文独有词搜得到
    const noticeHit = await trigramSearch(db, { refIds: [rolesRefId], query: '首订', limit: 10 });
    expect(noticeHit).toHaveLength(0);
    const contentHit = await trigramSearch(db, {
      refIds: [rolesRefId],
      query: '青瓷盏',
      limit: 10,
    });
    expect(contentHit.length).toBeGreaterThan(0);
    expect(contentHit.every((hit) => hit.chapterTitle?.includes('上架感言') !== true)).toBe(true);

    // 向量：即使查询词就来自 notice 段，也不返回非正文块
    const queryEmbedding = await embedQuery(provider, '首订 月票 上架');
    const vec = await vectorSearch(db, {
      refIds: [rolesRefId],
      embedding: queryEmbedding,
      limit: 20,
    });
    expect(vec.rows.length).toBeGreaterThan(0);
    expect(
      vec.rows.every(
        (row) => row.chapterTitle !== '上架感言' && row.chapterTitle !== '开篇',
      ),
    ).toBe(true);

    // 摘要粗召回：notice 章的摘要里有「首订」，也不该被选回
    await pool.query(
      `UPDATE ref_chapters rch
          SET summary = (
            SELECT left(rc.body, 120) FROM ref_chunks rc
             WHERE rc.ref_chapter_id = rch.id ORDER BY rc.idx LIMIT 1
          )
        WHERE rch.ref_id = $1`,
      [rolesRefId],
    );
    const coarse = await coarseChapterSearch(db, {
      refIds: [rolesRefId],
      query: '首订',
      limit: 10,
    });
    expect(coarse).toHaveLength(0);
    const coarseContent = await coarseChapterSearch(db, {
      refIds: [rolesRefId],
      query: '青瓷盏',
      limit: 10,
    });
    expect(coarseContent.length).toBeGreaterThan(0);
  });
});
