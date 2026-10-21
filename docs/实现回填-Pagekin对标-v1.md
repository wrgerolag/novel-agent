# 实现回填 · Pagekin 对标 v1

| 项目 | 内容 |
|---|---|
| 目的 | 记录《调研-Pagekin借鉴清单-v1》各项在代码中的落点与状态，供验收与后续排期 |
| 依据 | PRD v1.3、任务分解 v1.6、《调研-Pagekin借鉴清单-v1》 |
| 日期 | 2026-10-21 |
| 验证 | `pnpm build` 通过；`pnpm test` 全量通过（含新增真库集成用例 4 条、UI 用例 8 条）；迁移 `0008_confirm_layer.sql` 在 `novel_agent_test` 实跑通过 |

## 1. 已实现（S1 范围）

### 1.1 上下文组装（A-01~A-05）

| 项 | 落点 | 说明 |
|---|---|---|
| A-01 必需/可选分层 | `packages/ai-engine/src/context/budget.ts`（`REQUIRED_SEGMENT_KINDS`）、`assembler.ts`（`protectedTokensNow`） | 必需段＝设定圣经/章纲/约束包/上一章全文/提示词核心；超限抛 `E_CONTEXT_OVERFLOW`（413），提示语明确「上一章全文不可裁」 |
| A-02 上一章全文必需前驱 + 近章摘要 | `packages/server/src/chapter/runtime.ts`（`buildGenerationInput`）、`packages/storage/src/chapter-store/pg-store.ts`（`getChapterBodyByNo` / `getRecentSummaries`） | 上一章取 **当前版本全文**；更早章节走 `chapter_summaries`（近 5 章，新→旧） |
| A-03 后续计划边界 | 同上（`futurePlanItems`） | 当前章 +1~+5 章纲，仅作「不得提前」约束；空则不注入 |
| A-04 活跃叙事线索 | 同上（`threadItems`） | `bible_foreshadows.status='open'`，≤6 条，注入埋设/回收章号与备注 |
| A-05 材料准入收据 | `assembler.ts`（`buildReceipts`）、`types.ts`（`MaterialReceipt`） | `manifest.materialReceipts[]`：`kind/itemId/units/admitted/omissionReason/revision/contentHash`；`manifest.requiredKinds` 标出不可裁段 |

新增段类型（`shared-types` + `budget`）：`previous_chapter`、`future_plan`、`threads`；裁剪顺序：参考书 → 样本 → 召回 → 线索 → 后续计划 → 摘要。

### 1.2 人类确认层（I-01~I-05、I-07、I-09、I-11）

| 项 | 落点 | 说明 |
|---|---|---|
| I-01 章节相位推导 | `packages/ui/src/pages/WorkspacePage.tsx`（`phaseChip`） | 待写/生成中/生成失败/待合并/待定稿/已定稿；不新增相位字段，全部由状态＋待合并数＋本次生成结果推导 |
| I-02 审稿清单不可变快照 | 迁移 `0008`（`review_snapshots` + `BEFORE UPDATE` 触发器）；`chapter-store`（`createReviewSnapshot`/`listReviewSnapshots`）；`server/chapter/runtime.ts`；UI「校验」页签 | 勾选/忽略/不修改（waive）＋作者自有意见＋总体修稿指导；确认即插入快照，原始校验记录不改；UI 显示历史快照数 |
| I-03 源稿冻结 + E_SOURCE_CHANGED | `generations.base_version_id/result_version_id/stale_reason`；`ai-engine/chapter/generate.ts`（完成时比对 `current_version_id`）；`runtime.ts`（SSE `done.pending/staleReason`） | 源稿变化时本次结果落 **pending 版本**，不覆盖当前正文；UI 显示 `stale-notice` 并刷新待合列表 |
| I-04 修订稿 pending | `chapter_versions.state(normal/pending/merged/discarded)`；`commitChapter({pending:true})`；`mergeRevision`/`discardRevision` | pending 提交不推进章节指针；丢弃只改 state、不删行 |
| I-05 逐段 diff 合并 | `packages/ui/src/lib/revision-diff.ts`（段落 LCS 对齐 + 三选一合并）；UI「逐段确认修稿」对话框 | 未改段折叠；每处改动「用原稿/用修稿/手动编辑」；合并生成新版本（origin=mixed） |
| I-07 恢复候选 | 迁移 `0008`（`recovery_candidates`）；`runtime.ts`（失败时落候选，含 partialText 与 SHA-256）；`chapter-store`（list/resolve）；UI「检查点 → 恢复候选」 | 失败/中断产物不进入草稿；「继续」把候选载入编辑器（未保存前不影响正文），「丢弃」置 discarded |
| I-09 编辑器细节 | `WorkspacePage.tsx`（`onEditorKeyDown`） | Tab 插入两个全角 em 空格（U+2003），保留 Shift+Tab 默认行为；自动保存 1.5s 防抖＋保存反馈四态（未保存/已保存/失败/生成中） |
| I-11 会话级守卫 | `WorkspacePage.tsx`（`epochRef`） | 切章后旧 SSE 回调（token/done/error）一律丢弃；加载详情用 epoch 校验 |

