# migrations/ — SQL 迁移目录

- 文件按文件名排序执行（`0000_extensions.sql` → `0001_*.sql` …），由 `src/migrator.ts`
  逐条在**独立事务**内应用并写入 `schema_migrations` 账本（EX-14）。
- 骨架期（S1-INF-02）为空目录；首份迁移 `0000_extensions.sql`
  （`vector` / `pg_trgm` / `pgcrypto`，架构 §6.1）由 S1-DATA-01 落地。
- 已应用文件的 checksum 被篡改 → 启动拒绝（§11「可维护」硬口径）。
