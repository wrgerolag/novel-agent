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
| `0038_batch_task_link.sql` | 大纲候选批次挂任务：`outline_candidate_batches.task_id`（刷新/切页后认回正在跑的那一批；**表数不变**，58） | 是 |
| `0039_outline_chinese_and_4000.sql` | 四个大纲模板（`L4.outline` / `_candidates` / `_refine` / `_expand`）补两条硬口径：全部字段一律简体中文（本项目只做中文写作，此前模板没有任何语言要求，实测出过整份英文大纲）、单章目标字数统一 4000（此前只写「目标字数（整数）」，实测模型给过 250；只新增版本并切指针；**表数不变**） | 是 |
| `0040_prompt_de_cliche.sql` | 去套路化：`L4.outline` 等四个大纲模板放宽章末钩口径（未解疑问、新变化、决定或情绪余韵均可）、`function` 去五档节拍器、细化不堆反转、展开场景差异化；`L2.style` 去统一短句；`L4.continuation` 补因果与势头；`L4.suggest_next_beats` 补因果差异；`L4.suggest_add_action` 去部位限定（只新增版本并切指针；**表数不变**） | 是 |
| `0041_outline_l0_field_shape.sql` | L0 十字段形状收敛：`mainCharacters` 固定 `{"name","role","description"}` 数组、`lengthTarget` 写全书总字数（只新增版本并切指针；**表数不变**） | 是 |
| `0042_outline_l0_json_skeleton.sql` | L0 输出 JSON 骨架兜底，防漏 `pacing` / `lengthTarget` 等字段（只新增版本并切指针；**表数不变**） | 是 |
| `0043_prompt_rhythm.sql` | L2 文风层补「句长节奏」正向锚：动作密集处可短、铺陈处要有长句、长短交替；修正 0040 只删「短句为主」却未给正向落点导致的通篇短句（只新增版本并切指针，`IS DISTINCT FROM` 守卫；**表数不变**） | 是 |

