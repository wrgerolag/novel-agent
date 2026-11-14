-- 0058_bible_character_voice.sql
-- down（人工执行）：
--   ALTER TABLE bible_characters DROP COLUMN IF EXISTS voice_json;
--
-- D4 角色声音指纹：把「这个人怎么说话」变成人物卡的一部分，随人物一起被 PATCH。
--
-- 结构（由 `ai-engine/style/voice.ts` 的 `CharacterVoice` 落库）：
-- {
--   "version": "character-voice-v1",
--   "sampleCount": 24,
--   "avgSentenceLen": 9.2,
--   "sentenceLenStdDev": 4.1,
--   "questionRate": 0.18,
--   "exclaimRate": 0.05,
--   "ellipsisRate": 0.03,
--   "dashRate": 0.01,
--   "catchphrases": ["行吧", "你懂什么"],
--   "formalShare": 0.12,
--   "builtAt": "2026-11-10T00:00:00.000Z",
--   "fromChapterTo": 40
-- }
-- 列不上 CHECK：结构由 TS 侧校验，加字段不需要迁移。表数不变。

ALTER TABLE bible_characters ADD COLUMN IF NOT EXISTS voice_json jsonb;

COMMENT ON COLUMN bible_characters.voice_json IS
  '角色声音指纹（D4）：句长/问句/口头禅等确定性特征；台词样本不足 5 句时为空';
