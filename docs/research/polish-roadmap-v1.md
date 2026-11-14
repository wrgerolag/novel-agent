# 打磨四项 · 落地路线（v1，2026-11-14）

来源：《全链路打磨审查》§6 里刻意留白的四项。原则：**每一项都拆成可独立验收的小步，每步都能单独回滚**，
不出现「改一半、既不能用也退不回」的中间态。

---

## 1. P1-C 巨型文件拆分

现状（行数）：`authoring/runtime.ts` 6602、`chapter/runtime.ts` 5848、`storage/authoring/pg-store.ts` 5071、
`ui/WorkspacePage.tsx` 3961、`ui/api/client.ts` 2789。

**路线（一次一个自包含流程，不做整文件搬移）**

| 阶段 | 目标 | 判据 |
|---|---|---|
| C1（已完成） | `topUpChapterWords` → `chapter/word-topup.ts`，依赖显式化 | 5 例单测；runtime 减 ~80 行 |
| C2 | `chapter/runtime` 的「自动修订闭环」→ `chapter/auto-revise.ts`（入参显式：gateway/阈值/复检函数） | 行为不变（既有集成测试绿）+ 新增「高原期截停」纯函数测试 |
| C3 | **完成（2026-11-14 续批 3）** | ref_parse 任务体搬出 → `authoring/ref-ingest.ts`（四道关失败语义显式化：解析失败/超限 E_REF_TOO_LARGE/无嵌入只告警/向量失败 markFailed 重抛/画像降级只告警），runtime 任务体变 25 行委托；`MAX_REF_WORDS` 随迁（唯一事实源）；7 例覆盖每道关。runtime 减 ~50 行 |
| C4 | **完成（2026-11-14 续批 4）** | `authoring/pg-store.ts` 5077 行 → 两层：`pg-store-mappers.ts` **1191 行**（86 条纯映射：Row 接口/行映射函数/列白名单，零 SQL）+ `pg-store.ts` **3999 行**（16 个 SQL 助手 + `createAuthoringStore`）。切分用 TS 编译器 API 按顶层语句逐字搬运（`getFullStart/getEnd` 无缝分割），写盘前双重校验：①语句拼回 === 原文件 ②归一化内容行集合逐行相等（零丢失、零改动；`export ` 前缀与 import 重排是仅有的文本差异）。`parseOutlineVolumes`/`resolveVolumeNo` 从 pg-store re-export 保持测试导入路径不变。中途踩坑：行号/花括号启发式会被字符串与多行签名骗到（见当日记忆坑 14），换编译器 API 后一次通过。**改映射函数与改 SQL 从此不挤同一个 review diff** |
| C5 | **完成（2026-11-14 续批 5）** | `WorkspacePage` 4019 → **3486 行**；智能体面板（检查点/流水线/上下文/版本四 Tab，552 行 JSX）逐字搬出 → `features/GenerationPanel.tsx`（743 行，含面板专用 helper：AI 文风标签表/phaseLabel/versionOriginLabel），`features/generation-shared.ts`（41 行：GenerationFailure/failureFrom/failureActionLabel/issueKey——页面与面板共用，避免反向导入成环）。**71 个 props 全显式**（调用点 props 由面板接口单一派生，防手抄漏项）；组件无业务状态，WorkspacePage 仍是唯一事实源。坑见当日记忆 15/16。验收行数未到 3000 以下：面板只有 552 行 JSX、其余是页面必备的章节树/编辑器/批量栏逻辑，再拆要等 C4 式的「树面板」抽件，收益递减、本路线不再追 |

**风险控制**：每阶段单独提交、单独跑全量单测；C4 必须逐字比对搬迁前后的 SQL 字符串（`git diff` 只允许出现移动）。

---

## 2. P1-D `parseJsonColumn<T>()` 收口类型逃逸

现状：`as unknown as` 119 处，集中在 `chapter/runtime.ts`(25)、`authoring/runtime.ts`(9)、各 pg store 的行映射。

**路线**

| 阶段 | 目标 |
|---|---|
| D1 | `storage` 增加 `lib/json-column.ts`：`parseJsonColumn<T>(value, guard, fallback)` —— 明确「null/空串/形状不符」三种回落，并带一次 `warn` 回调 |
| D2 | 先改 `generations` 一族 jsonb（`context_manifest_json` / `stage_timings_json` / `prompt_versions_json`），因为这三列有真实消费者 |
| D3 | 再改 `works.pipeline_json` / `work_settings` / `refs.profiles` |
| D4 | **完成（2026-11-14 续批 3）** | server 非测试代码的 `as unknown as` 从 41 处收到 **1 处**（`retrieval-plan.ts` 的 NodeJS timer `unref` 平台桥，属另一类、有注释）。41 处「强类型实现 → 松散 `Record<string, unknown>` 接口面」的边界桥统一收口到 `lib/as-record.ts`（`asRecord` / `asRecordOrNull` / `asRecords`，文件头写明为什么不改强类型接口面）；`grep asRecord` 即可审计全部桥点 |

