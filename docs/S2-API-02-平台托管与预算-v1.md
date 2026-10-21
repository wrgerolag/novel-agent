# S2-API-02 平台托管 · 9 类任务路由 · 预算与计价（v1）

> 对应任务：`S2-API-02`（PRD FR-14 / FR-22 的前置）
> 完成日期：2026-10-21 · 验证：`pnpm build` 通过；`pnpm test` 62 文件 / 508 通过 + 1 skipped

## 1. 交付内容

| 能力 | 落点 | 说明 |
|---|---|---|
| 9 类任务主备路由 | 迁移已有 `model_routes` + `storage.repository.ports.ModelRoutesRepository` + `server/models/resolver.ts` | 类型常量在 `@novel/shared-types` 的 `MODEL_TASK_TYPES`（唯一事实源，UI 同源）：`outline / chapter_write / consistency_check / embedding / summary / revise / memory_extract / writer / fullbook_audit` |
| 平台托管 | `config.platformKeys` + `resolver.keyFor` | Key 来自 `NOVEL_PLATFORM_KEY`（通用）或 `NOVEL_PLATFORM_KEY_<PROVIDER>`；`mode='platform'` 时**用户无需填 Key**，服务端内存取用，任何响应不含明文 |
| 计价 | `ai-engine/meter/pricing.ts` | `cost_micro = round(missIn/1e6×in + hitIn/1e6×hit + out/1e6×out)`，全程 `bigint`；缓存命中价缺失按未命中价（保守上界）；峰谷按本地时间窗口（支持跨零点） |
| 预算 | `ai-engine/policies/budget.ts` + `server/budget/guard.ts` | 80%/100% 各告警一次（`budgets.alert_*_sent` 原子置位）；`action=pause` 且预计将超 → 409 `E_BUDGET_EXCEEDED`；**不取消正在跑的章** |
| 记忆官单次上限 | `memoryCostCapDecision` + `BudgetGuard.memoryCostCapMicro()` | 默认 0.30 元；超限不发请求，返回 `E_MEMORY_DEGRADED` + 「切 checkpoint」提示（供 S2-AI-06 调用） |
| 用量聚合 | `UsageLedgerRepository.aggregate / aggregateByRole / aggregateByModel` | 预算判定与成本看板**同一算法**（避免两套口径） |
| API | `/works/{id}/budget`（GET/PUT）、`/works/{id}/usage`、`/models/routes`（GET/PUT）、`/models/prices`（GET/PUT） | 微元一律字符串；`limitYuan` 可替代 `limitMicro` 输入 |
| SSE | `meta.budget`、`cost.byRole/cache/cumulativeMicro/budgetPct`、新增 `budget` 帧 | 告警首次触发时推 `{alerts:[{threshold,pct}], ...budget}` |
| 价目初始化 | `ops/seed-prices.ts`（`pnpm prices:seed --target=test`） | 参考价**必须按官方定价页核对**后再用于真实成本统计 |

## 2. 关键设计决定

1. **路由优先于全局优先级**：显式配置的任务路由（主 → 备）排在候选最前，其次才按模式偏好与 `priority`；`writer ↔ chapter_write`、`fullbook_audit ↔ consistency_check` 互为别名，避免只配一侧就掉到全局兜底。
2. **候选列表而非单模型**：`resolveChatCandidates` 直接给 S2-AI-01 故障切换用，切换逻辑不再自己判断「谁是备用」。
3. **预算只在「发起新任务」处阻断**：已完成的章与运行中的任务不受影响，符合 PRD「超限暂停保留进度」。
4. **告警幂等靠数据库行锁语义**：`UPDATE ... WHERE flag=false RETURNING`，并发请求只有一个能拿到行；同时写 `events(name='budget_alert')` 供审计。
5. **预算额度变更重置告警标记**：提高额度后能再次在 80%/100% 告警。
6. **无价目表不假装有成本**：`cost_micro=0` 只记 token（PRD 13.2），看板应显示「未配置价格」。

## 3. 已知限制

1. 峰谷窗口按**服务器本地时间**判定；售卖/多时区前需给 `price_table` 增加显式时区字段。
2. `platformKeys` 来自环境变量，尚无管理界面（平台自用场景够用；对外开放需改为服务端密钥服务）。
3. `resolveEmbeddingModel` 已提供但档案/参考书链路仍走设置页的 embedding 配置，统一留到 S2-AI-06。
4. 预算「预计将超」目前只用调用方传入的 `estimatedMicro`（章节链路暂未传，等价于只按已用额度判定）；接入上下文 token 估算后误差可进一步收敛。
5. 巡检/记忆角色的成本上限与降级矩阵由 S2-AI-06 落地，本任务只提供策略函数与闸门。
