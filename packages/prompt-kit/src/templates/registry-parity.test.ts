/**
 * P0-1 注册表一致性：注册表 ↔ SQL 播种 ↔ 变量契约 ↔ 硬编码提示词登记。
 *
 * 不需要真库：迁移 SQL 里的 key 字面量就是 DB 播种的静态代表；
 * 运行中的 active key 集合另由 `ops/verify-prompt-registry.ts` 连库核对。
 */
'use strict';

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  TEMPLATE_REGISTRY,
  codeTemplateKeys,
  dbTemplateKeys,
  registryOf,
  renderSeedSql,
} from './registry';
import { variableContractOf } from './variable-contracts';
import { L1_SYSTEM_TEMPLATE } from './l1-l5';

const MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../storage/src/migrations',
);

function seededKeys(): string[] {
  const found = new Set<string>();
  for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql'))) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    // 同时认七层 key（L1.system…）与任务提示词 key（T.memory_extract…）
    const pattern = /'((?:L[1-7]|T)\.[a-z_]+)'/g;
    let match: RegExpExecArray | null = pattern.exec(sql);
    while (match !== null) {
      found.add(match[1] ?? '');
      match = pattern.exec(sql);
    }
  }
  return [...found].sort();
}

describe('模板注册表', () => {
  it('key 唯一，27 条全部在库（P2-3a 起无硬编码残留）', () => {
    const keys = TEMPLATE_REGISTRY.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(TEMPLATE_REGISTRY).toHaveLength(27);
    expect(dbTemplateKeys()).toHaveLength(27);
    expect(codeTemplateKeys()).toHaveLength(0);
  });

  it('注册表 DB key 集合 = 迁移 SQL 播种的 key 集合', () => {
    expect(dbTemplateKeys()).toEqual(seededKeys());
  });

  it('每条注册表条目都能派生变量契约，且必需变量都在允许集合内', () => {
    for (const entry of TEMPLATE_REGISTRY.filter((item) => item.source === 'db')) {
      const contract = variableContractOf(entry.key);
      expect(contract, entry.key).not.toBeNull();
      for (const required of contract?.requiredVars ?? []) {
        expect(contract?.allowedVars, entry.key).toContain(required);
      }
    }
  });

  it('6 条任务提示词入库后仍登记回落位置与输出契约', () => {
    const taskKeys = ['T.memory_extract', 'T.fullbook_audit', 'T.archive_extract', 'T.archive_quick_extract', 'T.retrieval_plan', 'T.llm_checker'];
    for (const key of taskKeys) {
      const entry = TEMPLATE_REGISTRY.find((item) => item.key === key);
      expect(entry, key).toBeDefined();
      expect(entry?.source, key).toBe('db');
      // 库缺失时回落到这个常量，路径必须真实存在（grep 得到的断言）
      expect(entry?.codeLocation, key).toMatch(/^packages\/ai-engine\/src\//u);
      expect(entry?.outputSchema, key).toBeTruthy();
      expect(entry?.dataVars, key).toEqual([]);
    }
  });

  it('数据变量被标为 trust:data，供 P1-4 移到 user 段', () => {
    const fusion = registryOf('L4.fusion_plan');
    expect(fusion?.dataVars).toEqual(
      expect.arrayContaining(['referenceDigest', 'referenceExcerpts', 'userBrief', 'referenceCatalog']),
    );
    const refine = registryOf('L4.outline_refine');
    expect(refine?.dataVars).toEqual(expect.arrayContaining(['currentOutline', 'parentOutline', 'feedback']));
  });

  it('renderSeedSql 只对已登记 key 生成语句，且带 layer 与幂等冲突处理', () => {
    expect(renderSeedSql('L4.not_exist')).toBeNull();
    const sql = renderSeedSql('L4.chapter_draft');
    expect(sql).toContain("'L4'");
    expect(sql).toContain("'L4.chapter_draft'");
    expect(sql).toContain('ON CONFLICT DO NOTHING');
  });

  it('P0-2：0068 的 L1 v2 与内置常量逐字一致，且不切 current_version_id（灰度止损）', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '0068_prompt_l1_v2.sql'), 'utf8');
    expect(sql.includes(L1_SYSTEM_TEMPLATE)).toBe(true);
    expect(L1_SYSTEM_TEMPLATE).toContain('{{genre}}');
    expect(L1_SYSTEM_TEMPLATE).toContain('{{pov}}');
    // 迁移里不能出现把新版本设为当前的赋值（down 注释里的 UPDATE 不算）。
    expect(sql).not.toContain('current_version_id = ver_id');
    expect(sql).toContain('这里没有 UPDATE prompt_templates.current_version_id');
  });
});
