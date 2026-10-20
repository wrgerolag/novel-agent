/**
 * 计量集成测试（S1-AI-01 验收③「每次调用写 usage_ledger，token 数非空」）——真库。
 *
 * 验的是账本真的落库（FK、bigint、token 非空），不是 mock 调用次数。
 */
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPgPool,
  createRepositories,
  MIGRATIONS_DIR,
  runMigrations,
  type PgPool,
  type RepositorySet,
  type UsageLedgerRepository,
} from '@novel/storage';
import { createFakeGateway } from '../gateway/fake-provider';
import type { ChatRequest } from '../gateway/types';
import { createChatMeter, estimateTokens, UsageRecordError } from './usage';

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
const DATA_DIR = join(tmpdir(), 'novel-meter-test');

const REQUEST: ChatRequest = {
  messages: [{ role: 'user', content: '写第一章，三百字。' }],
};

let pool: PgPool;
let repos: RepositorySet;
let bootstrapLock: { query(sql: string): Promise<unknown>; release(): void } | null = null;
let dbUp = false;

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
  await runMigrations(pool, MIGRATIONS_DIR, 'test');
  repos = createRepositories(pool, { dataDir: DATA_DIR });
});

afterAll(async () => {
  await bootstrapLock?.query('SELECT pg_advisory_unlock(20261020)').catch(() => undefined);
  bootstrapLock?.release();
  await pool?.end().catch(() => undefined);
});

describe('用量账本（每次调用一条，token 非空）', () => {
  it('PG 可达', () => {
    expect(dbUp).toBe(true);
  });

  it('成功调用后写入一行：token 与实际值一致，cost 落 bigint', async () => {
    const work = await repos.works.create({ title: '计量用例作品' });
    const model = await repos.models.create({
      mode: 'byok',
      provider: 'fake',
      kind: 'chat',
      modelName: 'fake-chat',
      status: 'verified',
    });
    // usage_ledger.generation_id / model_id 都是真外键，测试必须造真实行
    const chapter = await repos.chapters.create({ workId: work.id, chapterNo: 1 });
    const generation = await repos.generations.create({
      workId: work.id,
      chapterId: chapter.id,
      kind: 'chapter',
    });
    const meter = createChatMeter({ usage: repos.usage });
    const fake = createFakeGateway([
      { text: '夜色压在屋脊上，风从瓦缝里钻进来。', tokensIn: 128, tokensOut: 33 },
    ]);

    const result = await meter.call(fake, REQUEST, {
      workId: work.id,
      modelConfigId: model.id,
      mode: 'byok',
      role: 'writer',
      generationId: generation.id,
      costMicro: 2_500_000n,
    });

    expect(result.usage).toEqual({ tokensIn: 128, tokensOut: 33 });

    const rows = await pool.query<{
      tokens_in: number;
      tokens_out: number;
      cost_micro: string;
      role: string;
      model_id: string;
    }>('SELECT tokens_in, tokens_out, cost_micro, role, model_id FROM usage_ledger WHERE work_id = $1', [
      work.id,
    ]);
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0]?.tokens_in).toBe(128);
    expect(rows.rows[0]?.tokens_out).toBe(33);
    expect(rows.rows[0]?.cost_micro).toBe('2500000');
    expect(rows.rows[0]?.role).toBe('writer');
    expect(rows.rows[0]?.model_id).toBe(model.id);

    expect(await repos.usage.sumCostMicro(work.id)).toBe(2_500_000n);
  });

  it('provider 未返回 usage 时按 1 token ≈ 1.7 字估算，账本不允许 0', async () => {
    const work = await repos.works.create({ title: '计量兜底作品' });
    const meter = createChatMeter({ usage: repos.usage });
    const fake = createFakeGateway([{ text: '一二三四五六七八九十。', tokensIn: 0, tokensOut: 0 }]);

    const result = await meter.call(fake, REQUEST, { workId: work.id });

    expect(result.usage.tokensIn).toBeGreaterThan(0);
    expect(result.usage.tokensOut).toBe(estimateTokens('一二三四五六七八九十。'));
    const row = await pool.query<{ tokens_in: number; tokens_out: number }>(
      'SELECT tokens_in, tokens_out FROM usage_ledger WHERE work_id = $1',
      [work.id],
    );
    expect(row.rows[0]?.tokens_in).toBeGreaterThan(0);
    expect(row.rows[0]?.tokens_out).toBeGreaterThan(0);
  });

  it('账本写入失败 → 抛 E_USAGE_RECORD_FAILED（不静默丢账）', async () => {
    const brokenUsage: UsageLedgerRepository = {
      record: async () => {
        throw new Error('磁盘写满');
      },
      sumCostMicro: async () => 0n,
      countByGeneration: async () => 0,
    };
    const meter = createChatMeter({ usage: brokenUsage });
    const fake = createFakeGateway([{ text: '这一章已经生成出来了。' }]);

    await expect(meter.call(fake, REQUEST, {})).rejects.toBeInstanceOf(UsageRecordError);
  });

  it('同一 generation 多次调用 = 多条账本（不聚合成一行）', async () => {
    const work = await repos.works.create({ title: '多调用作品' });
    const generation = await repos.generations.create({ workId: work.id, kind: 'chapter' });
    const generationId = generation.id;
    const meter = createChatMeter({ usage: repos.usage });
    const fake = createFakeGateway([
      { text: '第一次。', tokensIn: 10, tokensOut: 5 },
      { text: '第二次。', tokensIn: 12, tokensOut: 6 },
    ]);

    await meter.call(fake, REQUEST, { workId: work.id, generationId });
    await meter.call(fake, REQUEST, { workId: work.id, generationId });

    expect(await repos.usage.countByGeneration(generationId)).toBe(2);
  });
});
