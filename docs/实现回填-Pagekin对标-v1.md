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
4. **迁移表数**：51 张（50 业务 + 账本），`S1-DATA-01` 断言已同步；架构 §5.2-H 记录新增两表。
