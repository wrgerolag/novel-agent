/**
 * QA-04 盲评抽样准备（**不含评审**）。
 *
 * 输入：`bench/qa/raw/ai/*.txt` 与 `bench/qa/raw/human/*.txt`（各 ≥50 段，2000–3000 字）
 * 输出：`bench/qa/qa04-segments/S001.txt…`、`qa04-blind-review.csv`、`qa04-answer-key.json`、`qa04-retest.csv`
 *
 * 用法：pnpm qa:prepare-04 [--ai=dir] [--human=dir] [--out=dir] [--seed=20261022] [--force]
 * 安全：默认拒绝覆盖已有工作表，避免冲掉已完成的判读。
 */
'use strict';

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { DEFAULT_SEED_QA04, prepareQa04, type RawSegment } from '../packages/eval/src/qa04-prepare';

function arg(key: string, fallback: string): string {
  const hit = process.argv.find((item) => item.startsWith(`--${key}=`));
  return hit === undefined ? fallback : hit.slice(key.length + 3);
}

function flag(key: string): boolean {
  return process.argv.includes(`--${key}`);
}

async function readSegments(dir: string, source: 'ai' | 'human'): Promise<RawSegment[]> {
  if (!existsSync(dir)) {
    throw new Error(`目录不存在：${dir}\n请先放入 ${source === 'ai' ? 'AI 生成' : '本人历史作品'} 的 .txt 段落。`);
  }
  const entries = (await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.txt'))
    .map((entry) => entry.name)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const segments: RawSegment[] = [];
  for (const name of entries) {
    segments.push({ source, name, text: await readFile(join(dir, name), 'utf8') });
  }
  return segments;
}

async function main(): Promise<void> {
  const aiDir = resolve(arg('ai', 'bench/qa/raw/ai'));
  const humanDir = resolve(arg('human', 'bench/qa/raw/human'));
  const outDir = resolve(arg('out', 'bench/qa'));
  const seed = Number(arg('seed', String(DEFAULT_SEED_QA04)));
  const force = flag('force');

  const outputs = ['qa04-blind-review.csv', 'qa04-answer-key.json', 'qa04-retest.csv'] as const;
  const segmentsDir = join(outDir, 'qa04-segments');
  if (!force) {
    const existing = outputs.filter((name) => existsSync(join(outDir, name)));
    if (existing.length > 0) {
      throw new Error(
        `已存在工作表（${existing.join('、')}），为避免覆盖判读结果已停止。确需重建请加 --force，并先备份已填内容。`,
      );
    }
    if (existsSync(segmentsDir)) {
      throw new Error(`片段目录已存在：${segmentsDir}\n如需重建请加 --force（旧片段会被覆盖）。`);
    }
  }

  const inputs = [...(await readSegments(aiDir, 'ai')), ...(await readSegments(humanDir, 'human'))];
  const prepared = prepareQa04(inputs, { seed });

  await mkdir(segmentsDir, { recursive: true });
  for (const segment of prepared.segments) {
    await writeFile(join(segmentsDir, `${segment.id}.txt`), `${segment.text}\n`, 'utf8');
  }
  await writeFile(join(outDir, 'qa04-blind-review.csv'), prepared.worksheetCsv, 'utf8');
  await writeFile(join(outDir, 'qa04-answer-key.json'), prepared.answerKeyJson, 'utf8');
  await writeFile(join(outDir, 'qa04-retest.csv'), prepared.retestCsv, 'utf8');

  const ai = prepared.segments.filter((segment) => segment.source === 'ai').length;
  const human = prepared.segments.length - ai;
  process.stdout.write(
    [
      `[qa04] 已生成 ${String(prepared.segments.length)} 段（AI ${String(ai)} / 本人 ${String(human)}），seed=${String(seed)}`,
      `[qa04] 片段：${segmentsDir}`,
      `[qa04] 工作表：${join(outDir, 'qa04-blind-review.csv')}`,
      `[qa04] 复判表：${join(outDir, 'qa04-retest.csv')}（间隔 ≥14 天后只填 round2）`,
      `[qa04] 答案键：${join(outDir, 'qa04-answer-key.json')}（评审完成前不要打开）`,
      ...prepared.warnings.map((warning) => `[警告] ${warning}`),
      '',
    ].join('\n'),
  );
}

void main().catch((error: unknown) => {
  console.error(`[qa04] 失败：${(error as Error).message}`);
  process.exitCode = 1;
});
