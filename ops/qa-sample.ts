#!/usr/bin/env tsx
/**
 * ops/qa-sample —— 按 QA-04/05/06 的抽样规则，从**当前库**生成预填工作表与抽样清单。
 *
 * 为什么需要它：`bench/qa/templates/` 只有表头，手工把 12 个章号、4 个人物抄进 CSV
 * 既慢又容易错位；而 `qa:collect` 对列名/ID 是严格的。这个脚本把「从库里取哪些行」
 * 固定下来，人只需要填判定列（`character_issues`、`identity_ok`…）。
 *
 * 铁律：**样本不足时如实写进清单，不补造数据**。工作表照常生成（表头 + 实有行），
 * 收集器遇到空判定列只会给 `observe`，不会伪造 0。
 *
 * 用法：
 *   pnpm qa:sample [--work=<uuid|标题>] [--out=bench/qa/<slug>] [--force]
 *
 * 产出（目录内）：
 *   qa05-consistency.csv / qa06-characters.csv / qa06-relations.csv / qa06-outline.csv
 *   sampling-plan.md（门槛 vs 现状、缺口、抽样规则、下一步命令）
 */
'use strict';

import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { Pool } from 'pg';

import { loadConfig } from '@novel/server';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

function argOf(argv: readonly string[], name: string): string | null {
  const hit = argv.find((item) => item.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(`--${name}=`.length);
}

function flagOn(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

/** 最小 RFC4180 转义：含逗号/引号/换行时加引号，内部引号翻倍。 */
function csvCell(value: string | number | null): string {
  if (value === null) return '';
  const text = String(value);
  return /[",\n\r]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text;
}

function csv(rows: readonly (readonly (string | number | null)[])[]): string {
  return `${rows.map((row) => row.map(csvCell).join(',')).join('\n')}\n`;
}

interface WorkRow {
  id: string;
  title: string;
  active: boolean;
}

interface ChapterRow {
  chapter_no: number;
  title: string | null;
  chars: number;
}

interface CharacterRow {
  id: string;
  name: string;
  first_chapter_no: number | null;
  identity: string | null;
}

interface RelationRow {
  id: string;
  from_name: string;
  relation: string;
  to_name: string;
}

const QA05_TARGET_CHAPTERS = 30;
const QA06_TARGET_CHARACTERS = 30;
const QA06_TARGET_RELATIONS = 50;
const QA06_TARGET_OUTLINES = 30;

/**
 * QA-05 分层抽样：目标 30 章，固定覆盖 1–10 / 21–30 / 41–50，
 * **必含第 10 与第 50 章**（否则「第 50 章 / 第 10 章」斜率只能 observe）。
 * 不足 50 章时退化为全量，并在清单里标缺口。
 */
function pickConsistencyChapters(all: readonly ChapterRow[]): {
  rows: ChapterRow[];
  mode: 'layered' | 'all';
  missing: string[];
} {
  const byNo = new Map(all.map((row) => [row.chapter_no, row]));
  const bands: { readonly from: number; readonly to: number }[] = [
    { from: 1, to: 10 },
    { from: 21, to: 30 },
    { from: 41, to: 50 },
  ];
  const picked: ChapterRow[] = [];
  const missing: string[] = [];
  for (const band of bands) {
    const inBand = all.filter((row) => row.chapter_no >= band.from && row.chapter_no <= band.to);
    if (inBand.length < 10) {
      missing.push(`第 ${String(band.from)}–${String(band.to)} 章只有 ${String(inBand.length)} 章（需 10）`);
    }
    picked.push(...inBand);
  }
  const has10 = byNo.has(10);
  const has50 = byNo.has(50);
  if (!has10) missing.push('缺第 10 章（斜率基准）');
  if (!has50) missing.push('缺第 50 章（斜率终点）');

  if (picked.length >= QA05_TARGET_CHAPTERS && has10 && has50) {
    return { rows: picked.slice(0, QA05_TARGET_CHAPTERS), mode: 'layered', missing };
  }
  // 样本不够就不可能满足斜率/密度口径：全量入表，缺口写清楚
  return { rows: [...all], mode: 'all', missing };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const target = parseTarget(argv);
  const config = loadConfig();
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });

  try {
    const wanted = argOf(argv, 'work');
    /**
     * 显式给 uuid 时允许抽「历史软删作品」：质量抽查测的是已经生成的正文与档案，
     * 作品是否在架不影响文本质量；不指定时仍只列在架作品，保持原来的默认语义。
     * 走标题匹配时不放宽——同名历史版本很多，按标题选会挑错。
     */
    const explicitId = wanted !== null && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(wanted);
    const works = await pool.query<WorkRow>(
      `SELECT id, title, deleted_at IS NULL AS active FROM works
        WHERE (deleted_at IS NULL OR $2::boolean)
          AND ($1::text IS NULL OR id::text = $1 OR title = $1)
        ORDER BY created_at`,
      [wanted, explicitId],
    );
    const work = works.rows[0];
    if (work === undefined) throw new Error(`找不到作品（--work=${wanted ?? '（未指定）'}）`);

    // 只统计「有当前版本」的章：没有正文的章无法判读
    const chapters = await pool.query<ChapterRow>(
      `SELECT c.chapter_no, c.title, length(regexp_replace(v.body, '\\s', '', 'g')) AS chars
         FROM chapters c
         JOIN chapter_versions v ON v.id = c.current_version_id
        WHERE c.work_id = $1 AND c.deleted_at IS NULL
        ORDER BY c.chapter_no`,
      [work.id],
    );

    const characters = await pool.query<CharacterRow>(
      `SELECT bc.id, bc.name, bc.first_chapter_no, bc.identity
         FROM bible_characters bc
         JOIN story_bible sb ON sb.id = bc.bible_id
        WHERE sb.work_id = $1 AND bc.status = 'active'
        ORDER BY bc.first_chapter_no NULLS LAST, bc.name`,
      [work.id],
    );

    const relations = await pool.query<RelationRow>(
      `SELECT ar.id, ar.from_name, ar.relation, ar.to_name
         FROM archive_relations ar
         JOIN archives a ON a.id = ar.archive_id
        WHERE a.work_id = $1
        ORDER BY ar.from_name, ar.to_name`,
      [work.id],
    );

    const outlines = await pool.query<{ chapter_no: number; title: string | null }>(
      `SELECT oc.chapter_no, oc.title
         FROM outline_chapters oc
         JOIN outlines o ON o.id = oc.outline_id
        WHERE o.work_id = $1 AND o.level = 'L2' AND o.status = 'confirmed'
        ORDER BY oc.chapter_no`,
      [work.id],
    );

    const outDir = resolve(argOf(argv, 'out') ?? join('bench', 'qa', work.title));
    if (existsSync(join(outDir, 'qa05-consistency.csv')) && !flagOn(argv, 'force')) {
      throw new Error(`${outDir} 已有工作表；确认要覆盖时加 --force（先自行备份已填内容）`);
    }
    await mkdir(outDir, { recursive: true });

    const consistency = pickConsistencyChapters(chapters.rows);

    // QA-05：判定列留空 —— 人只填四类矛盾数
    await writeFile(
      join(outDir, 'qa05-consistency.csv'),
      csv([
        ['chapter_no', 'words', 'character_issues', 'timeline_issues', 'foreshadow_issues', 'outline_issues', 'notes'],
        ...consistency.rows.map((row) => [
          row.chapter_no,
          row.chars,
          '',
          '',
          '',
          '',
          row.title === null ? '' : `《${row.title}》`,
        ]),
      ]),
      'utf8',
    );

    // QA-06 人物：三项判定留空
    await writeFile(
      join(outDir, 'qa06-characters.csv'),
      csv([
        ['character_id', 'name', 'identity_ok', 'relation_ok', 'first_seen_ok', 'notes'],
        ...characters.rows.map((row) => [
          row.id,
          row.name,
          '',
          '',
          '',
          row.first_chapter_no === null ? '' : `首次出场：第 ${String(row.first_chapter_no)} 章`,
        ]),
      ]),
      'utf8',
    );

    // QA-06 关系：方向与称谓都要对
    await writeFile(
      join(outDir, 'qa06-relations.csv'),
      csv([
        ['relation_id', 'from', 'to', 'direction_ok', 'title_ok', 'notes'],
        ...relations.rows.map((row) => [
          row.id,
          row.from_name,
          row.to_name,
          '',
          '',
          row.relation,
        ]),
      ]),
      'utf8',
    );

    // QA-06 大纲：usable 留空
    await writeFile(
      join(outDir, 'qa06-outline.csv'),
      csv([
        ['chapter_no', 'usable', 'reason', 'edit_effort'],
        ...outlines.rows.map((row) => [row.chapter_no, '', '', '']),
      ]),
      'utf8',
    );

    // QA-04：只检查素材是否到位（切段与打乱由 qa:prepare-04 做）
    const rawDir = resolve('bench', 'qa', 'raw');
    const countTxt = async (sub: string): Promise<number> => {
      try {
        const files = await readdir(join(rawDir, sub));
        return files.filter((name) => name.toLowerCase().endsWith('.txt')).length;
      } catch {
        return 0;
      }
    };
    const aiSegments = await countTxt('ai');
    const humanSegments = await countTxt('human');

    const gaps: string[] = [];
    if (consistency.mode === 'all') {
      gaps.push(
        `QA-05 只有 ${String(chapters.rows.length)} 章可判读（目标 30 章，且需覆盖 1–10 / 21–30 / 41–50、必含第 10 与 50 章）`,
      );
    }
    if (characters.rows.length < QA06_TARGET_CHARACTERS) {
      gaps.push(`QA-06 人物 ${String(characters.rows.length)} 名（目标 30，出场 ≥3 次的主要人物）`);
    }
    if (relations.rows.length < QA06_TARGET_RELATIONS) {
      gaps.push(`QA-06 关系 ${String(relations.rows.length)} 条（目标 50；来自档案抽取，需先跑档案抽取）`);
    }
    if (outlines.rows.length < QA06_TARGET_OUTLINES) {
      gaps.push(`QA-06 章纲 ${String(outlines.rows.length)} 份可用（目标 30 份 L2 已确认章纲）`);
    }
    if (aiSegments < 50 || humanSegments < 50) {
      gaps.push(
        `QA-04 素材：AI 段 ${String(aiSegments)}/50、本人段 ${String(humanSegments)}/50（放 bench/qa/raw/ai|human，每段 2000–3000 字）`,
      );
    }

    const plan = `# QA-04/05/06 抽样清单 · 《${work.title}》

> 生成于 ${new Date().toISOString()}｜作品 \`${work.id}\`｜目标库 \`${target}\`｜${work.active ? '在架作品' : '历史软删作品（离线抽样用，不参与在架业务）'}
> 口径见 \`docs/S2-QA-04-06-执行工具-v1.md\`；判定规则见 \`docs/S2-QA-02-测量计划-v1.md\`
> **本清单只列抽样与缺口，不含任何结论**；未填写的工作表在报告里只会是 \`observe\`。

## 1. 现状盘点

| 项 | 可用量 | 门槛 | 结论 |
| --- | --- | --- | --- |
| 有正文的章 | ${String(chapters.rows.length)} 章（合计 ${String(chapters.rows.reduce((sum, row) => sum + row.chars, 0))} 字） | QA-05 需 30 章 | ${consistency.mode === 'layered' ? '满足' : '**不足**'} |
| 设定圣经人物 | ${String(characters.rows.length)} 名 | QA-06 需 30 名 | ${characters.rows.length >= 30 ? '满足' : '**不足**'} |
| 人物关系 | ${String(relations.rows.length)} 条 | QA-06 需 50 条 | ${relations.rows.length >= 50 ? '满足' : '**不足**'} |
| L2 已确认章纲 | ${String(outlines.rows.length)} 份 | QA-06 需 30 份 | ${outlines.rows.length >= 30 ? '满足' : '**不足**'} |
| QA-04 素材段 | AI ${String(aiSegments)} / 本人 ${String(humanSegments)} | 各 ≥50 段、每段 2000–3000 字 | ${aiSegments >= 50 && humanSegments >= 50 ? '满足' : '**不足**'} |

${gaps.length === 0 ? '样本已满足，可直接开始判读。' : `**缺口（${String(gaps.length)} 项）**：\n\n${gaps.map((gap) => `- ${gap}`).join('\n')}`}

## 2. 抽样规则（本轮实际执行）

### QA-05 一致性抽查

- 目标 30 章，分层覆盖 **1–10 / 21–30 / 41–50**，必含第 10 与第 50 章（斜率分母/分子）。
- 本轮：${consistency.mode === 'layered' ? '按分层抽 30 章' : `退化为**全量 ${String(chapters.rows.length)} 章**（样本不足，斜率只能 observe）`}。
- 工作表：\`qa05-consistency.csv\`（已预填章号与字数，只填四类矛盾条数）。

### QA-06 档案抽样

- 人物 30 名（出场 ≥3 次）：本轮 ${String(characters.rows.length)} 名，全部入表。
- 关系 50 条（方向 + 称谓都对才算对）：本轮 ${String(relations.rows.length)} 条。
- 章纲 30 份（无需改纲即可创作）：本轮 ${String(outlines.rows.length)} 份。

### QA-04 盲评

- 50 段 AI + 50 段本人，各 2000–3000 字、同题材；由 \`pnpm qa:prepare-04\` 打乱并隐去来源。
- 本轮素材 ${aiSegments >= 50 && humanSegments >= 50 ? '已就位' : '未就位'}，故**未生成盲评表**（缺素材时生成只会诱导填假数据）。

## 3. 下一步

\`\`\`bash
# 1) 判读：只填每张表的判定列（矛盾条数 / *_ok / usable / verdict）
#    文件就在 ${outDir.replace(/\\/gu, '/')}/

# 2) 汇总（空表 → 全 observe，不会伪造 0）
pnpm qa:collect --dir=${outDir.replace(/\\/gu, '/')}
pnpm qa:collect --dir=${outDir.replace(/\\/gu, '/')} --strict   # 正式报告前检查是否填齐可达标
pnpm qa:report
\`\`\`

补齐顺序建议（按成本从低到高）：先跑档案抽取（一次得到人物/关系/风格），再补 L2 章纲到 30 份，最后准备 QA-04 的 50+50 段。

## 4. 判读口径（照抄，避免每次重新解释）

- **QA-05**：四类实质矛盾各算一条——人物属性（眼睛颜色/年龄/身份）、时间线（季节/先后）、伏笔（前埋后应）、与章纲不符。文风问题不算。
- **QA-06 人物**：身份 / 关系 / 首次出场**三项全对才计对**。
- **QA-06 关系**：方向（A 是 B 的谁）与称谓（师兄弟/父子/上下级）都对才计对。
- **QA-06 章纲**：\`usable=是\` 的条件是「不改纲就能直接开写」；要改一处就算否，\`reason\` 写具体原因。
- **QA-04**：只看文本判断「是否本人所写」，不看人名与情节是否熟悉（那是记忆不是风格）。
`;

    await writeFile(join(outDir, 'sampling-plan.md'), plan, 'utf8');

    process.stdout.write(
      `\n作品：《${work.title}》（${work.id.slice(0, 8)}）\n` +
        `输出目录：${outDir}\n` +
        `章 ${String(chapters.rows.length)} / 人物 ${String(characters.rows.length)} / 关系 ${String(relations.rows.length)} / 章纲 ${String(outlines.rows.length)}\n` +
        `QA-05 抽样：${consistency.mode === 'layered' ? '分层 30 章' : '全量（样本不足）'}\n` +
        (gaps.length === 0 ? '样本满足门槛。\n' : `缺口 ${String(gaps.length)} 项，详见 sampling-plan.md\n`),
    );
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`qa-sample 失败：${(error as Error).message}\n`);
  process.exitCode = 1;
});
