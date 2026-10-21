# 调研 · Pagekin 借鉴清单 v1

| 项目 | 内容 |
|---|---|
| 调研对象 | 书童 Pagekin（EthanYoQ/AI-Novel-Writer，GPL-3.0，TypeScript+Electron+SQLite） |
| 快照 | master 分支 tarball，2026-10-21 拉取于 `参考项目/pagekin/`（v1.3.0 之后） |
| 调研方式 | 只读静态源码分析（未安装依赖、未运行），双代理分工：交互层 + AI/数据层；全部结论附 `文件:行号` 证据 |
| 借鉴边界 | **规格级借鉴**：抄交互规格、prompt 策略、数据模型思想；不整体拷贝代码（GPL-3.0 + 领域模型不兼容） |
| 上游 | 本次调研结论已回写 PRD v1.3 与任务分解 v1.6 |
| 日期 | 2026-10-21 |

## 0. 结论摘要

Pagekin 是一个**已发货 4 个月、1710★、2179 commits** 的成熟产品，其写作工作台交互与 AI 编排的完成度高于我们当前的 UI-04/AI-04 规格。本次共提取 **25 项借鉴**（交互层 11 + AI 层 14）、**10 项明确不借鉴**。核心判断：

- **它最强的是「人类确认层」的工程化**：审稿清单不可变快照、源稿冻结 + 全链路 SOURCE_DRAFT_CHANGED 校验、修稿永不直接覆盖、章节状态机单一事实源——这四项直接解决「AI 稿与人稿边界不清」的长篇协作痛点，应全数吸收；
- **它的 AI 编排比我们多想了两层**：「必需/可选」材料分层（必需超限显式失败而非静默裁剪）、上一章全文作必需前驱 + 证据窗口 ±1 段摘录——值得升级我们的上下文组装器；
- **它的角色身份体系（UUID + 别名时间片 + 提案-审批-回执）**是长篇一致性的关键设计，AI-04 应做最小版落地；
- **不借鉴**：定稿强不可变模型、复验周期（ReviewCycle）全套、自研 DP 对齐算法、六类恢复候选全做、二选一检索降级（我们 RRF 更先进）、无成本估算（我们有）。

## 1. 借鉴总览

