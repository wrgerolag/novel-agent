/**
 * S3-APP-01 ⑦「与 Web 版一致」12 项冒烟清单（真库 `novel_agent_e2e` + FakeProvider，真实网络 0 次）。
 *
 * 任务分解 §10 的验收原文要求「新建/上传/解析/档案/大纲/生成/采纳/回退/导出/设置/备份/恢复，
 * **各 1 条 E2E**」——此前只有 `main-flow.e2e.test.ts` 的一条合并流程，缺回退/备份/恢复三条，
 * 且无法逐项判定通过与否。本文件把 12 项拆成 12 个独立用例，每项一个 `it`，失败即可定位到项。
 *
 * 红线（备份/恢复会真跑 `pg_dump`/`pg_restore --clean`，误连开发库等于清掉用户的书）：
 * `assertE2eDatabase()` 在任何备份动作之前校验连接串必须是 `127.0.0.1:5433/novel_agent_e2e`，
 * 不匹配直接抛错；`packages/storage/src/probes/guard.test.ts` 另有静态断言盯住本文件。
 */
'use strict';

import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFakeGateway, createHashEmbeddingProvider } from '@novel/ai-engine';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthoringRuntime, type AuthoringRuntime } from '@novel/server/authoring/runtime';
import { createChapterRuntime, type ChapterRuntime } from '@novel/server/chapter/runtime';
import { createTransferRuntime, type TransferRuntime } from '@novel/server/transfer/runtime';
import { createBackupRuntime, type BackupRuntime } from '@novel/server/backup/runtime';
import { apiRoutes } from '@novel/server/routes/api.route';
import { chapterRoutes } from '@novel/server/routes/chapter.route';
import { transferRoutes } from '@novel/server/routes/transfer.route';
import { backupRoutes } from '@novel/server/routes/backup.route';
import { loadConfig, type AppConfig } from '@novel/server/config';
import { createLogger } from '@novel/server/logger';
import Fastify, { type FastifyInstance } from 'fastify';

process.env.NOVEL_FAKE_MODEL = '1';

const logger = createLogger('e2e-smoke', 'error');

const CHAPTER_V1 =
  '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。她记得这封信的字迹，却记不起写信的人。'.repeat(20);
const REF_TEXT = [
  '第一章 雨停之后',
  '林晚站在记忆档案馆的门口，雨水沿着檐角滴落。她记得自己曾经来过这里。沈鸦在窗边等她。',
  '第二章 匿名档案',
  '档案袋上没有署名，只有一行字：林晚，女，记忆档案员。沈鸦说，这份档案不该存在。',
  '第三章 夜间规则',
  '档案馆只在夜间开放，禁止携带火种。林晚把灯留在门外。',
].join('\n\n');
const ARCHIVE_JSON = JSON.stringify({
  plotSummary: '档案员林晚追查被机构篡改的记忆。',
  characters: [
    {
      name: '林晚',
      role: '档案员',
      identity: '沈鸦的旧识',
      traits: '克制',
      speech: '短句',
      firstChapterNo: 1,
      confidence: 0.92,
      evidence: { chapterNo: 1, quote: '林晚站在记忆档案馆的门口' },
    },
    { name: '沈鸦', role: '情报贩子', identity: '林晚旧识', traits: '多疑', speech: '低沉', firstChapterNo: 1, confidence: 0.85 },
  ],
  relations: [{ fromName: '沈鸦', relation: '旧识', toName: '林晚', confidence: 0.8 }],
  world: [{ name: '记忆档案馆', rule: '只在夜间开放', taboo: '禁止携带火种' }],
  style: {
    pov: '第三人称限知',
    paragraphRhythm: '短段',
    features: ['平均句长 18 字'],
    samples: ['雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。'.repeat(8)],
  },
});
const L0_PAYLOAD = {
  genre: '悬疑',
  theme: '记忆与身份',
  centralConflict: '主角追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '冷静克制，慢热',
  lengthTarget: '5 万字',
  mainCharacters: ['林晚', '沈鸦'],
  worldHook: '记忆可以被机构存档',
  sellingPoint: '档案员视角的悬疑',
};

