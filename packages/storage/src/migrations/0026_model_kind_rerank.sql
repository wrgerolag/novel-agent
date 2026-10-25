-- 0026_model_kind_rerank.sql
-- 模型配置的 kind 增加 `rerank`：重排器是第三种模型角色，不是任务类型。
--
-- 为什么不走 `model_task_routes`（9 类任务）：重排不按任务路由选，它是召回链路的
-- 固定一层（参考书召回 → 重排 → top-12）。进了任务路由反而会让「重排列」与
-- 「章节生成走哪个 chat 模型」混在一起，UI 上也没法解释。
--
-- 约束名沿用 0001 的列级 CHECK 自动命名（`model_configs_kind_check`）；
-- 若不叫这个名（历史库），`DROP ... IF EXISTS` 不会报错，后面的 ADD 会成为第二条约束。

ALTER TABLE model_configs
  DROP CONSTRAINT IF EXISTS model_configs_kind_check;

ALTER TABLE model_configs
  ADD CONSTRAINT model_configs_kind_check
  CHECK (kind IN ('chat', 'embedding', 'rerank'));

COMMENT ON COLUMN model_configs.kind IS
  'chat=对话/写作；embedding=向量嵌入；rerank=召回重排（走 /rerank 端点，不是任务路由）';