| # | 借鉴项 | 层 | 落到 PRD | 落到任务 | 优先级 |
|---|---|---|---|---|---|
| I-01 | 章节状态机单一事实源（DB 存状态、界面相位由记录推导） | 交互 | FR-09 | S1-UI-04 | S1 必须 |
| I-02 | 审稿清单不可变快照（确认另存记录，原始 AI 审稿永不修改） | 交互 | FR-07 | S1-UI-04 | S1 必须 |
| I-03 | 源稿冻结 + 全链路 SOURCE_DRAFT_CHANGED 校验 | 交互 | FR-06/09 | S1-UI-04 | S1 必须 |
| I-04 | 修稿永不直接覆盖（pending revision → 合并视图，stale 只读可丢弃） | 交互 | FR-08/09 | S1-UI-04 | S1 必须 |
| I-05 | 段落级 diff 合并视图（未改段折叠、逐段三选一、批量全选） | 交互 | FR-08 | S1-UI-04 | S1 必须 |
| I-06 | 运行侧页三 tab（进行中/历史/诊断）+ 章边界暂停语义 | 交互 | FR-16 | S1-UI-04 最小版 / S2-UI-03 | S1 最小 / S2 完整 |
| I-07 | 恢复候选（失败产出不污草稿表，显式继续/丢弃） | 交互 | FR-16 | S1-UI-04 最小版 | S1 最小 |
| I-08 | 段落级 AI 工具（选中气泡：润色/扩写/续写/改对话 + 预览替换） | 交互 | FR-19 | S1-UI-04 或 S3-UI-01 | S1 简版 |
| I-09 | 编辑器细节（Tab=两 em 空格 + Esc 抢占移出；prose 关补全；输入法组字期快捷键静默；保存反馈四态） | 交互 | FR-09 | S1-UI-04 | S1 必须 |
| I-10 | 批量创作交互（权威下一章只读、蓝图连续性校验、留草稿/自动定稿二次确认） | 交互 | FR-06 | S1-UI-04 / S2-AI-05 | S1 必须 |
| I-11 | 会话级守卫（异步后校验当前作品/请求世代号，旧结果不落新界面） | 交互 | 全局 | 全局 | S1 必须 |
| A-01 | 上下文「必需/可选」分层，必需超限显式失败 | AI | FR-06 | S1-AI-05 | S1 必须 |
| A-02 | 上一章全文作必需前驱 + 证据窗口 ±1 段摘录 | AI | FR-06 | S1-AI-05 | S1 必须 |
| A-03 | 后续计划边界（当前章 +1~+5 蓝图作「不得提前」约束） | AI | FR-06 | S1-AI-05 | S1 必须 |
| A-04 | 活跃叙事线索注入（≤6 条、≤1200 字符） | AI | FR-07 | S1-AI-05 | S1 必须 |
| A-05 | 材料准入收据（sourceId/revision/contentHash/units/omission reason）并入 manifest | AI | FR-06 | S1-AI-05 | S1 必须 |
| A-06 | 提示词四层结构（systemRole / content / systemSuffix 不可改 / taskGuidance 可改） | AI | FR-15 | S1-AI-06 | S1 对齐 |
| A-07 | 负面清单量化（如比喻词 ≤3 次/章）作可选检测项 | AI | FR-15 | S2-AI-04 | S2 |
| A-08 | 角色身份体系：UUID + 别名时间片 + 提案-审批-回执 + provenance 过滤 | AI | FR-02 | S1-AI-04 | S1 最小版 |
| A-09 | 文风提取任务边界（禁复述情节/角色/专名） | AI | FR-02 | S1-AI-04 | S1 必须 |
| A-10 | 拆解产物收据化（run/stage/batch effect ledger，断点续跑可证明） | AI | FR-01/12 | S1-AI-04 | S1 必须 |
| A-11 | 原稿导入逐章指纹预览（new/duplicate/conflict/nextNumber）再提交 | AI | FR-12 | S1-API-03 | S1 必须 |
| A-12 | 生成期知识快照 + 版本 pin + 按 chunkId 重读校验 | AI | FR-01/06 | S1-AI-03/05 | S1 必须 |
| A-13 | 用量预留-熔断会计（reserved tokens、可信度分级、超预留 block root） | AI | FR-14 | S2-AI-01 | S2 |
| A-14 | Skill 导入全管线（安全校验/兼容性/哈希清单/四阶段绑定/启动冻结/promptHash） | AI | FR-15 | S2-AI-02 | S2 |
| X-01 | outbox 模式用于定稿发布类副作用（DB 事实源，投影可重试） | AI | FR-16 | S2-AI-05 | S2 |
| X-02 | 两阶段生成（对账块 + 短细纲） | AI | FR-07 | S2-AI-03 | S2 |

（I=交互层，A=AI 层，X=横切。）

## 2. 交互层借鉴明细

### I-01 章节状态机单一事实源
**它怎么做**：数据库草稿状态只有 5 个（draft/revised/reviewed/finalized/archived，`src/shared/draft-status.ts:2`）；界面 6 相位（todo/draft/reviewed/merge/revised/final）全部由 `chapterPhase(status, facts)` 从「审稿/修稿记录」推导，不落库（`src/stores/navigation/stage-progress.ts:34,48-62`）。章节树、流程脊、命令面板、动作条读同一份推导。
**我们落地**：我们的 chapters 状态机（planned/generating/draft/review/adopted/failed）已是单一事实源；UI-04 增加「相位推导层」——`review` 相位的界面文案（待审稿/待修稿/待合并/待定稿）由 generations/reviews 记录推导，UI 不另存相位字段。
**不做什么**：不引入它的 `archived` 草稿态（我们的 works 归档已覆盖）。

