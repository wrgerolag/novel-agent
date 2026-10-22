/**
 * QA-02 结果收集器（**只汇总，不执行评审**）。
 *
 * 读取 `bench/qa/` 下的 QA-04/05/06 工作表，生成 `bench/qa/qa02-input.json`；
 * 缺失/空表 → 对应指标 value=null，最终报告只会写 observe。
 *
 * 用法：pnpm qa:collect [--dir=bench/qa] [--out=bench/qa/qa02-input.json] [--strict]
 * `--strict`：任一指标未填（value=null）则退出码 1，用于最终报告前检查。
 */
'use strict';

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { judgeMetric } from '../packages/eval/src/qa02';
import { collectQa02Input, parseCsvRows, type Qa02Sources } from '../packages/eval/src/qa02-collect';

function arg(key: string, fallback: string): string {
  const hit = process.argv.find((item) => item.startsWith(`--${key}=`));
  return hit === undefined ? fallback : hit.slice(key.length + 3);
}

function flag(key: string): boolean {
  return process.argv.includes(`--${key}`);
}

interface InputFile {
  readonly key: keyof Qa02Sources;
  readonly name: string;
  readonly purpose: string;
}

const FILES: readonly InputFile[] = [
  { key: 'blindReviewCsv', name: 'qa04-blind-review.csv', purpose: 'QA-04 盲评' },
  { key: 'answerKeyJson', name: 'qa04-answer-key.json', purpose: 'QA-04 答案键' },
  { key: 'retestCsv', name: 'qa04-retest.csv', purpose: 'QA-04 复判 κ' },
  { key: 'consistencyCsv', name: 'qa05-consistency.csv', purpose: 'QA-05 一致性密度/斜率' },
  { key: 'calibrationCsv', name: 'qa05-calibration.csv', purpose: 'QA-05 校验器校准' },
  { key: 'charactersCsv', name: 'qa06-characters.csv', purpose: 'QA-06 人物档案' },
  { key: 'relationsCsv', name: 'qa06-relations.csv', purpose: 'QA-06 关系抽取' },
  { key: 'outlineCsv', name: 'qa06-outline.csv', purpose: 'QA-06 大纲可用率' },
  { key: 'engineeringJson', name: 'qa02-engineering.json', purpose: '工程型数据' },
];

function isEmptyInput(name: string, text: string): boolean {
  if (name.endsWith('.json')) {
    try {
      const raw = JSON.parse(text) as unknown;
      const items = Array.isArray(raw) ? raw : (raw as { items?: unknown } | null)?.items;
      if (Array.isArray(items)) return items.length === 0;
      const segments = (raw as { segments?: unknown } | null)?.segments;
      return Array.isArray(segments) && segments.length === 0;
    } catch {
      return false;
    }
  }
  return parseCsvRows(text).length <= 1;
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function main(): Promise<void> {
  const dir = resolve(arg('dir', 'bench/qa'));
  const outPath = resolve(arg('out', join(dir, 'qa02-input.json')));
  const strict = flag('strict');

  const sources: Record<string, string | null> = {};
  const status: string[] = [];
  for (const file of FILES) {
    const path = join(dir, file.name);
    const text = await readOptional(path);
    if (text === null) {
      sources[file.key] = null;
      status.push(`[缺] ${file.name} → ${file.purpose} 只能 observe`);
      continue;
    }
    const info = await stat(path);
    const filled = text.trim() !== '' && !isEmptyInput(file.name, text);
    sources[file.key] = text.trim() === '' ? null : text;
    status.push(
      filled
        ? `[有] ${file.name}（${String(info.size)} 字节）→ ${file.purpose}`
        : `[空] ${file.name} → ${file.purpose} 只能 observe`,
    );
  }

  const input = collectQa02Input(sources as Qa02Sources);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(input, null, 2)}\n`, 'utf8');

  const judged = input.items.map((item) => judgeMetric(item));
  const counts = {
    pass: judged.filter((item) => item.conclusion === 'pass').length,
    fail: judged.filter((item) => item.conclusion === 'fail').length,
    observe: judged.filter((item) => item.conclusion === 'observe').length,
  };
  const unfilled = input.items.filter((item) => item.value === null).map((item) => item.id);

  process.stdout.write(
    [
      ...status,
      '',
      `[qa02] 指标 ${String(input.items.length)} 条 → pass ${String(counts.pass)} / fail ${String(counts.fail)} / observe ${String(counts.observe)}`,
      `[qa02] 输入已写入 ${outPath}`,
      ...(unfilled.length === 0
        ? []
        : [`[qa02] 未填写（报告只会写 observe）：${unfilled.join('、')}`]),
      '[qa02] 下一步：pnpm qa:report',
      '',
    ].join('\n'),
  );

  if (strict && unfilled.length > 0) {
    console.error(`[qa02] --strict：仍有 ${String(unfilled.length)} 条指标未填写，拒绝出最终结论。`);
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error(`[qa02] 失败：${(error as Error).message}`);
  process.exitCode = 1;
});
