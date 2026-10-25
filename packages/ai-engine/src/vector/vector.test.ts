/**
 * RRF 融合单测（ADR-05 决策 4）：
 * 名次融合与分数量纲无关；boost 只改变排序；同一路重复 id 不重复计分。
 */
import { describe, expect, it } from 'vitest';
import type { SqlDb, SqlSession } from '../sql/db';
import { reciprocalRankFusion, RRF_K } from './rrf';
import { vectorSearch } from './chunk-vec';

interface Doc {
  readonly title: string;
}

function item(id: string): { id: string; value: Doc } {
  return { id, value: { title: id } };
}

describe('reciprocalRankFusion', () => {
  it('双路融合：两路都出现的条目排第一，分数 = 两路名次贡献之和', () => {
    const fused = reciprocalRankFusion<Doc>([
      { route: 'vector', items: [item('a'), item('b'), item('c')] },
      { route: 'trigram', items: [item('b'), item('d')] },
    ]);

    expect(fused[0]?.id).toBe('b');
    expect(fused[0]?.routes).toEqual(['trigram', 'vector']);
    expect(fused[0]?.ranks).toEqual({ vector: 2, trigram: 1 });
    expect(fused[0]?.score).toBeCloseTo(1 / (RRF_K + 2) + 1 / (RRF_K + 1), 12);
    expect(fused[1]?.id).toBe('a');
  });

  it('boost 只改变排序：1.2 倍能把同路的次名次翻到第一', () => {
    const fused = reciprocalRankFusion<Doc>(
      [{ route: 'vector', items: [item('a'), item('b')] }],
      { boost: (doc) => (doc.title === 'b' ? 1.2 : 1) },
    );
    expect(fused.map((row) => row.id)).toEqual(['b', 'a']);
  });

  it('同一路内重复 id 只计第一次名次（不自我叠加）', () => {
    const fused = reciprocalRankFusion<Doc>([
      { route: 'vector', items: [item('a'), item('a'), item('b')] },
    ]);
    const a = fused.find((row) => row.id === 'a');
    expect(a?.score).toBeCloseTo(1 / (RRF_K + 1), 12);
    expect(a?.ranks['vector']).toBe(1);
  });

  it('limit 截断按分数降序，同分按 id 字典序（结果稳定）', () => {
    const fused = reciprocalRankFusion<Doc>(
      [
        { route: 'vector', items: [item('z'), item('y')] },
        { route: 'trigram', items: [item('y'), item('z')] },
      ],
      { limit: 1 },
    );
    expect(fused).toHaveLength(1);
    expect(fused[0]?.id).toBe('y');
  });

  it('空输入返回空结果（不抛错）', () => {
    expect(reciprocalRankFusion<Doc>([])).toEqual([]);
  });
});

/** 只回答向量检索所需 SQL 的假库（用于验证金丝雀逻辑，不连真库）。 */
class FakeVectorDb implements SqlDb {
  constructor(
    private readonly rows: Record<string, unknown>[],
    private readonly scopeRows: number,
  ) {}

  private handle(sql: string): { rows: Record<string, unknown>[]; rowCount: number | null } {
    if (sql.includes('schema_meta')) return { rows: [{ value: '2560' }], rowCount: 1 };
    if (sql.includes('pg_attribute')) return { rows: [{ type: 'halfvec(2560)' }], rowCount: 1 };
    if (sql.startsWith('SHOW hnsw.iterative_scan')) {
      return { rows: [{ 'hnsw.iterative_scan': 'off' }], rowCount: 1 };
    }
    if (sql.startsWith('SHOW hnsw.ef_search')) {
      return { rows: [{ 'hnsw.ef_search': '1' }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT count(*)')) {
      return { rows: [{ n: this.scopeRows }], rowCount: 1 };
    }
    if (sql.includes('FROM chunk_vec')) return { rows: this.rows, rowCount: this.rows.length };
    return { rows: [], rowCount: 0 };
  }

  async query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
  ): Promise<{ rows: R[]; rowCount: number | null }> {
    const result = this.handle(sql);
    return { rows: result.rows as R[], rowCount: result.rowCount };
  }

  async connect(): Promise<SqlSession> {
    return {
      query: <R extends Record<string, unknown> = Record<string, unknown>>(sql: string) =>
        this.query<R>(sql),
      release: () => undefined,
    };
  }
}

describe('向量路短返回金丝雀（E_RETRIEVAL_SHORTFALL）', () => {
  const embedding = new Array<number>(2560).fill(0.01);

  it('返回 0 条但同 scope 有 100 条 → 必须报错（禁止静默截断）', async () => {
    const db = new FakeVectorDb([], 100);
    await expect(
      vectorSearch(db, {
        refIds: ['00000000-0000-0000-0000-0000000000aa'],
        embedding,
        limit: 20,
        efSearch: 1,
        iterativeScan: 'off',
      }),
    ).rejects.toMatchObject({
      code: 'E_RETRIEVAL_SHORTFALL',
      httpStatus: 500,
      detail: { requestedK: 20, returnedN: 0, scopeRows: 100 },
    });
  });

  it('库里本来就不足 k 条 → 正常返回，不报错', async () => {
    const db = new FakeVectorDb([], 10);
    const result = await vectorSearch(db, {
      refIds: ['00000000-0000-0000-0000-0000000000aa'],
      embedding,
      limit: 20,
      efSearch: 1,
      iterativeScan: 'off',
    });
    expect(result.rows).toEqual([]);
    expect(result.scopeRows).toBe(10);
  });
});
