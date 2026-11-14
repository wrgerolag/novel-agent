# 全链路打磨审查（v1，2026-11-14）

> 范围：提示词模板之外的**生成链路、状态语义、可观测性、工程门禁、运维文档**。
> 方法：读代码找证据（每条都带 file:line），不凭印象；先证实再结论。
> 与《prompt-templates-audit-v1》互补，不重复其结论。

## 0. 一页结论

三条 P0 都属「界面说的话与系统实际做的事不一致」：断线当成失败、无向量当成完成、耗时存了不看。
四条 P1 是效率问题：无 lint/CI、集成测试裸跑 78 红、五个 2000–6600 行的巨型文件、119 处类型逃逸。
六条 P2 是收尾：ops 文档缺 90%、生成详情不显示模板版本、提示词三项未执行、盲评靠人力、迁移只进不退。

**先修 P0 的三条，它们直接影响作者判断与钱包；P1 的 1/2 条（lint+CI、测试守卫）是一次性投入、长期收益。**

## 1. P0 · 界面与事实不一致（会让人做错决定）

### P0-A 生成流断了就报错，但服务端其实还在写

- 证据：`ui/pages/WorkspacePage.tsx:1958` 调 `streamGeneration(generationId, handlers, { signal })`，**没传 `lastEventId`**；
  而客户端完全支持续传（`ui/api/client.ts:2711-2716` 传 `last-event-id`，服务端 `routes/chapter.route.ts:57` 读头并回放）。
  断流时 `catch` 直接 `setGenError('生成流中断')`（`WorkspacePage.tsx:1971`），`onResync` 只查一次终态。
- 为什么要紧：单章 45–150s，桌面切网/休眠/代理抖动很常见。界面说「中断」，作者点重生成 →
  同一章两次计费，且可能产出两个版本互相覆盖。服务端的 `resync` 事件已经为此设计，但**前端没有消费它的重连语义**。
- 怎么打磨：`beginStream` 包一层重连（最多 2 次、指数退避 1s/3s），带上次 `lastId`；重连失败再降级为
  「任务仍在运行 → 每 3s 轮询 `getGeneration` 至终态」，把「中断」文案改成「流已断开，正在对账」。
- 验收：单测模拟 SSE 在第 2 帧断开，断言第二次请求带 `last-event-id`；e2e 断开后章节仍能被采纳且只计费一次。

### P0-B `ready` 把「没向量」说成「解析 + 向量完成」

- 证据：`authoring/runtime.ts:2659-2663` 无嵌入模型时只 `logger.warn`，书仍留在 `ready`；
  而 UI 状态文案 `ReferenceLibraryPage.tsx:69` 是 `ready: '解析 + 向量完成'`。
- 为什么要紧：召回静默退化为「词法 + 实体」，作者以为在用参考书风格，实际按关键词匹配。
  这类降级**没有可见出口**，等于把系统能力打了折还告诉人满配。
- 怎么打磨：新增 `parsed_no_vector` 状态（或 `ready` + `vectorStatus` 字段），UI 显示「已解析 · 未向量化（点此补）」，
  配一个 `POST /refs/:id/embed` 重试入口；批量列表按「无向量」筛出来。
- 验收：断掉嵌入模型导入一本书 → 状态显示未向量化、按钮可补；补完向量计数 > 0 且状态转 ready。

### P0-C 阶段耗时落了库，界面一处没看

- 证据：`generations` 有 `stage_timings_json`（`0064_generation_stage_timings.sql`），写入在
  `chapter/runtime.ts` 的 `stageTimings`；但 `grep stageTimings packages/ui` **0 命中**。
- 为什么要紧：PRD 的单章时延目标（45/75/150s）没有任何界面口径，作者只能靠体感；
  「这章为什么慢」要翻日志。写进库不消费，等于白采。
- 怎么打磨：生成详情加「阶段耗时」条（记忆官/主笔/扩写/巡检/修订五段），P95 用近 20 章做基线并标红超时段。
- 验收：任一章详情能看到五段耗时与合计；超目标段有颜色标记。

## 2. P1 · 工程效率（一次性投入、长期收益）

