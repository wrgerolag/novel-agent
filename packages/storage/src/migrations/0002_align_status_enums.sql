-- 0002_align_status_enums.sql
-- down: 把两条 CHECK 恢复为 0001 的取值集合（works 含 paused；chapters 含 revised/archived）
--
-- 目的：状态枚举的**唯一事实源是 PRD §9.2–9.5 与架构 §9.1**，0001 建表时的取值是本轮拟定的近似，
-- 现按 PRD 精确对齐（S1-DATA-02 状态机落地的前置条件）。
--
-- works（PRD 9.2）：草稿/规划中/创作中/已完成/已归档  —— 删除 'paused'
--   「暂停」是**创作中的操作**，不是独立状态；把它做成状态会让「暂停后能否改纲」这类判定出现两套口径。
-- chapters（PRD 9.3）：未生成/生成中/草稿/待审/已采纳/失败 —— 删除 'revised'/'archived'，新增 'review'/'failed'
--   「修订」产出的是新版本（chapter_versions），章节状态不因此改变；'archived' 语义由 works 归档承担。
--
-- 口径：本迁移**不改 schema_version**（表数/列不变，仅枚举取值对齐），故 SCHEMA_VERSION 仍为 1。
ALTER TABLE works DROP CONSTRAINT works_status_check;
ALTER TABLE works ADD CONSTRAINT works_status_check
  CHECK (status IN ('draft', 'planning', 'writing', 'completed', 'archived'));

ALTER TABLE chapters DROP CONSTRAINT chapters_status_check;
ALTER TABLE chapters ADD CONSTRAINT chapters_status_check
  CHECK (status IN ('planned', 'generating', 'draft', 'review', 'adopted', 'failed'));
