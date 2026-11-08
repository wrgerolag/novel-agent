/**
 * 素材池挂载入口（缺口：库里有 74 本书，但作品侧只有上传入口，挂不上库里已有的）。
 *
 * 覆盖真库才能成立的事：
 * ① `listRefLibrary` 列出全库的书并标出是否已挂在本作品上；
 * ② `attachRef` 挂载幂等，且库里已解析好的书**不重解析、不重嵌入**（chunk 与向量数不变）；
 * ③ 挂载受 PRD「每作品 10 本」硬上限约束，第 11 本报 E_LIMIT_EXCEEDED，摘除一本后可以再挂；
 * ④ 参与融合满额时新书挂上但不参与，并给出原因——不挤掉用户原本在用的书；
 * ⑤ `detachRef` 只解除挂载，库中书与其章节、向量保留（DELETE 才会连带删书）。
 *
 * 每个场景各用一个独立作品：挂载与参与状态是按作品累加的，
 * 共用一个作品会让断言依赖前面用例留下的状态，改一个用例会连带漂。
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAuthoringStore,
  createRepositories,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiError } from '../api/errors';
import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createAuthoringRuntime, type AuthoringRuntime } from './runtime';
import { MAX_REFS_PER_WORK } from '@novel/shared-types';

const logger = createLogger('ref-library-it', 'error');
const POOL_SIZE = MAX_REFS_PER_WORK + 2;

function book(name: string): string {
  const body = `${name}站在渡口，风把灯笼吹得摇晃。`.repeat(3);
  return [`第一章 ${name}的上卷`, body, `第二章 ${name}的下卷`, body].join('\n') + '\n';
}

let db: TestDb;
let repos: RepositorySet;
let store: ReturnType<typeof createAuthoringStore>;
let runtime: AuthoringRuntime;
let dataDir = '';
/** 素材池里的书：导入后立刻从作品摘掉，等价于 ops 导入脚本超出 --attach 时的处理。 */
let poolRefIds: readonly string[] = [];
const works: Record<string, string> = {};

async function countOf(table: 'ref_chunks' | 'chunk_vec', refId: string): Promise<number> {
  const sql =
    table === 'ref_chunks'
      ? 'SELECT count(*)::text AS n FROM ref_chunks WHERE ref_id = $1'
      : `SELECT count(*)::text AS n FROM chunk_vec WHERE scope = 'ref' AND scope_id = $1`;
  const rows = await db.pool.query<{ n: string }>(sql, [refId]);
  return Number(rows.rows[0]?.n ?? '0');
}

async function rejectWith(action: () => Promise<unknown>): Promise<ApiError> {
  try {
    await action();
  } catch (error) {
    return error as ApiError;
  }
  throw new Error('预期抛错，但调用成功了');
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-ref-library-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  store = createAuthoringStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });

  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: true, dataDir },
    logger,
    pool: db.pool as never,
  });

  for (const key of ['list', 'cap', 'participate', 'detach']) {
    const work = await store.createWork({ title: `素材池-${key}` });
    works[key] = work.work.id;
  }

  // 素材池：走真实导入路径（解析 + 嵌入），再把挂载摘掉，
  // 与 ops/import-ref-library.ts 超出 --attach 时留在库里的书同构。
  const dir = join(dataDir, 'pool');
  await mkdir(dir, { recursive: true });
  const ids: string[] = [];
  const hostWork = works.list ?? '';
  for (let i = 0; i < POOL_SIZE; i += 1) {
    const name = `pool-${String(i + 1).padStart(2, '0')}`;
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
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('① 素材池清单', () => {
  it('列出全库的书，并标出未挂载状态与被哪些作品使用', async () => {
    const result = (await runtime.listRefLibrary(works.list ?? '', { limit: 30 })) as {
      items: { id: string; attached: boolean; participate: boolean; workCount: number; status: string }[];
      total: number;
      attached: number;
      limit: number;
      refCount: number;
    };
    expect(result.total).toBe(POOL_SIZE);
    expect(result.attached).toBe(0);
    expect(result.limit).toBe(MAX_REFS_PER_WORK);
    expect(result.refCount).toBe(3);
    expect(result.items.every((item) => item.attached === false)).toBe(true);
    expect(result.items.every((item) => item.workCount === 0)).toBe(true);
    expect(result.items.every((item) => item.status === 'ready')).toBe(true);
  });

  it('按书名过滤，且 % 与 _ 按字面量处理（不当通配符）', async () => {
    const filtered = (await runtime.listRefLibrary(works.list ?? '', { q: 'pool-03' })) as {
      total: number;
      items: { title: string }[];
    };
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]?.title).toBe('pool-03');
    const wildcard = (await runtime.listRefLibrary(works.list ?? '', { q: '100%' })) as { total: number };
    expect(wildcard.total, '若 % 未转义，这条会命中整库').toBe(0);
  });

  it('不存在的作品报 404', async () => {
    const error = await rejectWith(() =>
      runtime.listRefLibrary('00000000-0000-4000-8000-000000000000'),
    );
    expect(error.httpStatus).toBe(404);
  });
});

