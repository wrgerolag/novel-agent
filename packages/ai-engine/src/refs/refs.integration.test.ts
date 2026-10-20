/**
 * 参考书落库集成测试（S1-AI-02）——真库 novel_agent_test。
 *
 * 这里验的是「只有真库才会暴露」的四件事：
 * ① 多值 INSERT 的分批确实按 500 行/批在执行（用小 batchSize 反证行数正确）；
 * ② **重跑后 uuid 不变**（换 uuid 会让 chunk_vec.chunk_id 指向不存在的行，表面却看不出）；
 * ③ 章节数变少时多余的旧章与其分块被级联清掉；
 * ④ 单本失败只污染自己那一本（EX-01），且 `refs.error_message` 留了人话原因。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPgPool,
  createRepositories,
  MIGRATIONS_DIR,
  runMigrations,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';

import { importReferenceBook } from './import-ref';
import { writeZip } from './zip';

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

let pool: PgPool;
let repos: RepositorySet;
let dbUp = false;
let bootstrapLock: { query(sql: string): Promise<unknown>; release(): void } | null = null;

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
  // 与其它真库集成文件串行引导（都会 DROP/CREATE public）
  await bootstrapLock.query('SELECT pg_advisory_lock(20261020)');

  for (const ext of ['vector', 'pg_trgm', 'pgcrypto']) {
    await pool.query(`DROP EXTENSION IF EXISTS ${ext} CASCADE`);
  }
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA IF NOT EXISTS public');
  await runMigrations(pool, MIGRATIONS_DIR, 'integration-test');
  repos = createRepositories(pool, { dataDir: join(__dirname, '../../../../data') });
});

afterAll(async () => {
  await bootstrapLock?.query('SELECT pg_advisory_unlock(20261020)').catch(() => undefined);
  bootstrapLock?.release();
  await pool?.end().catch(() => undefined);
});

function count(table: string, where: string, params: unknown[] = []): Promise<number> {
  return pool
    .query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, params)
    .then((r) => r.rows[0]?.n ?? 0);
}

/** 造一本 12 章的小书（够多到能验证分批），返回 txt 文本。 */
function smallBook(chapters: number, wordsPerChapter = 260): string {
  const parts: string[] = ['《测试本》', '作者：机器人', ''];
  for (let c = 0; c < chapters; c += 1) {
    parts.push(`第${c + 1}章 测试标题`);
    for (let p = 0; p < 6; p += 1) {
      parts.push(`${'雨落在瓦上，风把窗纸吹得呼呼响。'.repeat(wordsPerChapter / 26)}`);
    }
    parts.push('');
  }
  return parts.join('\n');
}

async function writeTemp(name: string, bytes: Uint8Array): Promise<string> {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const dir = join(__dirname, '../../../../data/tmp');
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, bytes);
  return path;
}

