# S2-DATA-01 备份 / 恢复 / 删除 / 升级迁移（FR-17 完整）

> 对应 PRD **FR-17**；交付日期 2026-10-22。
> 代码：`packages/storage/src/backup.ts`（加密/踢连接）、`packages/storage/src/backup-store.ts`、`packages/server/src/backup/runtime.ts`、`packages/server/src/routes/backup.route.ts`。

## 1. 一句话

备份做成**可恢复、可校验、可轮转**的闭环：每日保留 7 份 FIFO；默认不加密、可选 AES-256-GCM 加密包；恢复前自动踢目标库连接、校验 sha256、解密临时明文必删；全库清空前强制备份。

## 2. 口径与实现

| 项 | 口径 |
|---|---|
| 备份格式 | `pg_dump -Fc`（`--no-owner --no-privileges`），落 `data/backups/`，`backups` 表记账（path/size/kind/schema_version/encrypted/sha256） |
| 类型 | `manual / daily / pre_upgrade / pre_delete` |
| 每日保留 | 只留 **7 份 daily**：按 `created_at` 升序删最旧（文件 + 账本同步删），支持注入 `now`（FakeClock） |
| 加密 | `{encrypt:true}` 必须给口令；AES-256-GCM + scrypt，格式 `NVL1｜salt(16)｜iv(12)｜ciphertext｜tag(16)`；流式处理，不整包进内存 |
| 恢复 | sha256 校验 → 踢目标库连接（`datname = current_database()`，排除自身 pid）→ `pg_restore --clean --if-exists`；加密包先解密到临时目录，**成功/失败都删临时目录** |
| 全库清空 | `{confirm:'清空'}` → 先 `pre_delete` 备份 → TRUNCATE 全部业务表（**保留 schema_migrations / schema_meta / backups / audit_log**） |
| 升级 | `applyMigrations` 与 `ops/db-migrate` 的 `beforeUpgrade` 强制 `pg_dump -Fc` 并写 backups（EX-14）；回滚 = 用该备份 restore |

## 3. 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/backup` | `{kind?, encrypt?, passphrase?, label?}` → 201 备份记录（加密包路径 `.dump.enc`） |
| GET | `/backups` | 最近 50 份（倒序） |
| POST | `/restore` | `{backupId, passphrase?}` → `{restored, terminatedConnections}`；错口令 422 `E_BACKUP_DECRYPT`，校验失败 409 `E_BACKUP_CHECKSUM` |
| POST | `/data/purge` | `{confirm:'清空'}` → 先备份再清空，返回 `{purged, backupId}` |

## 4. 验收实证

**① 保留策略**（`packages/server/src/backup/retention.integration.test.ts`，真库 + FakeClock）：

| 断言 | 结果 |
|---|---|
| 连续 8 天 daily → 账本 7 行；第 1 天文件已删、行已删；第 2–8 天文件与行都在；顺序正确 | ✅ |

**②③④⑤ 真实 dump/restore**（`packages/server/src/backup/restore.integration.test.ts`，独立库 `novel_agent_bak_*`，测后 DROP）：

| 断言 | 结果 |
|---|---|
| ② 不加密备份 → 删光章节与用量 → restore → 章节/版本/用量三项行数与备份时一致 | ✅ |
| ④ 持有一个目标库连接 → restore 自动踢除（terminated ≥1）；另一个库的连接仍可用 | ✅ |
| ③ `{encrypt:true}` 产出 `.dump.enc`；错口令 422 且**原库数据未被改动**；临时目录无 `novel-restore-*` 残留；正确口令恢复成功 | ✅ |
| ⑤ `purgeAll` 先备份再清空（业务表清空、账本保留），随后可从该备份完整恢复 | ✅ |

**实现中修掉的两个真问题**：
1. **恢复会把 backups 账本回滚到 dump 时点** → 恢复前快照账本、恢复后 `restoreRows` 写回（否则刚用的备份下次就「不存在」）。
2. **purge 会删掉刚生成的备份记录** → 清空时保留 `backups/audit_log` 等账本表。
3. 加密包解密失败时临时目录残留 → 解密失败也 `rm(tmpDir)`。

全量：`pnpm build` 通过；`pnpm test` 全绿（新增 1 + 4 例 + 加密单测 2 例）。

## 5. 已知限制

1. **⑦ 1GB 库 dump ≤90s / restore ≤180s 未实测**：需要 S2-INF-01 的造库脚本与独立磁盘基准；当前只验证功能正确性（测试库为小数据量）。
2. **每日备份没有内置调度器**：`POST /backup {kind:'daily'}` 由外部 cron/启动任务触发（保留策略在每次 daily 备份后执行）。桌面端打包时应在启动序注册。
3. 恢复是**整库维护操作**：会踢掉本服务连接（含连接池），恢复期间服务短暂不可用；多实例部署需先停写。
4. 加密使用 scrypt 默认参数 + AES-256-GCM；口令强度由用户负责，未做口令强度校验。
5. 删除作品是**真删除**（物理删 `works` 行，关联数据由外键级联清除，不可恢复），**不做 `pre_delete` 整库备份**（作者反馈：不想被备份拖慢）；不可恢复由界面二次确认与「先导出留底」提示承担。`pre_delete` 只保留给全库级清空（`POST /data/purge`），走既有 `dumpDatabase`，未强制加密；如需加密删除前备份，后续接 `encrypt/passphrase` 参数。
