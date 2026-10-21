/**
 * S1-UI-01 验收：token 与原型 `:root` 逐项比对（≥20 个变量，差异必须为 0）。
 * 运行：`pnpm verify:tokens`
 */
'use strict';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const PROTOTYPE = resolve('docs/原型-小说创作智能体-v0.2.html');
const TOKENS = resolve('packages/ui/src/styles/tokens.css');

function rootBlock(css: string): string {
  const match = /:root\s*\{([\s\S]*?)\}/u.exec(css);
  if (match?.[1] === undefined) throw new Error('找不到 :root 块');
  return match[1];
}

function parseVars(css: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const match of rootBlock(css).matchAll(/--([\w-]+)\s*:\s*([^;]+);?/gu)) {
    const name = match[1];
    const value = match[2];
    if (name !== undefined && value !== undefined) vars.set(name, value.trim());
  }
  return vars;
}

function main(): void {
  const prototype = parseVars(readFileSync(PROTOTYPE, 'utf8'));
  const tokens = parseVars(readFileSync(TOKENS, 'utf8'));
  if (prototype.size < 20) {
    throw new Error(`原型只有 ${String(prototype.size)} 个变量，验收要求 ≥20`);
  }
  const differences: string[] = [];
  for (const [name, value] of prototype) {
    const actual = tokens.get(name);
    if (actual === undefined) differences.push(`缺少 --${name}（原型：${value}）`);
    else if (actual !== value) differences.push(`--${name}：原型「${value}」≠ tokens「${actual}」`);
  }
  console.log(`原型变量：${String(prototype.size)}；tokens 变量：${String(tokens.size)}`);
  if (differences.length > 0) {
    for (const diff of differences) console.error(diff);
    throw new Error(`tokens 与原型差异 ${String(differences.length)} 项`);
  }
  console.log('TOKENS_OK 差异 0');
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