**判据**：`grep -c "as unknown as"` 从 119 降到 <40；每处替换都有对应 guard 的单测。

---

## 3. P2-3 提示词三项

| 子项 | 做法 | 回滚 |
|---|---|---|
| 3a 六条任务提示词入库 | 迁移 `0070` 播种 `T.*` 六个 key（内容与代码常量逐字一致），注册表 `source` 从 `code` 翻成 `db`，`ops:verify-prompt-registry` 期望从 21 变 27 | 删版本行即回落常量（`-- +down` 可执行） |
| 3b 大纲 `{...}` 改合法骨架 | 改 4 个内置常量 + 迁移 `0071` 为新版本并切 current；先切 `L4.outline` / `L4.outline_candidates`（规划期生效），修订/展开两版先入库不切 | 设置页版本历史一键回滚 |
| 3c L1 / L2 v2 灰度 | 已有 `ops/prompt-l1-rollout.ts`：先按作品灰度，观察 3 章再全量 | 同命令 `--rollback` |

**顺序**：3a → 3b → 3c。3a 是纯搬运、行为逐字不变；3b 会改变模型输出纪律（变好但需观察）；3c 最后做，因为它影响所有作品。

---

## 4. P2-5 / P2-6

**4a 迁移回滚工具**

- 迁移文件里用机器可读块声明可回滚：

  ```sql
  -- +down
  DELETE FROM prompt_versions WHERE ...;
  -- -down
  ```

- `ops/db-rollback.ts`：
  - 无参数 → 列出「已应用且带 +down 块」的迁移（默认只看最近 5 条）；
  - `--to=<version_no>` → 打印将要执行的 SQL 与受影响行数预估（**dry-run 默认**）；
  - `--execute --yes` → 在单事务里依次执行，失败整体回滚；执行前强制 `db:backup`。
- 判据：`0068/0069/0070` 三条 prompt 迁移带 down 块；工具在 5433 测试库上演练通过。

**4b 风格卡接管提示**

- 把「这张卡接管哪些 L2 口径、压掉几条 L5」的**摘要**放进 `shared-types`（浏览器安全，无 node 依赖）；
- `prompt-kit` 用测试断言摘要与 `STYLE_PRESETS[i].overrides` 完全一致（防两处手抄漂移）；
- 设置页在风格卡选择器下显示一行：「已接管：句长 / 对话占比 / 比喻密度；压掉 3 条负面清单」。
- 判据：一致性测试绿；切换风格卡时提示文案随之变化。

---

## 执行顺序与验收

1. **4b**（最独立、最小）→ 2. **3a**（纯搬运，可验证逐字一致）→ 3. **4a**（工具 + down 块，为 3b 兜底）
→ 4. **3b**（依赖 4a 的回滚能力）→ 5. **P1-D D1/D2**（先收口最常用的三列）→ 6. **P1-C C2**。

每步完成后跑：`pnpm lint` → `pnpm test:unit` → 相关集成测试（如需）→ `pnpm build`。

---

## 施工记录（2026-11-14 当日）

