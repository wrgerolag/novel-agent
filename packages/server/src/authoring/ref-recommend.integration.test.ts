/**
 * 参考书推荐（书籍画像推荐层）的真库集成测试（0052_ref_profiles）。
 *
 * 覆盖真库才能成立的事：
 * ① 解析任务在建完分块向量后**顺手建画像**（profile_text + 向量都落库）；
 * ② 推荐过滤：已挂载 / 续写源书 / 未 ready 的书都不出现；名额与 limit 生效；档位按排名三档；
 * ③ work_full（挂满 10 本）→ 明确 reason，不给假推荐；
 * ④ 无可用嵌入模型 → degraded + no_embedding，手动路径不受影响；
 * ⑤ 模型隔离：旧模型的画像不参与（model_id 不匹配），补上当前模型画像后恢复；
 * ⑥ `source_hash` 指纹：内容没变 → unchanged，不重复烧嵌入；
 * ⑦ 删书级联：refs 删除时 ref_profiles 随之消失。
 *
 * 每个场景各用一个独立作品（挂载是按作品累加的，共用会互相污染）。
 * 嵌入走 fakeModel 的确定性 hash（dim=2560），语义排序不成立——
 * 断言只看「谁在/谁不在、形状与档位边界」，不看具体名次。
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHashEmbeddingProvider } from '@novel/ai-engine';
import {
  createAuthoringStore,
  createRepositories,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createAuthoringRuntime, type AuthoringRuntime } from './runtime';
import { buildRefProfile, buildRefProfileText } from './ref-profile';
import { MAX_REFS_PER_WORK } from '@novel/shared-types';

const logger = createLogger('ref-recommend-it', 'error');
/** 素材池规模：10 本给 work_full，余下给推荐与隔离场景。 */
const POOL_SIZE = MAX_REFS_PER_WORK + 2;

function book(name: string): string {
  // 每章 ~600 字：切块后 char_len 远过 120 的画像取样线（短章会被样本筛选全丢）。
  const body = `${name}的少年在渡口抬头，风把灯笼吹得摇晃，远山像一道旧疤。`.repeat(10);
  return [`第一章 ${name}·上卷`, body, `第二章 ${name}·下卷`, body].join('\n') + '\n';
}

let db: TestDb;
let repos: RepositorySet;
let store: ReturnType<typeof createAuthoringStore>;
let runtime: AuthoringRuntime;
let runtimeNoEmbedding: AuthoringRuntime;
let dataDir = '';
const hashProvider = createHashEmbeddingProvider();
let poolRefIds: readonly string[] = [];
const works: Record<string, string> = {};

async function rowCount(sql: string, params: readonly unknown[]): Promise<number> {
  const result = await db.pool.query<{ n: string }>(sql, [...params]);
  return Number(result.rows[0]?.n ?? '0');
}

interface RecommendView {
  items: { id: string; title: string; tier: 'primary' | 'related' | 'reference' }[];
  remainingSlots: number;
  limit: number;
  profiled: number;
  profileable: number;
  profiling: number;
  degraded: boolean;
  reason: string | null;
}

function recommend(workId: string, query: string): Promise<RecommendView> {
  return runtime.recommendRefs(workId, { query }) as unknown as Promise<RecommendView>;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-ref-recommend-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  store = createAuthoringStore(db.pool as never);

  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: true, dataDir },
    logger,
    pool: db.pool as never,
  });
  // 无嵌入模型口径：不 fake、库里也没有 model_configs → resolveEmbedding 为 null。
  runtimeNoEmbedding = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
  });

  for (const key of ['rec', 'full', 'sequel', 'degraded']) {
    const work = await store.createWork({ title: `推荐-${key}` });
    works[key] = work.work.id;
  }

  // 素材池：真实解析（含画像自动构建），解析完摘掉挂载退回池子。
  const dir = join(dataDir, 'pool');
  await mkdir(dir, { recursive: true });
  const ids: string[] = [];
  const hostWork = works.rec ?? '';
  for (let i = 0; i < POOL_SIZE; i += 1) {
    const name = `题材书-${String(i + 1).padStart(2, '0')}`;
    const path = join(dir, `${name}.txt`);
    const text = book(name);
    await writeFile(path, new TextEncoder().encode(text));
    const created = (await runtime.createRef({
      workId: hostWork,
      filePath: path,
      fileName: `${name}.txt`,
      sizeBytes: Buffer.byteLength(text),
      title: name,
    })) as { refId: string };
    await runtime.startRefParse(hostWork, created.refId);
    await runtime.drain();
    await repos.refs.detach(hostWork, created.refId);
    ids.push(created.refId);
  }
  poolRefIds = ids;
});

