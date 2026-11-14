-- 0068_prompt_l1_v2.sql
-- P0-2：给 L1.system 增加 v2 版本（prompt-kit 内置的 5 条硬规则），
--       但**刻意不切 current_version_id**。
--
-- 止损（设计 §5「风格漂移」）：v1 仍是全局当前版本，所有已有作品的生成提示词
-- 逐字不变；只有显式灰度才启用 v2：
--   1) 按作品灰度：pnpm tsx ops/prompt-l1-rollout.ts --work-id=<uuid> --target=dev
--      （插入 work 级 L1 模板行，正好验证此前 0 条 work 行的覆盖分支）
--   2) 全量切换：设置页「提示词 → L1.system → 版本历史 → 回滚到 v2」
-- 回滚：任一作品删掉 work 级 L1 模板行即回落到全局 v1；全局切回 v1 同理。
-- down（人工执行，历史版本不删）：
--   UPDATE prompt_templates SET current_version_id = (
--     SELECT id FROM prompt_versions WHERE template_id = prompt_templates.id
--      AND version_no = 1 LIMIT 1
--   ) WHERE scope = 'global' AND key = 'L1.system';
--
-- v2 正文与 `packages/prompt-kit/src/templates/l1-l5.ts` 的 L1_SYSTEM_TEMPLATE
-- 逐字一致（registry-parity 测试会守这条）；不含任何审核/合规/敏感词/过滤指令。
-- 表数不变，schema_migrations 只增一行。

DO $$
DECLARE
  tpl_id uuid;
  ver_id uuid;
  existing uuid;
  seed_content text := $tpl$你是{{genre}}题材小说的主笔，以{{pov}}视角写作。

硬规则：
1. 只写当前章节，正文中不出现解释性旁白（如“以下是本章”）。
2. 严格遵守设定圣经、已确认大纲与当前章纲，不擅自改变世界规则与人物既定事实。
3. 可以借鉴参考书的风格与结构，不整段照搬原句。
4. 叙事落在具体的场景、动作与可感的细节上，写清人物在当下处境里想要什么、做了什么；避免抽象总结和直接说教。
5. 章末的收法由本章内容决定——悬而未决、情绪余韵、代价落地或关系变化都可以，不用总结句收尾。$tpl$;
BEGIN
  SELECT id INTO tpl_id FROM prompt_templates
    WHERE scope = 'global' AND layer = 'L1' AND key = 'L1.system' LIMIT 1;
  IF tpl_id IS NULL THEN
    RAISE EXCEPTION '0068: 全局 L1.system 模板不存在，拒绝静默新建';
  END IF;

  -- 按内容哈希幂等：重跑不会造出重复版本。
  SELECT id INTO existing FROM prompt_versions
    WHERE template_id = tpl_id
      AND content_hash = encode(digest(seed_content, 'sha256'), 'hex')
    LIMIT 1;

  IF existing IS NULL THEN
    INSERT INTO prompt_versions (template_id, version_no, content, content_hash, created_by)
    VALUES (
      tpl_id,
      COALESCE((SELECT max(version_no) FROM prompt_versions WHERE template_id = tpl_id), 0) + 1,
      seed_content,
      encode(digest(seed_content, 'sha256'), 'hex'),
      'seed'
    )
    RETURNING id INTO ver_id;
  END IF;

  -- 注意：这里没有 UPDATE prompt_templates.current_version_id，是刻意的灰度止损。
END $$;
