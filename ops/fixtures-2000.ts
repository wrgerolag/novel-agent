/**
 * QA-04 ①：2000 章 / 100 万字作品生成器（固定 seed、可复现哈希）。
 *
 * 用法：`pnpm fixtures:2000 --target=test`
 * 只写 test 库；按固定标题替换旧数据集，批量 INSERT（不是 2000 次 HTTP）。
 */
'use strict';

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Pool } from 'pg';

import { loadConfig } from '@novel/server';
import { MIGRATIONS_DIR, runMigrations } from '@novel/storage';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

const TITLE = '__qa04_2000ch__';
const CHAPTERS = 2000;
const CHARS_PER_CHAPTER = 500;
const SEED = 20261021;
const ALPHABET = '雨落在旧档案馆的瓦上风吹过长廊她记得那封信却记不起写信的人钟声从远处传来惊起一群灰鸟他站在门口没有说话';

function makeBody(chapterNo: number): string {
  let state = (SEED + chapterNo * 2654435761) >>> 0;
  let body = '';
  for (let index = 0; index < CHARS_PER_CHAPTER; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    body += ALPHABET[state % ALPHABET.length];
  }
  return body;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const target = parseTarget(args, 'test');
  if (target !== 'test') throw new Error('fixtures:2000 只允许 --target=test');
  const config = loadConfig();
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });
  try {
    await runMigrations(pool, MIGRATIONS_DIR, 'fixtures-2000');
    await pool.query('DELETE FROM works WHERE title = $1', [TITLE]);
    const work = await pool.query<{ id: string }>(
      `INSERT INTO works (title, status, target_length) VALUES ($1, 'writing', $2) RETURNING id`,
      [TITLE, CHAPTERS * CHARS_PER_CHAPTER],
    );
    const workId = work.rows[0]?.id;
    if (workId === undefined) throw new Error('作品插入失败');

    const bodies = Array.from({ length: CHAPTERS }, (_, index) => makeBody(index + 1));
    const hash = createHash('sha256').update(bodies.join('\n')).digest('hex');

    await pool.query('BEGIN');
    try {
      await pool.query(
        `INSERT INTO chapters (work_id, chapter_no, volume_no, title, order_index, status, word_count)
         SELECT $1, n, ((n - 1) / 100) + 1, '第 ' || n || ' 章', n, 'adopted', $3
           FROM generate_series(1, $2::int) AS n`,
        [workId, CHAPTERS, CHARS_PER_CHAPTER],
      );
      const chapterIds = await pool.query<{ id: string; chapter_no: number }>(
        'SELECT id, chapter_no FROM chapters WHERE work_id = $1 ORDER BY chapter_no',
        [workId],
      );
      const ids = chapterIds.rows.map((row) => row.id);
      await pool.query(
        `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
         SELECT u.id, 1, u.body, $3, 'import'
           FROM unnest($1::uuid[], $2::text[]) AS u(id, body)`,
        [ids, bodies, CHARS_PER_CHAPTER],
      );
      await pool.query(
        `UPDATE chapters c
            SET current_version_id = v.id, adopted_version_id = v.id
           FROM chapter_versions v
          WHERE v.chapter_id = c.id AND c.work_id = $1`,
        [workId],
      );
      // 字数真源在 chapters.word_count（作品统计由存储层现算，迁移 0050 删了 works 缓存列）
      await pool.query(
        `UPDATE chapters SET word_count = $2 WHERE work_id = $1`,
        [workId, CHARS_PER_CHAPTER],
      );
      // 生成门禁（0008 确认层）要求「已确认的 L2 章纲」，否则 ops:ui-perf 点「生成当前章」
      // 会被 E_STATE_CONFLICT 挡下，量不到流式生成期间的长任务。
      const outline = await pool.query<{ id: string }>(
        `INSERT INTO outlines (work_id, level, version, status, payload_json, outline_version_tag, confirmed_at)
         VALUES ($1, 'L2', 1, 'confirmed', '{}'::jsonb, 'qa04-fixture', now())
         RETURNING id`,
        [workId],
      );
      await pool.query(
        `INSERT INTO outline_chapters (outline_id, chapter_no, title, events_json, info_gain, hook, word_target, status)
         SELECT $1::uuid, gs, '第' || gs || '章',
                jsonb_build_array('QA04 固定语料第 ' || gs || ' 章'),
                '性能基线条目 ' || gs, '钩子 ' || gs, $2::int, 'confirmed'
           FROM generate_series(1, $3::int) AS gs`,
        [String(outline.rows[0]?.id), CHARS_PER_CHAPTER, CHAPTERS],
      );
      await pool.query('COMMIT');
    } catch (error) {
      await pool.query('ROLLBACK').catch(() => undefined);
      throw error;
    }

    const manifest = {
      generatedAt: new Date().toISOString(),
      title: TITLE,
      workId,
      seed: SEED,
      chapters: CHAPTERS,
      charsPerChapter: CHARS_PER_CHAPTER,
      words: CHAPTERS * CHARS_PER_CHAPTER,
      contentHash: hash,
    };
    await mkdir(resolve('fixtures/large-work'), { recursive: true });
    await writeFile(resolve('fixtures/large-work/manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(manifest, null, 2));
    console.log(`PASS 2000 章 / ${String(CHAPTERS * CHARS_PER_CHAPTER)} 字；contentHash=${hash}`);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
