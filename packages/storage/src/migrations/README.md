# migrations/ — SQL 迁移目录（S1-DATA-01 起）

## 文件与执行序

| 文件 | 内容 | 事务 |
|---|---|---|
| `0000_extensions.sql` | `vector` / `pg_trgm` / `pgcrypto`（架构 §5.4-5：扩展必须最先建） | 是 |
| `0001_schema_v1.sql` | 47 张业务表 + 索引 + 外键 + `schema_meta` 种子（`schema_version=1`、`vector_dim=1024`） | 是 |
| `0002_align_status_enums.sql` | `works.status` / `chapters.status` 的 CHECK 取值对齐 PRD §9.2–9.3（删 `paused`/`revised`/`archived`，补 `review`/`failed`） | 是 |
| `0007_exports_imports.sql` | 导出任务表 `exports` + 导入状态列（接口 #49/#50） | 是 |
| `0008_confirm_layer.sql` | PRD v1.3 确认层：`chapter_versions.state/word_count_unit`、`generations.base_version_id/result_version_id/stale_reason`、`review_snapshots`（禁 UPDATE 触发器）、`recovery_candidates` | 是 |
| `0009_archive_extraction.sql` | S1-AI-04 档案抽取：`archive_extraction_runs`、`archive_extraction_steps`、`entity_proposals` | 是 |
| `0010_schema_v2.sql` | S2-AI-06 流水线：`works.memory_file_json` / `work_settings.pipeline_json` 的 JSON 结构约束 + `chapter_meta.constraint_bundle_hash` 索引；**表数不变**，`schema_version` 升 2 | 是 |
| `0009_archive_extraction.sql` | S1-AI-04：`archive_extraction_runs` / `archive_extraction_steps`（逐章收据）/ `entity_proposals`（待确认→审批入圣经） | 是 |
| `0010_schema_v2.sql` | S2-AI-06：流水线 JSON 结构约束 + 约束包 hash 索引（表数不变，schema_version→2） | 是 |
| `0011_audit_runs.sql` | S2-API-03：`audit_runs`（巡检运行）+ `consistency_issues.audit_run_id` | 是 |
| `0017_outline_chapter_function.sql` | 批次 3.1：`outline_chapters.function`（章功能，开放文本不加 CHECK；表数不变） | 是 |
| `0018_prompt_layers_v2.sql` | 批次 3.2/3.3：`L4.outline` / `L4.continuation` 模板 v2——只新增版本并切指针，旧版保留可回滚（表数不变） | 是 |
| `0019_prompt_suggest_templates.sql` | 批次 5.3：局部建议三模板 `L4.suggest_next_beats / rewrite_dialogue / add_action`（输出 JSON items；表数不变） | 是 |
| `0020_exports_print_format.sql` | 批次 7.1：`exports.format` 放宽到 `txt/docx/epub/print`（A4 打印稿；只改 CHECK，表数不变） | 是 |
| `0021_refs_participate.sql` | 参考书多本融合：`refs.participate`（本书是否参与档案抽取与生成期召回），让 PRD FR-05 的「参考书数量」成为真约束；默认 true，存量行为不变（表数不变） | 是 |
| `0022_archives_per_ref.sql` | 参考书多本融合：`archives.ref_id` 归属 + 唯一键改 `(work_id, COALESCE(ref_id,零值), version)`，档案按书分档、版本号按本独立计数；存量 NULL 行（合并档案/自有稿件）与旧约束等价（表数不变） | 是 |
| `0023_embedding_halfvec_2560.sql` | 嵌入升级：`chunk_vec.embedding` `vector(1024)`→`halfvec(2560)`（pgvector 索引上限 vector 2000 / halfvec 4000，2560 维只能 halfvec），`dim` 约束/DEFAULT、HNSW `halfvec_cosine_ops`（ef_construction 64→128）、`schema_meta.vector_dim` 四处同步；有存量向量时主动 RAISE（表数不变） | 是 |
| `0024_shared_refs.sql` | 参考书共享素材池：`refs` 去 `work_id`（书是库级资产，`file_hash` 全库唯一）、新增 `work_refs(work_id, ref_id, participate)` 承载「哪个作品挂了哪本书」、`ref_chunks` 去冗余 `work_id`、`chunk_vec.work_id` 允许 NULL；存量数据回填关联表（**表数 +1 = 57**） | 是 |
| `0025_ref_chapter_roles.sql` | 参考书章节角色：`ref_chapters.role`（`content`/`notice`/`front_matter` + CHECK）。`notice`=上架感言/请假/求票，`front_matter`=番茄等导出的「书籍信息+简介」；召回只取 `content`（**表数不变**，存量书需重解析才有标记） | 是 |
| `0026_model_kind_rerank.sql` | 模型配置 `kind` 增加 `rerank`（重排器不是任务类型，不进 `model_task_routes`；走独立的 `/rerank` 端点，本地服务可无 Key）。**表数不变** | 是 |
| `0027_entity_proposals_per_ref.sql` | 实体提案按书区分：`entity_proposals.ref_id`（自有稿件 NULL，`ON DELETE CASCADE`）+ 唯一键 `(work_id, ref_id, kind, name) NULLS NOT DISTINCT`（**表数不变**） | 是 |
| `0028_extraction_run_source.sql` | 抽取运行来源：`archive_extraction_runs.source`（reference/own）。书删除后收据 `ref_id` 会变 NULL，不能再用它判断来源（**表数不变**） | 是 |
| `0029_usage_role_embedding.sql` | 嵌入计费：`usage_ledger.role` 增加 `embedding`（token 可观测，价目表暂无 embedding 价目 → cost=0；**表数不变**） | 是 |
| `0032_outline_candidate_batches.sql` | 大纲候选批次：`outline_candidate_batches`（一批 N 份候选；采用后才进入 `outlines` 版本链，**表数 +1 = 58**） | 是 |
| `0033_outline_candidate_prompt.sql` | 大纲候选模板 `L4.outline_candidates` v1（只新增版本并切指针；**表数不变**） | 是 |
| `0034_outline_candidate_refine.sql` | 大纲修订：`outline_candidate_batches.kind`（generate/refine；0036 再扩 expand）与 `base_outline_id`（修订基线；**表数不变**，58） | 是 |
| `0035_outline_refine_prompt.sql` | 大纲修订模板 `L4.outline_refine` v1（只新增版本并切指针；**表数不变**） | 是 |
| `0036_outline_candidate_expand.sql` | 大纲展开：`kind` 增加 `expand`（L0→L1 / L1→L2；基线与来源同为已确认大纲；**表数不变**，58） | 是 |
| `0037_outline_expand_prompt.sql` | 大纲展开模板 `L4.outline_expand` v1（只新增版本并切指针；**表数不变**） | 是 |

