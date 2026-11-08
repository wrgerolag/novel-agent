-- 0053_research.sql
-- down: DROP TABLE IF EXISTS research_items; DROP TABLE IF EXISTS research_batches; DROP TABLE IF EXISTS research_providers; ALTER TABLE work_settings DROP COLUMN IF EXISTS research_enabled; ALTER TABLE usage_ledger DROP CONSTRAINT IF EXISTS usage_ledger_role_check; ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_role_check CHECK (role IN ('memory', 'writer', 'auditor', 'embedding'));
--
-- 大纲查资料辅助（FR-24 / ADR-25）：可选联网事实补充。模型提查询 → 搜索取摘要 →
-- 模型蒸馏成简报 → 作者逐条裁决保留 → 采纳后注入大纲提示词。三条硬边界：
-- 默认关闭永不作闸门、只取搜索摘要不二次抓网页、结果不进参考书池（不占名额/不写 chunk_vec）。
--
-- 为什么不塞进 outline_candidate_batches：那张表是"待决策的大纲草稿"，采用即写进
-- outlines 版本链退场；查资料批是"作品级事实简报"，采纳后仍要被大纲候选/修订/展开反复读，
-- 且裁决粒度是逐条来源（research_items.kept）而非整份候选。两种生命周期混表会让 status
-- 同时承担"草稿没采用"和"简报已生效"两套含义（与 0048 拆 fusion_plans 同理）。
-- 表数 +3 = 63（research_batches / research_items / research_providers）。

CREATE TABLE IF NOT EXISTS research_batches (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id       uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  task_id       uuid REFERENCES tasks (id) ON DELETE SET NULL,
  -- 本批实际使用的搜索提供方（bing-html / baidu-html / tavily）；不加 CHECK，随适配器扩展
  provider      text NOT NULL,
  -- 合并去重后的查询串数组（模型推导 + 作者手写，上限 RESEARCH_QUERY_MAX）
  queries_json  jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- 蒸馏后的简报 {topics:[{topic,facts:[{fact,sourceIdx[],contested?}]}]}；未蒸馏为 NULL
  brief_json    jsonb,
  -- 复用指纹（需求 + 题材 + 父纲 id + 查询集 + provider）；相同且已采纳时不重复烧钱
  fingerprint   text,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'adopted', 'expired')),
  adopted_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'adopted' OR adopted_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS research_batches_work_latest_idx
  ON research_batches (work_id, created_at DESC);
-- 复用判定只查"已采纳且指纹相同"的那一批
CREATE INDEX IF NOT EXISTS research_batches_adopted_fingerprint_idx
  ON research_batches (work_id, fingerprint)
  WHERE status = 'adopted';

CREATE TABLE IF NOT EXISTS research_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id    uuid NOT NULL REFERENCES research_batches (id) ON DELETE CASCADE,
  -- 批内序号（0 基）：简报 fact.sourceIdx 引用它；作者裁决 keep/discard 也按它定位
  idx         integer NOT NULL CHECK (idx >= 0),
  query       text NOT NULL,
  title       text NOT NULL,
  url         text NOT NULL,
  snippet     text NOT NULL,
  kept        boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT research_items_batch_idx_key UNIQUE (batch_id, idx)
);

CREATE TABLE IF NOT EXISTS research_providers (
  provider    text PRIMARY KEY,
  -- Key 复用 KeyVault 加密（ADR-13，与模型 Key 同纪律）；接口永不回明文，只回 last4
  key_cipher  text,
  key_last4   text,
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- 作品级开关：默认 false（一期不做全局默认，避免"某本书莫名其妙出域"）
ALTER TABLE work_settings
  ADD COLUMN IF NOT EXISTS research_enabled boolean NOT NULL DEFAULT false;

-- 查资料的两次模型调用（查询派生 + 蒸馏）独立记账，成本看板可单列；
-- generations.role 仍只有三角色（查资料不建 generation）。表数不变。
ALTER TABLE usage_ledger DROP CONSTRAINT IF EXISTS usage_ledger_role_check;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_role_check
  CHECK (role IN ('memory', 'writer', 'auditor', 'embedding', 'research'));