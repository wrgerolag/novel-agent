-- 0030_drop_prompt_purity.sql
-- down: ALTER TABLE prompt_versions ADD COLUMN purity_result_json jsonb;
--
-- 提示词纯净闸门（PurityGuard / EX-17）整体移除后，这一列再没有读写方：
-- 它只存「命中了哪几条审核指令拦截规则」的结果，规则没了它就只剩 NULL。
-- 表数不变（57）。

ALTER TABLE prompt_versions DROP COLUMN IF EXISTS purity_result_json;
