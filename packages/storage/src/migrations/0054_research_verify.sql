-- 0054_research_verify.sql
-- down: DROP TABLE IF EXISTS verification_items; DROP TABLE IF EXISTS research_verifications;
--
-- 二期核实模式（FR-24.1 / ADR-25 延伸）：从已确认章纲抽现实断言 → 搜索取证 →
-- 模型判「一致 / 不一致 / 存疑」→ 作者逐条 apply / ignore / waive。
-- 不自动改纲：apply 只是把发现记为「采纳待改」，改不改、怎么改永远是作者的事。
--
-- 为什么独立成表而不塞进 research_batches：查询批的生命周期锚在「简报采纳」
-- （pending → adopted/expired，注入只认最新采纳批）；核实批没有采纳语义，
-- 裁决粒度是逐条发现（findings 内嵌 decision），两者混表会让 status 再背一套含义
-- （与 0053 拆 outline_candidate_batches、0048 拆 fusion_plans 同理）。
-- 表数 +2 = 65（63 + research_verifications + verification_items）。

CREATE TABLE IF NOT EXISTS research_verifications (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id        uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  task_id        uuid REFERENCES tasks (id) ON DELETE SET NULL,
  -- 基于哪份已确认大纲抽取断言（可空：创建时取最新已确认 L2，其后大纲改了不追溯）
  outline_id     uuid,
  provider       text NOT NULL,
  -- 抽取的现实断言 [{id:'a0', text:'…'}]；蒸馏/裁决前可能是 []
  assertions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- 核实发现 [{assertionId, verdict:'consistent'|'inconsistent'|'unclear',
  --            evidence, sourceIdx:[], note?, decision:null|'apply'|'ignore'|'waive'}]
  findings_json  jsonb,
  status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS research_verifications_work_latest_idx
  ON research_verifications (work_id, created_at DESC);

CREATE TABLE IF NOT EXISTS verification_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  verification_id uuid NOT NULL REFERENCES research_verifications (id) ON DELETE CASCADE,
  -- 批内序号（0 基）：finding.sourceIdx 引用它
  idx            integer NOT NULL CHECK (idx >= 0),
  query          text NOT NULL,
  title          text NOT NULL,
  url            text NOT NULL,
  snippet        text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT verification_items_batch_idx_key UNIQUE (verification_id, idx)
);