- 由 `src/migrator.ts` 按文件名排序逐条执行，每条一个事务（PG 的 DDL 可回滚），并把
  `id / checksum / app_version / duration_ms` 写入 `schema_migrations` 账本。
- 表数口径：**58 = 57 张业务表 + `schema_migrations`**（v1 基线 47 + `exports` + `review_snapshots` + `recovery_candidates` + 0009 三张 + 0011 一张 + 0016 `style_findings` + 0024 `work_refs` + 0032 `outline_candidate_batches`）。`schema_migrations` 由迁移器建，
  不写进迁移文件——账本只有一处定义，避免与迁移文件里的 DDL 漂移。
- 断言表数时排除工具表：`WHERE table_schema = current_schema() AND table_name NOT IN ('__drizzle_migrations')`。

## 三条硬口径

1. **checksum 篡改 = 拒绝启动**（§5.4-1）：已应用迁移文件被改动时 `runMigrations` 抛
   `MigrationChecksumError`，服务按 EX-14 拒绝启动。
2. **升级前备份不可跳过**（§5.4-2）：库内已有业务表且本次有待执行迁移时，必须先
   `pg_dump -Fc` 到 `data/backups/`（`beforeUpgrade` 钩子；`ops/db-migrate` 与启动序都注入）。
   空库首建不产生备份。
3. **降级安装 = 拒绝启动**（§5.4-1）：`schema_meta.schema_version` 高于代码的
   `SCHEMA_VERSION` 时抛 `SchemaVersionError`。

## 新增迁移的写法

```sql
-- 0002_xxx.sql
-- down: 说明如何回退（即使不自动执行，§5.4-3⑤）
ALTER TABLE ... ;
```

- 大表索引（`events` / `chunk_vec`）需要 `CONCURRENTLY` 时：**单独一条迁移**，且文件头写
  `-- migrate:no-transaction`（`CONCURRENTLY` 不能在事务里；迁移器识别该标记后不包 BEGIN）。
- 加列带 `NOT NULL DEFAULT`（PG 11+ 是元数据操作，不重写表）；删列直接 `DROP COLUMN`。

## 两条已定稿口径（架构 §5.4-0 / §5.4-3，不再作为「待裁决差异」）

1. **手写 SQL 是唯一执行事实源，不引入 drizzle-kit**：drizzle-kit 需要一份 48 张表的 TS schema
   作为生成源，会与 SQL 迁移「双写」；而 HNSW 参数、`gin_trgm_ops`、带 `kind='chapter'` 谓词的
   partial unique 这些只能在 SQL 里精确表达。自有 `migrator` 已覆盖 §5.4 的全部硬要求
   （逐条事务、checksum 账本、篡改/降级拒启动、升级前备份、`no-transaction` 逃生口）。
   **若 S2 需要类型推导**：只允许 introspect 反向生成 `src/schema/*.ts`，**禁止**用 TS 反向生成 SQL；
   生成物与迁移文件不一致视为 CI 失败。
2. **迁移粒度 = 一条文件一件事**：`schema_migrations` 行数 = 迁移文件数（当前 2 条，随迁移增长），
   不是恒等于 1。粒度越细，失败回滚边界越小、账本定位越快、checksum 变更范围越小。
