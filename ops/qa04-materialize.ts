#!/usr/bin/env tsx
/**
 * QA-04 盲评素材落盘（**只搬真实生成正文，不造数据**）。
 *
 * 为什么需要：`bench/qa/raw/ai|human/` 一直是空的，`qa:prepare-04` 因此从未真正跑过，
 * QA-04 的缺口被笼统记成「需真人评分」，其实前半段（50 段 AI 稿）是纯工程活。
 * 本脚本从目标库里等距抽 50 段 2000–3000 字的真实 AI 章稿写到 raw/ai，
 * 真人侧只统计「作者本人写/导入」的实有段落，够长才落盘，不足就如实写缺口。
 *
 * 铁律：
 * 1. 参考书原文是**别人写的小说**，不算「本人历史作品」，绝不拿来冒充 human 段；
 * 2. `origin='mixed'`（AI 稿经人工修改）也不是纯人写，不计入 human 侧；
 * 3. 样本不足时只写清单，不复制段落凑数、不生成盲评表（避免诱导填假判定）。
 *
 * 用法：pnpm qa:materialize-04 [--work=<uuid>] [--target=dev|test|e2e]
 * 产出：bench/qa/raw/ai/ai-001.txt…、bench/qa/qa04-material-manifest.json、bench/qa/QA-04-素材状态.md
 */
'use strict';

import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { Pool } from 'pg';

import { loadConfig } from '@novel/server';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

const TARGET_SEGMENTS = 50;
const MIN_CHARS = 2000;
const MAX_CHARS = 3000;

interface SegmentRow {
  id: string;
  chapter_no: number;
  work_id: string;
  work_title: string;
  chars: number;
  body: string;
}

interface WorkRow {
  id: string;
  title: string;
  usable: number;
}