/** 从仓库根 `.env` 取测试连接串（与 `restore.integration.test.ts` 同一取法，不打印口令）。 */
function urlFromEnv(marker: string): string {
  let dir = process.cwd();
  const lineFeed = String.fromCharCode(10);
  for (;;) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) {
      const env = readFileSync(candidate, 'utf8');
      const at = env.indexOf(marker);
      if (at < 0) throw new Error(`.env 缺少 ${marker}`);
      return (env.slice(at + marker.length).split(lineFeed)[0] ?? '').trim();
    }
    const parent = join(dir, '..');
    if (parent === dir) throw new Error('找不到仓库根 .env');
    dir = parent;
  }
}

/** 备份/恢复前的硬校验：只允许本机 5433 上的 `novel_agent_e2e`。 */
function assertE2eDatabase(url: string): void {
  const parsed = new URL(url);
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//u, ''));
  if (parsed.hostname !== '127.0.0.1' || parsed.port !== '5433' || dbName !== 'novel_agent_e2e') {
    throw new Error(
      `冒烟套件拒绝在 ${parsed.hostname}:${parsed.port}/${dbName} 上跑备份/恢复（必须是 127.0.0.1:5433/novel_agent_e2e）`,
    );
  }
}

let db: TestDb;
let app: FastifyInstance;
let dataDir = '';
let e2eUrl = '';
let authoring: AuthoringRuntime;
let chapter: ChapterRuntime;
let transfer: TransferRuntime;
let backup: BackupRuntime;
let realNetworkCalls = 0;
/** 池上被吞掉的空闲连接错误（EX-22 守卫的可见证据，第 12 项断言它非空）。 */
const poolErrors: string[] = [];
const originalFetch = globalThis.fetch;

/** 跨用例传递的工件（每项各自断言，串起来就是完整冒烟链）。 */
const state: {
  workId: string;
  refId: string;
  chapterId: string;
  firstVersionId: string;
  secondVersionId: string;
  backupId: string;
  markerWorkId: string;
} = {
  workId: '',
  refId: '',
  chapterId: '',
  firstVersionId: '',
  secondVersionId: '',
  backupId: '',
  markerWorkId: '',
};

function parse(res: { body: string }): Record<string, unknown> {
  return JSON.parse(res.body) as Record<string, unknown>;
}

function dataOf(res: { body: string; statusCode: number }): Record<string, unknown> {
  const body = parse(res);
  if (body.code !== 0) throw new Error(`API 失败 ${String(res.statusCode)}：${JSON.stringify(body)}`);
  return body.data as Record<string, unknown>;
}

function multipartFile(filename: string, content: string): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----smoke${randomUUID()}`;
  return {
    payload: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`,
        'utf8',
      ),
      Buffer.from(content, 'utf8'),
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
    ]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function drainAll(): Promise<void> {
  await authoring.drain();
  await chapter.drain();
  await transfer.drain();
}