| `0044_work_sequel.sql` | 续写：`works.origin_kind`（`new`/`sequel`）+ `works.sequel_source_json`（源书/导入、落地章数、末章号）。续写是**作品级**事实：章号偏移、三本账、界面入口都要读它，逐章 `origin='import'` 推不出"这本作品是续写来的"（**表数不变**，58） | 是 |
| `0045_foreshadow_sequel_draft.sql` | 线索草稿：`bible_foreshadows.origin`（`manual`/`sequel`）+ `confirmed`。此前该表**全仓无任何 INSERT**，只有人工入口——续写的"哪些坑没填"没有生产者。存量行默认 `manual`/已确认，不把用户已有的线索打成待确认（**表数不变**，58） | 是 |
| `0046_work_sequel_progress.sql` | 续写分析进度：`works.sequel_analyzed_chapter_no` 游标 + `works.sequel_recap_json` 账本快照。一本 200 章的书一次跑不完（本机实测逐章动作都是十几秒级），没有游标续跑就是重新烧一遍钱（**表数不变**，58） | 是 |
| `0047_prompt_sequel_fusion.sql` | 播种四条 L4 任务模板：`L4.sequel_summary` / `L4.sequel_threads` / `L4.sequel_recap` / `L4.fusion_plan`。正文由脚本从 prompt-kit 常量生成，与内置常量**逐字一致**（只新增版本并切指针；**表数不变**，58） | 是 |
| `0048_fusion_plans.sql` | 仿写：`fusion_plans`（三取向方案一批 + `adopted`/`expired` + `task_id`）。方案是作品级持久决策，采用后仍要被每章生成反复读，故不与 `outline_candidate_batches` 混表（**表数 +1 = 59**） | 是 |
| `0049_work_fusion_plan.sql` | `work_settings.fusion_plan_id`：正文生成期读方案的入口与 `imitation_strength` 同一行，不在每次生成时反查方案历史（**表数不变**，59） | 是 |
| `0050_work_stats_live.sql` | 删 `works.word_count_cached` / `works.chapter_count_cached`：全仓只有 SELECT 与造数据脚本的一次性回填，**没有任何常规写入方**，而作品库的总字数/每本「N 字 M 章」/完成度百分比都在读它（本机实测一部 30 章 95459 字的书显示 0 字 0 章）。字数与章数改由存储层 `LEFT JOIN LATERAL` 现算 chapters（**表数不变**，59） | 是 |
| `0051_stale_reason_codes.sql` | 「失效原因」从自由中文串改成码值字典：`chapters.stale_reason` 只允许 `chapter_rollback / task_rollback / outline_changed / setting_changed`（历史中文串先规范化），`outlines.invalidated_reason` 只允许 `parent_outline_changed`，`entity_proposals.status` 加 `expired`（重新抽取时作废上一轮未裁决提案）。界面文案单点在 `ui/lib/stale-reason.ts`（**表数不变**，59） | 是 |
| `0052_ref_profiles.sql` | 参考书书籍画像：`ref_profiles`（每本书一条画像向量：书名+均匀抽样章节标题+5 段正文节选的嵌入，`halfvec(2560)`，`model_id` 隔离旧模型画像、`source_hash` 指纹跳过未变书）。新建向导推荐层的离线底座——分块全局聚合冷查询约 1.1s 且随书量线性变慢，书级画像精确扫描实测 1.5ms。第一版不建 HNSW（书量破 5000 再补）。新书解析自动建画像，存量书 `pnpm ops:ref-profiles` 补齐（**表数 +1 = 60**） | 是 |
| `0054_research_verify.sql` | 大纲核实模式（FR-24.1 二期）：`research_verifications`（断言抽取+核实发现+逐条 apply/ignore/waive）/ `verification_items`（取证来源）。不自动改纲，裁决纯标记（**表数 +2 = 65**） |
| `0053_research.sql` | 大纲查资料（FR-24 / ADR-25）：`research_batches`（一批查询+简报+采纳态）/ `research_items`（逐条来源，`kept` 裁决，批内 `idx` 唯一供 fact 引用）/ `research_providers`（KeyVault 加密 Key）三表 + `work_settings.research_enabled`（默认 false）+ `usage_ledger.role` 增 `research`。只取搜索摘要不抓页、结果不进参考书池；与 `outline_candidate_batches` 拆表同理（作品级持久简报 vs 待决策草稿）（**表数 +3 = 63**） | 是 |

- 由 `src/migrator.ts` 按文件名排序逐条执行，每条一个事务（PG 的 DDL 可回滚），并把
  `id / checksum / app_version / duration_ms` 写入 `schema_migrations` 账本。
- 表数口径：**65 = 64 张业务表 + `schema_migrations`**（v1 基线 47 + `exports` + `review_snapshots` + `recovery_candidates` + 0009 三张 + 0011 一张 + 0016 `style_findings` + 0024 `work_refs` + 0032 `outline_candidate_batches` + 0048 `fusion_plans` + 0052 `ref_profiles` + 0053 `research_batches`/`research_items`/`research_providers` + 0054 `research_verifications`/`verification_items`）。`schema_migrations` 由迁移器建，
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