### 1.3 导入预览（A-11 / FR-12）

- `packages/server/src/transfer/runtime.ts`：新增 `previewImport` + `commitImport` 指纹校验；路由 `POST /api/v1/imports/:id/preview`。
- 逐章 SHA-256 与既有当前正文比对，分类 `new/duplicate/conflict`，给出 `nextChapterNumber` 与 `firstGap`；提交时 **重复章跳过、冲突章 409 拒绝**。

### 1.4 字数口径版本化（FR-09）

- `shared-types`：`WORD_COUNT_UNIT_VERSION='cjk-v1'`。
- `chapter_versions.word_count_unit`（迁移 0008），`commitChapter` 写入；章节版本列表返回 `wordCountUnit` 与 `state`。

## 2. 延后项（有明确归属，非遗漏）

| 项 | 原因 | 归属 |
|---|---|---|
| A-08 角色身份（UUID/别名/提案-审批） | `S1-AI-04` 档案抽取尚未实现，属于该任务范围 | S1-AI-04 |
| I-06 运行侧页完整版（三 tab/诊断/AI 调用表） | S1 只做最小版（任务列表/取消/恢复候选）；诊断页属 S2 | S2-UI-03 |
| I-08 段落级 AI 工具 | 缺「选区生成」后端接口（inline generation），需先补 API | FR-19 / S3-UI-01 |
| I-10 批量创作 | 后端尚无批量生成任务（`tasks.total_units` 目前单章）；依赖 S2-AI-05 | S2-AI-05 |
| A-13 用量预留-熔断 | S2 会计增强 | S2-AI-01 |
| A-14 Skill 导入管线 | S2 提示词包管理 | S2-AI-02 |
| X-01 outbox（导出/发布副作用） | S2 与任务引擎合并设计 | S2-AI-05 |
| X-02 两阶段生成（对账+短细纲） | S2 一致性增强 | S2-AI-03 |

## 3. 已知限制

1. **段落对齐是 LCS 精确匹配**：大幅改写时可能退化为一个大 hunk（仍可逐段手动编辑），未做相似度对齐（Pagekin 的 DP 余弦方案按 N-03 不照抄）。
2. **审稿快照绑定当前版本**：后端校验 `versionId` 必传且属于该章；「确认期间源稿变化」目前靠版本绑定＋快照不可变保证，未做 Pagekin 那种 `SOURCE_DRAFT_CHANGED` 二次校验（S2 可补）。
3. **恢复候选「继续」= 载入编辑器**：不自动写成版本，需用户保存（符合「不自动进草稿」）。
4. **迁移表数**：54 张（53 业务 + 账本），`S1-DATA-01` 断言已同步；架构 §5.2-H 记录新增两表。

## 4. S1-AI-04 档案抽取（v1.7 补）