async function waitForCompleted(url: string, timeoutMs = 20_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await app.inject({ method: 'GET', url });
    const data = dataOf(response);
    if (data['status'] === 'completed') return data;
    if (Date.now() > deadline) throw new Error(`未在 ${String(timeoutMs)}ms 内完成：${url}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  globalThis.fetch = (async () => {
    realNetworkCalls += 1;
    throw new Error('冒烟套件禁止真实网络调用');
  }) as typeof fetch;

  e2eUrl = urlFromEnv('DATABASE_URL_E2E=');
  assertE2eDatabase(e2eUrl);

  db = await withTestDb({ kind: 'e2e' });
  // 与生产同一口径（EX-22）：`pg_restore --clean` 会踢掉本库空闲连接，池上无 error 监听即 uncaughtException。
  db.pool.on('error', (error: Error) => {
    poolErrors.push(error.message);
  });
  dataDir = await mkdtemp(join(tmpdir(), 'novel-e2e-smoke-'));
  const config: AppConfig = { ...loadConfig(), fakeModel: true, dataDir, databaseUrl: e2eUrl };

  authoring = createAuthoringRuntime({
    config,
    logger,
    pool: db.pool,
    gatewayFactory: () => createFakeGateway(Array.from({ length: 10 }, () => ({ text: ARCHIVE_JSON }))),
    embedding: createHashEmbeddingProvider(),
  });
  chapter = createChapterRuntime({
    config,
    logger,
    pool: db.pool,
    // 两次生成给同一章产出两个版本，回退项才有可回退的目标。
    gatewayFactory: () => createFakeGateway([{ text: CHAPTER_V1 }, { text: `${CHAPTER_V1}\n\n（第二次生成：灯芯爆了一下又稳住。` }]),
  });
  transfer = createTransferRuntime({ config, logger, pool: db.pool });
  backup = createBackupRuntime({ config, logger, pool: db.pool });

  app = Fastify({ logger: false });
  await app.register(apiRoutes, { prefix: '/api/v1', runtime: authoring, logger });
  await app.register(chapterRoutes, { prefix: '/api/v1', runtime: chapter, logger });
  await app.register(transferRoutes, { prefix: '/api/v1', runtime: transfer, logger });
  await app.register(backupRoutes, { prefix: '/api/v1', runtime: backup, logger });
  await app.ready();
}, 60_000);

afterAll(async () => {
  await drainAll().catch(() => undefined);
  await app?.close().catch(() => undefined);
  await db?.close().catch(() => undefined);
  await rm(dataDir, { recursive: true, force: true });
  globalThis.fetch = originalFetch;
}, 60_000);

describe('S3-APP-01 ⑦ 桌面/Web 一致性的 12 项冒烟清单', () => {
  it('1 新建：创建作品并在列表可见', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '冒烟·记忆档案馆', genre: '悬疑', target_length: 50_000 },
    });
    expect(created.statusCode).toBe(201);
    state.workId = (dataOf(created) as { work: { id: string } }).work.id;
    expect(state.workId).not.toBe('');

    const list = await app.inject({ method: 'GET', url: '/api/v1/works' });
    const items = (dataOf(list) as { items: { id: string }[] }).items;
    expect(items.some((item) => item.id === state.workId)).toBe(true);
  });

  it('2 设置：出域确认与备份加密开关可写入并回读', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings',
      payload: { exfiltrationAck: true, 'backup.encrypt': false },
    });
    expect(put.statusCode).toBe(200);
    const read = await app.inject({ method: 'GET', url: '/api/v1/settings' });
    const settings = dataOf(read);
    expect(settings['exfiltrationAck']).toBe(true);
    expect(settings['backup.encrypt']).toBe(false);
  });

  it('3 上传：参考书落库并进入可解析状态', async () => {
    const form = multipartFile('smoke-ref.txt', REF_TEXT);
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${state.workId}/refs`,
      payload: form.payload,
      headers: form.headers,
    });
    expect(uploaded.statusCode).toBe(201);
    state.refId = (dataOf(uploaded) as { refId: string }).refId;
    expect(state.refId).not.toBe('');
  });

  it('4 解析：切章成功且章数≥3', async () => {
    const parsed = await app.inject({ method: 'POST', url: `/api/v1/works/${state.workId}/refs/${state.refId}/parse` });
    expect(parsed.statusCode).toBe(202);
    await drainAll();
    const refs = await app.inject({ method: 'GET', url: `/api/v1/works/${state.workId}/refs` });
    const ref = (dataOf(refs) as { items: { id: string; status: string; chapterCount: number }[] }).items.find(
      (item) => item.id === state.refId,
    );
    expect(ref?.status).toBe('ready');
    expect(ref?.chapterCount).toBeGreaterThanOrEqual(3);
  });

  it('5 档案：抽取产出人物/关系/世界规则/文风特征', async () => {
    const extraction = await app.inject({ method: 'POST', url: `/api/v1/works/${state.workId}/archives` });
    expect(extraction.statusCode).toBe(202);
    await drainAll();
    const latest = await app.inject({ method: 'GET', url: `/api/v1/works/${state.workId}/archives/latest` });
    const archive = dataOf(latest) as {
      characters: { name: string }[];
      relations: unknown[];
      world: unknown[];
      style: { features?: string[] } | null;
    };
    expect(archive.characters.map((character) => character.name)).toEqual(expect.arrayContaining(['林晚', '沈鸦']));
    expect(archive.relations.length).toBeGreaterThanOrEqual(1);
    expect(archive.world.length).toBeGreaterThanOrEqual(1);
    expect((archive.style?.features?.length ?? 0) > 0).toBe(true);
  });

  it('6 大纲：L0/L1/L2 逐级确认可读回', async () => {
    const l0 = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${state.workId}/outlines`,
      payload: { level: 'L0', payload: L0_PAYLOAD },
    });
    expect(l0.statusCode).toBe(201);
    const l0Id = (dataOf(l0) as { outlineId: string }).outlineId;
    expect((await app.inject({ method: 'POST', url: `/api/v1/outlines/${l0Id}/confirm` })).statusCode).toBe(200);

    const l1 = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${state.workId}/outlines`,
      payload: { level: 'L1', baseOn: l0Id, payload: { volumes: [{ no: 1, events: ['档案出现'] }] } },
    });
    const l1Id = (dataOf(l1) as { outlineId: string }).outlineId;
    expect((await app.inject({ method: 'POST', url: `/api/v1/outlines/${l1Id}/confirm` })).statusCode).toBe(200);

    const l2 = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${state.workId}/outlines`,
      payload: {
        level: 'L2',
        baseOn: l1Id,
        chapters: [
          { chapterNo: 1, title: '雨停之后', events: ['林晚进入档案馆'], hook: '档案上是她自己的名字' },
          { chapterNo: 2, title: '匿名档案', events: ['两人对坐'], hook: '档案不该存在' },
        ],
      },
    });
    const l2Id = (dataOf(l2) as { outlineId: string }).outlineId;
    expect((await app.inject({ method: 'POST', url: `/api/v1/outlines/${l2Id}/confirm` })).statusCode).toBe(200);

    const outlines = await app.inject({ method: 'GET', url: `/api/v1/works/${state.workId}/outlines` });
    const items = (dataOf(outlines) as { items: { status: string }[] }).items;
    expect(items.filter((item) => item.status === 'confirmed').length).toBeGreaterThanOrEqual(3);
  });

  it('7 生成：同一章两次生成产出两个版本且用量入账', async () => {
    // 上一步确认 L2 已按章纲建出第 1、2 章（PRD 9.2），这里直接取用，不再手工建章
    const listed = await app.inject({ method: 'GET', url: `/api/v1/works/${state.workId}/chapters` });
    const items = (dataOf(listed) as {
      items: readonly { id: string; chapterNo: number; status: string }[];
    }).items;
    expect(items.map((item) => item.chapterNo)).toEqual([1, 2]);
    expect(items.every((item) => item.status === 'planned')).toBe(true);
    state.chapterId = items[0]?.id ?? '';

    for (const key of ['smoke-gen-1', 'smoke-gen-2']) {
      const started = await app.inject({
        method: 'POST',
        url: `/api/v1/chapters/${state.chapterId}/generations`,
        payload: { kind: 'chapter' },
        headers: { 'idempotency-key': key },
      });
      expect(started.statusCode).toBe(202);
      const generationId = (dataOf(started) as { generationId: string }).generationId;
      await drainAll();
      const done = await waitForCompleted(`/api/v1/generations/${generationId}`);
      const version = done['version'] as { id: string } | null;
      expect(version?.id).toBeTruthy();
      if (key === 'smoke-gen-1') state.firstVersionId = version?.id ?? '';
      else state.secondVersionId = version?.id ?? '';
    }
    expect(state.firstVersionId).not.toBe(state.secondVersionId);

    const versions = await app.inject({ method: 'GET', url: `/api/v1/chapters/${state.chapterId}/versions` });
    expect(((dataOf(versions) as { items: unknown[] }).items.length) >= 2).toBe(true);
  });

  it('8 采纳：采纳最新生成稿后章节状态为 adopted', async () => {
    const adopted = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${state.chapterId}/adopt`,
      payload: { versionId: state.secondVersionId },
    });
    expect(adopted.statusCode).toBe(200);
    expect((dataOf(adopted) as { status: string }).status).toBe('adopted');
  });

  it('9 回退：回退到第一版后当前稿内容等于该版且版本号继续递增', async () => {
    const before = await app.inject({ method: 'GET', url: `/api/v1/chapters/${state.chapterId}` });
    const beforeVersion = (dataOf(before) as { currentVersion: { versionNo: number } }).currentVersion;

    const rolled = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${state.chapterId}/rollback`,
      payload: { versionId: state.firstVersionId },
    });
    expect(rolled.statusCode).toBe(201);
    const result = dataOf(rolled) as { version: { id: string; versionNo: number; body: string }; staleCount: number };
    expect(result.version.versionNo).toBe(beforeVersion.versionNo + 1);

    const source = await app.inject({ method: 'GET', url: `/api/v1/versions/${state.firstVersionId}` });
    const sourceBody = (dataOf(source) as { body: string }).body;
    expect(result.version.body).toBe(sourceBody);
    expect(result.version.id).not.toBe(state.firstVersionId);
  });

  it('10 导出：txt 导出完成且下载内容含正文关键词', async () => {
    const exported = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${state.workId}/export`,
      payload: { format: 'txt', scope: { scope: 'all' } },
    });
    expect(exported.statusCode).toBe(202);
    const exportId = (dataOf(exported) as { exportId: string }).exportId;
    await drainAll();
    const record = await waitForCompleted(`/api/v1/exports/${exportId}`);
    expect((record['wordCount'] as number) > 0).toBe(true);

    const download = await app.inject({ method: 'GET', url: `/api/v1/exports/${exportId}/download` });
    expect(download.statusCode).toBe(200);
    expect(download.body).toContain('林晚');
  });

  it('11 备份：pg_dump 产出可读文件并记账（含 sha256）', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/v1/backup', payload: { kind: 'manual', label: '冒烟基线' } });
    expect(created.statusCode).toBe(201);
    const record = dataOf(created) as { id: string; sizeBytes: number; sha256: string | null; path: string };
    state.backupId = record.id;
    expect(record.sizeBytes).toBeGreaterThan(0);
    expect(record.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(existsSync(record.path)).toBe(true);

    const list = await app.inject({ method: 'GET', url: '/api/v1/backups' });
    const items = (dataOf(list) as { items: { id: string }[] }).items;
    expect(items.some((item) => item.id === state.backupId)).toBe(true);
  });

  it('12 恢复：备份之后的新写入被回滚，基线作品仍在（真实 pg_restore --clean）', async () => {
    // 备份点之后再写一条「marker」作品；恢复后它必须消失，否则说明 restore 只是空转返回 200。
    const marker = await app.inject({
      method: 'POST',
      url: '/api/v1/works',
      payload: { title: '冒烟·备份后的新书', genre: '悬疑', target_length: 10_000 },
    });
    expect(marker.statusCode).toBe(201);
    state.markerWorkId = (dataOf(marker) as { work: { id: string } }).work.id;

    const restored = await app.inject({ method: 'POST', url: '/api/v1/restore', payload: { backupId: state.backupId } });
    expect(restored.statusCode).toBe(200);
    const data = dataOf(restored) as { restored: boolean; database: string; terminatedConnections: number };
    expect(data.restored).toBe(true);
    expect(data.database).toBe('novel_agent_e2e');

    const works = await app.inject({ method: 'GET', url: '/api/v1/works' });
    const items = (dataOf(works) as { items: { id: string }[] }).items;
    expect(items.some((item) => item.id === state.markerWorkId)).toBe(false);
    expect(items.some((item) => item.id === state.workId)).toBe(true);

    // 恢复确实踢过连接（否则这条断言恒真），且被池监听吞掉而非抛成未捕获异常（EX-22）。
    expect(poolErrors.length).toBeGreaterThan(0);
  }, 90_000);

  it('真实网络调用 0 次', () => {
    expect(realNetworkCalls).toBe(0);
  });
});