| 项 | 状态 | 证据 |
|---|---|---|
| 4b 风格卡接管提示 | **完成** | `shared-types/style-preset-overrides.ts`（12 卡摘要 + `stylePresetOverrideHint`）；prompt-kit 一致性测试 3 例；UI `SettingsPage` 显示提示行（`data-testid="style-preset-overrides"`）；`ui/lib/style-presets.test.ts` 2 例守 id 对齐 |
| 3a 六条任务提示词入库 | **完成** | 迁移 `0070_prompt_task_prompts.sql`（内容逐字取自常量，生成器 `tmp/gen-0070.ts`）；注册表 6 条 source 翻成 `db`；`variable-contracts` 对 T.* 关闭占位符（连已知变量都拒——这些文案不渲染）；`task-prompt-seed.parity.test.ts` 3 例；dev 库实测 27/27（`ops:verify-prompt-registry` ok） |
| 4a 迁移回滚工具 | **完成** | `ops/db-rollback.ts`（dry-run 默认 / `--execute --yes` / 先备份 / 单事务单连接）+ `storage/migrations/down-block.ts` 解析器 8 例；**在 dev 上真实演练一轮**：回滚 0070 → 库回 69 → 重新迁移 → 回到 70，`verify-prompt-registry` 两次都给出正确判读 |
| 3b 大纲 `{...}` 改骨架 | **降级为不做** | 复核：`{...}` 出现在「输出形状说明」的示例里，是给模型看的骨架示意，不是会进 prompt 的数据占位符；改 4 个模板=重发 4 个版本+切 current，影响进行中的书，收益<风险。撤回该项 |
| 3c L1/L2 v2 灰度 | **待作者决策** | 工具与版本都已就位（`ops/prompt-l1-rollout.ts`，库内 cur=v1/max=v2）。切与不切是文风口味决定，需要作者选一部作品灰度观察 3 章，不宜由工具代做 |
| P1-D D1+D2 | **完成（D2 只收口 generations 一族）** | `storage/lib/json-column.ts`（`parseJsonColumn` + 3 个守卫，6 例）；`chapter-store/pg-store` 的 `context_manifest_json / prompt_versions_json / stage_timings_json` 三列改走守卫，形状不符回落 null。其余 113 处 `as unknown as` 留待按 D3/D4 节奏收口 |
| P1-C C2 及以后 | 未动 | 与当日其余改动同批评审会失焦；按 C2→C5 逐个独立批次做 |

### 当日踩到的三个真问题（都有据）

1. **已应用迁移的文件不能再改**：给 0068/0069 补 `-- +down` 块后 checksum 变化，`db:migrate` 按 EX-14 拒绝启动。已撤销改动；结论：**down 块只对"新迁移"生效**，历史迁移靠设置页回滚。
2. **down 块必须全注释**：裸 SQL 会被迁移执行器在 up 时真跑一遍。解析器强制剥注释并拒绝非注释行。
3. **`schema_meta.schema_version` 是粗粒度版本（恒 2）不是迁移序号**：回滚工具第一版把它写成 69，触发降级保护（>2 拒绝启动）。已修正为不碰该键，并手工把 dev 恢复为 2。

---

## 续批（2026-11-14 下午）：删作品 + 降级项续落地

| 项 | 状态 | 证据 |
|---|---|---|
| 删除作品 | **完成（软删）** | 在架原只剩《女尊，长生者的末世求生》（175 章），走 `store.softDeleteWork` 正规路径软删（row_version 乐观锁 + 解挂参考书）。**恢复**：`UPDATE works SET deleted_at=NULL, row_version=row_version+1 WHERE id='6c9b81bc-7b09-44cc-9842-813614e6c8aa';`。此前 16 部本就是历史软删，未触碰 |
| 3b 大纲骨架 | **完成（推翻前批撤回）** | 4 个大纲模板的示例行 `{"payload":{...},...}` → 合法 JSON `{"payload":{},"chapters":[]}`（refine/expand 加 `"warnings":[]`）；迁移 `0071` 重播种 4 个 key 并切 current（outline→v5 / candidates→v6 / refine→v6 / expand→v4），down 块为注释形式；`outline-migration-parity` 自动指向 0071 全绿。语义零变化，只有示例行 |
| 3c L1/L2 灰度 | **完成（能力层）** | `ops/prompt-l1-rollout.ts` 支持 `--layer=L1|L2`（L2 回滚口径=全局当前版本内容）；**临时作品上端到端演练**：L1/L2 各 rollout→rollback 成功，临时作品已软删；`prompt_versions.created_by` 只许 user/seed/import（`ops-rollout` 会被 CHECK 拒），改用 `import` |
| P1-D D3 | **完成** | `work_settings.pipeline_json`、`tasks.payload_json`、`tasks.error_message_json` 三列改走 `parseJsonColumn` 守卫（形状不符回落 null） |
| P1-C C2 | **完成（2026-11-14 续批 2）** | 「文风修订自动闭环」搬出 runtime → `chapter/auto-revise.ts`（~180 行 → 委托 17 行，依赖显式：revise/bodyOf/mergeRevision/events/scoreOf/warn）；新增 11 例覆盖三条硬约束——停止线（整章 25%/窗口 12%）、高原期（连续两轮分数不降）、采纳条件（收敛 + autoAdopt + ≤8%），外加 merge 失败保留待合并稿、错误码透传、no_gate、maxRounds 收敛到 [1,2]。runtime 减 ~165 行 |

### 续批新坑

4. `prompt_versions.created_by` 有 CHECK（user/seed/import）——运维工具写版本用 `import`，别造新枚举值。
5. `store.createWork` 返回 `{ work, settings }`，不是裸记录；演练脚本要取 `created.work.id`。
6. 一次性演练脚本失败后**必须清残留行**（createWork 已提交，不会随进程崩溃回滚）。
