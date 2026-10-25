/**
 * 参考书解析成功、但向量生成失败时的状态（真库）。
 *
 * 此前路径：`importReferenceBook` 已把书标成 ready → `embedRefChunks` 抛错 → 任务 paused，
 * 但书仍是 ready、向量为 0。UI 看起来可用，检索却静默降级为词法+实体。
 * 现在失败必须落到 refs.error_code = E_REF_EMBED_FAILED，让「重试解析」有入口。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAuthoringStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createAuthoringRuntime } from './runtime';

const logger = createLogger('ref-embed-failure-it', 'error');

let db: TestDb;
let runtime: ReturnType<typeof createAuthoringRuntime>;
let store: ReturnType<typeof createAuthoringStore>;
let dataDir = '';
let workId = '';

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-ref-embed-failure-'));
  store = createAuthoringStore(db.pool as never);
  const work = await store.createWork({ title: '向量失败' });
  workId = work.work.id;
  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    embedding: {
      provider: 'fake',
      model: 'broken-embed',
      dim: 2560,
      embed: async () => {
        throw new Error('模型调用超时：This operation was aborted');
      },
    },
  });
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('解析成功但向量失败', () => {
  it('书标 failed 且带 E_REF_EMBED_FAILED，不留在 ready', async () => {
    const text = '第一章 雨夜\n沈砚在桥上等人。\n\n第二章 旧信\n信纸压在砚台下。\n';
    const path = join(dataDir, 'book.txt');
    await writeFile(path, new TextEncoder().encode(text));

    const created = (await runtime.createRef({
      workId,
      filePath: path,
      fileName: 'book.txt',
      sizeBytes: Buffer.byteLength(text),
      title: '向量失败的书',
    })) as { refId: string };
    const started = await runtime.startRefParse(workId, created.refId);
    expect(started.taskId).not.toBeNull();
    await runtime.drain();

    const ref = await store.getRef(created.refId);
    expect(ref?.status).toBe('failed');
    expect(ref?.errorCode).toBe('E_REF_EMBED_FAILED');
    const row = await db.pool.query<{ error_message: string | null }>(
      'SELECT error_message FROM refs WHERE id = $1',
      [created.refId],
    );
    expect(row.rows[0]?.error_message ?? '').toContain('向量生成失败');
  });
});