| `0055_l5_tiered_list.sql` | L5 分级词表 + 正向配额（strong 全量播种；运行时主链路仍按强度动态渲染，表数不变） | 是 |
| `0056_l2_uniformity.sql` | L2 节奏多样性回落（模板版本指针，表数不变） | 是 |
| `0057_work_style_preset.sql` | `work_settings.style_preset`（流派预设卡；id 集合由 prompt-kit 定义，表数不变） | 是 |
| `0058_bible_character_voice.sql` | `bible_characters.voice_json`（D4 角色声音指纹；结构由 TS 校验，表数不变） | 是 |
| `0059_prompt_style_revision.sql` | 播种 `L4.style_revision` / `L4.chapter_beat`（D9/C1；与 prompt-kit 常量逐字一致，parity 测试守，表数不变） | 是 |
| `0060_work_style_baseline.sql` | `work_settings.style_baseline`（D2 作品自身分位；派生缓存，可重建，表数不变） | 是 |
| `0061_task_runner_lease.sql` | `tasks.runner_id/lease_until/requeue_count` + queued 领取索引（S-01；表数不变） | 是 |
| `0062_qa_ratings.sql` | `qa_ratings`（S-04 盲评采集，**表数 +1**） | 是 |
| `0063_work_experiments.sql` | `work_settings.experiments`（S-12 实验开关白名单，表数不变） | 是 |
| `0064_generation_stage_timings.sql` | `generations.stage_timings_json`（S-13 阶段耗时归因，表数不变） | 是 |
| `0065_style_personal_lexicon.sql` | `style_personal_lexicon`（D3 个人词表回炼：候选/确认/豁免，**表数 +1**） | 是 |
| `0066_work_beat_mode.sql` | `work_settings.beat_mode`（C1 两段式生成档位 direct/refined，表数不变） | 是 |
| `0067_archive_steps_provenance.sql` | `archive_extraction_steps.content_hash/version_id`（C6 增量抽取判重，表数不变） | 是 |
| `0068_prompt_l1_v2.sql` | P0-2：`L1.system` 增 v2（内置 5 条硬规则，含 `{{genre}}/{{pov}}`）；**只插版本不切 current**，按作品灰度用 `ops/prompt-l1-rollout.ts`，表数不变 | 是 |
| `0069_prompt_l2_v2.sql` | P1-1：`L2.style` 增 v2（口径按行拆开，供风格卡只摘被接管的项）；同样只插版本不切 current，表数不变 | 是 |
| `0070_prompt_task_prompts.sql` | P2-3a：6 条任务提示词（`T.memory_extract` / `T.fullbook_audit` / `T.archive_extract` / `T.archive_quick_extract` / `T.retrieval_plan` / `T.llm_checker`）入库，内容与代码常量逐字一致；带 `-- +down` 可回滚块；表数不变 | 是 |

> **表数与迁移条数只有一处真数字**：`packages/storage/src/schema-meta.ts` 的
> `EXPECTED_BUSINESS_TABLE_COUNT` / `EXPECTED_TABLE_COUNT`。本文件不再手写累计表数
> （历史上这里停在 60，而 `verify-schema` 写 65、提示文案写 62，三个数字都被当真）。

## 两条已定稿口径（架构 §5.4-0 / §5.4-3，不再作为「待裁决差异」）

1. **手写 SQL 是唯一执行事实源，不引入 drizzle-kit**：drizzle-kit 需要一份 48 张表的 TS schema
   作为生成源，会与 SQL 迁移「双写」；而 HNSW 参数、`gin_trgm_ops`、带 `kind='chapter'` 谓词的
   partial unique 这些只能在 SQL 里精确表达。自有 `migrator` 已覆盖 §5.4 的全部硬要求
   （逐条事务、checksum 账本、篡改/降级拒启动、升级前备份、`no-transaction` 逃生口）。
   **若 S2 需要类型推导**：只允许 introspect 反向生成 `src/schema/*.ts`，**禁止**用 TS 反向生成 SQL；
   生成物与迁移文件不一致视为 CI 失败。
2. **迁移粒度 = 一条文件一件事**：`schema_migrations` 行数 = 迁移文件数（0000~0064 起随迁移增长），
   不是恒等于 1。粒度越细，失败回滚边界越小、账本定位越快、
   checksum 变更范围越小。`runMigrations` 与 `/doctor` 都做**双向差集**：除了「文件有、账本无」，
   也检查「账本有、文件已无」的孤儿行（从只含部分迁移的提交克隆、迁移文件未提交/误删）。
   **迁移只追加，绝不插入已存在编号之前**——0039~0042 都用绝对赋值切模板指针，插队会静默回退修复。
