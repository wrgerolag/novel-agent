/**
 * 覆盖率门禁（S1-QA-02）。
 *
 * 背景：Windows + v8 provider 会把同一个文件报成 `D:/...` 与 `d:/...` 两份
 * （未加载副本 0%，已加载副本有数据），直接把 json-summary 相加会把分母翻倍、
 * 覆盖率腰斩。本脚本按**路径小写合并**（取行数较大的那份），再按包计算，
 * 并对 core-domain / ai-engine / prompt-kit 三包各 ≥70% 做硬校验。
 *
 * 用法：pnpm test:coverage（先跑 vitest 产出 coverage/coverage-summary.json）
 */
'use strict';

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface Entry {
  readonly total: number;
  readonly covered: number;
}

interface SummaryEntry {
  readonly lines: { readonly total: number; readonly covered: number; readonly pct: number };
}

const PACKAGES = ['core-domain', 'ai-engine', 'prompt-kit'] as const;
const THRESHOLD = 70;

function gitSha(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function pct(entry: Entry): number {
  return entry.total === 0 ? 100 : Math.round((entry.covered / entry.total) * 10000) / 100;
}

const raw = JSON.parse(
  readFileSync(join(process.cwd(), 'coverage', 'coverage-summary.json'), 'utf8'),
) as Record<string, SummaryEntry>;

// 路径小写合并：同一文件只保留行数较大的那份（另一份是 0% 的重复副本）
const merged = new Map<string, Entry>();
for (const [path, value] of Object.entries(raw)) {
  if (path === 'total') continue;
  const key = path.replace(/\\/gu, '/').toLowerCase();
  const candidate = { total: value.lines.total, covered: value.lines.covered };
  const prior = merged.get(key);
  if (prior === undefined || candidate.total > prior.total) merged.set(key, candidate);
}

const rows = PACKAGES.map((pkg) => {
  const entries = [...merged.entries()].filter(([path]) => path.includes(`/packages/${pkg}/`));
  const total = entries.reduce((sum, [, entry]) => sum + entry.total, 0);
  const covered = entries.reduce((sum, [, entry]) => sum + entry.covered, 0);
  return { pkg, files: entries.length, total, covered, pct: pct({ total, covered }) };
});
const overall = {
  pkg: '合计',
  files: merged.size,
  total: rows.reduce((sum, row) => sum + row.total, 0),
  covered: rows.reduce((sum, row) => sum + row.covered, 0),
};
const overallPct = pct(overall);

const lines = [
  '| 包 | 文件数 | 行数 | 已覆盖 | 行覆盖率 | 门槛 | 结论 |',
  '|---|---|---|---|---|---|---|',
  ...rows.map(
    (row) =>
      `| ${row.pkg} | ${String(row.files)} | ${String(row.total)} | ${String(row.covered)} | ${row.pct.toFixed(2)}% | ≥${String(THRESHOLD)}% | ${row.pct >= THRESHOLD ? 'PASS' : 'FAIL'} |`,
  ),
  `| ${overall.pkg} | ${String(overall.files)} | ${String(overall.total)} | ${String(overall.covered)} | ${overallPct.toFixed(2)}% | ≥${String(THRESHOLD)}% | ${overallPct >= THRESHOLD ? 'PASS' : 'FAIL'} |`,
];

process.stdout.write(`\n覆盖率门禁（S1-QA-02，路径大小写已合并）\n\n${lines.join('\n')}\n\n`);

const failed = rows.filter((row) => row.pct < THRESHOLD);
if (failed.length > 0) {
  process.stderr.write(`覆盖率未达标：${failed.map((row) => `${row.pkg} ${row.pct.toFixed(2)}%`).join('，')}\n`);
  process.exitCode = 1;
} else {
  const report = [
    `# 覆盖率报告（S1-QA-02）`,
    '',
    `- 时间：${new Date().toISOString()}`,
    `- 提交：${gitSha()}`,
    `- 口径：core-domain / ai-engine / prompt-kit 的 \`src/**\`，排除 \`*.test.ts\`；只跑单测（不含 integration）`,
    `- 门槛：每包行覆盖率 ≥${String(THRESHOLD)}%`,
    '',
    ...lines,
    '',
  ].join('\n');
  writeFileSync(join(process.cwd(), 'coverage', 'summary.md'), report, 'utf8');
  process.stdout.write(`报告已写入 coverage/summary.md\n`);
}