| 编号 | 问题 | 证据 | 建议 |
|---|---|---|---|
| P1-A | **没有 lint，也没有 CI** | 无 `.github/workflows`、无 `eslint.config.*`、`package.json` 无 `lint` 脚本；门禁只有 `tsc` + `vitest` | 加 ESLint（typescript-eslint 推荐集 + 只开高价值规则：no-floating-promises、no-misused-promises、eqeqeq）；CI 跑 `pnpm build + pnpm test:unit`，集成测试另开 job |
| P1-B | **集成测试没有一键入口** | 78 个 `*.integration.test.ts`，其中 75 个直接依赖 5433 测试库；`pnpm test` 裸跑 78 文件红。`with-test-db.ts:88` 已给「先跑 pnpm test:env-up」提示，但要刷 78 遍 | `pretest` 里探活 5433：不通就打印一条汇总并 `exit 1`；新增 `test:unit`（排除 integration）与 `test:all`（env-up + 全量） |
| P1-C | **五个巨型文件** | `authoring/runtime.ts` 6602 行、`chapter/runtime.ts` 5848、`storage/authoring/pg-store.ts` 5071、`ui/WorkspacePage.tsx` 3961、`ui/api/client.ts` 2789 | 只按「职责边界」切，不按行数切：runtime 里的纯函数（topUp/guard/预算换算）先搬 `*.helpers.ts`，风险最低、收益立现 |
| P1-D | **类型逃逸集中** | `as unknown as` 共 119 处；`chapter/runtime.ts` 25、`authoring/runtime.ts` 9 | 绝大多数是 pg 行/JSON 边界，属合理；建议给 jsonb 列加 `parseJsonColumn<T>()` 收口，把「业务断言」与「存储边界」分开 |
| P1-E | **两个模块零测试** | `ai-engine/sql`（3 文件）、`ai-engine/prompts`（1 文件）无测试 | prompts 至少覆盖「未注入 resolver 即回落常量」；sql 覆盖参数拼接（防注入回归） |

## 3. P2 · 收尾与可维护性

1. **生成详情不显示模板版本**：`prompt_versions_json` 已落库（`chapter/runtime.ts:1935`），UI 零引用。
   补一个「本次各层版本」折叠区即可闭环 P2-2，成本很小。
2. **ops 文档覆盖率约 5%**：`ops/README.md` 31 行只写 2 个脚本，`package.json` 有 12 个 `ops:*` 与十余个 `db:*`/`test:*`。
   按「诊断 / 数据 / 验收 / 打包」四类列表格，每条一行命令 + 一句话用途。
3. **提示词三项未执行**（已在 prompt-templates-audit §7 登记）：6 条任务提示词入库、大纲 `{...}` 改合法骨架、
   L1/L2 v2 灰度。工具都就位（`ops/prompt-l1-rollout.ts`），缺的是执行与观察。
4. ~~**盲评采集不可见**~~ **复核后撤回**：`BlindReviewPage` 已显示「本批进度 / 累计已评 / 点估计 / Wilson 下限 / n（目标 ≥100）」，
   本批不再重复造轮子。
5. **迁移只进不退**：0068/0069 都写了 down 注释，但没有自动回滚命令；
   结构类迁移（加列/加表）建议补 `ops/db-rollback.ts --to=<n>` 的核对版（只删本次新增对象，不碰数据）。
6. **风格预设与强度的交互没提示**：选了「幽默流」又把强度调 heavy 时，L5 的 density 词表与卡的短句口径会互相拉扯。
   `overrides` 已能摘条目，但 UI 没有一句「该风格卡已接管 8 条中的 3 条」的说明。

## 4. 复核后确认「已经不错、不必动」的项

避免把力气花在已经做好的地方：

- **静态卫生**：0 个 TODO/FIXME、0 处 `as any`、0 处 `@ts-ignore`；120 个错误码登记；`routes/` 里 0 处裸抛 `Error`（全部走 `ApiError`）。
- **测试库安全**：`with-test-db.ts` 三重自证（端口=5433、库名白名单、`data_directory` 不是系统 PG），还有 advisory lock 串行。
- **切页/刷新不丢进度**：`ui/lib/inflight-task.ts` 用模块作用域登记 + 批次行 `task_id` 回填，两条腿都硬。
- **备份不是只有备份**：UI 有手动备份、加密口令、以及「恢复到临时库校验后删除」的恢复演练（`SettingsPage.tsx:966`）。
- **参考书导入**：解析→分块→向量→画像一条链自动跑，向量失败会 `markFailed` 而不是假装成功（`authoring/runtime.ts:2678`）。

## 5. 建议顺序

1. **P0-A**（断线重连/对账）——直接影响计费与版本正确性，改动集中在 `WorkspacePage.beginStream`。
2. **P0-B**（无向量状态）——一个迁移 + 一个接口 + 一处文案，收益是「降级可见」。
3. **P0-C**（阶段耗时上屏）——纯展示，数据已在库。
4. **P1-A + P1-B**（lint/CI + 测试入口）——一次性，之后每次改动都受益。
5. 其余按 P1-C→P2 顺序，随功能迭代顺手做。