describe('② 挂载库里已有的书', () => {
  it('挂载不重解析、不重嵌入：chunk 与向量数量前后一致', async () => {
    const refId = poolRefIds[0] ?? '';
    const chunksBefore = await countOf('ref_chunks', refId);
    const vectorsBefore = await countOf('chunk_vec', refId);
    expect(chunksBefore).toBeGreaterThan(0);
    expect(vectorsBefore).toBe(chunksBefore);

    const attached = (await runtime.attachRef(works.list ?? '', refId)) as {
      refId: string;
      attached: boolean;
      alreadyAttached: boolean;
      participate: boolean;
    };
    expect(attached).toMatchObject({
      refId,
      attached: true,
      alreadyAttached: false,
      participate: true,
    });

    const refs = (await runtime.listRefs(works.list ?? '')) as {
      count: number;
      items: { id: string; participate: boolean; status: string }[];
    };
    expect(refs.count).toBe(1);
    expect(refs.items[0]?.id).toBe(refId);
    expect(refs.items[0]?.participate).toBe(true);
    expect(await countOf('ref_chunks', refId)).toBe(chunksBefore);
    expect(await countOf('chunk_vec', refId)).toBe(vectorsBefore);

    const library = (await runtime.listRefLibrary(works.list ?? '', { q: 'pool-01' })) as {
      items: { attached: boolean; workCount: number; participate: boolean }[];
      attached: number;
    };
    expect(library.attached).toBe(1);
    expect(library.items[0]).toMatchObject({ attached: true, workCount: 1, participate: true });
  });

  it('重复挂载幂等：不新增挂载行、不改参与开关', async () => {
    const refId = poolRefIds[0] ?? '';
    await runtime.attachRef(works.list ?? '', refId);
    const second = (await runtime.attachRef(works.list ?? '', refId)) as {
      alreadyAttached: boolean;
      participate: boolean;
    };
    expect(second).toMatchObject({ alreadyAttached: true, participate: true });
    const refs = (await runtime.listRefs(works.list ?? '')) as { count: number };
    expect(refs.count).toBe(1);
  });

  it('书不存在与作品不存在都报 404', async () => {
    const missingRef = await rejectWith(() =>
      runtime.attachRef(works.list ?? '', '00000000-0000-4000-8000-000000000000'),
    );
    expect(missingRef.httpStatus).toBe(404);
    const missingWork = await rejectWith(() =>
      runtime.attachRef('00000000-0000-4000-8000-000000000000', poolRefIds[1] ?? ''),
    );
    expect(missingWork.httpStatus).toBe(404);
  });
});

describe('③ 每作品 10 本硬上限', () => {
  it('第 11 本被拒并给出可执行提示；摘除一本后可以再挂', async () => {
    const workId = works.cap ?? '';
    for (let i = 0; i < MAX_REFS_PER_WORK; i += 1) {
      await runtime.attachRef(workId, poolRefIds[i] ?? '');
    }
    const full = (await runtime.listRefs(workId)) as { count: number };
    expect(full.count).toBe(MAX_REFS_PER_WORK);

    const overflow = poolRefIds[MAX_REFS_PER_WORK] ?? '';
    const error = await rejectWith(() => runtime.attachRef(workId, overflow));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('E_LIMIT_EXCEEDED');
    expect(error.message).toContain(String(MAX_REFS_PER_WORK));
    expect(error.message).toContain('先摘除一本');

    await runtime.detachRef(workId, poolRefIds[0] ?? '');
    const mounted = (await runtime.attachRef(workId, overflow)) as { attached: boolean };
    expect(mounted.attached).toBe(true);
    const after = (await runtime.listRefs(workId)) as { count: number };
    expect(after.count).toBe(MAX_REFS_PER_WORK);
  });
});

