# packages/storage/src/drivers/ — 基础设施驱动唯一驻地（ADR-21）

本目录（以及全族 `src/drivers/**`，Redis 适配见 `src/redis/`）是**整个 monorepo 中唯一允许 import 以下包的地方**：

- `pg`
- `drizzle-orm`
- `ioredis`
- `better-sqlite3`

`server` / `ai-engine` / `core-domain` 一律不得 import 上述驱动（架构 §3.2 规则⑤，
由根 `.dependency-cruiser.cjs` 的 `no-infra-drivers-in-business-layers` 规则在 CI 断言）。
这条缝是 S3 嵌入式模式（ADR-21）可低成本切换的前提：替换驱动只需改这一层。

## 文件清单与归属

| 文件 | 职责 | 归属任务 |
|---|---|---|
| `pg/pool.ts` | 连接池（max=10、application_name='novel-agent'，AR-11） | **S1-INF-02（已落地）** |
| `pg/probe.ts` | PgProbe：ping/listenAddresses/extensions/connectionCount（§3.4 数据库 seam 生产实现） | **S1-INF-02（已落地）** |
| `pg/unit-of-work.ts` | 事务边界（`UnitOfWork.run()`） | S1-DATA-02 |
| `pg/capabilities.ts` | `StorageCapabilities` 探测（pgvector / pg_trgm 可用性） | S1-DATA-01 |

> Redis 适配器（ADR-20 三职责）的接口同样只经存储层对外暴露，业务层不得直接 import
> `ioredis`；其源码目录以架构 §4 的 `src/redis/` 清单为准（探针已随 S1-INF-02 落地）。