| 项 | 落点 | 说明 |
|---|---|---|
| 分章抽取引擎 | `packages/ai-engine/src/archive/{types,prompts,parse,merge,extract}.ts` | 逐章调用；单章超长按段落切段（同一章号聚合）；解析失败重试 1 次；仍失败**整章 skipped 且不入累计结果**（不产脏数据） |
| 文风（A-09） | `prompts.ts` + `merge.finalizeStyle` + 服务端 `computeStyleMetrics` | LLM 只出视角/节奏/特征/样本；数值指标本地计算（不让模型编数字）；文风提示词**禁复述情节/角色/专名** |
| 运行与逐章收据（A-10） | 迁移 `0009_archive_extraction.sql`；authoring store | `archive_extraction_runs` + `archive_extraction_steps`（run/ref/chapter 维度；`ref_id` 可为 NULL，采用 UPDATE-then-INSERT 保证重跑幂等） |
| 实体提案（A-08 最小版） | `0009` + `decideEntityProposal` | 抽取出的角色/世界观先入 `entity_proposals`（pending）；批准写入**新版本设定圣经**（角色含别名 notes；世界观去重），驳回丢弃；重复提案合并 payload 不新增行 |
| API | `server/src/authoring/runtime.ts`、`routes/api.route.ts` | `POST /works/:id/archives` 返回 `runId/totalChapters`；`GET /works/:id/archive-extractions/:runId`；`GET /works/:id/entity-proposals`；`POST /entity-proposals/:id/{approve,reject}` |
| UI | `packages/ui/src/pages/ArchiveOutlinePages.tsx` | 抽取后显示完成/跳过章数；「待确认实体」列表可批准/驳回，批准提示写入最新圣经版本 |

**验证**：`packages/ai-engine/src/archive/extract.test.ts` 6 例（合并/重试/跳过/切段/归一化/文风补齐）；`packages/storage/src/authoring/extraction.integration.test.ts` 3 例（真库）；API 集成 16/16；全量构建与测试通过。

**已知限制（AI-04）**：
1. 单次运行章节上限 `MAX_ARCHIVE_CHAPTERS=200`（超出留到下次），未做「断点续跑」入口——收据已具备，S2 补 resume。
2. 关系不生成提案（需两端实体先确认），S1 只把关系写入档案，不写圣经。
3. 抽取运行未接 SSE 进度推送，UI 用 `waitForTask` 轮询；S2 运行侧页统一接。

## 5. S2-API-01 模型管理 + KeyVault（v1.8 补）

| 项 | 落点 | 说明 |
|---|---|---|
| KeyVault | `packages/storage/src/security/encrypted-file-vault.ts` | AES-256-GCM 加密 `data/keys/keys.enc`；主密钥 32B，Windows 经 DPAPI(CurrentUser) 包裹（`master.key.dpapi`），非 Windows/测试写 0600 文件；原子写 + 并发串行化 |
| CI 替身 | `MemoryVault`（`@novel/storage` 导出） | 无 DPAPI 环境替代；真实 DPAPI 用 `NOVEL_LOCAL_DPAPI=1` 的 @local-only 用例 |
| 模型仓储 | `ModelConfigsRepository` + PG 实现 | `findByUnique/listAll/update/delete`；响应永不含 `key_cipher` |
| API | `server/src/authoring/runtime.ts` + `routes/api.route.ts` | `GET/POST /models`、`POST /models/:id/test`、`DELETE /models/:id`；保存时 Key 入 Vault，仅回 `keyLast4` |
| 连通性测试 | 同上 | chat：`streamChat(ping)`；embedding：`embed(['ping'])`；`file_reference` 能力位做「上传 ≥1 万字 txt → 引用 → 删除」冒烟，失败只降能力位、不删模型 |
| 生成取 Key | `server/src/models/resolver.ts` | 按 mode（byok 优先）+ priority 选配置，Vault 解 Key 装配网关；无可用配置 → `E_KEY_MISSING`（chapter/authoring 均已接入） |
| UI | `pages/SettingsPage.tsx` + `api/client.ts` | 设置页保存/测试/删除模型；Key 仅显示后 4 位；测试已保存模型走 `POST /models/:id/test` |

**验证**：`EncryptedFileVault` 单测 4 例（含密文不含明文、篡改检测）；模型 API 集成 8 例（无明文、更新不新增、删 Key→409、删模型清 Key、embedding）；resolver 4 例（优先级/缺 Key/无 Vault）；全量构建与测试通过。

**已知限制**：file-id 冒烟只对真实 provider 执行（FakeModel 下跳过）；DPAPI 真实路径需 `NOVEL_LOCAL_DPAPI=1` 手动跑。
