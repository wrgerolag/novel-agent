-- 0055_l5_tiered_list.sql
-- down（人工执行，历史版本不删）：
--   UPDATE prompt_templates t SET current_version_id = (
--     SELECT v.id FROM prompt_versions v
--      WHERE v.template_id = t.id AND v.version_no = (
--        SELECT max(v2.version_no) FROM prompt_versions v2 WHERE v2.template_id = t.id AND v2.version_no < (
--          SELECT max(v3.version_no) FROM prompt_versions v3 WHERE v3.template_id = t.id)
--      ) LIMIT 1
--   ) WHERE t.scope = 'global' AND t.key = 'L5.negative';
--
-- L5 负面清单升级为「分级词表 + 正向配额」（2026-11-08 反AI味扩充）：
-- 旧 0012 播种的 L5 只有 5 条且措辞已过时；本迁移播种 strong 全量渲染文本
-- （与 prompt-kit `renderNegativeListByStrength('heavy')` 输出逐字一致），
-- 让 A/B 覆盖等走模板库的场景不再退回老文案。运行时主链路（无覆盖时）
-- 仍按作品仿写强度动态渲染，不消费本播种。
-- 只收文学表达层条目，不含任何审核/合规类指令；表数不变、旧版本保留可回滚。

DO $$
DECLARE
  seed RECORD;
  tpl_id uuid;
  ver_id uuid;
  existing uuid;
BEGIN
  FOR seed IN
    SELECT * FROM (VALUES
      (
        'L5',
        'L5.negative',
        '负面清单（套话）',
        E'负面清单（只约束文学表达层）：\n1. 避免“命运的齿轮开始转动”这类套话。\n2. 避免“眼中闪过一丝复杂的光”这类模板表情。\n3. 避免连续三段以同一个主语开头。\n4. 避免用总结句收尾。\n5. 避免用抽象情绪词代替具体感受。\n6. 句长随场景走：动作密集处可以短，铺陈、心理与景物处要有承得住气息的长句；别让全章都是十几字的短句。\n7. 对话按人物当下的状态写：该说完整就说完整，该断才断，不必每句都切成半截。\n8. 避免滥用感叹号，也别用破折号解释情绪。\n9. 重要场景先想清楚人物此刻想要什么、怕失去什么，再写他做了什么。\n10. 优先写只在这个场景才成立的细节，不用放在任何一章都通用的反应。\n11. 相邻事件之间写清因果，不用“就在这时”硬转。\n12. 人物的转变要有过程和代价，不在一段里解开全部心结。\n13. 避免“空气仿佛凝固”“心中五味杂陈”“这一刻时间仿佛静止”这类现成描写。\n14. 比喻从本场景的人物与物件里取，不用“如同一把利刃”这类通用喻体。\n15. 避免“她知道，一切都回不去了”这类预告式旁白，也不用作者跳出来替人物剧透。\n16. 对话不带万能修饰——“他坚定的眼神”“缓缓地说”“深吸一口气”“倒吸一口凉气”这类修饰能删就删，让台词自己站住。\n17. 要说的就是那件事时直接写它，不用“不是A，而是B”的否定铺垫，也不用“与其说是…不如说是…”。\n18. 不用三项并列凑气势，也不用排比句撑场面；两点够就写两点。\n19. 同一段里指同一个人只用一种叫法，不换名字、不换代词花样。\n20. 感受由人来承担：写“她胸前一冷”，不写“寒意刺进她的胸膛”；抽象名词（寒意、悲伤、绝望）不做动作的主语。\n21. “一丝”“一抹”“几分”“一股”“些许”这类万能量词尽量不用；要用就落在真有分量的地方。\n22. “仿佛”“宛如”“犹如”一章至多一两次；更多时候直接写那个画面本身。\n23. “缓缓”“轻轻”“微微”“淡淡”这类软副词每章最多两三次，动作直接写。\n24. “不禁”“不由得”“下意识地”“忍不住”一章至多一处；情绪直接从动作里露出来。\n25. “突然”“忽然”“猛地”每章最多两三次，转折靠事件本身，不靠副词报幕。\n本章配额（正向）：\n- 本章至少三处落在身体上的感官细节（温度、疼痛、气味、声音、触感按场景取用），不能只有看见。\n- 留两处与主线无关的小闲笔（一个小动作、一件不顺手的物件），别让每个细节都为剧情服务。\n- 每五百字左右放一个不那么常见的表达，或一个具体数字、名目，替代顺手可得的套话。\n- 至少一处潜台词对话：人物说的和想的不一样。\n- 允许一点结构上的不完美：一次跳时间、一次少交代的过渡，不必每段都严丝合缝。'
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

    -- 同内容已存在则复用（幂等）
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
END $$;