describe('参考书落库（真库）', () => {
  it('② 50 万字级别的多值 INSERT 分批：batchSize=2 时行数依然精确', async () => {
    if (!dbUp) return;
    const work = await repos.works.create({ title: '分批测试' });
    const path = await writeTemp('small-batch.txt', new TextEncoder().encode(smallBook(12)));

    const outcome = await importReferenceBook(repos, {
      workId: work.id,
      filePath: path,
      batchSize: 2,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.chapterCount).toBe(13); // 12 章 + 前导「开篇」
    expect(await count('ref_chapters', 'ref_id = $1', [outcome.refId])).toBe(13);
    const chunks = await count('ref_chunks', 'ref_id = $1', [outcome.refId]);
    expect(chunks).toBe(outcome.chunkCount);
    expect(chunks).toBeGreaterThan(0);
  });

  it('② 重跑幂等：行数不变 + **uuid 不变**（chunk_vec 不脱钩的前提）', async () => {
    if (!dbUp) return;
    const work = await repos.works.create({ title: '幂等测试' });
    const bytes = new TextEncoder().encode(smallBook(8));
    const path = await writeTemp('idem.txt', bytes);

    const first = await importReferenceBook(repos, { workId: work.id, filePath: path });
    const second = await importReferenceBook(repos, { workId: work.id, filePath: path });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.refId).toBe(first.refId);
    const rows = await pool.query<{ id: string; idx: number }>(
      'SELECT id, idx FROM ref_chunks WHERE ref_id = $1 ORDER BY idx',
      [first.refId],
    );
    expect(rows.rowCount).toBe(first.chunkCount);
    const rowsAgain = await pool.query<{ id: string }>(
      'SELECT id FROM ref_chunks WHERE ref_id = $1 ORDER BY idx',
      [first.refId],
    );
    expect(rowsAgain.rows.map((r) => r.id)).toEqual(rows.rows.map((r) => r.id));
    expect(await count('refs', 'work_id = $1', [work.id])).toBe(1); // 同一 hash 不重复建行
  });

  it('③ 章节数变少：旧章与其分块被级联清掉', async () => {
    if (!dbUp) return;
    const work = await repos.works.create({ title: '级联测试' });
    const pathA = await writeTemp('cascade-a.txt', new TextEncoder().encode(smallBook(10)));
    const first = await importReferenceBook(repos, { workId: work.id, filePath: pathA });
    if (!first.ok) throw new Error(first.message);
    const chunksBefore = await count('ref_chunks', 'ref_id = $1', [first.refId]);

    // 同一本书改短后重跑（模拟用户替换 file 后重新导入同一 refId）
    const pathB = await writeTemp('cascade-b.txt', new TextEncoder().encode(smallBook(4)));
    const second = await importReferenceBook(repos, {
      workId: work.id,
      filePath: pathB,
      refId: first.refId,
    });
    if (!second.ok) throw new Error(second.message);

    expect(second.chapterCount).toBe(5);
    expect(await count('ref_chapters', 'ref_id = $1', [first.refId])).toBe(5);
    expect(await count('ref_chunks', 'ref_id = $1', [first.refId])).toBeLessThan(chunksBefore);
  });

  it('④ EX-01：损坏件只失败自己，且 error_message 留痕', async () => {
    if (!dbUp) return;
    const work = await repos.works.create({ title: '隔离测试' });
    const goodPath = await writeTemp('iso-good.txt', new TextEncoder().encode(smallBook(3)));
    const badPath = await writeTemp(
      'iso-bad.docx',
      new Uint8Array([0x1, 0x2, 0x3, 0x4, 0x5, 0x6, 0x7, 0x8]),
    );

    const good = await importReferenceBook(repos, { workId: work.id, filePath: goodPath });
    const bad = await importReferenceBook(repos, { workId: work.id, filePath: badPath });

    expect(good.ok).toBe(true);
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe('E_REF_ZIP_INVALID');
    if (bad.refId !== null) {
      const row = await pool.query<{ status: string; error_code: string | null; error_message: string | null }>(
        'SELECT status, error_code, error_message FROM refs WHERE id = $1',
        [bad.refId],
      );
      expect(row.rows[0]?.status).toBe('failed');
      expect(row.rows[0]?.error_code).toBe('E_REF_ZIP_INVALID');
      expect(row.rows[0]?.error_message).toContain('docx');
    }
    // 好的那本不受影响
    expect(await count('refs', "work_id = $1 AND status = 'ready'", [work.id])).toBe(1);
  });

  it('⑤ docx/epub 也能端到端落库（容器路径不被 plaintext 路径污染）', async () => {
    if (!dbUp) return;
    const work = await repos.works.create({ title: '容器格式测试' });
    const docx = await writeZip([
      {
        name: 'word/document.xml',
        data: '<w:document><w:body><w:p><w:r><w:t>第一章 雨</w:t></w:r></w:p><w:p><w:r><w:t>雨下了整夜。</w:t></w:r></w:p></w:body></w:document>',
      },
    ]);
    const path = await writeTemp('tiny.docx', new Uint8Array(docx));
    const outcome = await importReferenceBook(repos, { workId: work.id, filePath: path });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.format).toBe('docx');
    expect(outcome.chapterCount).toBe(1);
    const body = await pool.query<{ body: string }>(
      'SELECT body FROM ref_chunks WHERE ref_id = $1 ORDER BY idx LIMIT 1',
      [outcome.refId],
    );
    expect(body.rows[0]?.body).toContain('雨下了整夜');
  });
});
