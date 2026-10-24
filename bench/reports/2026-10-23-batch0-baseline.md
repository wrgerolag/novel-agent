# 批次 0 基线报告（施工前）

| 项 | 内容 |
|---|---|
| 执行时间 | 2026-10-23 23:17–23:31 |
| 依据 | `docs/作家视角v2-施工顺序-v1.md` 批次 0 |
| 结论 | **可以开工**（四项要求中三项完成，一项降级并附替代理由） |

---

## 1. 构建

```
pnpm build
```

- **结果：通过**，耗时 1m24s
- 产物基线（后续批次可比对的尺寸锚点）：

| 产物 | 尺寸 | gzip |
|---|---|---|
| `packages/ui/dist/assets/index-TML9r_x9.js` | 291.03 kB | 94.63 kB |
| `packages/ui/dist/assets/index-CrRjAXX4.css` | 15.05 kB | 3.72 kB |
| `packages/ui/dist/index.html` | 0.46 kB | 0.33 kB |

- 全包（prompt-kit / storage / ai-engine / server / ui / desktop / eval / e2e）tsc 与 vite 均通过。

## 2. 测试

```
pnpm test   # vitest run --passWithNoTests
```

- **结果：全部通过** — **109 文件 / 819 passed + 1 skipped（820 用例）**，耗时 214.7s
- 与历史记录（89 文件 / 649 + 1 skipped）相比增长明显，以 **109/819+1skipped** 为当前口径
- 关键套件均绿：Workspace 11 例（含 2000 章虚拟滚动、流式上屏、逐段合并）、App 无障碍 3 例（9 页 + 12 组件 axe 0 critical）、Materials / Stats / PromptManage / TaskCenter 全绿

## 3. 数据库快照

```
pnpm db:backup
```

- 产出：`D:\code\book\data\backups\manual-2026-10-23T15-19-59-595Z.dump`
- 大小 170,167 B；sha256 `a1c15177074e1d9c096add0e337a3079dd6545a493a1780e5e12791d09cc754e`
- 源库 `novel_agent`（5432）

## 4. Schema 校验

```
pnpm db:verify-schema
```

- **最终 7/7 全绿**（修复前 6/7，见下）
- 口径核对（**与旧记忆不符，已更正**）：

| 项 | 旧口径（错） | 实际口径（已核实） |
|---|---|---|
| 业务表数 | 54 | **55** |
| 含 `schema_migrations` 总数 | 55 | **56** |
| 迁移文件 / 账本行数 | 16 | **17**（0000~0016） |

> 因此施工文档批次 3 的迁移编号为 **0017**（原判断正确）；但「表数 55」的表述需改为 **56**。

---

## 5. 施工中发现并修复的问题：第 ⑥ 项长期假失败

### 现象
`pnpm db:verify-schema` 第 ⑥ 项「备份可被 pg_restore 恢复且 3 张核心表行数一致」失败，且错误信息被 `slice(0,120)` 截断，只能看到半条命令，**无法定位**。

### 定位过程
1. 手动用同样的 `pg_restore` 参数把同一份 dump 恢复到独立 probe 库 → **成功**，排除命令与参数问题；
2. 写临时诊断脚本复用 `restoreDump`（已删除 `ops/tmp-diag-restore.ts`）→ **成功**，排除产品链路问题；
3. 把脚本错误输出由截断改为输出真实 stderr → 拿到关键报错：`ERROR: schema "t1" already exists`；
4. 追查发现测试库 `novel_agent_test_main`（5433）里躺着 **6 个历史残留 schema**：`t1 / t2 / t901 / t902 / t908 / t99`（各含 48–56 张表），被整库 `pg_dump` 带进备份，恢复时与既有对象冲突。

### 根因
`ops/verify-schema.ts` 的 `resetDatabase` **只清理 `public` schema 与三个扩展**，非 public 的自定义 schema 会残留 —— 导致脚本第一次跑通过、之后每次必失败（不可重复运行）。

### 修复（两处，均只在 ops 脚本内）
1. **错误输出**：第 ⑥ 项改为输出 `stderr`/`stdout` 全文（去空白后取 300 字），不再截断半条命令；
2. **`resetDatabase` 幂等化**：改为删除**所有非系统 schema**后再 DROP/CREATE public，保证脚本可重复运行。

### 验证
连续两次 `pnpm db:verify-schema` → **均 7/7 全绿**，幂等性确认。

### 副作用处理
定位过程中创建的临时库 `novel_restore_probe`（5432）、`novel_probe_uri`（5433）**已删除**；临时诊断脚本**已删除**，未留下新垃圾。

---

## 6. 未达标项：四页截图（降级）

| 项 | 情况 |
|---|---|
| 需求 | 截图存档工作台/大纲/档案/统计四页 |
| 未执行原因 | ① 主库 `novel_agent` 当前 **works=0**（空库），截图只能反映空态，对后续 UI 批次（尤其批次 1/2）没有比对价值；② `@playwright/test` 未安装、无 Playwright 浏览器缓存，装 chromium 需数百 MB 下载 |
| 替补基线 | UI 构建产物尺寸（第 1 节）+ vitest UI 套件全绿（第 2 节，含 axe 0 critical）——行为基线已有保障 |
| 待办 | 待主库载入 fixture 数据后再截图；是否需要装 Playwright 待裁决 |

## 7. 仍然存在、需裁决的环境问题

测试库 `novel_agent_test_main`（5433）中的 6 个残留 schema **`t1 / t2 / t901 / t902 / t908 / t99` 仍在**。它们不影响当前施工（第 ⑥ 项已通过幂等清理绕过），但会持续把垃圾打进整库备份，使 dump 虚高 6 倍（约 1MB vs 主库 170KB）。清理属**不可逆删除**，需明确授权后执行。

---

## 8. 批次 0 放行结论

- 构建 ✅ / 测试 ✅ / 备份快照 ✅ / Schema 7-7 ✅ / 截图 ⬜（降级，有替补）
- **批次 0 完成，批次 1 可开工。**
- 开工前提醒：批次 1 第一件事是侦查 `PATCH /works/:id/bible/:entity/:entityId` 对 foreshadows 三列的支持度（见施工顺序文档第 8 节）。
