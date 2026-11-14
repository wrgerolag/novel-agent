# S2-API-03 记忆文件 / 流水线配置 / 巡检 API（#57–#59）

> 对应 PRD **FR-22、FR-17.4**、ADR-22；交付日期 2026-10-22。
> 代码：`packages/server/src/chapter/pipeline.ts`、`packages/server/src/routes/chapter.route.ts`、`packages/ai-engine/src/gateway/files.ts`、迁移 `0011_audit_runs.sql`。

## 1. 一句话

补上流水线的**写侧契约**：角色能力不足时拒绝保存；记忆文件可脱敏查看、幂等刷新、可重试删除；巡检从「同步函数」升级为**可查询的运行记录**（任务 + 问题 + 约束包 hash + 跨章引用）。巡检与记忆文件操作**都不改变章节状态**。

## 2. 接口

| 方法 | 路径 | 行为 |
|---|---|---|
| GET/PUT | `/works/:id/pipeline`（#57/#61） | PUT **先校验能力位**：记忆官需 `file_reference`+`json_schema`，巡检需 `json_schema`，主笔需 `stream`；不足 → **409 `E_PIPELINE_ROLE_MISSING` 且不落库**。切主笔不动运行中任务 |
| GET | `/works/:id/memory`（#58） | `{fileId, contentHash, uploadedAt, stale, lastError, orphanFileIds, sizeBytes?}`；**fileId 首尾各 4 位、中间打码** |
| POST | `/works/:id/memory/refresh`（#58） | 异步上传「最新章之前的全书正文」（与记忆官实际输入同源）并**强制提取一次约束包** → `202 {taskId, deduped, contentHash}`；**同 contentHash 30s 内复用同一 taskId**；成功/失败都写 `audit_log` |
| DELETE | `/works/:id/memory/file`（#58） | 尽力删远端（含 orphan）；失败 → **502 `E_MEMORY_FILE_FAILED`**，但**本地 active 登记仍清空**，失败 id 留在 `orphanFileIds` 供重试 |
| POST | `/works/:id/audits`（#59） | 建任务 + 运行记录 → `202 {auditId, taskId, status}`；`scope` 只支持 `fullbook`；`fromChapter ≤ toChapter` |
| GET | `/audits/:id?work_id=`（#59） | `{audit:{status,fromChapter,toChapter,issueCount,constraintBundleHash,crossChapterRefs,summary,modelName,costMicro,...}, issues:[...]}` |

## 3. 关键口径

1. **能力位是保存闸门，不是提示**：`PUT /pipeline` 校验失败时**没有任何字段被写入**（先 `normalizePipelineConfig`＋`assertRoleCapabilities`，再 `putPipeline`）。
2. **fileId 永不原文返回**：`GET /memory` 与 `audit_log` 都只出现 `file0****abcd` 形式；Key 明文不入响应（Key 只在网关内存中取用）。
3. **刷新的幂等轴是内容**：`sha256(全书正文)` 写入 `tasks.payload_json.contentHash`；30s 内同 hash 直接复用 taskId（查询 `payload_json->>'contentHash'`，不新增字段）。
4. **刷新失败不污染旧登记语义**：上传失败 → 原登记保留、`status='stale'`、`lastError` 有值；任务失败 + `audit_log(status=failed)`。
5. **删除失败的「清空」语义**：`fileId` 置空（UI 视为未绑定），失败 id 全部进 `orphanFileIds`；再次 DELETE 只重试 orphan，成功后登记整体清空。
6. **巡检只追加问题**：`consistency_issues(audit_run_id=...)`，从不 UPDATE `chapters`；`GET /audits/{id}` 的 `crossChapterRefs` = 问题 `chapterNo` 去重升序。
7. **约束包追溯**：显式 `chapterId` 优先；否则按 `toChapter` 反查该章 `chapter_meta.constraint_bundle_hash`。
8. **删除作品钩子**：`onWorkDeleted` 尽力清远端；失败只 warn，**不阻断真删除**。作品行与设置行都已被物理删除，钩子改用删除事务给出的快照（`memory_file_json` + 记忆官型号）解析文件适配器；真删路径无法回写 orphan 登记，失败项只写日志留痕。

## 4. 落库

- `audit_runs`：任务、范围、状态、问题数、约束包 hash、跨章引用、模型、成本、耗时（迁移 `0011`）。
- `consistency_issues.audit_run_id`：巡检产出与运行的绑定（迁移 `0011`）。
- `works.memory_file_json`：`{fileId, contentHash, uploadedAt, sizeBytes, status, lastError, orphanFileIds}`（S2-AI-06 已有结构，本次补 `sizeBytes` 与删除失败的兜底写入）。
- `audit_log`：`memory_file_refresh` / `memory_file_delete`（actor=system，detail 不含正文与完整 file-id）。
- `tasks`：`type='memory_refresh'` / `type='audit'`，各 1 个 step；失败走 `failStep + status=failed`。

## 5. 文件适配器

- 真实实现：`createOpenAiCompatibleFileAdapter({baseUrl, apiKey})`
  - 上传 `POST {baseUrl}/files`（multipart：`file` + `purpose=file-extract`）
  - 删除 `DELETE {baseUrl}/files/{id}`（404 视为已删除）