### I-02 审稿清单不可变快照
**它怎么做**：确认清单时另存一条 review 记录（`sourceReviewId` 指回原始 AI 审稿，永不自指），原始报告永不修改；快照项带 `decision: apply|ignore|waive` + `origin: ai|author`（`src/shared/human-confirmed-review.ts:5-10,18-44`）。修稿只消费「勾选项 + 作者指导」，并带两条 prompt 护栏：「AI 意见只授权处理问题，不把建议中的替换事实变成作者事实」「纳入待核实项不等于确认其为错误」（`:234-287`）。
**我们落地**：FR-07 的一致性校验结果表增加「确认快照」概念：用户勾选/忽略/waive + 追加自有意见 → 生成不可变快照行，修稿指令只读快照；prompt 护栏两条照抄（属文学约束层，不违反提示词纯净原则）。
**证据**：`src/components/editor/review-checklist.ts:408-569`（confirmChecklist 校验链）。

### I-03 源稿冻结 + 全链路 SOURCE_DRAFT_CHANGED 校验
**它怎么做**：AI 动作前冻结 `{id, version, status, content, contentRevision}`，之后每个异步边界重校；审稿确认、修稿启动、合并提交三处都校验，不一致即拒（`src/components/editor/use-draft-actions.ts:219-267,508-522`；`src/components/editor/review-checklist.ts:473-485,644-652`）。
**我们落地**：UI-04 的「生成/审稿/修稿」入口统一走「冻结当前章节版本 → 任务携带 version → 完成后校验」；章节在任务执行中被编辑时，完成事件带 `E_SOURCE_CHANGED`，UI 提示「源稿已变化，结果仅可查看/复制，不自动应用」。

### I-04 修稿永不直接覆盖
**它怎么做**：修稿生成的是 pending revision，只进合并视图；stale（源稿变了/无来源）转只读，可查看可丢弃（丢弃走二次确认），并明确「不用当前正文重基」（`src/components/stage/chapter/ChapterActions.tsx:344-358,436-445`）。
**我们落地**：FR-08/FR-09 增加规则：AI 修订稿落 `chapter_versions` 的 pending 态，不覆盖 current；合并才生成新 current 版本；stale 修订只读。

### I-05 段落级 diff 合并视图
**它怎么做**：`computeSegments` 按空行切段 + 字符频率余弦相似度 DP 对齐（支持 1:2/1:3/2:1/3:1），未改段只显示「第 N 段未改动」；每处改动 `SegmentedControl` 三选（用原稿/用修稿/手动编辑）+ 全部用某版 + 头部实时统计（`src/components/editor/merge-segments.ts:89-194`；`src/components/stage/chapter/MergeView.tsx:57-110`）。
**我们落地**：UI-01 已有 DiffView 组件；UI-04 的合并视图按「段落粒度 hunk」实现，**diff 计算用成熟库**（不抄其自研 DP 算法，见 N-03），保留「段落即 hunk、未改段折叠、逐段三选一、实时统计」的产品决策。

### I-06 运行侧页三 tab + 章边界暂停
**它怎么做**：进行中/历史/诊断三页；排序 `waiting>running>paused>cancelling`，同一时刻只有一个 primary 按钮；取消置 `cancelling` 留在列表直到执行器退出；暂停只在章间安全边界生效（「写完当前这一章后暂停」）；诊断页含 AI 调用统计表（`src/components/stage/run/RunSheet.tsx:19-23,26,72`；`src/components/stage/run/RunCard.tsx:75-91,157-172`）。
**我们落地**：S1-UI-04 做最小版（当前任务卡 + 进度 + 取消/暂停按钮）；S2-UI-03 做完整三 tab + 诊断。章边界暂停语义与我们的 TaskRunner 章边界检查点天然对齐。

### I-07 恢复候选
**它怎么做**：失败/中断的生成产物入 `recovery_candidates`（可见正文 + 源章节快照哈希），不污草稿表；用户显式「继续/复制/丢弃」；进行中的工作不列为可恢复（`electron/migrations/baseline-schema.ts:126-151`；`src/components/run/run-recovery.ts:337-367`）。
**我们落地**：S1-UI-04 最小版只做两类：单章候选（勾选片段续写，勾选顺序=续接顺序）与批量断点（按 nextChapterNumber 续作）。