验收口径统一：每条都要有「可观察的行为变化」，不接受「代码改了但界面/日志无变化」。

---

## 6. 施工记录（2026-11-14 本批）

| 编号 | 状态 | 落地内容与证据 |
|---|---|---|
| P0-A | 完成 | `streamGeneration` 增 `onEventId`（断线也能拿到续传点）；`WorkspacePage.beginStream` 改为「续传 2 次（1s/3s 退避）→ 仍失败就查真实状态对账」，不再把「后台还在写」说成中断；新增 `client.stream.test.ts` 3 例（逐帧 id、断流后 id 可用、续传头） |
| P0-B | 完成 | `statusLabelOf` / `needsVectors` 纯函数：`ready` 且零向量 → 「已解析 · 未向量化」+ 补向量按钮（走 `parseRef` 重解析）+ 汇总卡「未向量化 N」；`ReferenceLibrary.test.tsx` 增 1 例 |
| P0-C | 完成 | `getChapterContext` 补 `durationMs/ttftMs/stageTimings/promptVersions`；新增 `lib/stage-timings.ts`（顺序/占比/最慢段/未登记键）+ 6 例；`ContextManifestPanel` 渲染「阶段耗时」与「本次各层模板」，`ContextManifestPanel.test.tsx` 5 例。**顺带闭环了原 P2-1** |
| P1-A | 完成 | 装 eslint 9 + typescript-eslint 8 + react-hooks；`eslint.config.mjs` 只开 6 条高价值规则（floating/misused promises、explicit any、eqeqeq、no-debugger、no-console、空 catch）；`pnpm lint` 全仓 **0 error / 13 warning**（都是 exhaustive-deps 存量）；`.github/workflows/ci.yml`（lint → build → test:unit） |
| P1-B | 完成 | `ops/test-preflight.ts`（TCP 探活 5433，失败给三条出路并 exit 1）；`pretest` 挂上，`test:unit` / `test:all` 新增；实测无环境时只输出一段话，不再刷 78 个红文件 |
| P1-C | **部分** | 只搬了自包含且最贵的 `topUpChapterWords` → `chapter/word-topup.ts`（runtime 减 ~80 行、依赖显式化），补 5 例（缺口不足不调用、正常采纳、丢事实拒绝、注水拒绝、模型抛错保留原稿）。**其余巨型文件未拆**：整文件搬移会产生数千行 diff，评审时看不出真实改动；按「一次一个自包含流程」的节奏留到后续 |
| P1-D | 未做 | `parseJsonColumn<T>()` 收口 119 处 `as unknown as`。属纯类型卫生，且每改一处都要复核 JSON 形状；与当前收益不成比例 |
| P1-E | 完成 | `ai-engine/sql` 补 6 例（ILIKE 转义、空白折叠、向量字面量量化/NaN 拒绝、归一化、余弦）；`prompts/task-prompt` 补 5 例（未注入回落、取库版本、空串回落、抛错回落并记一次、清除注入） |
| P2-1 | 完成 | 见 P0-C（模板版本上屏） |
| P2-2 | 完成 | `ops/README.md` 由 31 行扩为「按用途 8 组」全量索引（环境/数据/参考书/文风/提示词/测试/打包/故障注入），70 条脚本各一行 |
| P2-3 | 未做 | 6 条任务提示词入库、大纲 `{...}` 改合法骨架、L1/L2 v2 灰度——都要新增迁移并切版本，属独立灰度批次（工具 `ops/prompt-l1-rollout.ts` 已就位） |
| P2-4 | 撤回 | 复核发现盲评页已有「本批进度 / 累计已评 / 点估计 / Wilson / n」 |
| P2-5 | 未做 | 迁移回滚工具：需要逐迁移声明「可安全回滚」并复核删表顺序，风险高于收益，暂以「升级前自动整库备份」为唯一退路 |
| P2-6 | 未做 | 风格卡接管提示：UI 无 prompt-kit 依赖（该包引 `node:crypto`，不能进浏览器），要做需把 overrides 摘要移到 `shared-types`；为避免两处手抄漂移，本批不做 |

### 本批真实抓到的回归

跑全量 `test:unit` 时才发现 `registry.contract.test.ts` 失败：上一批新增的 6 个错误码
（`E_TEMPLATE_VAR_REQUIRED` / `E_TEMPLATE_VAR_UNKNOWN` / `E_JSON_MISSING|TRUNCATED|INVALID|SHAPE`）
没有登记进 `ERROR_CODES`。此前只跑分包测试，没覆盖到跨包契约测试——已补登记并全绿。
这正是 P1-B（一键全量入口）存在的理由。