- 装配口径（2026-10-29 改）：**测试注入优先，生产一律按记忆官模型配置自动装配**——包括自动记忆阶段（`runMemory`）。
  此前自动记忆阶段只在注入了 `fileAdapter` 时才拿得到适配器，而生产从不注入，于是
  「写完新章 fileId 仍是旧的」：记忆官与检察官带的都是最后一次手动刷新时的全书。
  现在每次记忆调用都会比对 `contentHash`，正文没变不重传（幂等），变了才删旧传新。
  **连带成本后果**：file 一旦真的挂上，记忆官每次调用都按全书 token 计费（Qwen 官方：上传/存储免费，但每次调用把引用文件全文计入输入），
  这条正是 `memoryCostCapMicro`（默认 0.30 元/次）要拦的场景；此前账面偏低是因为根本没带 file。
- **跨厂商守卫**：`memory_file_json` 新增登记 `provider` / `baseUrl`，巡检前用 `resolveAuditFileId`（`chapter/audit-file.ts`）
  比对检察官端点原点（协议+主机+端口）：不同源就**不带 file-id** 并留一条 warn，检察官退回"只看窗口"。
  理由：file-id 只在上传方账号内有意义，记忆官在阿里、检察官在智谱时带上它 = 每次巡检必然失败并记 `E_AUDIT_SKIPPED`。
  老数据没登记 baseUrl、或测试注入网关没有 baseUrl → 判同源，保留原行为，不因信息缺失削弱功能。
- 已知限制：厂商字段差异（purpose 取值、file 读取方式）尚未按 POC-07 真机核对。
- 已知限制：清理远端文件时用的是**当前**记忆官配置的适配器；若上传后换了记忆官厂商，旧 file-id 只能进 `orphanFileIds` 等人工处理。

## 6. 验收实证（`packages/server/src/chapter/api-03.integration.test.ts`，真库 PG 5433 + FakeProvider）

| 断言 | 结果 |
|---|---|
| 记忆官绑无 `file_reference` 模型 → 409 `E_PIPELINE_ROLE_MISSING`，再读配置仍为 null（**未落库**） | ✅ |
| 三角色能力齐备 → 200；PUT 后运行中任务 status 仍 `running` | ✅ |
| `GET /memory`：`file-abcdefgh12345678` → `file****5678`，stale/orphan 正确，响应不含 Key 与正文 | ✅ |
| `POST /memory/refresh` 两次（30s 内）→ 同一 taskId、第二次 `deduped:true`；上传 1 次；`audit_log(status=ok)`；task `completed` | ✅ |
| `DELETE /memory/file` 远端失败 → 502 `E_MEMORY_FILE_FAILED`；GET 显示 `fileId=null`、`stale=true`、orphan 保留；恢复后重试 200 且登记清空 | ✅ |
| `POST /audits{1..2}` → 202；GET `/audits/{id}`：`issueCount=1`、`constraintBundleHash=aaaa…`、`crossChapterRefs=[2]`、`detector=fullbook_llm`；章节状态不变 | ✅ |
| 删除作品钩子：远端失败不抛错、orphan 登记；恢复后清理成功、登记为 null | ✅ |
| `POST /audits` 缺 `fromChapter` → 400 | ✅ |

全量：`pnpm build` 通过；`pnpm test` 全绿（新增本文件 8 例；表数断言 54→55）。

## 7. 已知限制

1. 记忆刷新上传的是「最新章之前」的全书正文（与记忆官输入一致，避免双重上传）；超长书受 `maxChars=1,000,000` 截断（超出部分不参与记忆）。第 1 章没有前文时刷新返回 409（记忆官只用本地摘要）。
2. 巡检窗口上限 12 万字（沿用 S2-AI-06），全书超长时**分段送检仍未实现**。**2026-10-29 修掉一个真缺陷**：原先 `getBookText(uptoChapterNo, maxChars=120_000)` 从第 1 章往后截断，超过约 40 章的书，默认窗口（最近 `auditEvery` 章）整段落空，`sliceBook` 兜底于是把**开头 4 万字**当成"当前稿"送给巡检官（长书的自动巡检一直在检开头，账面还显得便宜）。现在按 `[fromChapterNo, uptoChapterNo]` 区间取文（`storage/chapter-store` 的 `getBookText` 新增 `fromChapterNo`），回归用例见 `packages/server/src/chapter/pipeline.integration.test.ts` 的「长书巡检」。**仍未做**：单次请求超过 12 万字符的长范围（如手动巡检 1–1000 章）依旧只送得进前 12 万字符，需要分段送检 + 结果合并。
3. 巡检超时已不再是 45 秒写死：`resolveAuditTimeoutMs` 读该模型 `capabilities.timeout_ms`（夹 10 秒–10 分钟，未配置仍为 45 秒）。注意**超时分支把 usage 记 0**，云端可能仍按输入计费，成本看板对超时那次会少记。
3. `audit_runs` 只记录**手动 API 巡检**；自动巡检（采纳后触发）仍写 `events(fullbook_audit)`，未建运行记录（S2-UI-04 若需统一列表，可在后续补 auto run）。
4. file-id 协议与厂商差异待 POC-07 真机核对。
