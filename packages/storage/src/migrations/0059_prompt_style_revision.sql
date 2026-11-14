-- 0059_prompt_style_revision.sql
-- down（人工执行，历史版本不删）：
--   把 L4.style_revision / L4.chapter_beat 的 current_version_id 指回上一版本；
--   若本迁移首次创建了模板，可直接 DELETE FROM prompt_templates WHERE key IN ('L4.style_revision','L4.chapter_beat');
--
-- D9 修订提示词版本化 + C1 拍点规划：
-- - `L4.style_revision`：此前是 `ai-engine/style/revise.ts` 的硬编码常量 SYSTEM_PROMPT，
--   改它等于改代码发版，也无法 A/B；这里逐字迁入模板库，运行时从 `listTemplates(workId)` 取。
-- - `L4.chapter_beat`：精修档的拍点规划任务（只规划不写作）。
-- 内容与 `prompt-kit` 的 `L4_STYLE_REVISION_TEMPLATE` / `L4_CHAPTER_BEAT_TEMPLATE` **逐字一致**
-- （parity 测试读本文件做字符串包含断言）。表数不变。

DO $seed$
DECLARE
  seed RECORD;
  tpl_id uuid;
  ver_id uuid;
  existing uuid;
BEGIN
  FOR seed IN
    SELECT * FROM (VALUES
      (
        'L4',
        'L4.style_revision',
        '文风修订器（只改语言，不改剧情）',
        $rev$你是小说文风修订器。任务：只改语言表达，绝不改变剧情。
按以下顺序逐条检查并修订（每一步都要过一遍）：
① 删模板表达：「眼中闪过一丝」「嘴角勾起一抹」「空气仿佛凝固」「深吸一口气」「心中一凛」——直接删掉，或换成只在这个场景才成立的动作；
② 拆套路句式：「不是A，而是B」直接写B；三项式排比砍到两点；连续三段以同一个主语开头的重排；
③ 心理外化：不写「他很紧张」，写手上的动作、呼吸和声音；情绪最高点收笔，给读者八分；
④ 节奏：连续五句以上长短相近就拆开重组——重要处给承得住气息的长句，过渡处一句带过；
⑤ 对话去腔调：删「沉声道」「淡淡地说」类修饰，让台词自己站住；允许答非所问与打断；删掉对话标签也能分辨说话人；
⑥ 章末去升华：删总结句与预告腔（「他不知道的是」），落在具体动作或一个没落地的念头；
⑦ 去解释腔：删「之所以…是因为」「仿佛在说」——每句自问：这是角色在经历，还是作者在讲解？
示例（只改表达，不改剧情）：
- 改前：他心中一震，眼中闪过一丝复杂的神色，缓缓地说道：“你来了。”
- 改后：他的手在门框上停了半秒。“你来了。”
- 改前：空气中弥漫着紧张的气氛，仿佛一场暴风雨即将来临。
- 改后：没有人说话。桌上那杯茶凉透了，也没人去碰。
硬性约束：
① 不得增删任何事件、动作、因果；② 不得改变人物出场与关系；③ 不得改动数字、日期、地点等事实；
④ 保留原有段落顺序与对话内容；⑤ 只输出修订后的正文，不要解释、不要 markdown 围栏。$rev$
      ),
      (
        'L4',
        'L4.chapter_beat',
        '章节拍点规划（精修档）',
        $beat$任务：为第 {{chapterNo}} 章规划拍点（beat），不写正文。
本章章纲：核心事件 {{coreEvent}}；信息增量 {{infoGain}}；章末收束 {{hook}}。
出场人物：{{characters}}
上一章结尾：{{previousHook}}
输出 3–6 个 beat，JSON 数组，每项字段：
- scene：地点 + 时间（一格场景，不要切太碎）
- goal：视角人物此刻想达成什么
- obstacle：阻碍（人、规则或他自己）
- turn：结果——必须与 goal 不同（成功、失败或付出代价）
- gain：本段带来的新信息（≤30 字，必须是读者此前不知道的）
硬性约束：
① 每个 beat 至少改变一件事（处境、关系或认知），不允许「只是过渡」；
② 最后一个 beat 停在章纲的章末收束上，不得提前解决下一章的问题；
③ 不新增章纲之外的主要人物或地点；
④ 只输出 JSON 数组，不要解释、不要 markdown 围栏。$beat$
      )
    ) AS t(layer, key, name, content)
  LOOP
    SELECT id INTO tpl_id FROM prompt_templates
      WHERE scope = 'global' AND layer = seed.layer AND key = seed.key LIMIT 1;
    IF tpl_id IS NULL THEN
      INSERT INTO prompt_templates (layer, key, name, scope, status)
      VALUES (seed.layer, seed.key, seed.name, 'global', 'active')
      RETURNING id INTO tpl_id;
    END IF;

    SELECT id INTO existing FROM prompt_versions
      WHERE template_id = tpl_id AND content_hash = encode(digest(seed.content, 'sha256'), 'hex')
      LIMIT 1;

    IF existing IS NULL THEN
      INSERT INTO prompt_versions (template_id, version_no, content, content_hash, created_by)
      VALUES (
        tpl_id,
        COALESCE((SELECT max(version_no) FROM prompt_versions WHERE template_id = tpl_id), 0) + 1,
        seed.content,
        encode(digest(seed.content, 'sha256'), 'hex'),
        'seed'
      )
      RETURNING id INTO ver_id;
    ELSE
      ver_id := existing;
    END IF;

    UPDATE prompt_templates SET current_version_id = ver_id, updated_at = now()
      WHERE id = tpl_id AND current_version_id IS DISTINCT FROM ver_id;
  END LOOP;
END $seed$;