### I-08 段落级 AI 工具
**它怎么做**：选中 ≥1 字符弹气泡，四个动作（润色/扩写/续写/改成对话）；气泡切预览态（生成中/错误/结果），「替换」前做多重守卫：编辑器可编辑、候选 artifact 有效、目标仍当前、`documentText.slice(from,to)===selectedText` 且 SHA-256 相符，否则 `EDITOR_INLINE_CONTEXT_INVALID`（`src/components/editor/CodeMirrorEditor.tsx:206-217,442-496`；`src/services/editor-inline-generation.ts:17-27`）。
**我们落地**：FR-19 增加段落级工具规则；S1-UI-04 做简版（续写 + 润色），S3-UI-01 补全。**上下文完整性校验（选中片段相等 + 文档哈希）照抄**——这是 Web 端防串稿的关键。

### I-09 编辑器细节
**它怎么做**：prose 模式 Tab 插两个 em 空格 U+2003；Esc 进入 tab-focus 模式后下次 Tab 移出编辑区；prose 关自动补全防吞 Esc；输入法组字期间快捷键静默；保存反馈四态（保存中/失败/未保存/已保存，失败 role=alert）（`src/components/editor/prose-tab.ts:12-43`；`src/components/editor/CodeMirrorEditor.tsx:498-511`；`src/components/stage/shortcut-keys.ts:25-27`）。
**我们落地**：UI-04 编辑器全部采纳；**但自动保存改为防抖自动保存 + 保存中/已保存指示**（Web 端无本地 SQLite 兜底，见 N-08）。

### I-10 批量创作交互
**它怎么做**：起始章只读（权威下一章）、数量 1–10 失焦收敛、每章目标字数、本次模型冻结；「写完之后」二选一（留草稿审稿 / 自动定稿——后者需再点一次确认并 Warn 跳过逐章审稿）；启动前校验**范围内每章蓝图必须存在且连续**；文案明示「暂停会在当前章写完后生效，取消会阻止下一章开始」（`src/components/stage/blueprint/BatchWriteDialog.tsx:69-136`；`src/components/dialogs/use-batch-chapter-form.ts:110-237`）。
**我们落地**：FR-06 增加批量创作规则（默认档的批量即我们的「大纲确认后全自动」）；蓝图连续性校验进 S1-UI-04/S2-AI-05。

### I-11 会话级守卫
**它怎么做**：每个异步后 `isProjectSessionCurrent(session)`；对话框以 `projectId:leaseId` 为 key 重挂载（上次选择不带入下一次）（`src/components/editor/review-checklist.ts:594-600`；`src/components/stage/blueprint/BatchWriteDialog.tsx:18-21`）。
**我们落地**：Web 端对应「当前打开作品 id + 请求世代号（generation）」：切作品/重开后，旧请求的完成事件一律丢弃；模型选择等一次性状态不进持久化。

### 横切：字数口径版本化
**它怎么做**：字数统计算法（NFC + Unicode word + 数字逐码点，中文按字/英文按词/emoji 不计）带算法版本号 `DRAFT_UNIT_ALGORITHM_VERSION`，连存储都记版本（`src/shared/draft-units.ts:49-66`）。
**我们落地**：我们的 `countWords`（字口径）在 schema 与 API 响应中带 `unit_version`；一旦改口径，历史数据可判别。**这条成本极低、价值高**。

## 3. AI 层借鉴明细

### A-01 必需/可选材料分层
**它怎么做**：材料分「必需」（作者资料+角色档案+后续计划、上一章定稿/必需候选）与「可选」（知识库召回、证据窗口摘录）；必需材料装不下时抛 `ChapterMaterialCapacityError` **整轮显式失败**并提示作者精简，绝不静默截断；可选缺口以「覆盖缺口」清单注入提示词（`src/services/workflows/chapter-materials.ts:99-114,750-756`）。
**我们落地**：S1-AI-05 的上下文组装器把 5 段优先级链升级为「必需段（设定圣经/章纲/上一章全文）vs 可选段（召回/参考书/摘要）」：必需超限返回 `E_CONTEXT_OVERFLOW`（已有）且 UI 明示「请精简设定或拆分章节」；可选超限走既有裁剪 + `E_CONTEXT_COMPRESSED` warning。