function argOf(argv: readonly string[], name: string): string | null {
  const hit = argv.find((item) => item.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(`--${name}=`.length);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const target = parseTarget(argv);
  const config = loadConfig();
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });

  try {
    const wanted = argOf(argv, 'work');
    const works = await pool.query<WorkRow>(
      `SELECT w.id, w.title, count(*)::int AS usable
         FROM chapter_versions v
         JOIN chapters c ON c.id = v.chapter_id
         JOIN works w ON w.id = c.work_id
        WHERE v.origin = 'ai'
          AND length(regexp_replace(v.body, '\\s', '', 'g')) BETWEEN $1 AND $2
          AND ($3::text IS NULL OR w.id::text = $3)
        GROUP BY w.id, w.title
        ORDER BY usable DESC, w.created_at
        LIMIT 1`,
      [MIN_CHARS, MAX_CHARS, wanted],
    );
    const work = works.rows[0];
    if (work === undefined) {
      throw new Error(`目标库 ${target} 找不到长度在 ${MIN_CHARS}–${MAX_CHARS} 字的 AI 章稿（--work=${wanted ?? '自动'}）`);
    }

    const all = await pool.query<SegmentRow>(
      `SELECT v.id, c.chapter_no, w.id AS work_id, w.title AS work_title,
              length(regexp_replace(v.body, '\\s', '', 'g'))::int AS chars, v.body
         FROM chapter_versions v
         JOIN chapters c ON c.id = v.chapter_id
         JOIN works w ON w.id = c.work_id
        WHERE w.id = $1 AND v.origin = 'ai'
          AND length(regexp_replace(v.body, '\\s', '', 'g')) BETWEEN $2 AND $3
        ORDER BY c.chapter_no, v.id`,
      [work.id, MIN_CHARS, MAX_CHARS],
    );
    // 等距取样：覆盖全书而不是只取开头 50 章；无随机数，结果可复现。
    const picked: SegmentRow[] = [];
    const take = Math.min(TARGET_SEGMENTS, all.rows.length);
    for (let index = 0; index < take; index += 1) {
      const at = Math.floor((index * all.rows.length) / take);
      const row = all.rows[at];
      if (row !== undefined) picked.push(row);
    }

    const human = await pool.query<{ id: string; origin: string; chars: number; body: string }>(
      `SELECT v.id, v.origin, length(regexp_replace(v.body, '\\s', '', 'g'))::int AS chars, v.body
         FROM chapter_versions v
        WHERE v.origin IN ('human', 'import')
          AND length(regexp_replace(v.body, '\\s', '', 'g')) BETWEEN $1 AND $2
        ORDER BY v.id`,
      [MIN_CHARS, MAX_CHARS],
    );

    const rawAi = resolve('bench', 'qa', 'raw', 'ai');
    const rawHuman = resolve('bench', 'qa', 'raw', 'human');
    await mkdir(rawAi, { recursive: true });
    await mkdir(rawHuman, { recursive: true });
    const existingAi = (await readdir(rawAi)).filter((name) => name.toLowerCase().endsWith('.txt'));
    const existingHuman = (await readdir(rawHuman)).filter((name) => name.toLowerCase().endsWith('.txt'));

    const written: { file: string; versionId: string; chapterNo: number; chars: number }[] = [];
    if (existingAi.length === 0) {
      for (const [index, row] of picked.entries()) {
        const file = `ai-${String(index + 1).padStart(3, '0')}.txt`;
        await writeFile(join(rawAi, file), `${row.body}\n`, 'utf8');
        written.push({ file, versionId: row.id, chapterNo: row.chapter_no, chars: row.chars });
      }
    }
    const humanWritten: string[] = [];
    if (existingHuman.length === 0) {
      for (const [index, row] of human.rows.slice(0, TARGET_SEGMENTS).entries()) {
        const file = `human-${String(index + 1).padStart(3, '0')}.txt`;
        await writeFile(join(rawHuman, file), `${row.body}\n`, 'utf8');
        humanWritten.push(file);
      }
    }

    const aiCount = existingAi.length === 0 ? written.length : existingAi.length;
    const humanCount = existingHuman.length === 0 ? humanWritten.length : existingHuman.length;
    const manifest = {
      generatedAt: new Date().toISOString(),
      target,
      sourceWork: { id: work.id, title: work.title, availableUsableSegments: work.usable },
      sampling: { method: '等距（按章号排序后等间隔取 50）', minChars: MIN_CHARS, maxChars: MAX_CHARS, requested: TARGET_SEGMENTS },
      ai: { count: aiCount, files: written },
      human: { count: humanCount, files: humanWritten, note: '仅 origin=human/import 且长度达标；参考书与 mixed 版本都不计入' },
      ready: aiCount >= TARGET_SEGMENTS && humanCount >= TARGET_SEGMENTS,
    };
    await writeFile(
      resolve('bench', 'qa', 'qa04-material-manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );

    const gaps: string[] = [];
    if (aiCount < TARGET_SEGMENTS) gaps.push(`AI 段 ${aiCount}/${TARGET_SEGMENTS}（库内合格稿不足）`);
    if (humanCount < TARGET_SEGMENTS) {
      gaps.push(
        `本人历史作品段 ${humanCount}/${TARGET_SEGMENTS}：库内 origin=human/import 且 ${MIN_CHARS}–${MAX_CHARS} 字的稿只有 ${human.rows.length} 段。` +
          `这不是工程能补的——需要把作者本人旧作的纯文本放进 bench/qa/raw/human/（每段 ${MIN_CHARS}–${MAX_CHARS} 字、同题材）。` +
          `参考书原文是他人作品、mixed 是 AI 稿改的，按 QA-04 口径都不能冒充本人稿。`,
      );
    }
    const status = [
      '# QA-04 盲评素材状态',
      '',
      `> 生成于 ${manifest.generatedAt}｜目标库 \`${target}\`｜来源作品《${work.title}》\`${work.id}\``,
      '',
      `| 项 | 数量 | 门槛 | 状态 |`,
      `| --- | --- | --- | --- |`,
      `| AI 生成段 | ${aiCount} | ${TARGET_SEGMENTS} | ${aiCount >= TARGET_SEGMENTS ? '已就位' : '不足'} |`,
      `| 本人历史作品段 | ${humanCount} | ${TARGET_SEGMENTS} | ${humanCount >= TARGET_SEGMENTS ? '已就位' : '不足'} |`,
      '',
      manifest.ready
        ? '素材齐备。执行 `pnpm qa:prepare-04` 生成 100 段打乱片段与答案键，再开始判读。'
        : '素材未齐，**未生成盲评表**——缺素材时生成只会诱导填假判定。',
      '',
      ...(gaps.length === 0 ? [] : ['## 缺口', '', ...gaps.map((gap) => `- ${gap}`), '']),
      '## 取样口径',
      '',
      `- 只取 \`origin='ai'\` 的真实章稿，去空白后 ${MIN_CHARS}–${MAX_CHARS} 字；`,
      '- 按章号排序等距抽 50 段，覆盖全书、无随机数、可复现；',
      '- 清单见 `bench/qa/qa04-material-manifest.json`，原始段落见 `bench/qa/raw/`（该目录按 QA 归档规则不入库）。',
      '',
    ].join('\n');
    await writeFile(resolve('bench', 'qa', 'QA-04-素材状态.md'), status, 'utf8');

    process.stdout.write(
      [
        `[qa04] 来源作品《${work.title}》合格 AI 稿 ${work.usable} 段，等距落盘 ${written.length} 段`,
        `[qa04] AI ${aiCount}/${TARGET_SEGMENTS} · 本人 ${humanCount}/${TARGET_SEGMENTS} · ready=${manifest.ready}`,
        `[qa04] 状态：bench/qa/QA-04-素材状态.md`,
        ...(existingAi.length > 0 ? [`[qa04] raw/ai 已有 ${existingAi.length} 段，未覆盖（保护已备素材）`] : []),
        '',
      ].join('\n'),
    );
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`[qa04] 失败：${(error as Error).message}\n`);
  process.exitCode = 1;
});
