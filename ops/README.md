# ops/ — 运维脚本（不进安装包；开发者与本机运维用）

归属任务：**S1-INF-03**（建库/扩展/一键启动/健康检查）。架构 §4 规划内容：

| 脚本 | 职责 | 状态 |
|---|---|---|
| `pnpm db:init`（ops/db-init.ts） | 幂等建库 novel_agent/_test/_e2e + 逐库 CREATE EXTENSION vector/pg_trgm/pgcrypto；白名单纪律（绝不触碰 postgres/llm_helper/ashare_fund*） | **已落地** |
| `pnpm dev-up`（ops/dev-up.ts） | 一键启动序：探测 PG（维护库）→ **db:init（幂等）** → 迁移（同 server 同源）→ 探测/拉起 Redis（8.6.3 锁定路径 + 本 conf）+ AOF 断言 → detached 起服务 → 等 /doctor → healthcheck（退出码透传） | **已落地** |
| `pnpm dev-down`（ops/dev-down.ts） | 停 dev-up 拉起的服务与 Redis（只停 pidfile 记录的 PID；架构未列，运维卫生附赠） | **已落地** |
| `pnpm healthcheck`（ops/healthcheck.ts） | /doctor 命令行壳（同一份 JSON、同一判据；退出码 0/1） | **已落地（S1-INF-02）** |
| `pnpm ops:aof-smoke`（ops/redis-aof-smoke.ts） | INFO persistence 断言 aof_enabled:1 + SET→kill -9→**等端口释放**→重启→键仍在冒烟（ADR-20 问题 6） | **已落地** |
| `pnpm ops:reindex-vectors`（ops/reindex-vectors.ts） | 维度不一致闸门：schema_meta.vector_dim 与 chunk_vec.embedding 不符 → 明确拒绝（判定逻辑在 `lib/vector-dim.ts`，有单测；全量重算归 S2，ADR-05） | **已落地（闸门）** |
| `redis-dev.conf` | 开发实例独立配置：appendonly yes / everysec / dir 指向项目外临时目录 / dbfilename redis-dev.rdb；**绝不使用安装目录 redis.conf** | **已落地** |
| `lib/db-init.ts` | 建库/建扩展核心实现（db-init 命令行与 dev-up 共用，避免 import 副作用） | 已落地 |
| `lib/vector-dim.ts` | 维度一致性纯判定（可单测） | 已落地 |
| `lib/redis-dev.ts` | Redis 8.6.3 绝对路径锁定（PATH 3.0.504 是陷阱）+ conf 生成/pidfile 管理/停机等待 | 已落地 |
| `lib/db-allowlist.ts` | 库名白名单守卫（受保护库显式拒绝） | 已落地 |
| `db-test-cluster.{sh\|ts}` | 5433 独立测试集群（initdb；C1/C2 唯一「真停」对象） | S1-QA-01 |
| `db-reset.{sh\|ts}` | 仅测试/开发：drop+create+migrate（guarded() 白名单断言，ADR-17） | 后续 |
| `backup.{sh\|ts}` / `restore.{sh\|ts}` | pg_dump -Fc / pg_restore --clean --if-exists + 7 份 FIFO | S2-DATA-01 |
| `bundle-pg-redis.{ps1\|ts}` | S3：PG 便携版与 Redis 二进制收进 extraResources（ADR-21） | S3 |
| `redis-rebuild.ts` | 从 PG 重建 queue:wake / queue:delayed（ADR-20） | S1-DATA-03 |
| `reindex-vectors.ts` 全量重算 | 换嵌入模型/维度时全量重算 + 重建 HNSW（ADR-05） | S2 |

> **纪律（架构 §4.5 v1.4）**：任何脚本**不得停止或修改本机 5432 的 `postgresql-x64-16`**
> （用户的 `llm_helper` / `ashare_fund` 依赖它）；「真停 / 真改配置」只能在 **5433 集群** /
> **6380 实例**上执行。Redis 二进制一律锁 8.6.3 绝对路径，脚本开头断言版本。

> **维护库说明**：`ops/db-init` 连 `postgres` 维护库**仅**用于 `CREATE DATABASE` 与
> `pg_database` 目录查询，不执行任何 DDL/DML；三个目标库名先过正白名单
> （`lib/db-allowlist.ts`），受保护库显式拒绝。
