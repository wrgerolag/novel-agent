/**
 * S1-API-01 集成测试（真库 5433 / withTestDb；FakeGateway + hash 嵌入，0 次真实网络）。
 *
 * 覆盖接口组 1–24、48、51、52：每组至少 1 个成功 + 1 个错误码。
 */
'use strict';

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFakeGateway, createHashEmbeddingProvider } from '@novel/ai-engine';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { apiRoutes } from './api.route';
import { createAuthoringRuntime, type GatewayKind } from '../authoring/runtime';
import { loadConfig, type AppConfig } from '../config';
import { createLogger } from '../logger';

interface ApiBody {
  readonly code: number | string;
  readonly data: unknown;
  readonly message: string;
  readonly requestId?: string;
}

const logger = createLogger('api-test', 'error');

function parse(res: { body: string }): ApiBody {
  return JSON.parse(res.body) as ApiBody;
}

function dataOf(res: { body: string }): Record<string, unknown> {
  const body = parse(res);
  expect(body.code).toBe(0);
  return body.data as Record<string, unknown>;
}

function errorCode(res: { body: string }): string {
  const body = parse(res);
  return String(body.code);
}

function multipartFile(input: {
  filename: string;
  content: string | Uint8Array;
  field?: string;
}): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----novel${randomUUID()}`;
  const pieces: Buffer[] = [];
  pieces.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${input.field ?? 'file'}"; filename="${input.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      'utf8',
    ),
  );
  pieces.push(
    typeof input.content === 'string' ? Buffer.from(input.content, 'utf8') : Buffer.from(input.content),
  );
  pieces.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    payload: Buffer.concat(pieces),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

const L0_PAYLOAD = {
  genre: '悬疑',
  theme: '记忆与身份',
  centralConflict: '主角追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '冷静克制，慢热',
  lengthTarget: '80 万字',
  mainCharacters: ['林晚', '周沉'],
  worldHook: '记忆可以被机构存档',
  sellingPoint: '档案员视角的悬疑',
};

describe('S1-API-01 /api/v1（真库）', () => {
  let app: FastifyInstance;
  let db: TestDb;
  let dataDir = '';
  let runtime: ReturnType<typeof createAuthoringRuntime>;

  let workId = '';
  let refWithChaptersId = '';
  let archiveId = '';
  let bibleCharacterId = '';
  let l0Id = '';
  let l1Id = '';
  let l2Id = '';
  let draftL0Id = '';

  beforeAll(async () => {
    db = await withTestDb();
    const base = loadConfig();
    dataDir = await mkdtemp(join(tmpdir(), 'novel-api-'));
    const config: AppConfig = { ...base, fakeModel: true, dataDir };
    const gatewayFactory = (kind: GatewayKind): ReturnType<typeof createFakeGateway> => {
      if (kind === 'clarify') {
        return createFakeGateway([
          {
            text: JSON.stringify({
              questions: ['核心冲突是什么？', '主角最怕失去什么？', '希望读者记住什么？'],
            }),
          },
        ]);
      }
      if (kind === 'archive') {
        return createFakeGateway([
          {
            text: JSON.stringify({
              plotSummary: '档案员林晚追查被机构篡改的记忆。',
              characters: [{ name: '林晚', role: '主角', identity: '档案员', firstChapterNo: 1 }],
              relations: [{ fromName: '林晚', relation: '追查', toName: '周沉' }],
              world: [{ name: '记忆档案馆', rule: '记忆可以实体化存档' }],
              style: null,
            }),
          },
        ]);
      }
      return createFakeGateway([
        {
          text: JSON.stringify({ payload: L0_PAYLOAD, chapters: [{ chapterNo: 1, title: '雨停之后' }] }),
        },
      ]);
    };
    runtime = createAuthoringRuntime({
      config,
      logger,
      pool: db.pool,
      gatewayFactory,
      embedding: createHashEmbeddingProvider(),
    });
    app = Fastify({ logger: false });
    await app.register(apiRoutes, { prefix: '/api/v1', runtime, logger });
    await app.ready();
  });

  afterAll(async () => {
    await runtime.drain();
    await app.close();
    await db.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('作品：#2 新建 → #1 列表 → #3 详情 → #4 更新（row_version 冲突）', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '记忆档案馆', genre: '悬疑', target_length: 800000 },
    });
    expect(created.statusCode).toBe(201);
    const createdData = dataOf(created) as { work: { id: string; rowVersion: number; progress: { percent: number } } };
    workId = createdData.work.id;
    expect(createdData.work.rowVersion).toBe(0);
    expect(createdData.work.progress.percent).toBe(0);

    const list = await app.inject({ method: 'GET', url: '/api/v1/works?q=记忆' });
    expect(list.statusCode).toBe(200);
    const listData = dataOf(list) as { items: { id: string }[]; nextCursor: string | null };
    expect(listData.items.some((item) => item.id === workId)).toBe(true);
    expect(listData.nextCursor).toBeNull();

    const detail = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}` });
    expect(detail.statusCode).toBe(200);
    expect((dataOf(detail) as { settings: { refCount: number } }).settings.refCount).toBe(3);

    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}`,
      payload: { title: '记忆档案馆·修订', row_version: 0 },
    });
    expect(updated.statusCode).toBe(200);
    expect((dataOf(updated) as { title: string; rowVersion: number }).rowVersion).toBe(1);

    const conflict = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}`,
      payload: { title: '再次修改', row_version: 0 },
    });
    expect(conflict.statusCode).toBe(409);
    expect(errorCode(conflict)).toBe('E_STATE_CONFLICT');

    const missingVersion = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}`,
      payload: { title: '没有版本' },
    });
    expect(missingVersion.statusCode).toBe(400);
    expect(errorCode(missingVersion)).toBe('E_VALIDATION');
  });

  it('作品：#5 归档/恢复（默认列表不可见）与 #6 删除（真删，级联清库、不删参考书）', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '归档测试' },
    });
    const archivedWorkId = (dataOf(created) as { work: { id: string } }).work.id;

    const archive = await app.inject({ method: 'POST', url: `/api/v1/works/${archivedWorkId}/archive` });
    expect(archive.statusCode).toBe(200);
    expect((dataOf(archive) as { status: string }).status).toBe('archived');

    const defaultList = await app.inject({ method: 'GET', url: '/api/v1/works' });
    const defaultItems = (dataOf(defaultList) as { items: { id: string }[] }).items;
    expect(defaultItems.some((item) => item.id === archivedWorkId)).toBe(false);

    const withArchived = await app.inject({ method: 'GET', url: '/api/v1/works?includeArchived=true' });
    const allItems = (dataOf(withArchived) as { items: { id: string }[] }).items;
    expect(allItems.some((item) => item.id === archivedWorkId)).toBe(true);

    const restore = await app.inject({ method: 'POST', url: `/api/v1/works/${archivedWorkId}/restore` });
    expect(restore.statusCode).toBe(200);
    expect((dataOf(restore) as { status: string }).status).toBe('draft');

    const noConfirm = await app.inject({
      method: 'DELETE',
      url: `/api/v1/works/${archivedWorkId}`,
      payload: { row_version: 2 },
    });
    expect(noConfirm.statusCode).toBe(400);

    const badVersion = await app.inject({
      method: 'DELETE',
      url: `/api/v1/works/${archivedWorkId}`,
      payload: { confirm: '删除', row_version: 99 },
    });
    expect(badVersion.statusCode).toBe(409);

    // 只挂在这部作品上的参考书：删作品不能把它一起删掉（删书是 DELETE /works/:id/refs 的语义）
    const soloForm = multipartFile({
      filename: 'solo.txt',
      content: '第一章 只挂载一本\n\n她把手腕系在床柱上，钥匙放进抽屉最深处。',
    });
    const soloUpload = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${archivedWorkId}/refs`,
      payload: soloForm.payload,
      headers: soloForm.headers,
    });
    expect(soloUpload.statusCode).toBe(201);
    const soloRefId = (dataOf(soloUpload) as { refId: string }).refId;
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/works/${archivedWorkId}/refs/${soloRefId}/parse` }))
        .statusCode,
    ).toBe(202);
    await runtime.drain();
    const soloFile = (
      await db.pool.query<{ file_path: string }>('SELECT file_path FROM refs WHERE id = $1', [soloRefId])
    ).rows[0]?.file_path;
    const rowVersion = (
      await db.pool.query<{ row_version: number }>('SELECT row_version FROM works WHERE id = $1', [archivedWorkId])
    ).rows[0]?.row_version ?? 2;

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/v1/works/${archivedWorkId}`,
      payload: { confirm: '删除', row_version: rowVersion },
    });
    expect(deleted.statusCode).toBe(200);

    // 真删：works 行已物理消失，章节等关联数据由外键级联清除，不可恢复
    const workRow = await db.pool.query<{ id: string }>('SELECT id FROM works WHERE id = $1', [archivedWorkId]);
    expect(workRow.rows).toHaveLength(0);
    const chaptersLeft = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM chapters WHERE work_id = $1',
      [archivedWorkId],
    );
    expect(chaptersLeft.rows[0]?.n).toBe(0);
    // 当前没有「删除前自动整库备份」；不可恢复由 UI 二次确认承担
    expect(existsSync(join(dataDir, 'backups'))).toBe(false);

    // 书、向量、文件留在素材池，只有挂载关系被清掉
    expect(
      (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM refs WHERE id = $1', [soloRefId])).rows[0]?.n,
    ).toBe(1);
    expect(
      (
        await db.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM chunk_vec WHERE scope = 'ref' AND scope_id = $1",
          [soloRefId],
        )
      ).rows[0]?.n,
    ).toBeGreaterThan(0);
    expect(soloFile !== undefined && existsSync(soloFile)).toBe(true);
    expect(
      (
        await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM work_refs WHERE work_id = $1', [
          archivedWorkId,
        ])
      ).rows[0]?.n,
    ).toBe(0);

    const afterDelete = await app.inject({ method: 'GET', url: `/api/v1/works/${archivedWorkId}` });
    expect(afterDelete.statusCode).toBe(404);

    // 还原素材池，避免这本多出来的书影响后续列表断言
    await db.pool.query("DELETE FROM chunk_vec WHERE scope = 'ref' AND scope_id = $1", [soloRefId]);
    await db.pool.query('DELETE FROM ref_chunks WHERE ref_id = $1', [soloRefId]);
    await db.pool.query('DELETE FROM ref_chapters WHERE ref_id = $1', [soloRefId]);
    await db.pool.query('DELETE FROM refs WHERE id = $1', [soloRefId]);
    if (soloFile !== undefined) await rm(soloFile, { force: true });
  });

  it('作品设置：#7 读取 → #8 更新；参数越界 422', async () => {
    const settings = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/settings` });
    expect(settings.statusCode).toBe(200);
    expect((dataOf(settings) as { refCount: number }).refCount).toBe(3);

    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/settings`,
      payload: { ref_count: 5, imitationStrength: 'heavy', autoRevise: false },
    });
    expect(updated.statusCode).toBe(200);
    expect((dataOf(updated) as { effectiveFrom: string; settings: { refCount: number } }).settings.refCount).toBe(5);

    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/settings`,
      payload: { ref_count: 11 },
    });
    expect(invalid.statusCode).toBe(422);
    expect(errorCode(invalid)).toBe('E_LIMIT_EXCEEDED');
  });

  it('作品设置：风格预设与生成档位经 HTTP 层写入/清掉（路由映射表回归）', async () => {
    // 2026-11-11 实测翻车：PATCH 路由的 camel/snake 映射表漏了 stylePreset/beatMode，
    // UI 保存请求 200 但字段被静默丢弃，作品库「未配文风」永远不消失。
    // 用例自建作品（不依赖其它用例的执行顺序），单跑 -t 也能过。
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '预设映射回归', genre: '悬疑' },
    });
    expect(created.statusCode).toBe(201);
    const presetWorkId = (dataOf(created) as { work: { id: string } }).work.id;

    const save = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${presetWorkId}/settings`,
      payload: { stylePreset: 'gufeng', beatMode: 'refined' },
    });
    expect(save.statusCode).toBe(200);
    const saved = (dataOf(save) as { settings: { stylePreset: string | null; beatMode: string } }).settings;
    expect(saved.stylePreset).toBe('gufeng');
    expect(saved.beatMode).toBe('refined');

    const read = await app.inject({ method: 'GET', url: `/api/v1/works/${presetWorkId}/settings` });
    expect(read.statusCode).toBe(200);
    expect((dataOf(read) as { stylePreset: string | null }).stylePreset).toBe('gufeng');

    // snake_case 同样能映射
    const snake = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${presetWorkId}/settings`,
      payload: { style_preset: 'fanqie' },
    });
    expect(snake.statusCode).toBe(200);
    expect((dataOf(snake) as { settings: { stylePreset: string | null } }).settings.stylePreset).toBe('fanqie');

    // null = 清掉预设（?? 会把 null 吃成 undefined 的回归：清空操作必须能通过路由层）
    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${presetWorkId}/settings`,
      payload: { stylePreset: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect((dataOf(cleared) as { settings: { stylePreset: string | null } }).settings.stylePreset).toBeNull();

    // 未知预设 id → 400（validationError 口径，与 runtime 层集成测试一致）
    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${presetWorkId}/settings`,
      payload: { stylePreset: 'nope' },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it('需求澄清：#19 出域未确认 409 → 确认后返回 questions；空消息 400', async () => {
    const unacked = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/clarify`,
      payload: { messages: [{ role: 'user', content: '我想写一个关于记忆的悬疑故事' }] },
    });
    expect(unacked.statusCode).toBe(409);
    expect(errorCode(unacked)).toBe('E_EXFIL_UNACKED');

    const ack = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings',
      payload: { exfiltrationAck: true },
    });
    expect(ack.statusCode).toBe(200);

    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/clarify`,
      payload: { messages: [{ role: 'user', content: '我想写一个关于记忆的悬疑故事' }] },
    });
    expect(ok.statusCode).toBe(200);
    const questions = (dataOf(ok) as { questions: string[] }).questions;
    expect(questions).toHaveLength(3);

    const empty = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/clarify`,
      payload: { messages: [] },
    });
    expect(empty.statusCode).toBe(400);
    expect(errorCode(empty)).toBe('E_VALIDATION');
  });

  it('参考书：#10 上传 → #11 解析 → #9 列表 → #12 章节分页 → #13 删除', async () => {
    const content = [
      '第一章 雨停之后',
      '林晚站在记忆档案馆的门口，雨水沿着檐角滴落。她记得自己曾经来过这里。',
      '第二章 匿名档案',
      '档案袋上没有署名，只有一行字：林晚，女，记忆档案员。',
    ].join('\n\n');
    const form = multipartFile({ filename: 'memory.txt', content });
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs`,
      payload: form.payload,
      headers: form.headers,
    });
    expect(uploaded.statusCode).toBe(201);
    refWithChaptersId = (dataOf(uploaded) as { refId: string }).refId;

    const parse = await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/${refWithChaptersId}/parse` });
    expect(parse.statusCode).toBe(202);
    expect(typeof (dataOf(parse) as { taskId: string }).taskId).toBe('string');
    await runtime.drain();

    // 嵌入也记账：role=embedding，token 可观测（价目表暂无 embedding 价目，cost=0）
    const embeddingUsage = await db.pool.query<{ calls: number; tokens: number }>(
      `SELECT count(*)::int AS calls, COALESCE(SUM(tokens_in), 0)::int AS tokens
         FROM usage_ledger WHERE role = 'embedding'`,
    );
    expect(Number(embeddingUsage.rows[0]?.calls ?? 0)).toBeGreaterThan(0);
    expect(Number(embeddingUsage.rows[0]?.tokens ?? 0)).toBeGreaterThan(0);

    const refs = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/refs` });
    expect(refs.statusCode).toBe(200);
    const refsData = dataOf(refs) as { items: { id: string; status: string; chapterCount: number }[]; count: number };
    const ready = refsData.items.find((item) => item.id === refWithChaptersId);
    expect(ready?.status).toBe('ready');
    expect(ready?.chapterCount).toBeGreaterThanOrEqual(2);

    const chapters = await app.inject({
      method: 'GET',
      url: `/api/v1/refs/${refWithChaptersId}/chapters?limit=1`,
    });
    expect(chapters.statusCode).toBe(200);
    const chaptersData = dataOf(chapters) as { items: { idx: number }[]; nextCursor: string | null };
    expect(chaptersData.items).toHaveLength(1);
    expect(chaptersData.nextCursor).not.toBeNull();

    const secondPage = await app.inject({
      method: 'GET',
      url: `/api/v1/refs/${refWithChaptersId}/chapters?limit=1&cursor=${encodeURIComponent(chaptersData.nextCursor ?? '')}`,
    });
    expect((dataOf(secondPage) as { items: { idx: number }[] }).items.length).toBeGreaterThan(0);

    const unsupported = multipartFile({ filename: 'book.pdf', content: '%PDF-1.7' });
    const rejected = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs`,
      payload: unsupported.payload,
      headers: unsupported.headers,
    });
    expect(rejected.statusCode).toBe(415);
    expect(errorCode(rejected)).toBe('E_UNSUPPORTED_FORMAT');

    const parsedMissing = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs/${randomUUID()}/parse`,
    });
    expect(parsedMissing.statusCode).toBe(404);
    expect(errorCode(parsedMissing)).toBe('E_NOT_FOUND');

    // 删除一棵独立的参考书，主参考书保留给检索与档案用例
    const secondContent = '第一章 第二本\n\n这是第二本参考书，用于删除用例。';
    const secondForm = multipartFile({ filename: 'second.txt', content: secondContent });
    const secondUpload = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs`,
      payload: secondForm.payload,
      headers: secondForm.headers,
    });
    const secondId = (dataOf(secondUpload) as { refId: string }).refId;
    const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/works/${workId}/refs/${secondId}` });
    expect(deleted.statusCode).toBe(200);
    const missingDelete = await app.inject({ method: 'DELETE', url: `/api/v1/works/${workId}/refs/${secondId}` });
    expect(missingDelete.statusCode).toBe(404);

    // 删除已解析参考书必须连带 chunk_vec（无外键，孤儿向量会让检索命中已删内容）
    const thirdForm = multipartFile({
      filename: 'third.txt',
      content: '第一章 第三本\n\n第三本参考书，用于验证删除连带向量。',
    });
    const thirdUpload = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs`,
      payload: thirdForm.payload,
      headers: thirdForm.headers,
    });
    const thirdId = (dataOf(thirdUpload) as { refId: string }).refId;
    await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/${thirdId}/parse` });
    await runtime.drain();
    const beforeVectors = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chunk_vec WHERE scope = 'ref' AND scope_id = $1`,
      [thirdId],
    );
    expect(beforeVectors.rows[0]?.n ?? 0).toBeGreaterThan(0);
    const deleteThird = await app.inject({ method: 'DELETE', url: `/api/v1/works/${workId}/refs/${thirdId}` });
    expect(deleteThird.statusCode).toBe(200);
    const afterVectors = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chunk_vec WHERE scope = 'ref' AND scope_id = $1`,
      [thirdId],
    );
    expect(afterVectors.rows[0]?.n ?? 0).toBe(0);
  });

  it('素材池：#9b 清单 → 挂载（幂等）→ 只摘挂载不删书', async () => {
    // 先造一本「库里有、作品上没挂」的书：上传+解析后把挂载行删掉（等价 ops 导入超 --attach）
    const poolForm = multipartFile({
      filename: 'pool-route.txt',
      content: '第一章 池中的书\n\n这本书只在素材池里，等别的作品来挂。\n\n第二章 等待\n\n它还没有主人。',
    });
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs`,
      payload: poolForm.payload,
      headers: poolForm.headers,
    });
    expect(uploaded.statusCode).toBe(201);
    const poolId = (dataOf(uploaded) as { refId: string }).refId;
    await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/${poolId}/parse` });
    await runtime.drain();
    await db.pool.query('DELETE FROM work_refs WHERE work_id = $1 AND ref_id = $2', [workId, poolId]);

    const listed = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/ref-library?q=pool-route` });
    expect(listed.statusCode).toBe(200);
    const listData = dataOf(listed) as {
      items: { id: string; attached: boolean; participate: boolean; workCount: number; status: string }[];
      total: number;
      limit: number;
      refCount: number;
    };
    expect(listData.total).toBe(1);
    expect(listData.items[0]).toMatchObject({ id: poolId, attached: false, workCount: 0, status: 'ready' });
    expect(listData.limit).toBe(10);

    const badLimit = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/ref-library?limit=0` });
    expect(badLimit.statusCode).toBe(400);
    expect(errorCode(badLimit)).toBe('E_VALIDATION');

    const missingBody = await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/attach`, payload: {} });
    expect(missingBody.statusCode).toBe(400);
    expect(errorCode(missingBody)).toBe('E_VALIDATION');

    const attached = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs/attach`,
      payload: { ref_id: poolId },
    });
    expect(attached.statusCode).toBe(201);
    expect(dataOf(attached)).toMatchObject({ refId: poolId, attached: true, alreadyAttached: false });

    const again = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs/attach`,
      payload: { ref_id: poolId },
    });
    expect(again.statusCode).toBe(201);
    expect(dataOf(again)).toMatchObject({ alreadyAttached: true });

    const unknownRef = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs/attach`,
      payload: { ref_id: randomUUID() },
    });
    expect(unknownRef.statusCode).toBe(404);

    const detached = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs/${poolId}/detach`,
    });
    expect(detached.statusCode).toBe(200);
    expect(dataOf(detached)).toMatchObject({ refId: poolId, detached: true });

    // 摘除后库中书、章节、向量都还在（DELETE 才会连带删）
    const kept = await db.pool.query<{ n: number }>(
      `SELECT ((SELECT count(*) FROM refs WHERE id = $1)::int
             + (SELECT count(*) FROM ref_chunks WHERE ref_id = $1)::int
             + (SELECT count(*) FROM chunk_vec WHERE scope = 'ref' AND scope_id = $1)::int) AS n`,
      [poolId],
    );
    expect(Number(kept.rows[0]?.n ?? 0)).toBeGreaterThan(2);
    const afterDetach = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/refs` });
    const detachItems = (dataOf(afterDetach) as { items: { id: string }[] }).items;
    expect(detachItems.some((item) => item.id === poolId)).toBe(false);
  });

  it('素材池总览：GET /refs 不带作品上下文也能列全，并给向量块数与挂载着它的作品', async () => {
    const form = multipartFile({
      filename: 'pool-global.txt',
      content: '第一章 全局池\n\n这本书只属于素材池，任何作品都可以来挂。\n\n第二章 共用\n\n挂上去也不重解析。',
    });
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs`,
      payload: form.payload,
      headers: form.headers,
    });
    expect(uploaded.statusCode).toBe(201);
    const poolId = (dataOf(uploaded) as { refId: string }).refId;
    await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/${poolId}/parse` });
    await runtime.drain();
    await db.pool.query('DELETE FROM work_refs WHERE ref_id = $1', [poolId]);

    // offset=0 是第一页（早先用 intQuery 校验会把它打成 400，前端按 0 起翻页就直接红）
    const listed = await app.inject({ method: 'GET', url: '/api/v1/refs?q=pool-global&limit=100&offset=0' });
    expect(listed.statusCode).toBe(200);
    const globalData = dataOf(listed) as {
      items: { id: string; status: string; wordCount: number; workCount: number; vectorChunks: number; workIds: string[] }[];
      total: number;
      limit: number;
    };
    expect(globalData.total).toBe(1);
    expect(globalData.limit).toBe(10);
    expect(globalData.items[0]).toMatchObject({ id: poolId, status: 'ready', workCount: 0 });
    // 解析完成 = 向量已生成，总览页直接读这两个数
    expect(globalData.items[0]!.vectorChunks).toBeGreaterThan(0);
    expect(globalData.items[0]!.workIds).toEqual([]);

    await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/attach`, payload: { ref_id: poolId } });
    const afterAttach = await app.inject({ method: 'GET', url: '/api/v1/refs?q=pool-global' });
    const attachedRow = (dataOf(afterAttach) as { items: { id: string; workCount: number; workIds: string[] }[] })
      .items.find((item) => item.id === poolId);
    expect(attachedRow).toMatchObject({ workCount: 1, workIds: [workId] });

    const badLimit = await app.inject({ method: 'GET', url: '/api/v1/refs?limit=0' });
    expect(badLimit.statusCode).toBe(400);
    expect(errorCode(badLimit)).toBe('E_VALIDATION');

    const badOffset = await app.inject({ method: 'GET', url: '/api/v1/refs?offset=-1' });
    expect(badOffset.statusCode).toBe(400);
    expect(errorCode(badOffset)).toBe('E_VALIDATION');

    await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/${poolId}/detach` });
    const gone = await app.inject({ method: 'GET', url: '/api/v1/refs?q=pool-global' });
    expect((dataOf(gone) as { items: { workCount: number }[] }).items[0]?.workCount).toBe(0);
    const removed = await app.inject({ method: 'DELETE', url: `/api/v1/works/${workId}/refs/${poolId}` });
    expect(removed.statusCode).toBe(200);
  });

  it('参考书参与融合：逐本开关、数量上限、参数与缺失校验', async () => {
    // 两本新书：验证「参与中」计数与上限，用例结束时删除，不影响后续检索/档案断言
    const ids: string[] = [];
    for (const [index, name] of ['cap-a.txt', 'cap-b.txt'].entries()) {
      const form = multipartFile({
        filename: name,
        content: `第一章 参与测试${String(index)}\n\n这是用于参与融合开关的书${String(index)}。`,
      });
      const uploaded = await app.inject({
        method: 'POST',
        url: `/api/v1/works/${workId}/refs`,
        payload: form.payload,
        headers: form.headers,
      });
      const refId = (dataOf(uploaded) as { refId: string }).refId;
      ids.push(refId);
      await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/${refId}/parse` });
      await runtime.drain();
    }

    // 上限压到 1：关掉一本再打开，应被拒（另一本仍占着名额）
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/settings`,
      payload: { ref_count: 1 },
    });
    const turnOff = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/refs/${ids[0]}`,
      payload: { participate: false },
    });
    expect(turnOff.statusCode).toBe(200);
    const blocked = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/refs/${ids[0]}`,
      payload: { participate: true },
    });
    expect(blocked.statusCode).toBe(422);
    expect(errorCode(blocked)).toBe('E_LIMIT_EXCEEDED');
    const stillList = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/refs` });
    const still = dataOf(stillList) as {
      items: { id: string; participate: boolean }[];
      participating: number;
      refCount: number;
    };
    expect(still.refCount, '列表要回显数量上限，UI 才能解释为什么开不了').toBe(1);
    expect(still.items.find((item) => item.id === ids[0])?.participate).toBe(false);

    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/refs/${ids[1]}`,
      payload: { participate: 'yes' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(errorCode(invalid)).toBe('E_VALIDATION');
    const missing = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/refs/${randomUUID()}`,
      payload: { participate: true },
    });
    expect(missing.statusCode).toBe(404);

    // 收尾：恢复上限与主参考书的参与状态，删除两本测试书
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/settings`,
      payload: { ref_count: 3 },
    });
    const reopened = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/refs/${ids[0]}`,
      payload: { participate: true },
    });
    expect(reopened.statusCode).toBe(200);
    for (const id of ids) {
      await app.inject({ method: 'DELETE', url: `/api/v1/works/${workId}/refs/${id}` });
    }
    const mainRef = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/refs` });
    const mainData = dataOf(mainRef) as { items: { id: string; participate: boolean }[] };
    expect(
      mainData.items.find((item) => item.id === refWithChaptersId)?.participate,
      '主参考书必须仍在融合集合里，否则后续档案与检索用例的前提就变了',
    ).toBe(true);
  });

  it('参考书上限：第 11 本返回 422（EX-02）', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '上限测试' },
    });
    const limitWorkId = (dataOf(created) as { work: { id: string } }).work.id;
    for (let i = 0; i < 10; i += 1) {
      // 书是库级资产：先建书，再挂到本作品（上限按挂载数算）
      const inserted = await db.pool.query<{ id: string }>(
        `INSERT INTO refs (title, format, file_path, file_hash, size_bytes)
         VALUES ($1, 'txt', $2, $3, 10) RETURNING id`,
        [`ref-${String(i)}`, `C:/tmp/ref-${String(i)}.txt`, `hash-${String(i)}`],
      );
      await db.pool.query('INSERT INTO work_refs (work_id, ref_id) VALUES ($1, $2)', [
        limitWorkId,
        inserted.rows[0]?.id,
      ]);
    }
    const form = multipartFile({ filename: 'eleventh.txt', content: '第一章 第十一本\n\n超出上限。' });
    const rejected = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${limitWorkId}/refs`,
      payload: form.payload,
      headers: form.headers,
    });
    expect(rejected.statusCode).toBe(422);
    expect(errorCode(rejected)).toBe('E_LIMIT_EXCEEDED');
  });

  it('参考书解析失败：空文件在后台标记 failed（EX-01 隔离）', async () => {
    const form = multipartFile({ filename: 'empty.txt', content: '' });
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/refs`,
      payload: form.payload,
      headers: form.headers,
    });
    const emptyRefId = (dataOf(uploaded) as { refId: string }).refId;
    await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/${emptyRefId}/parse` });
    await runtime.drain();
    const refs = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/refs` });
    const failed = (dataOf(refs) as { items: { id: string; status: string; errorCode: string | null }[] }).items.find(
      (item) => item.id === emptyRefId,
    );
    expect(failed?.status).toBe('failed');
    expect(failed?.errorCode).toBe('E_REF_EMPTY');

    const retry = await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/${emptyRefId}/parse` });
    expect(retry.statusCode).toBe(202);
    await runtime.drain();
    const afterRetry = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/refs` });
    const retried = (dataOf(afterRetry) as { items: { id: string; status: string }[] }).items.find(
      (item) => item.id === emptyRefId,
    );
    expect(retried?.status).toBe('failed');
  });

  it('档案：#14 抽取（异步）→ #15 最新 → #16 人工保存新版本（409/404）', async () => {
    const noRefWork = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '无参考书作品' },
    });
    const noRefWorkId = (dataOf(noRefWork) as { work: { id: string } }).work.id;
    const conflict = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${noRefWorkId}/archives`,
    });
    expect(conflict.statusCode).toBe(409);
    expect(errorCode(conflict)).toBe('E_STATE_CONFLICT');

    await app.inject({ method: 'PUT', url: '/api/v1/settings', payload: { exfiltrationAck: false } });
    const unacked = await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/archives` });
    expect(unacked.statusCode).toBe(409);
    expect(errorCode(unacked)).toBe('E_EXFIL_UNACKED');
    await app.inject({ method: 'PUT', url: '/api/v1/settings', payload: { exfiltrationAck: true } });

    const extract = await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/archives` });
    expect(extract.statusCode).toBe(202);
    const extractData = dataOf(extract) as { runId: string };
    await runtime.drain();

    const latestRun = await app.inject({
      method: 'GET',
      url: `/api/v1/works/${workId}/archive-extractions/latest`,
    });
    expect(latestRun.statusCode).toBe(200);
    const latestData = dataOf(latestRun) as {
      run: { id: string };
      source: string;
      remainingChapters: number;
    };
    expect(latestData.run.id).toBe(extractData.runId);
    expect(latestData.source).toBe('reference');
    expect(typeof latestData.remainingChapters).toBe('number');

    const missingResume = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/archives`,
      payload: { resume_run_id: '00000000-0000-0000-0000-000000000000' },
    });
    expect(missingResume.statusCode).toBe(404);

    // 章级归类：逐章梗概必须回填 ref_chapters.summary（架构 §8.1 粗召回此前没有生产者）
    const summarized = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM ref_chapters rch
         JOIN work_refs wr ON wr.ref_id = rch.ref_id
        WHERE wr.work_id = $1 AND rch.summary IS NOT NULL AND rch.summary <> ''`,
      [workId],
    );
    expect(Number(summarized.rows[0]?.n ?? 0), '应有章节拿到摘要').toBeGreaterThan(0);

    const latest = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/archives/latest` });
    expect(latest.statusCode).toBe(200);
    const archive = dataOf(latest) as {
      id: string;
      version: number;
      rowVersion: number;
      characters: { name: string }[];
    };
    archiveId = archive.id;
    expect(archive.version).toBe(1);
    expect(archive.characters[0]?.name).toBe('林晚');

    const saved = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/archives/${archiveId}/versions`,
      payload: {
        row_version: 0,
        plot: '人工修订后的剧情梗概',
        characters: [{ name: '林晚', role: '主角', identity: '记忆档案员' }],
        world: [{ name: '记忆档案馆', rule: '记忆可被读取' }],
        style: { pov: '第一人称', paragraphRhythm: '短句为主', avgSentenceLen: 18.5, dialogueRatio: 0.3 },
      },
    });
    expect(saved.statusCode).toBe(201);
    const savedData = dataOf(saved) as {
      version: number;
      plotSummary: string;
      style: { pov: string; paragraphRhythm: string; avgSentenceLen: number; dialogueRatio: number } | null;
    };
    expect(savedData.version).toBe(2);
    expect(savedData.plotSummary).toBe('人工修订后的剧情梗概');
    expect(savedData.style).toMatchObject({ pov: '第一人称', paragraphRhythm: '短句为主', avgSentenceLen: 18.5, dialogueRatio: 0.3 });

    const stale = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/archives/${archiveId}/versions`,
      payload: { row_version: 99, plot: '过期版本' },
    });
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale)).toBe('E_STATE_CONFLICT');

    const missing = await app.inject({
      method: 'GET',
      url: `/api/v1/works/${noRefWorkId}/archives/latest`,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('设定圣经：#17 读取 → #18 编辑实体（保存新版本）', async () => {
    const bible = await db.pool.query<{ id: string }>(
      'INSERT INTO story_bible (work_id, version) VALUES ($1, 1) RETURNING id',
      [workId],
    );
    const bibleId = bible.rows[0]?.id ?? '';
    const character = await db.pool.query<{ id: string }>(
      `INSERT INTO bible_characters (bible_id, name, role, identity)
       VALUES ($1, '林晚', '主角', '档案员') RETURNING id`,
      [bibleId],
    );
    bibleCharacterId = character.rows[0]?.id ?? '';

    const read = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/bible` });
    expect(read.statusCode).toBe(200);
    expect((dataOf(read) as { version: number }).version).toBe(1);

    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/bible/characters/${bibleCharacterId}`,
      payload: { identity: '记忆档案员' },
    });
    expect(updated.statusCode).toBe(200);
    const updatedData = dataOf(updated) as {
      bible: { version: number; characters: { identity: string }[] };
      entity: { identity: string };
    };
    expect(updatedData.bible.version).toBe(2);
    expect(updatedData.entity.identity).toBe('记忆档案员');
    expect(updatedData.bible.characters[0]?.identity).toBe('记忆档案员');

    const missingEntity = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/bible/characters/${randomUUID()}`,
      payload: { identity: '不存在' },
    });
    expect(missingEntity.statusCode).toBe(409);

    const badEntity = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/bible/aliens/${bibleCharacterId}`,
      payload: { name: 'x' },
    });
    expect(badEntity.statusCode).toBe(400);
  });

  // 回归防御：曾用 `WHERE label = ?` 定位待更新行，两条同名条目会改错到另一条上。
  it('设定圣经：同名条目分别更新互不串扰 + 改版后列表顺序稳定', async () => {
    const latest = await db.pool.query<{ id: string; version: number }>(
      'SELECT id, version FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
      [workId],
    );
    const startVersion = latest.rows[0]?.version ?? 0;
    const bibleId = latest.rows[0]?.id ?? '';

    // 显式给两条「同年同月同日同分」以外的不同创建时间：readBible 按
    // ORDER BY created_at, id 排序，若两条 created_at 相同就只能比随机 uuid，
    // 改版后顺序必然漂移——那是数据模型的固有属性，不是本用例要守的口径。
    const inserted = await db.pool.query<{ id: string }>(
      `INSERT INTO bible_foreshadows (bible_id, label, set_chapter_no, notes, created_at)
       VALUES ($1, '父亲的怀表', 1, '第一条', now() - interval '2 minutes'),
              ($1, '父亲的怀表', 2, '第二条', now() - interval '1 minute')
       RETURNING id`,
      [bibleId],
    );
    const firstId = inserted.rows[0]?.id ?? '';
    const secondId = inserted.rows[1]?.id ?? '';
    expect(inserted.rows).toHaveLength(2);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/bible/foreshadows/${secondId}`,
      payload: { plannedPayoffChapterNo: 30, notes: '第二条已定回收章' },
    });
    expect(patched.statusCode).toBe(200);

    const readBack = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/bible` });
    type Says = Readonly<{
      id: string;
      label: string;
      setChapterNo: number | null;
      plannedPayoffChapterNo: number | null;
      notes: string | null;
    }>;
    const bible = dataOf(readBack) as { version: number; foreshadows: readonly Says[] };
    expect(bible.version).toBe(startVersion + 1);

    // 两条同名条目都还在，没有被互相覆盖或合并
    const twins = bible.foreshadows.filter((item) => item.label === '父亲的怀表');
    expect(twins).toHaveLength(2);

    const updatedOne = bible.foreshadows.find((item) => item.plannedPayoffChapterNo === 30);
    expect(updatedOne?.setChapterNo).toBe(2);
    expect(updatedOne?.notes).toBe('第二条已定回收章');

    // 关键断言：另一条同名条目必须原封不动
    const untouched = bible.foreshadows.find(
      (item) => item.label === '父亲的怀表' && item.setChapterNo === 1,
    );
    expect(untouched).toBeDefined();
    expect(untouched?.plannedPayoffChapterNo).toBeNull();
    expect(untouched?.notes).toBe('第一条');

    // 改版复制保留 created_at，多轮编辑后列表顺序不漂移。
    // 注意：每次保存都会产出新的圣经版本，旧 id 随即失效（409），客户端必须换用
    // 返回体里的最新 id 再改下一处——线索板 UI 要按这个口径刷新。
    const orderBefore = bible.foreshadows.map((item) => item.setChapterNo);
    const firstIdNow = bible.foreshadows.find((item) => item.setChapterNo === 1)?.id ?? '';
    const patchedFirst = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/bible/foreshadows/${firstIdNow}`,
      payload: { plannedPayoffChapterNo: 20 },
    });
    expect(patchedFirst.statusCode).toBe(200);

    const staleId = await app.inject({
      method: 'PATCH',
      url: `/api/v1/works/${workId}/bible/foreshadows/${firstId}`,
      payload: { plannedPayoffChapterNo: 99 },
    });
    expect(staleId.statusCode).toBe(409);

    const readAgain = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/bible` });
    const afterTwice = dataOf(readAgain) as { version: number; foreshadows: readonly Says[] };
    expect(afterTwice.version).toBe(startVersion + 2);
    expect(afterTwice.foreshadows.map((item) => item.setChapterNo)).toEqual(orderBefore);
    expect(
      afterTwice.foreshadows.find((item) => item.setChapterNo === 1)?.plannedPayoffChapterNo,
    ).toBe(20);
    expect(
      afterTwice.foreshadows.find((item) => item.setChapterNo === 2)?.plannedPayoffChapterNo,
    ).toBe(30);
  });

  it('设定圣经：新增条目 / 删除条目（同样走版本复制）', async () => {
    const latest = await db.pool.query<{ id: string; version: number }>(
      'SELECT id, version FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
      [workId],
    );
    const startVersion = latest.rows[0]?.version ?? 0;

    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/bible/foreshadows`,
      payload: { label: '试读书脊上的划痕', setChapterNo: 4, plannedPayoffChapterNo: 18 },
    });
    expect(created.statusCode).toBe(201);
    const createdData = dataOf(created) as {
      bible: { version: number; foreshadows: readonly { id: string; label: string; plannedPayoffChapterNo: number | null }[] };
      entity: { id: string };
    };
    expect(createdData.bible.version).toBe(startVersion + 1);
    const newId = createdData.entity.id;
    expect(newId).not.toBe('');
    expect(
      createdData.bible.foreshadows.find((item) => item.label === '试读书脊上的划痕')?.plannedPayoffChapterNo,
    ).toBe(18);

    // 缺必填字段 label → 409
    const missingLabel = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/bible/foreshadows`,
      payload: { notes: '没有名字的伏笔' },
    });
    expect(missingLabel.statusCode).toBe(409);

    // 未知 entity → 400
    const badEntity = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/bible/aliens`,
      payload: { label: 'x' },
    });
    expect(badEntity.statusCode).toBe(400);

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/works/${workId}/bible/foreshadows/${newId}`,
    });
    expect(removed.statusCode).toBe(200);
    const removedData = dataOf(removed) as {
      version: number;
      foreshadows: readonly { id: string }[];
    };
    expect(removedData.version).toBe(startVersion + 2);
    expect(removedData.foreshadows.some((item) => item.id === newId)).toBe(false);

    // 删除不存在的条目 → 409
    const removeMissing = await app.inject({
      method: 'DELETE',
      url: `/api/v1/works/${workId}/bible/foreshadows/${randomUUID()}`,
    });
    expect(removeMissing.statusCode).toBe(409);
  });

  it('大纲：#20 生成/列表 → #23 确认门禁 → #21 读取 → #22 编辑 → #24 重生成', async () => {
    const l0 = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outlines`,
      payload: { level: 'L0', payload: L0_PAYLOAD },
    });
    expect(l0.statusCode).toBe(201);
    l0Id = (dataOf(l0) as { outlineId: string }).outlineId;
    const confirmL0 = await app.inject({ method: 'POST', url: `/api/v1/outlines/${l0Id}/confirm` });
    expect(confirmL0.statusCode).toBe(200);
    expect((dataOf(confirmL0) as { status: string }).status).toBe('confirmed');

    const draft = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outlines`,
      payload: { level: 'L0', payload: { genre: '悬疑' } },
    });
    draftL0Id = (dataOf(draft) as { outlineId: string }).outlineId;
    const missingFields = await app.inject({ method: 'POST', url: `/api/v1/outlines/${draftL0Id}/confirm` });
    expect(missingFields.statusCode).toBe(400);
    expect(errorCode(missingFields)).toBe('E_VALIDATION');

    const l1 = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outlines`,
      payload: { level: 'L1', baseOn: l0Id, payload: { volumes: [{ no: 1, events: ['档案出现'] }] } },
    });
    expect(l1.statusCode).toBe(201);
    l1Id = (dataOf(l1) as { outlineId: string }).outlineId;
    const confirmL1 = await app.inject({ method: 'POST', url: `/api/v1/outlines/${l1Id}/confirm` });
    expect(confirmL1.statusCode).toBe(200);

    const l2 = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outlines`,
      payload: {
        level: 'L2',
        baseOn: l1Id,
        chapters: [
          {
            chapterNo: 1,
            title: '雨停之后',
            hook: '档案上是她自己的名字',
            infoGain: '林晚发现自己十年前已被登记为死亡',
            function: '爆发',
            wordTarget: 3000,
          },
        ],
      },
    });
    expect(l2.statusCode).toBe(201);
    l2Id = (dataOf(l2) as { outlineId: string }).outlineId;
    const confirmL2 = await app.inject({ method: 'POST', url: `/api/v1/outlines/${l2Id}/confirm` });
    expect(confirmL2.statusCode).toBe(200);
    // 「章纲确认 → 创作中」（PRD 9.2）：确认要顺手把章纲落成待写章节，否则工作台是空的。
    const confirmedBody = dataOf(confirmL2) as {
      materialized?: { outlineChapterCount: number; created: { chapterNo: number; title: string | null }[] };
    };
    expect(confirmedBody.materialized?.outlineChapterCount).toBe(1);
    expect(confirmedBody.materialized?.created.map((item) => [item.chapterNo, item.title])).toEqual([
      [1, '雨停之后'],
    ]);
    // 补齐端点幂等：重跑不再新增，作者手抖或历史作品都能反复点。
    const materializeAgain = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/chapters/materialize`,
    });
    expect(materializeAgain.statusCode).toBe(200);
    const againBody = dataOf(materializeAgain) as { created: unknown[]; outlineChapterCount: number };
    expect(againBody.created).toEqual([]);
    expect(againBody.outlineChapterCount).toBe(1);

    const draftParent = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outlines`,
      payload: { level: 'L1', baseOn: draftL0Id, payload: { volumes: [] } },
    });
    const draftL1Id = (dataOf(draftParent) as { outlineId: string }).outlineId;
    const blocked = await app.inject({ method: 'POST', url: `/api/v1/outlines/${draftL1Id}/confirm` });
    expect(blocked.statusCode).toBe(409);
    expect(errorCode(blocked)).toBe('E_STATE_CONFLICT');

    const list = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/outlines?level=L2` });
    expect(list.statusCode).toBe(200);
    expect((dataOf(list) as { items: { id: string }[] }).items.some((item) => item.id === l2Id)).toBe(true);

    const read = await app.inject({ method: 'GET', url: `/api/v1/outlines/${l2Id}?chapterLimit=1` });
    expect(read.statusCode).toBe(200);
    const firstChapter = (dataOf(read) as {
      chapters: { chapterNo: number; infoGain?: string | null; function?: string | null; wordTarget?: number | null }[];
    }).chapters[0];
    expect(firstChapter?.chapterNo).toBe(1);
    // 批次 3.1/3.2：章功能与信息增量要能落库、能读回（0017 迁移 + 类型补齐）
    expect(firstChapter?.function).toBe('爆发');
    expect(firstChapter?.infoGain).toContain('十年前');
    expect(firstChapter?.wordTarget).toBe(3000);

    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/v1/outlines/${l2Id}`,
      payload: { payload: { note: '编辑后的章纲' } },
    });
    expect(edited.statusCode).toBe(200);
    expect((dataOf(edited) as { version: number }).version).toBeGreaterThan(1);

    const regenerated = await app.inject({ method: 'POST', url: `/api/v1/outlines/${l2Id}/regenerate` });
    expect(regenerated.statusCode).toBe(202);
    const regeneratedL2Id = (dataOf(regenerated) as { outlineId: string }).outlineId;
    expect(typeof regeneratedL2Id).toBe('string');

    const badLevel = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outlines`,
      payload: { level: 'L9', payload: {} },
    });
    expect(badLevel.statusCode).toBe(400);

    const missing = await app.inject({ method: 'GET', url: `/api/v1/outlines/${randomUUID()}` });
    expect(missing.statusCode).toBe(404);

    // FR-04：改上级大纲后，L1/L2 全部失效（不能继续被创作引用）
    const editL0 = await app.inject({
      method: 'PATCH',
      url: `/api/v1/outlines/${l0Id}`,
      payload: { payload: { ...L0_PAYLOAD, theme: '修订后的主题' } },
    });
    expect(editL0.statusCode).toBe(200);
    const invalidatedL1 = await app.inject({ method: 'GET', url: `/api/v1/outlines/${l1Id}` });
    expect((dataOf(invalidatedL1) as { status: string }).status).toBe('invalidated');
    const invalidatedL2 = await app.inject({ method: 'GET', url: `/api/v1/outlines/${regeneratedL2Id}` });
    expect((dataOf(invalidatedL2) as { status: string }).status).toBe('invalidated');
    const confirmInvalidated = await app.inject({
      method: 'POST',
      url: `/api/v1/outlines/${regeneratedL2Id}/confirm`,
    });
    expect(confirmInvalidated.statusCode).toBe(409);
  });

  it('素材：#48 增删改查 + 标签筛选；非法 kind 400', async () => {
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/materials`,
      payload: {
        kind: 'snippet',
        title: '记忆档案',
        content: '记忆可以被机构存档，也可以被篡改。',
        tags: ['记忆', '悬疑'],
        source: { kind: 'ref', refId: refWithChaptersId },
      },
    });
    expect(created.statusCode).toBe(201);
    const materialId = (dataOf(created) as { id: string }).id;

    const filtered = await app.inject({
      method: 'GET',
      url: `/api/v1/works/${workId}/materials?tags=记忆`,
    });
    expect(filtered.statusCode).toBe(200);
    expect((dataOf(filtered) as { items: { id: string }[] }).items.some((item) => item.id === materialId)).toBe(true);

    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/v1/materials/${materialId}`,
      payload: { title: '记忆档案（修订）' },
    });
    expect(updated.statusCode).toBe(200);
    expect((dataOf(updated) as { title: string }).title).toBe('记忆档案（修订）');

    const invalid = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/materials`,
      payload: { kind: 'unknown', content: 'x' },
    });
    expect(invalid.statusCode).toBe(400);

    // 保留一条素材给检索用例；另建一条用于删除
    const extra = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/materials`,
      payload: { kind: 'idea', content: '一个关于删除的灵感' },
    });
    const extraId = (dataOf(extra) as { id: string }).id;
    const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/materials/${extraId}` });
    expect(deleted.statusCode).toBe(200);
    const gone = await app.inject({ method: 'GET', url: `/api/v1/materials/${extraId}` });
    expect(gone.statusCode).toBe(404);
  });

  it('混合检索：#51 ref+bible+material；缺 q 400、未知作品 404', async () => {
    const result = await app.inject({
      method: 'GET',
      url: `/api/v1/search?work_id=${workId}&q=${encodeURIComponent('记忆')}&kinds=ref,bible,material&k=10`,
    });
    expect(result.statusCode).toBe(200);
    const data = dataOf(result) as {
      items: { kind: string; title: string }[];
      degraded: boolean;
    };
    expect(data.degraded).toBe(false);
    expect(data.items.length).toBeGreaterThan(0);
    expect(data.items.some((item) => item.kind === 'ref' || item.kind === 'bible' || item.kind === 'material')).toBe(true);

    // 按书过滤：只返回该书片段；未挂到本作的 id 不越权（返回空）
    const scoped = await app.inject({
      method: 'GET',
      url: `/api/v1/search?work_id=${workId}&q=${encodeURIComponent('林晚')}&kinds=ref&ref_id=${refWithChaptersId}`,
    });
    const scopedData = dataOf(scoped) as { items: { source: { refId?: string } }[] };
    expect(scopedData.items.length).toBeGreaterThan(0);
    expect(scopedData.items.every((item) => item.source.refId === refWithChaptersId)).toBe(true);

    const foreign = await app.inject({
      method: 'GET',
      url: `/api/v1/search?work_id=${workId}&q=林晚&kinds=ref&ref_id=${randomUUID()}`,
    });
    expect((dataOf(foreign) as { items: unknown[] }).items).toHaveLength(0);

    const missingQ = await app.inject({ method: 'GET', url: `/api/v1/search?work_id=${workId}` });
    expect(missingQ.statusCode).toBe(400);

    const missingWork = await app.inject({
      method: 'GET',
      url: `/api/v1/search?work_id=${randomUUID()}&q=记忆`,
    });
    expect(missingWork.statusCode).toBe(404);
  });

  it('设置页辅助：模型连通性测试（fake，不落 Key）', async () => {
    const tested = await app.inject({
      method: 'POST',
      url: '/api/v1/models/test',
      payload: {
        kind: 'chat',
        provider: 'openai-compatible',
        baseUrl: 'https://example.invalid/v1',
        model: 'fake-chat',
        key: 'sk-secret-should-never-return',
      },
    });
    expect(tested.statusCode).toBe(200);
    const testedData = dataOf(tested) as { ok: boolean; latencyMs: number };
    expect(testedData.ok).toBe(true);
    expect(tested.body).not.toContain('sk-secret-should-never-return');

    // 重排探活：TEI / 自写 CrossEncoder 通常没有鉴权，Key 可缺省；
    // 此前路由把 kind 卡成 chat/embedding，设置页点「测试重排」只会拿到 400
    const rerankTested = await app.inject({
      method: 'POST',
      url: '/api/v1/models/test',
      payload: {
        kind: 'rerank',
        provider: 'tei',
        baseUrl: 'http://127.0.0.1:8090',
        model: 'BAAI/bge-reranker-v2-m3',
      },
    });
    expect(rerankTested.statusCode).toBe(200);
    expect((dataOf(rerankTested) as { ok: boolean }).ok).toBe(true);

    const unknownKind = await app.inject({
      method: 'POST',
      url: '/api/v1/models/test',
      payload: { kind: 'image', baseUrl: 'http://127.0.0.1:8090', model: 'x', key: '' },
    });
    expect(unknownKind.statusCode).toBe(400);
    expect(errorCode(unknownKind)).toBe('E_VALIDATION');

    // 嵌入同重排：本机 Ollama 没有鉴权，缺 Key 不能挡探活
    const embeddingWithoutKey = await app.inject({
      method: 'POST',
      url: '/api/v1/models/test',
      payload: { kind: 'embedding', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3-embedding:4b' },
    });
    expect(embeddingWithoutKey.statusCode).toBe(200);
    expect((dataOf(embeddingWithoutKey) as { ok: boolean }).ok).toBe(true);

    // chat 仍然必须有 Key：那是收钱的一条，缺 Key 直接 400 比让远端回 401 更早说清
    const chatWithoutKey = await app.inject({
      method: 'POST',
      url: '/api/v1/models/test',
      payload: { kind: 'chat', baseUrl: 'https://example.invalid/v1', model: 'x' },
    });
    expect(chatWithoutKey.statusCode).toBe(400);
    expect(errorCode(chatWithoutKey)).toBe('E_VALIDATION');
  });

  it('全局设置：#52 GET/PUT（exfiltrationAck 幂等）；非法值 400', async () => {
    const initial = await app.inject({ method: 'GET', url: '/api/v1/settings' });
    expect(initial.statusCode).toBe(200);
    expect((dataOf(initial) as { exfiltrationAck: boolean }).exfiltrationAck).toBe(true);

    const put = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings',
      payload: { exfiltrationAck: true, fontSize: 16 },
    });
    expect(put.statusCode).toBe(200);
    expect((dataOf(put) as { exfiltrationAck: boolean }).exfiltrationAck).toBe(true);

    const readBack = await app.inject({ method: 'GET', url: '/api/v1/settings' });
    expect((dataOf(readBack) as { exfiltrationAck: boolean }).exfiltrationAck).toBe(true);

    const invalid = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings',
      payload: { exfiltrationAck: 'yes' },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it('错误码补齐：缺失资源 404 / 非法入参 400 / 异步大纲生成', async () => {
    const badLimit = await app.inject({ method: 'GET', url: '/api/v1/works?limit=0' });
    expect(badLimit.statusCode).toBe(400);

    const emptyTitle = await app.inject({ method: 'POST', url: '/api/v1/works', payload: { title: '  ' } });
    expect(emptyTitle.statusCode).toBe(400);
    expect(errorCode(emptyTitle)).toBe('E_VALIDATION');

    const noWorkId = randomUUID();
    const missingSettings = await app.inject({ method: 'GET', url: `/api/v1/works/${noWorkId}/settings` });
    expect(missingSettings.statusCode).toBe(404);
    const missingRefs = await app.inject({ method: 'GET', url: `/api/v1/works/${noWorkId}/refs` });
    expect(missingRefs.statusCode).toBe(404);
    const missingChapters = await app.inject({ method: 'GET', url: `/api/v1/refs/${noWorkId}/chapters` });
    expect(missingChapters.statusCode).toBe(404);
    const missingArchive = await app.inject({ method: 'POST', url: `/api/v1/works/${noWorkId}/archives` });
    expect(missingArchive.statusCode).toBe(404);
    const missingArchiveAction = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${noWorkId}/archive`,
    });
    expect(missingArchiveAction.statusCode).toBe(404);
    const missingRestoreAction = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${noWorkId}/restore`,
    });
    expect(missingRestoreAction.statusCode).toBe(404);

    const emptyWork = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '空圣经作品' },
    });
    const emptyWorkId = (dataOf(emptyWork) as { work: { id: string } }).work.id;
    const noBible = await app.inject({ method: 'GET', url: `/api/v1/works/${emptyWorkId}/bible` });
    expect(noBible.statusCode).toBe(404);

    const emptyPatch = await app.inject({ method: 'PATCH', url: `/api/v1/outlines/${l2Id}`, payload: {} });
    expect(emptyPatch.statusCode).toBe(400);
    const missingRegenerate = await app.inject({
      method: 'POST',
      url: `/api/v1/outlines/${randomUUID()}/regenerate`,
    });
    expect(missingRegenerate.statusCode).toBe(404);

    const before = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/outlines?level=L0` });
    const beforeCount = (dataOf(before) as { items: unknown[] }).items.length;
    const asyncOutline = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outlines`,
      payload: { level: 'L0' },
    });
    expect(asyncOutline.statusCode).toBe(202);
    expect(typeof (dataOf(asyncOutline) as { taskId: string }).taskId).toBe('string');
    await runtime.drain();
    const after = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/outlines?level=L0` });
    expect((dataOf(after) as { items: unknown[] }).items.length).toBeGreaterThan(beforeCount);
  });

  it('改纲提案（#44）：HTTP 面的创建 / 列表 / 裁决与各自的错误码', async () => {
    const work = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '改纲契约作品' },
    });
    const workId = (dataOf(work) as { work: { id: string } }).work.id;

    const l2 = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outlines`,
      payload: {
        level: 'L2',
        chapters: [1, 2, 3].map((chapterNo) => ({ chapterNo, hook: `原钩子${String(chapterNo)}` })),
      },
    });
    expect(l2.statusCode).toBe(201);

    const proposalPayload = {
      proposedAtChapter: 1,
      affectedFromChapter: 2,
      affectedToChapter: 3,
      original: [
        { chapterNo: 2, hook: '原钩子2' },
        { chapterNo: 3, hook: '原钩子3' },
      ],
      proposed: [
        { chapterNo: 2, hook: '新钩子2' },
        { chapterNo: 3, hook: '新钩子3' },
      ],
    };
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outline-changes`,
      payload: proposalPayload,
    });
    expect(created.statusCode).toBe(201);
    const createdData = dataOf(created) as { id: string; status: string; outlineId: string | null };
    expect(createdData.status).toBe('pending');
    expect(createdData.outlineId).toBeNull();

    const list = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/outline-changes` });
    expect(list.statusCode).toBe(200);
    expect((dataOf(list) as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([
      createdData.id,
    ]);

    // 作品不存在要 404，不能让 FK 违约冒成 500（errors.ts 不映射 23503）。
    const missingWork = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${randomUUID()}/outline-changes`,
      payload: proposalPayload,
    });
    expect(missingWork.statusCode).toBe(404);
    expect(errorCode(missingWork)).toBe('E_NOT_FOUND');

    // 区间外的章纲不许出现在提案里：否则「采纳」会改写作者没确认过的章节。
    const outOfRange = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outline-changes`,
      payload: { ...proposalPayload, proposed: [{ chapterNo: 9, hook: '越界' }] },
    });
    expect(outOfRange.statusCode).toBe(400);
    expect(errorCode(outOfRange)).toBe('E_VALIDATION');

    const second = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/outline-changes`,
      payload: proposalPayload,
    });
    expect(second.statusCode).toBe(409);
    expect(errorCode(second)).toBe('E_STATE_CONFLICT');

    const badDecision = await app.inject({
      method: 'POST',
      url: `/api/v1/outline-changes/${createdData.id}/decide`,
      payload: { decision: 'yes' },
    });
    expect(badDecision.statusCode).toBe(400);
    expect(errorCode(badDecision)).toBe('E_VALIDATION');

    const partialWithoutContent = await app.inject({
      method: 'POST',
      url: `/api/v1/outline-changes/${createdData.id}/decide`,
      payload: { decision: 'partial' },
    });
    expect(partialWithoutContent.statusCode).toBe(400);

    const badStatus = await app.inject({
      method: 'GET',
      url: `/api/v1/works/${workId}/outline-changes?status=whatever`,
    });
    expect(badStatus.statusCode).toBe(400);

    const decided = await app.inject({
      method: 'POST',
      url: `/api/v1/outline-changes/${createdData.id}/decide`,
      payload: { decision: 'accept' },
    });
    expect(decided.statusCode).toBe(200);
    const decidedData = dataOf(decided) as { status: string; outlineId: string | null };
    expect(decidedData.status).toBe('accepted');
    expect(decidedData.outlineId).not.toBeNull();

    // 采纳产出新版本，旧版不就地改：区间外的第 1 章必须还是原钩子。
    const nextOutline = await app.inject({
      method: 'GET',
      url: `/api/v1/outlines/${decidedData.outlineId ?? ''}?chapterLimit=10`,
    });
    const nextChapters = (dataOf(nextOutline) as { chapters: { chapterNo: number; hook: string }[] }).chapters;
    expect(nextChapters.map((row) => row.hook)).toEqual(['原钩子1', '新钩子2', '新钩子3']);

    const again = await app.inject({
      method: 'POST',
      url: `/api/v1/outline-changes/${createdData.id}/decide`,
      payload: { decision: 'reject' },
    });
    expect(again.statusCode).toBe(409);

    const acceptedList = await app.inject({
      method: 'GET',
      url: `/api/v1/works/${workId}/outline-changes?status=accepted`,
    });
    expect((dataOf(acceptedList) as { items: unknown[] }).items).toHaveLength(1);
    const pendingList = await app.inject({
      method: 'GET',
      url: `/api/v1/works/${workId}/outline-changes?status=pending`,
    });
    expect((dataOf(pendingList) as { items: unknown[] }).items).toHaveLength(0);
  });

  it('作品隔离：另一作品的参考书列表为空', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '隔离作品' },
    });
    const otherId = (dataOf(created) as { work: { id: string } }).work.id;
    const refs = await app.inject({ method: 'GET', url: `/api/v1/works/${otherId}/refs` });
    expect(refs.statusCode).toBe(200);
    expect((dataOf(refs) as { items: unknown[] }).items).toHaveLength(0);
  });

  it('批量裁决实体提案：入参边界与不存在的提案', async () => {
    const noDecision = await app.inject({
      method: 'POST',
      url: '/api/v1/entity-proposals/decide-batch',
      payload: { ids: ['11111111-1111-4111-8111-111111111111'] },
    });
    expect(noDecision.statusCode).toBe(400);

    const emptyIds = await app.inject({
      method: 'POST',
      url: '/api/v1/entity-proposals/decide-batch',
      payload: { ids: [], decision: 'approve' },
    });
    expect(emptyIds.statusCode).toBe(400);

    const notStrings = await app.inject({
      method: 'POST',
      url: '/api/v1/entity-proposals/decide-batch',
      payload: { ids: [123], decision: 'approve' },
    });
    expect(notStrings.statusCode).toBe(400);

    const tooMany = await app.inject({
      method: 'POST',
      url: '/api/v1/entity-proposals/decide-batch',
      payload: { ids: Array.from({ length: 501 }, (_unused, index) => `id-${String(index)}`), decision: 'reject' },
    });
    expect(tooMany.statusCode).toBe(400);

    // 不存在的 id：整批拒绝，不能悄悄批准剩下那些（作者看到的数字必须等于他点的条数）
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/entity-proposals/decide-batch',
      payload: { ids: ['22222222-2222-4222-8222-222222222222'], decision: 'approve' },
    });
    expect(missing.statusCode).toBe(409);
  });
});
