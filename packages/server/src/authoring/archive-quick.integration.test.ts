/**
 * 抽样快速建档（2026-11-06）真库集成测试。
 *
 * 只有真跑才能确认的事：
 * ① 每本参考书一次调用就得一份档案，任务落 `archive_quick_extract`、进度按「本」走；
 * ② 抽样不产逐章证据：`evidence` 全空、`confidence` 封顶 0.6、`style` 丢弃；
 * ③ 不建 `archive_extraction_runs`（那是逐章口径，塞进来会让「继续抽取」的剩余量算错）；
 * ④ 提案与逐章抽取同一套：待确认、`run_id` 为空（提案表按 work+书+kind+名字 唯一）。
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

const logger = createLogger('archive-quick-it', 'error');
const FILLER = '风从门缝里挤进来，灯芯被吹得一明一暗，他坐着没有动。';

function chapter(title: string, opening: string): string {
  return `${title}\n${opening}${FILLER.repeat(5)}\n`;
}

function bookA(): string {
  return [chapter('第一章 说书', '沈砚在茶楼说书，柳娘坐在最角落那桌。')].join('\n');
}

function bookB(): string {
  return [chapter('第一章 船娘', '沈砚摇着船靠岸，阿绫在渡口等他很久了。')].join('\n');
}

/** 故意给 0.92 的置信度：抽样必须把它压到 0.6，并清空 evidence / style。 */
function quickJson(name: string): string {
  return JSON.stringify({
    plotSummary: `${name}的抽样梗概`,
    characters: [
      {
        name,
        aliases: [],
        role: '主角',
        identity: null,
        traits: '隐忍',
        speech: null,
        firstChapterNo: 1,
        confidence: 0.92,
        evidence: { chapterNo: 1, quote: '模型自己编的出处' },
      },
    ],
    relations: [{ fromName: name, relation: '主仆', toName: '柳娘', confidence: 0.9, evidence: { chapterNo: 1 } }],
    world: [{ name: '女尊', rule: '女性掌权', taboo: null, evidence: { chapterNo: 1 } }],
    style: { pov: '第三人称', features: ['短句'], samples: ['样本'], paragraphRhythm: null },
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
let calls = 0;

function createQuickGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-quick-archive',
    async streamChat(request: ChatRequest): Promise<ChatResult> {
      calls += 1;
      const user = request.messages.map((message) => message.content).join('\n');
      // 抽样提示词里带书名：a.txt / b.txt —— 按书名应答，不依赖调用顺序
      const isB = user.includes('b.txt') || user.includes('渡口');
      return {
        text: quickJson(isB ? '阿绫' : '沈砚'),
        usage: { tokensIn: 900, tokensOut: 260 },
        finishReason: 'stop',
        model: 'fake-quick-archive',
        ttftMs: 1,
        durationMs: 2,
      };
    },
  } as unknown as ChatGateway;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-archive-quick-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  store = createAuthoringStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });

  const work = await store.createWork({ title: '抽样建档作品' });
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

  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    gatewayFactory: (kind: GatewayKind) => (kind === 'archive' ? createQuickGateway() : null),
  });

  const started = await runtime.startQuickArchiveExtraction(workId);
  expect(started.books).toBe(2);
  await runtime.drain();
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('① 一本书一次调用、任务按「本」计进度', () => {
  it('任务类型 archive_quick_extract，2 本 → total_units=2 且完成', async () => {
    const result = await db.pool.query(
      `SELECT type, status, total_units, done_units
         FROM tasks WHERE work_id = $1 AND type = 'archive_quick_extract'`,
      [workId],
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ status: 'completed', total_units: 2, done_units: 2 });
    // 每本书恰好一次调用（解析失败才重问，这里一次就成）
    expect(calls).toBe(2);
  });

  it('不建逐章抽取运行（archive_extraction_runs 保持空）', async () => {
    const result = await db.pool.query(
      'SELECT count(*)::int AS n FROM archive_extraction_runs WHERE work_id = $1',
      [workId],
    );
    expect(result.rows[0]?.n).toBe(0);
  });
});

describe('② 每本各得一份抽样档案，且不冒充逐章证据', () => {
  it('两本书各一份档案，人物在、evidence 清空、confidence 压到 0.6、style 为 null', async () => {
    const archives = await store.listLatestArchives(workId);
    expect(archives).toHaveLength(2);
    const names = archives.map((item) => item.characters[0]?.name).sort();
    expect(names).toEqual(['沈砚', '阿绫']);
    for (const archive of archives) {
      expect(archive.refId === refA || archive.refId === refB).toBe(true);
      const character = archive.characters[0];
      expect(character?.evidence, '抽样没读那一章，必须清空出处').toBeNull();
      expect(character?.confidence).toBe(0.6);
      expect(archive.style, '几条节选估不出文风密度').toBeNull();
      expect(archive.plotSummary).toContain('抽样梗概');
    }
  });
});

describe('③ 提案进待确认（run_id 为空）', () => {
  it('人物与世界观各自成提案，来源书可溯，且不挂逐章运行', async () => {
    const pending = await store.listEntityProposals(workId, 'pending');
    expect(pending.length).toBeGreaterThanOrEqual(4); // 2 书 × (1 人物 + 1 世界观)
    for (const proposal of pending) {
      expect(proposal.runId).toBeNull();
      expect(proposal.refId === refA || proposal.refId === refB).toBe(true);
    }
    expect(pending.some((item) => item.kind === 'character' && item.name === '沈砚')).toBe(true);
    expect(pending.some((item) => item.kind === 'world' && item.name === '女尊')).toBe(true);
  });
});
