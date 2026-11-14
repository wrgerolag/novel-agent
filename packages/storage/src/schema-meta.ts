/**
 * schema 规模的**单一常量**（审查 S-10）。
 *
 * 历史问题：表数口径分散在三处且互相不一致——`ops/verify-schema.ts` 的常量写 65、
 * 同文件提示文案写「62 业务表」、`migrations/README.md` 的累进说明停在 60。三处都被
 * 不同的人当真，加一张表必然漏改一处。现在只有这里写数字，其余位置引用常量。
 *
 * 维护规则：
 * 1. 新增**表**：改 `EXPECTED_BUSINESS_TABLE_COUNT` 一处；
 * 2. 只加列：表数不变，不需要改这里（但迁移文件仍然一文件一事项）；
 * 3. 真正的「文件里写了什么」由 `ops/schema-drift.ts` 与迁移 SQL 交叉核对，
 *    因此本常量写错会被漂移检查抓住，而不是悄悄放过。
 */
'use strict';

/** 迁移账本表（由 migrator 建，不在迁移 SQL 里）。 */
export const LEDGER_TABLE = 'schema_migrations';

/**
 * 业务表数量（迁移 SQL 里 `CREATE TABLE` 的去重表名数）。
 *
 * 累进：
 * - 0001 骨架 48；0016 起逐版增量；
 * - 0024 `work_refs`；0032 `outline_candidate_batches`；0048 `fusion_plans`；
 * - 0052 `ref_profiles`；0053 `research_batches`/`research_items`/`research_providers`；
 * - 0054 `research_verifications`/`verification_items`；
 * - 0062 `qa_ratings`（盲评，S-04）；
 * - 0065 `style_personal_lexicon`（个人词表回炼，D3）。
 */
export const EXPECTED_BUSINESS_TABLE_COUNT = 66;

/** 库内总表数（业务表 + 账本）。 */
export const EXPECTED_TABLE_COUNT = EXPECTED_BUSINESS_TABLE_COUNT + 1;

/** 供 UI/文档展示的口径说明（禁止再手写「62 业务表」这类文案）。 */
export const TABLE_COUNT_NOTE = `${String(EXPECTED_BUSINESS_TABLE_COUNT)} 业务表 + ${LEDGER_TABLE} 账本 = ${String(EXPECTED_TABLE_COUNT)}`;