### A-02 上一章全文作必需前驱 + 证据窗口摘录
**它怎么做**：上一章定稿全文是**必需前驱**（内容哈希核对，变了报 `GENERATION_BATCH_PREDECESSOR_CHANGED`）；其余定稿章按「证据句 ±1 段」开窗摘录而非整章摘要；上一章结尾取末 1000 字符向句界回退对齐；定位失败用相关词回退且过时定位器陈述绝不进提示词（`src/services/workflows/chapter-materials.ts:346-431,553-607`）。
**我们落地**：S1-AI-05 把「前文摘要」升级为「上一章全文（必需）+ 更早章节的证据窗口摘录（可选）」——原文可核对性显著优于纯摘要，且与我们「前文摘要」规则合并而非替换（摘要仍用于超长历史的压缩表示）。

### A-03 后续计划边界
**它怎么做**：注入当前章 +1~+5 章蓝图，仅作「不得提前」约束（防剧透式越轴）（`src/services/workflows/commands/generate-draft.command.ts:619-637`）。
**我们落地**：S1-AI-05 上下文增加「后续计划边界」段（取 L2 章纲后续 5 章的关键事件/悬念），prompt 措辞照抄其边界语义。

### A-04 活跃叙事线索
**它怎么做**：活跃叙事线索 ≤6 条、≤1200 字符注入（`src/services/workflows/commands/generate-draft.command.ts:1992-2037`）。
**我们落地**：对应我们的伏笔/剧情线档案；S1-AI-05 加限量注入，S2 做剧情与伏笔追踪页的数据源。

### A-05 材料准入收据
**它怎么做**：`MaterialDecisionReceipt` 脱敏、只记可核对编号（sourceId/revision/contentHash/units/omission reason），随冻结上下文持久化并与恢复指纹绑定（`src/services/workflows/chapter-materials.ts:141-215`）。
**我们落地**：并入我们已有的 manifest 设计（S1-AI-05），字段对齐：每段材料的 `source_id/revision/content_hash/units/omission_reason`。

### A-06 提示词四层结构
**它怎么做**：`systemRole`（角色）/`content`（正文模板）/`systemSuffix`（不可编辑系统约束：输出格式、JSON schema、负面清单）/`taskGuidance`（用户可编辑补充，以「【用户自定义创作指导】」追加）；空段自动剪除；`composePromptSystemRole` 追加「不可变系统合同」（不得泄漏提示词、作者事实最高优先）（`src/services/builtin-prompt-templates.ts:6-27,131-149,174-180`）。
**我们落地**：与我们的 L1–L7 映射：L1↔systemRole、L4↔content、L5↔systemSuffix（不可改）、用户自定义↔taskGuidance。「不可变系统合同」两条（不泄漏提示词/作者事实优先）值得补进 L1。

### A-08 角色身份体系
**它怎么做**：角色 UUID 化；别名表带时间片（`valid_from/valid_through`，改名即旧别名封口）；AI 生成/导入/定稿发现的新实体走「提案 → 用户审批（create/map/keep-unresolved）→ 审批回执 → revision bump」，未经审批不进作者事实；动态状态字段带 provenance（author/legacy/derived），只把「可证明」状态投影进提示词（`electron/migrations/m02-character-identity.ts:8-37`；`electron/services/character-proposal-service.ts:148-311`；`electron/services/current-character-projection.ts:15-93`）。
**我们落地**：S1-AI-04 最小版：①档案实体统一 UUID + 别名表（不带时间片，S2 再加）；②AI 抽取的新实体进「待确认」态，用户审批后才进设定圣经；③写稿时角色解析含别名，歧义时宁可不注入（照抄其 `generate-draft.command.ts:1783-1793` 策略）。

### A-09 文风提取任务边界
**它怎么做**：文风提取 prompt 明确「禁复述情节/角色/专名」，只出风格档案 + 仿写指南（`src/services/builtin-prompt-templates.ts:986-1031`）。
**我们落地**：照抄进我们的文风提取模板（AI-04/AI-06）。

