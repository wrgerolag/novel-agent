/**
 * 重排候选数（模型配置 `capabilities.candidateLimit`）的真库回归。
 *
 * 这个数直接决定每章多等几秒：CPU 上 50 块 ≈20s、30 块 ≈12s。
 * 三条锁：① 配 20 就只送 20 块；② 不配 = 50（语料 30 块时全送）；
 * ③ 低于 12 的脏配置夹到 12，而不是把候选压到 top-12 以下失去重排意义。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  asSqlDb,
  importReferenceBook,
  type RerankProvider,
} from '@novel/ai-engine';
import { createAuthoringStore, createRepositories, type PgPool } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { recallReferencePassages } from './ref-recall';

const MARKER = '候选标记';
const FILLER = '风从门缝里挤进来，灯芯被吹得一明一暗，他坐着没有动。';

function bookText(): string {
  const chapters = Array.from({ length: 30 }, (_, index) => {
    const no = index + 1;
    return `第${String(no)}章 片段\n${MARKER}在第${String(no)}章出现。${FILLER}\n`;
  });
  return `《候选》\n\n${chapters.join('\n')}`;
}

function recordingRerank(): { provider: RerankProvider; counts: number[] } {
  const counts: number[] = [];
  return {
    counts,
    provider: {
      name: 'fake',
      model: 'fake',
      rerank: async ({ documents }) => {
        counts.push(documents.length);
        return documents.map((_, index) => ({ index, score: 0 }));
      },
    },
  };
}

let db: TestDb;
let dataDir = '';
let refId = '';

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-rerank-candidates-'));
  const repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  const authoring = createAuthoringStore(db.pool as never);
  const work = await authoring.createWork({ title: '重排候选数' });
  const dir = join(dataDir, 'books');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'c.txt');
  await writeFile(path, new TextEncoder().encode(bookText()));
  const imported = await importReferenceBook(repos, {
    workId: work.work.id,
    filePath: path,
    title: 'c.txt',
  });
  if (!imported.ok) throw new Error(`导入失败：${imported.code} ${imported.message}`);
  refId = imported.refId;
});

afterAll(async () => {
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('重排候选数可配置', () => {
  it('capabilities.candidateLimit=20：只送 20 块给重排', async () => {
    const recorder = recordingRerank();
    const outcome = await recallReferencePassages(
      {
        db: asSqlDb(db.pool as never),
        embedding: null,
        rerank: recorder.provider,
        rerankCandidateLimit: 20,
      },
      { refIds: [refId], query: MARKER },
    );
    expect(outcome.reranked).toBe(true);
    expect(outcome.rerankCandidates).toBe(20);
    expect(recorder.counts).toEqual([20]);
  });

  it('不配置 → 默认 50；语料 30 块时全部送重排', async () => {
    const recorder = recordingRerank();
    const outcome = await recallReferencePassages(
      { db: asSqlDb(db.pool as never), embedding: null, rerank: recorder.provider },
      { refIds: [refId], query: MARKER },
    );
    expect(outcome.rerankCandidates).toBe(50);
    expect(recorder.counts).toEqual([30]);
  });

  it('脏配置低于 12 → 夹到 12', async () => {
    const recorder = recordingRerank();
    const outcome = await recallReferencePassages(
      {
        db: asSqlDb(db.pool as never),
        embedding: null,
        rerank: recorder.provider,
        rerankCandidateLimit: 5,
      },
      { refIds: [refId], query: MARKER },
    );
    expect(outcome.rerankCandidates).toBe(12);
    expect(recorder.counts).toEqual([12]);
  });
});
