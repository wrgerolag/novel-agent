/**
 * QA-02 汇总报告生成器（**不含执行**；执行见 QA-04/05/06）。
 *
 * 输入：`bench/qa/qa02-input.json`（结构化测量结果；见 qa02-input.example.json）
 * 输出：`bench/reports/{date}-qa02.md`（每条含 pass/fail/observe 与理由）
 *
 * 用法：pnpm qa:report [--in=bench/qa/qa02-input.json] [--out=...]
 */
'use strict';

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { renderQa02Report, type Qa02Input } from '../packages/eval/src/qa02';

function arg(key: string, fallback: string): string {
  const hit = process.argv.find((item) => item.startsWith(`--${key}=`));
  return hit === undefined ? fallback : hit.slice(key.length + 3);
}

async function main(): Promise<void> {
  const inputPath = resolve(arg('in', 'bench/qa/qa02-input.json'));
  const outPath = resolve(
    arg('out', `bench/reports/${new Date().toISOString().slice(0, 10)}-qa02.md`),
  );

  let raw: string;
  try {
    raw = await readFile(inputPath, 'utf8');
  } catch {
    console.error(
      `[qa02] 缺少输入文件：${inputPath}\n请复制 bench/qa/qa02-input.example.json 并填入测量结果（执行见 QA-04/05/06）。`,
    );
    process.exitCode = 1;
    return;
  }

  const input = JSON.parse(raw) as Qa02Input;
  if (!Array.isArray(input.items) || input.items.length === 0) {
    console.error('[qa02] items 不能为空');
    process.exitCode = 1;
    return;
  }
  const report = renderQa02Report(input);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, report, 'utf8');
  process.stdout.write(`${report}\n报告已写入 ${outPath}\n`);
}

void main().catch((error: unknown) => {
  console.error(`[qa02] 失败：${(error as Error).message}`);
  process.exitCode = 1;
});
