/**
 * P2-3a：6 条任务提示词入库后，**代码常量与迁移 0070 的播种文本必须逐字一致**。
 *
 * 断言方式与 0059 的 seed-parity 相同：迁移用 dollar-quoting 原样保存文本，
 * 因此对 SQL 文件做字符串包含即可。一旦有人改了常量却没补迁移（或反之），
 * 就会出现「库里有版本时是 A 版指令、库缺失时是 B 版指令」，而且只在换机器时暴露。
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ARCHIVE_SYSTEM_PROMPT } from '../archive/prompts';
import { QUICK_ARCHIVE_SYSTEM_PROMPT } from '../archive/quick';
import { RETRIEVAL_PLAN_SYSTEM_PROMPT } from '../chapter/retrieval-plan';
import { LLM_CHECK_SYSTEM_PROMPT } from '../check/llm-checker';
import { AUDIT_SYSTEM_PROMPT } from '../pipeline/audit';
import { MEMORY_SYSTEM_PROMPT } from '../pipeline/memory';

// 本文件在 packages/ai-engine/src/prompts/ → 往上三级到 packages/
const MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../storage/src/migrations',
);

const cases: readonly { readonly key: string; readonly content: string }[] = [
  { key: 'T.memory_extract', content: MEMORY_SYSTEM_PROMPT },
  { key: 'T.fullbook_audit', content: AUDIT_SYSTEM_PROMPT },
  { key: 'T.archive_extract', content: ARCHIVE_SYSTEM_PROMPT },
  { key: 'T.archive_quick_extract', content: QUICK_ARCHIVE_SYSTEM_PROMPT },
  { key: 'T.retrieval_plan', content: RETRIEVAL_PLAN_SYSTEM_PROMPT },
  { key: 'T.llm_checker', content: LLM_CHECK_SYSTEM_PROMPT },
];

describe('任务提示词播种一致性（0070）', () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, '0070_prompt_task_prompts.sql'), 'utf8');

  it('6 个 key 都出现在迁移里', () => {
    for (const item of cases) expect(sql.includes(`'${item.key}'`), item.key).toBe(true);
  });

  it('每个 key 的正文与代码常量逐字一致', () => {
    for (const item of cases) {
      expect(sql.includes(item.content), `${item.key} 的正文与常量漂移了`).toBe(true);
    }
  });

  it('迁移声明了机器可读的回滚块（ops/db-rollback 依赖它）', () => {
    expect(sql.includes('-- +down')).toBe(true);
    expect(sql.includes('-- -down')).toBe(true);
  });
});
