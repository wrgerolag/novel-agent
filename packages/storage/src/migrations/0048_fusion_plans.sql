-- 0048_fusion_plans.sql
-- down: DROP TABLE IF EXISTS fusion_plans;
--
-- 仿写融合方案：一次生成三份（文风锚定 / 结构复刻 / 设定移植），作者选定一份后
-- **长期生效**——它既喂大纲生成，也喂之后每一章的正文生成（sample 段按文风锚那本取、
-- reference 段按角色分池检索）。
--
-- 为什么不塞进 `outline_candidate_batches`：那张表的语义是"待决策的大纲草稿"，
-- 采用后就把 payload 写进 outlines 并退场；而方案是**作品级持久决策**，
-- 采用之后仍要被反复读几几十次。两种生命周期混在一张表里，
-- status 的 proposed/selected/expired 会同时承担"草稿没采用"和"方案已生效"两套含义。
-- 表数 +1 = 59。
CREATE TABLE IF NOT EXISTS fusion_plans (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id          uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  prompt_text      text NOT NULL,
  -- 溯源：本次勾选的书 / 实际参与的书 / 被 ref_count 截断掉的书（含原因）/ 档案与片段 id / 模板版本
  source_json      jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- [{ordinal, orientation, name, oneLiner, roles[], keep[], avoid[], transplant{},
  --   readerPromise, differentiators[], recommendedStrength, riskNotes[]}]
  plans_json       jsonb NOT NULL DEFAULT '[]'::jsonb,
  status           text NOT NULL DEFAULT 'proposed'
                   CHECK (status IN ('proposed', 'adopted', 'expired')),
  selected_ordinal integer CHECK (selected_ordinal IS NULL OR selected_ordinal > 0),
  task_id          uuid REFERENCES tasks (id) ON DELETE SET NULL,
  adopted_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'adopted' OR (selected_ordinal IS NOT NULL AND adopted_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS fusion_plans_work_latest_idx
  ON fusion_plans (work_id, created_at DESC);
CREATE INDEX IF NOT EXISTS fusion_plans_pending_idx
  ON fusion_plans (work_id, status)
  WHERE status = 'proposed';