afterAll(async () => {
  await runtime?.drain();
  await runtimeNoEmbedding?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('① 解析后画像自动落库', () => {
  it('每本解析完成的书都有画像，文本含书名/章节标题/正文节选三段', async () => {
    for (const refId of poolRefIds.slice(0, 3)) {
      const profile = await store.getRefProfile(refId);
      expect(profile).not.toBeNull();
      expect(profile?.dim).toBe(2560);
      expect(profile?.profileText).toContain('章节标题：');
      expect(profile?.profileText).toContain('正文节选：');
      expect(profile?.sourceHash).toMatch(/^[0-9a-f]{64}$/u);
    }
    const counts = await store.getRefProfileCounts(null);
    expect(counts.readyRefs).toBe(POOL_SIZE);
    expect(counts.profiledRefs).toBe(POOL_SIZE);
  });

  it('内容没变时重建返回 unchanged，不重复嵌入', async () => {
    const refId = poolRefIds[0] ?? '';
    const outcome = await buildRefProfile({ store, provider: hashProvider, refId });
    expect(outcome.status).toBe('unchanged');
  });
});

describe('② 推荐过滤与名额', () => {
  it('不返回已挂载的书；limit 不超过剩余名额；档位按排名三档', async () => {
    const workId = works.rec ?? '';
    const first = poolRefIds[0] ?? '';
    const second = poolRefIds[1] ?? '';
    await runtime.attachRef(workId, first);
    await runtime.attachRef(workId, second);

    const view = await recommend(workId, '末世中囤货求生的普通人');
    const returnedIds = new Set(view.items.map((item) => item.id));
    expect(returnedIds.has(first)).toBe(false);
    expect(returnedIds.has(second)).toBe(false);
    expect(view.items.length).toBe(MAX_REFS_PER_WORK - 2);
    expect(view.remainingSlots).toBe(MAX_REFS_PER_WORK - 2);
    expect(view.degraded).toBe(false);
    // 档位：1–3 优先看 / 4–7 相关 / 8+ 可参考（本场景 8 条，三种都有）
    expect(view.items.map((item) => item.tier).slice(0, 3)).toEqual(['primary', 'primary', 'primary']);
    expect(view.items.map((item) => item.tier)[3]).toBe('related');
    expect(view.items.at(-1)?.tier).toBe('reference');
    // 显式 limit 也不能越过剩余名额
    const capped = (await runtime.recommendRefs(workId, { query: '修仙', limit: 5 })) as unknown as RecommendView;
    expect(capped.items.length).toBeLessThanOrEqual(5);
  });

  it('续写源书不进推荐（只当正文来源，不当范本）', async () => {
    const workId = works.sequel ?? '';
    const sourceId = poolRefIds[2] ?? '';
    await db.pool.query(
      `UPDATE works SET sequel_source_json = $2::jsonb WHERE id = $1`,
      [workId, JSON.stringify({ kind: 'ref', refId: sourceId, sourceTitle: '题材书-03' })],
    );
    const view = await recommend(workId, '换个世界重新开始的故事');
    expect(view.items.some((item) => item.id === sourceId)).toBe(false);
  });

  it('未 ready 的书不进推荐（profile 还在但状态翻 failed）', async () => {
    const workId = works.rec ?? '';
    const victim = poolRefIds[3] ?? '';
    await repos.refs.markFailed(victim, 'E_TEST', '测试：模拟解析失败');
    const view = await recommend(workId, '日常温馨向');
    expect(view.items.some((item) => item.id === victim)).toBe(false);
    // 恢复 ready，避免影响后续场景的名额与档位断言
    await db.pool.query(`UPDATE refs SET status = 'ready', error_code = NULL WHERE id = $1`, [victim]);
  });
});

describe('③ work_full 与降级', () => {
  it('挂满 10 本后推荐给 work_full，不给假结果', async () => {
    const workId = works.full ?? '';
    for (const refId of poolRefIds.slice(0, MAX_REFS_PER_WORK)) {
      await runtime.attachRef(workId, refId);
    }
    const view = await recommend(workId, '随便什么想法');
    expect(view.items).toEqual([]);
    expect(view.remainingSlots).toBe(0);
    expect(view.reason).toBe('work_full');
    expect(view.degraded).toBe(false);
  });

  it('无可用嵌入模型 → degraded + no_embedding，状态接口报 embeddingReady=false', async () => {
    const workId = works.degraded ?? '';
    const view = (await runtimeNoEmbedding.recommendRefs(workId, { query: '想法' })) as unknown as RecommendView;
    expect(view.items).toEqual([]);
    expect(view.degraded).toBe(true);
    expect(view.reason).toBe('no_embedding');
    const status = (await runtimeNoEmbedding.getRefProfileStatus()) as { embeddingReady: boolean };
    expect(status.embeddingReady).toBe(false);
  });

  it('想法为空 → 400 校验错', async () => {
    const error = await recommend(works.rec ?? '', '   ').catch((e: unknown) => e);
    expect((error as { httpStatus?: number }).httpStatus).toBe(400);
  });
});

describe('④ 模型隔离', () => {
  it('旧模型的画像不参与；换回当前模型口径后恢复', async () => {
    const workId = works.rec ?? '';
    const target = poolRefIds[5] ?? '';
    const source = await store.getRefProfileSource(target);
    expect(source).not.toBeNull();
    const profileText = buildRefProfileText(source!);
    const vector = await hashProvider.embed([profileText]);
    // 伪造一本「旧模型」画像：model_id 指向另一条（真实的）嵌入配置——
    // 换嵌入模型后旧画像不可比，不能参与推荐。
    const stale = await db.pool.query<{ id: string }>(
      `INSERT INTO model_configs (mode, provider, kind, model_name)
       VALUES ('byok', 'stale-provider', 'embedding', 'stale-embed-v1')
       ON CONFLICT (mode, provider, model_name, kind) DO UPDATE SET model_name = EXCLUDED.model_name
       RETURNING id`,
      [],
    );
    const staleModelId = stale.rows[0]?.id ?? '';
    await store.upsertRefProfile(target, {
      profileText,
      embedding: vector.vectors[0] ?? [],
      dim: 2560,
      modelId: staleModelId,
      sourceHash: 'stale-hash',
    });
    // 计数断言放在 recommend 之前：recommend 会触发后台补齐（设计的「旧画像后台重建」），
    // 一旦补齐跑完目标书的画像就回到当前模型口径，计数断言会与它竞态。
    const staleCounts = await store.getRefProfileCounts(null);
    expect(staleCounts.profiledRefs).toBe(POOL_SIZE - 1);
    expect(staleCounts.missingRefs).toBe(1);
    const before = await recommend(workId, '题材无关的查询词');
    expect(before.items.some((item) => item.id === target)).toBe(false);

    // 重建成当前模型的画像后恢复可见；若后台补齐抢先补完，这里就是 unchanged。
    const outcome = await buildRefProfile({ store, provider: hashProvider, refId: target });
    expect(['built', 'unchanged']).toContain(outcome.status);
    const after = await recommend(workId, '题材无关的查询词');
    expect(after.items.some((item) => item.id === target)).toBe(true);
  });
});

describe('⑤ 级联与进度口径', () => {
  it('删书时画像随 refs 级联删除', async () => {
    const refId = poolRefIds[POOL_SIZE - 1] ?? '';
    expect(await rowCount('SELECT count(*) AS n FROM ref_profiles WHERE ref_id = $1', [refId])).toBe(1);
    await store.deleteRef(refId);
    expect(await rowCount('SELECT count(*) AS n FROM ref_profiles WHERE ref_id = $1', [refId])).toBe(0);
  });

  it('画像进度不返回书名与正文（只给计数）', async () => {
    const status = (await runtime.getRefProfileStatus()) as {
      totalRefs: number;
      readyRefs: number;
      profiledRefs: number;
      missingRefs: number;
      parsingRefs: number;
      embeddingReady: boolean;
    };
    expect(status.embeddingReady).toBe(true);
    expect(Object.values(status).every((value) => typeof value !== 'string')).toBe(true);
  });
});