### A-10 拆解产物收据化
**它怎么做**：导入运行是有状态编排（parsing→…→completed），每个 (run, stage, batch) 的效果落 `import_effect_ledger`，断点续跑可证明（`src/shared/import-run.ts:22-33`；`electron/migrations/m04-import-effect-ledger.ts:7-22`）。
**我们落地**：S1-AI-04 的参考书拆解按「run/stage/batch」落库（对齐我们已有的 import 运行表设计），补 effect 收据。

### A-11 原稿导入逐章指纹预览
**它怎么做**：`preview()` 按 SHA-256 逐章比对既有定稿，分类 new/duplicate/conflict，计算 nextChapterNumber 与首个缺口，再提交（`electron/repositories/finalized-draft-import-repository.ts:310-388`）。
**我们落地**：S1-API-03 的半成品导入（已实现 EX-19）增加逐章指纹预览步骤：重复章/冲突章/缺口章分类展示后再提交。

### A-12 生成期知识快照
**它怎么做**：写稿时只做一次初始检索并冻结（query/topK/items/canonicalRevision），生成过程中 guards 只按 chunkId 精确重读校验、不再检索或替换；读取期间对表做版本 pin，变更即失败（`electron/knowledge-base.ts:94-117`；`electron/services/generation-knowledge-source.ts:104-170`）。
**我们落地**：S1-AI-03/05：检索快照进 manifest；任务执行中不重新检索（防上下文漂移），重读按 chunk_id 校验。

### A-13 用量预留-熔断会计
**它怎么做**：attempt 预留 token；usage 可信度分级（reasoningTokens/accounting/trusted），不可信或算术不一致一律 conservative 处理；actual > reserved 且策略允许时 block 整个 root（`electron/services/generation-run-service.ts:75-102`；`electron/repositories/generation-run-repository.ts:688-707`）。
**我们落地**：S2-AI-01 与我们的 usage_ledger 合并为「预留-结算-熔断-成本」四段式；**成本估算我们有、它没有，保留**。

### A-14 Skill 导入全管线
**它怎么做**：导入安全校验（拒符号链接、单文件 ≤64KB、文件夹 ≤200 条目/深度 4）；附带 references 文本按引用顺序并入（≤16 个）并写 SHA-256 清单；兼容性检查（脚本/hook/子代理/工具依赖→标 incompatible）；四阶段绑定（planning/drafting/review/refinement）；工作流启动冻结快照；注入以「【补充写作 Skill：X】」块前置到第一条 user 消息并登记 promptBudget（`src/shared/writing-skills.ts:286-334`；`electron/services/writing-skill-package.ts:119-251`；`src/services/agent/writing-skill-bindings.ts:105-182`）。
**我们落地**：S2-AI-02 做我们的「提示词包导入」：安全校验 + 哈希清单 + 阶段绑定 + 启动冻结 + bundleHash 绑定（与我们已有的 bundleHash 机制天然衔接）。**「Skill 不能执行代码」的安全边界照抄**。

### X-01 outbox 模式
**它怎么做**：定稿发布先在事务内提交 outbox（pending），再异步投影实体文件；失败保持 pending 记 last_error，凭 finalizationId 重试，重试只从已提交 outbox 读（`electron/services/finalization-service.ts:88-205`）。
**我们落地**：S2-AI-05：导出/发布类副作用（如导出任务、WebDAV 备份）走 outbox；与我们的章边界事务衔接。

### X-02 两阶段生成（对账 + 短细纲）
**它怎么做**：首稿前先做「定稿事实 vs 本章蓝图」对账与 planning 级短细纲，且对账块经主进程重算复核防夹带（`src/shared/draft-reconciliation.ts`；`src/shared/draft-short-outline.ts`）。
**我们落地**：S2-AI-03 候选（一致性校验增强），S1 不做。

## 4. 明确不借鉴（N-01~N-10）

