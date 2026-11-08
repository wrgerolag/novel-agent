-- 0047_prompt_sequel_fusion.sql
-- down（人工执行）：把四个新 key 的模板指针退回不存在，即
--   DELETE FROM prompt_versions WHERE template_id IN (
--     SELECT id FROM prompt_templates WHERE key IN ('L4.sequel_summary','L4.sequel_threads','L4.sequel_recap','L4.fusion_plan'));
--   DELETE FROM prompt_templates WHERE key IN ('L4.sequel_summary','L4.sequel_threads','L4.sequel_recap','L4.fusion_plan');
--
-- 续写与仿写的四条任务模板：逐章梗概 / 未回收线索 / 前情账本 / 融合方案。
-- 正文与 packages/prompt-kit/src/templates/l1-l5.ts 的同名常量逐字一致
-- （本文件由一次性脚本从常量生成，不做手抄；一致性由构造保证）。
-- 口径与既有播种相同：库里有模板走库、没有回落内置常量；只新增版本并切指针。
-- 表数不变（仍 58）。
DO $$
DECLARE
  item RECORD;
  tpl_id uuid;
  ver_id uuid;
  existing uuid;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
    (E'L4.sequel_summary', E'续写逐章梗概模板', E'任务：把这一章正文压成一段剧情梗概，供后续续写判断"哪些坑还没填"。\n作品：《{{workTitle}}》第{{chapterNo}}章{{chapterTitle}}\n正文：\n{{body}}\n\n要求：\n- 不超过 {{maxChars}} 字，一段话，不分点、不加小标题；\n- 只写**发生了什么**（谁做了什么、局面变成什么样、留下了什么没解释），不写评价、不写感受、不替作者补充；\n- 人物用正文里出现的名字，不要改成"主角/她/他"；\n- 简体中文，只输出梗概正文本身，不要前后缀、不要 Markdown。'),
    (E'L4.sequel_threads', E'续写未回收线索模板', E'任务：从下面这段连续章节的梗概里，找出原作者**埋下但没有回收**的线索（悬念、未解释的设定、承诺过却没兑现的转折）。\n作品：《{{workTitle}}》（前 {{existingChapterCount}} 章是已完成的正文，本次只看第 {{rangeFrom}}–{{rangeTo}} 章）\n逐章梗概：\n{{summaries}}\n\n判定口径必须照此，不要把每章的小钩子都当线索：\n- 算线索：提出了却没交代的问题、出现后再没解释的人物/物件/规则、明确承诺"之后会……"的转折、埋了但没人认领的身份；\n- 不算线索：纯氛围描写、本段内已经解决的小悬念、章末的自然停留点；\n- 每条线索写一句中文短句（不超过 40 字），「setChapterNo」必须是它被埋下的那一章，且落在本段范围内。\n\n只输出 JSON：{"threads":[{"label":"","setChapterNo":0,"note":""}]}，不写解释或 Markdown 围栏。\n这一段确实没有未回收线索时输出 {"threads":[]}，不要为了凑数编。'),
    (E'L4.sequel_recap', E'续写前情账本模板', E'任务：把已完成正文压成续写要用的**前情账本**——只记既成事实，不评价、不预测、不替作者补写。\n作品：《{{workTitle}}》（共 {{existingChapterCount}} 章，本次第 {{rangeFrom}}–{{rangeTo}} 章）\n逐章梗概：\n{{summaries}}\n\n已有账本（为空则从零开始；不为空时在此基础上增量更新，**不得推翻已记录的事实**）：\n{{previousRecap}}\n\n只输出 JSON：\n{"summary":"到本段为止的一段中文概述（不超过 400 字）",\n "facts":["不可推翻的既成事实，逐条，每条开头带出处章号，如「第12章：……」"],\n "characters":[{"name":"","role":"","state":"此刻的状态：在哪、和谁在一起、已经知道什么","lastChapterNo":0}],\n "openQuestions":["到本段结束时仍未解释的问题"]}\n要求：全部简体中文；「state」写"此刻怎样"而不是"曾经怎样"；同一个人物只保留最后一次状态；「facts」只收会影响后续剧情的硬事实（生死、身份、立过的誓、已揭的底牌）。'),
    (E'L4.fusion_plan', E'仿写融合方案模板', E'任务：为作品《{{workTitle}}》出一份多本参考书的融合方案（第 {{planNo}}/{{planCount}} 份，取向固定为：{{orientationLabel}}）。\n用户创作提示词（最高优先级）：\n{{userBrief}}\n\n参与融合的参考书（含各自的 id，「refId」必须原样照抄）：\n{{referenceCatalog}}\n\n参考书档案（结构、人物功能、世界规则、文风特征）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n本方案的取向（不得改成别的取向）：{{orientationDirective}}\n\n只输出 JSON：\n{"orientation":"{{orientation}}","name":"一句话方案名","oneLiner":"借什么、换成什么、写给谁看（不超过 120 字）",\n "roles":[{"refId":"","refTitle":"","role":"style|structure|world|character|tone|avoid","weight":0}],\n "keep":["要借鉴的**维度**，例如「三卷式递进揭露」「第一人称不可靠叙述」——不写具体情节"],\n "avoid":["必须避开的原书标志：专名、标志性桥段、口头禅句式"],\n "transplant":{"genre":"","worldRules":[""],"characterFunctions":[""]},\n "readerPromise":"读者读完前三章得到的承诺",\n "differentiators":["与原书拉开差异的做法"],\n "recommendedStrength":"light|medium|heavy",\n "riskNotes":["这条方案最容易写歪的地方"]}\n硬性要求：\n- 「roles」必须覆盖上面列出的每一本书，且整份方案**只能有一本** role 为 style；\n- 「weight」是 0–100 的整数，主导那本必须最高；\n- 「keep」只写可迁移的维度，不得复述原书情节；全部简体中文。')
    ) AS t(key, name, content)
  LOOP
    SELECT id INTO tpl_id FROM prompt_templates
      WHERE scope = 'global' AND layer = 'L4' AND key = item.key LIMIT 1;
    IF tpl_id IS NULL THEN
      INSERT INTO prompt_templates (layer, key, name, scope, status)
      VALUES ('L4', item.key, item.name, 'global', 'active')
      RETURNING id INTO tpl_id;
    END IF;

    SELECT id INTO existing FROM prompt_versions
      WHERE template_id = tpl_id AND content_hash = encode(digest(item.content, 'sha256'), 'hex')
      LIMIT 1;

    IF existing IS NULL THEN
      INSERT INTO prompt_versions (template_id, version_no, content, content_hash, created_by)
      VALUES (
        tpl_id,
        COALESCE((SELECT max(version_no) FROM prompt_versions WHERE template_id = tpl_id), 0) + 1,
        item.content,
        encode(digest(item.content, 'sha256'), 'hex'),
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
