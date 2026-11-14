/**
 * 模板播种与内置常量的一致性（对齐 `outline-migration-parity.test.ts` 的同类断言）。
 *
 * 为什么需要：`0059` 把修订/拍点两条提示词播种进模板库，而运行时兜底用的是
 * `L4_STYLE_REVISION_TEMPLATE` / `L4_CHAPTER_BEAT_TEMPLATE`。两处一旦漂移，就会出现
 * 「模板库有版本时是 A 版指令、库缺失时是 B 版指令」，而差异只有在作者换机器时才暴露。
 *
 * 断言方式：迁移 SQL 用 dollar-quoting 原样保存文本，因此直接做字符串包含即可。
 */
'use strict';

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { L4_CHAPTER_BEAT_TEMPLATE, L4_STYLE_REVISION_TEMPLATE } from './l1-l5';

const MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../storage/src/migrations',
);

describe('模板播种一致性', () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, '0059_prompt_style_revision.sql'), 'utf8');

  it('L4.style_revision 与内置常量逐字一致', () => {
    expect(sql.includes(L4_STYLE_REVISION_TEMPLATE)).toBe(true);
  });

  it('L4.chapter_beat 与内置常量逐字一致', () => {
    expect(sql.includes(L4_CHAPTER_BEAT_TEMPLATE)).toBe(true);
  });
});
