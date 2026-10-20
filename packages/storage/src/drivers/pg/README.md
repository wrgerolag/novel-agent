# packages/storage/src/drivers/ — 基础设施驱动唯一驻地（ADR-21）

本目录（以及全族 `src/drivers/**`）是**整个 monorepo 中唯一允许 import 以下包的地方**：

- `pg`
- `drizzle-orm`
- `ioredis`
- `better-sqlite3`

`server` / `ai-engine` / `core-domain` 一律不得 import 上述驱动（架构 §3.2 规则⑤，
由根 `.dependency-cruiser.cjs` 的 `no-infra-drivers-in-business-layers` 规则在 CI 断言）。
这条缝是 S3 嵌入式模式（ADR-21）可低成本切换的前提：替换驱动只需改这一层。

## 规划文件（架构 §4，S1-DATA-01 起落地）

- `pool.ts` — pg 连接池（容量、超时、`pool.on('error')` 监听）
- `unit-of-work.ts` — 事务边界（`UnitOfWork.run()`）
- `capabilities.ts` — `StorageCapabilities` 探测（pgvector / pg_trgm 可用性）

> Redis 适配器接口同样只经存储层对外暴露（ADR-20 三职责），业务层不得直接 import
> `ioredis`；其源码目录归属以架构 §4 的 `src/redis/` 清单为准，实现时与规则⑤口径对齐。
