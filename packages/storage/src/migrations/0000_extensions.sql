-- 0000_extensions.sql
-- down: 不自动回滚。扩展由 ops/db-init 幂等安装；DROP EXTENSION vector 会连带删除 HNSW 索引与全部向量列，
--       只允许在「丢弃整库」时执行（S1-DATA-01 不做回滚脚本）。
--
-- 架构 §5.4-4：扩展必须最先建立，且版本必须在 /doctor 的 vector 项里显示。
-- vector 0.8.0 才有 hnsw.iterative_scan（ADR-05 的过滤召回依赖它），低版本会静默降级。
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 维度哨兵（ADR-05）：写入 schema_meta，ops/reindex-vectors 与 /doctor 的 vector 项比对。
-- 真正的值由 0001 的 schema_meta 种子行写入，这里只建表前的守卫不需要额外动作。
