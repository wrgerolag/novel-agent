# ops/ — 运维脚本（不进安装包；开发者与本机运维用）

归属任务：**S1-INF-03**（ops 初始化与运维脚本）。架构 §4 规划内容：

| 脚本 | 职责 |
|---|---|
| `db-init.{sh\|ts}` | 建库 novel_agent / _test / _e2e + create extension（幂等，`--dry-run` 只打印 SQL） |
| `db-test-cluster.{sh\|ts}` | 5433 独立测试集群（initdb；**C1/C2 唯一允许「真停」的对象**） |
| `redis-test-instance.{sh\|ts}` | 6380 测试实例（`--dir data/redis-test --appendonly yes`） |
| `db-reset.{sh\|ts}` | 仅测试/开发：drop+create+migrate（guarded() 白名单断言，ADR-17） |
| `dev-up.{sh\|bat}` | 一键启动序：探测 PG → 迁移 → 探测/拉起 Redis → 起服务（§11） |
| `healthcheck.ts` | `/doctor` 命令行壳（同一份 JSON，六项；退出码 0/1） |
| `backup.{sh\|ts}` / `restore.{sh\|ts}` | pg_dump -Fc / pg_restore --clean --if-exists + 7 份 FIFO |
| `bundle-pg-redis.{ps1\|ts}` | S3：PG 便携版与 Redis 二进制收进 extraResources（ADR-21） |
| `redis-rebuild.ts` | 从 PG 重建 queue:wake / queue:delayed（ADR-20） |
| `reindex-vectors.ts` | 换嵌入模型/维度时全量重算 + 重建 HNSW（ADR-05） |

> **纪律（架构 §4.5 v1.4）**：任何脚本**不得停止或修改本机 5432 的 `postgresql-x64-16`**
> （用户的 `llm_helper` / `ashare_fund` 依赖它）；「真停 / 真改配置」只能在 **5433 集群** /
> **6380 实例**上执行。