| # | 不借鉴项 | 理由 | 证据 |
|---|---|---|---|
| N-01 | 定稿强不可变模型（定稿后只读，修改只能回退为新草稿） | 我们的产品是持续共创流，改为「软定稿/可撤回的章节里程碑」 | `ChapterActions.tsx:420-433` |
| N-02 | 复验周期（ReviewCycle）全套：finding 锚定 contentHash/span、recheck 单次限制、v1/v2 schema | S1 过重；只做「意见三态（待处理/已修/不修）+ 合并后简单复核」 | `src/shared/review-cycle.ts` |
| N-03 | 自研 DP 相似度对齐算法 | 用成熟 diff 库做段落粒度对齐；其算法边界 case 依赖调参（SIM_THRESH=0.15） | `merge-segments.ts:89-194` |
| N-04 | 恢复候选六类全做 | S1 只做 draft/batch 两类 | `run-recovery.ts:31-109` |
| N-05 | 二选一检索降级（向量命中即返回，不融合） | 我们的 RRF 融合更先进 | `vector-store.ts:1443-1518` |
| N-06 | 无成本估算 | 我们有成本看板（FR-14/18），它的 llm_calls 无价格字段 | `baseline-schema.ts:303-315` |
| N-07 | 遗留死代码（AIPanel/panels/agent/*） | 当前外壳未挂载的上一代形态，照抄引入无效依赖 | grep 证实仅自身引用 |
| N-08 | 无定时自动保存 | Web 端必须防抖自动保存 + 保存指示 + 断网重试 | 全文无 autosave 计时器 |
| N-09 | 桌面专属交互（Ctrl+W 一律拦截、窗口关闭守卫、外部目录授权） | Web 端改 beforeunload + 服务端导出任务 | `use-stage-shortcuts.ts:48-51` |
| N-10 | 旧版 markdown 审稿解析回退（emoji 严重度） | 新系统直接约定 JSON schema | `review-checklist.ts:127-175` |

## 5. 与自研架构的关系

1. **数据库保持自有 PG**：Pagekin 数据层 ≈50 表 / 27 仓储 / 77 服务全耦合 Electron 主进程 SQLite，与我们 48 表领域重叠约 70% 但生命周期语义不同；本次借鉴只取「表结构思想」（角色身份、effect ledger、recovery candidates、outbox），由我们的迁移 SQL 落地。
2. **GPL 边界**：本清单全部为规格级借鉴（交互规则、prompt 策略、数据模型思想），未拷贝代码；个人自用场景下即使拷贝亦合法，但保持规格级以确保我们的实现与自有架构同构。
3. **架构税说明**：Pagekin 证明单人写作工具 SQLite 足够；我们的 PG+Redis 由「平台托管 + 计量 + 多作品并行 + 任务断点恢复」justification（其中成本看板对自用亦有价值：看得见自己烧多少钱）。该判断维持不变。

## 6. 证据文件索引（相对 `参考项目/pagekin/`）

- 交互：`src/stores/navigation/stage-progress.ts`、`src/components/stage/chapter/{ChapterView,ChapterActions,ChapterPlan,MergeView,ReviewSheet,PostProcessSteps,VersionSwitcher}.tsx`、`src/components/editor/{CodeMirrorEditor,prose-tab,paragraph-indent,merge-segments,review-checklist,use-draft-actions,save-feedback}.ts*`、`src/components/stage/run/*`、`src/components/run/*`、`src/components/stage/blueprint/BatchWriteDialog.tsx`
- AI：`src/services/workflows/commands/generate-draft.command.ts`、`src/services/workflows/chapter-materials.ts`、`src/services/workflows/source-selection.ts`、`src/services/builtin-prompt-templates.ts`、`src/shared/writing-skills.ts`、`src/shared/{draft-status,human-confirmed-review,review-cycle,draft-units}.ts`
- 数据层：`electron/migrations/{baseline-schema,m01-generation-runs,m02-character-identity,m04-import-effect-ledger}.ts`、`electron/services/{character-proposal-service,current-character-projection,finalization-service,generation-run-service,main-generation-owner}.ts`、`electron/repositories/{generation-run-repository,recovery-candidate-repository,finalized-draft-import-repository,llm-repository,character-roster-repository}.ts`、`electron/{vector-store,knowledge-base,embedding}.ts`

## 7. 实现状态

落地情况见《实现回填-Pagekin对标-v1.md》：A-01~A-05、I-01~I-05/I-07/I-09/I-11、A-11 已实现并验证；A-08 归 S1-AI-04，其余 S2 项有明确归属。

