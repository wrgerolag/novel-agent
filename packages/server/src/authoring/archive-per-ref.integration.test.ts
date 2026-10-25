/**
 * 档案按书分档（缺口 2）真库集成测试。
 *
 * 覆盖只有真跑才成立的事：
 * ① 两本书各得一份档案，`archives.ref_id` 有归属，版本号各本独立（都是 v1，不互相占号）；
 * ② 跨本同名人物**不再被合并**——此前 `merge.ts` 按同名去重，A 书的「阿晚」与
 *    B 书的「阿晚」会并成一条、身份被平均；
 * ③ 每本的逐章梗概各自回填到自己书的 `ref_chapters.summary`；
 * ④ 指定 `ref_id` 取该书最新档案，不指定时取全局最新（按时间，不按 version）。
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importReferenceBook, type ChatGateway, type ChatRequest, type ChatResult } from '@novel/ai-engine';
import { createAuthoringStore, createRepositories, type PgPool, type RepositorySet } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createAuthoringRuntime, type AuthoringRuntime, type GatewayKind } from './runtime';

const logger = createLogger('archive-per-ref-it', 'error');
const FILLER = '风从门缝里挤进来，灯芯被吹得一明一暗，他坐着没有动。';

function chapter(title: string, opening: string): string {
  return `${title}\n${opening}${FILLER.repeat(5)}\n`;
}

/** 甲书两章、乙书一章；两本书都有叫「阿晚」的角色，身份不同。 */
function bookA(): string {
  return [
    chapter('第一章 说书', '阿晚在茶楼说书，沈砚坐在最角落那桌。'),
    chapter('第二章 旧信', '沈砚把信推到阿晚面前，茶盏还冒着热气。'),
  ].join('\n');
}

function bookB(): string {
  return [chapter('第一章 船娘', '阿晚摇着船靠岸，阿绫在渡口等她很久了。')].join('\n');
}

function archiveJson(name: string, role: string): string {
  return JSON.stringify({
    plotSummary: `${name}的剧情梗概`,
    characters: [
      { name, role, identity: null, traits: null, speech: null, firstChapterNo: 1, confidence: 0.9 },
      {
        name: '阿晚',
        role: name === '沈砚' ? '甲书里的说书人' : '乙书里的船娘',
        identity: null,
        traits: null,
        speech: null,
        firstChapterNo: 1,
        confidence: 0.85,
      },
    ],
    relations: [],
    world: [{ name: `${name}的场景`, rule: '只在本书记载内成立', taboo: null }],
    style: {
      pov: '第三人称限知',
      paragraphRhythm: '短段推进',
      features: [`${name}：平均句长 18 字`],
      samples: [`${name}把灯芯挑亮了些，屋里安静得能听见雨。`],
      metaphorDensity: null,
      idiomDensity: null,
    },
  });
}

let db: TestDb;
let repos: RepositorySet;
let store: ReturnType<typeof createAuthoringStore>;
let runtime: AuthoringRuntime;
let dataDir = '';
let workId = '';
let refA = '';
let refB = '';
let archiveCalls = 0;

/**
 * 按请求内容应答的假网关。
 *
 * 不用固定剧本：抽取是「按书 × 按章」逐次调用，章数由章节解析决定，
 * 剧本顺序一旦被章数错位就会让某本书整本 skipped（本用例先前就踩在这上面）。
 */
function createArchiveGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-archive',
    async streamChat(request: ChatRequest): Promise<ChatResult> {
      archiveCalls += 1;
      const user = request.messages.map((message) => message.content).join('\n');
      const isBookB = user.includes('船娘') || user.includes('渡口');
      return {
        text: isBookB ? archiveJson('阿绫', '乙书主角') : archiveJson('沈砚', '甲书主角'),
        usage: { tokensIn: 200, tokensOut: 120 },
        finishReason: 'stop',
        model: 'fake-archive',
        ttftMs: 1,
        durationMs: 2,
      };
    },
  } as unknown as ChatGateway;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-archive-per-ref-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  store = createAuthoringStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });

  const work = await store.createWork({ title: '按书分档作品' });
  workId = work.work.id;

  const dir = join(dataDir, 'books');
  await mkdir(dir, { recursive: true });
  for (const [name, text] of [
    ['a.txt', bookA()],
    ['b.txt', bookB()],
  ] as const) {
    const path = join(dir, name);
    await writeFile(path, new TextEncoder().encode(text));
    const imported = await importReferenceBook(repos, { workId, filePath: path, title: name });
    if (!imported.ok) throw new Error(`导入 ${name} 失败：${imported.code} ${imported.message}`);
    if (name === 'a.txt') refA = imported.refId;
    else refB = imported.refId;
  }

  // 假网关按调用顺序应答：甲书 2 章 → 乙书 1 章（同一次运行内共用一个网关）
  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    gatewayFactory: (kind: GatewayKind) => (kind === 'archive' ? createArchiveGateway() : null),
  });

  await runtime.startArchiveExtraction(workId);
  await runtime.drain();
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('① 每本各得一份档案', () => {
  it('archives 带 ref_id 归属，版本号按本独立（两本都是 v1）', async () => {
    const archives = await store.listLatestArchives(workId);
    expect(archives).toHaveLength(2);
    const byRef = new Map(archives.map((item) => [item.refId, item]));
    const a = byRef.get(refA);
    const b = byRef.get(refB);
    expect(a, '应有甲书档案').toBeDefined();
    expect(b, '应有乙书档案').toBeDefined();
    expect(a?.version).toBe(1);
    expect(b?.version, '乙书不应因为甲书已占 v1 而被迫跳号').toBe(1);
  });
});