describe('④ 参与融合上限不与挂载上限混淆', () => {
  it('参与满额时新书挂上但不参与，并说明原因；已参与的书不被挤掉', async () => {
    const workId = works.participate ?? '';
    // 默认 refCount=3：前三本参与融合，第四本只挂不参与
    await runtime.attachRef(workId, poolRefIds[0] ?? '');
    await runtime.attachRef(workId, poolRefIds[1] ?? '');
    await runtime.attachRef(workId, poolRefIds[2] ?? '');
    const fourth = (await runtime.attachRef(workId, poolRefIds[3] ?? '')) as {
      participate: boolean;
      reason?: string;
    };
    expect(fourth.participate).toBe(false);
    expect(fourth.reason ?? '').toContain('已达');

    const refs = (await runtime.listRefs(workId)) as {
      count: number;
      participating: number;
      refCount: number;
      items: { id: string; participate: boolean }[];
    };
    expect(refs.count).toBe(4);
    expect(refs.participating).toBe(3);
    expect(refs.refCount).toBe(3);
    expect(refs.items.find((item) => item.id === poolRefIds[3])?.participate).toBe(false);
    // 前三本（含最早挂载的）保持参与：挂载新动作没有改变既有选择
    expect(refs.items.filter((item) => item.participate).map((item) => item.id)).toEqual([
      poolRefIds[0],
      poolRefIds[1],
      poolRefIds[2],
    ]);
  });

  it('未解析完的书可以挂载，但不会参与融合', async () => {
    const workId = works.participate ?? '';
    const path = join(dataDir, 'pending.txt');
    await writeFile(path, new TextEncoder().encode('第一章 待解析\n她还没开始讲。\n'));
    const created = await repos.refs.create({
      title: 'pool-pending',
      format: 'txt',
      filePath: path,
      fileHash: `hash-pending-${workId}`,
      sizeBytes: 30,
    });
    const attached = (await runtime.attachRef(workId, created.id)) as {
      participate: boolean;
      reason?: string;
    };
    expect(attached.participate).toBe(false);
    expect(attached.reason ?? '').toContain('还没解析');
  });
});

describe('⑤ 摘除只解挂载', () => {
  it('detachRef 后作品侧看不到，但 refs / ref_chunks / chunk_vec 全保留', async () => {
    const workId = works.detach ?? '';
    // 用一本只挂在这个作品上的书：别的用例共用的书摘除后 otherWorks 不为 0，断言会失真
    const refId = poolRefIds[POOL_SIZE - 1] ?? '';
    await runtime.attachRef(workId, refId);
    const result = (await runtime.detachRef(workId, refId)) as {
      refId: string;
      detached: boolean;
      otherWorks: number;
    };
    expect(result).toMatchObject({ refId, detached: true, otherWorks: 0 });

    const refs = (await runtime.listRefs(workId)) as { items: { id: string }[] };
    expect(refs.items.some((item) => item.id === refId)).toBe(false);
    expect(await countOf('ref_chunks', refId)).toBeGreaterThan(0);
    expect(await countOf('chunk_vec', refId)).toBeGreaterThan(0);
    expect(await store.getRef(refId)).not.toBeNull();

    const library = (await runtime.listRefLibrary(workId, { q: 'pool-12' })) as {
      items: { attached: boolean; workCount: number }[];
    };
    expect(library.items[0]).toMatchObject({ attached: false, workCount: 0 });
  });

  it('书不存在报 404；没挂在该作品上也是幂等摘除', async () => {
    const missing = await rejectWith(() =>
      runtime.detachRef(works.detach ?? '', '00000000-0000-4000-8000-000000000000'),
    );
    expect(missing.httpStatus).toBe(404);
    const again = (await runtime.detachRef(works.detach ?? '', poolRefIds[POOL_SIZE - 1] ?? '')) as {
      detached: boolean;
    };
    expect(again.detached).toBe(true);
  });
});