describe('② 跨本同名人物不合并', () => {
  it('两本书各自的「阿晚」保持各自身份', async () => {
    const archives = await store.listLatestArchives(workId);
    const byRef = new Map(archives.map((item) => [item.refId, item]));
    const wanInA = byRef.get(refA)?.characters.find((item) => item.name === '阿晚');
    const wanInB = byRef.get(refB)?.characters.find((item) => item.name === '阿晚');
    expect(wanInA?.role).toBe('甲书里的说书人');
    expect(wanInB?.role, '同名人物必须各本一条，不能被合并端平均').toBe('乙书里的船娘');
    expect(byRef.get(refA)?.characters.some((item) => item.name === '阿绫')).toBe(false);
    expect(byRef.get(refB)?.characters.some((item) => item.name === '沈砚')).toBe(false);
  });
});

describe('③ 逐章梗概回填到各自的书', () => {
  it('两本书的章节都有 summary', async () => {
    for (const refId of [refA, refB]) {
      const result = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ref_chapters
          WHERE ref_id = $1 AND summary IS NOT NULL AND summary <> ''`,
        [refId],
      );
      expect(Number(result.rows[0]?.n ?? 0), `参考书 ${refId} 的章节应有梗概`).toBeGreaterThan(0);
    }
  });
});

describe('④ 读取口径', () => {
  it('指定 ref_id 取该书最新；不指定时取全局最新（按时间）', async () => {
    const a = await store.getLatestArchive(workId, refA);
    const b = await store.getLatestArchive(workId, refB);
    expect(a?.refId).toBe(refA);
    expect(b?.refId).toBe(refB);
    const any = await store.getLatestArchive(workId);
    expect([a?.id, b?.id], '不指定书时必须落到某一本书的档案，而不是比版本号').toContain(any?.id);
    expect(any?.refId, '返回体要带归属，UI 才能显示这是哪本的档案').not.toBeNull();

    // 该书再存一版 → 只推进本书版本号，另一本仍是 v1
    const saved = await store.saveArchiveVersion(a?.id ?? '', a?.rowVersion ?? 0, {
      plotSummary: '甲书梗概（人工修订）',
    });
    expect(saved.version).toBe(2);
    expect(saved.refId).toBe(refA);
    const archives = await store.listLatestArchives(workId);
    const byRef = new Map(archives.map((item) => [item.refId, item]));
    expect(byRef.get(refA)?.version).toBe(2);
    expect(byRef.get(refB)?.version, '另一本不受本书改版影响').toBe(1);
  });

  it('抽取运行按本书累加完成章数', async () => {
    expect(archiveCalls, '甲书 2 章 + 乙书 1 章，逐章各一次调用').toBe(3);
    const runs = await db.pool.query<{ done_chapters: number; status: string }>(
      `SELECT done_chapters, status FROM archive_extraction_runs WHERE work_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [workId],
    );
    expect(runs.rows[0]?.status).toBe('completed');
    expect(runs.rows[0]?.done_chapters).toBe(3);
  });
});

describe('⑤ 同名实体提案按书区分', () => {
  it('两本书的「阿晚」各留一条，ref_id 指向各自来源', async () => {
    const proposals = await store.listEntityProposals(workId, 'pending');
    const awan = proposals.filter((item) => item.name === '阿晚');
    expect(awan, '同名提案不能再被 ON CONFLICT 合并掉一条').toHaveLength(2);
    expect(awan.map((item) => item.refId).sort()).toEqual([refA, refB].sort());
  });
});
