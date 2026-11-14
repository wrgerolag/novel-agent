-- 0065_style_personal_lexicon.sql
-- down（人工执行）：
--   DROP TABLE IF EXISTS style_personal_lexicon;
--
-- D3 个人词表回炼：最了解这部作品套话的人是作者，但「作者的删除行为」此前没有被利用。
-- 本表存从「AI 稿 → 作者合并稿」diff 里回炼出的短语候选，以及作者的一键裁决结果。
--
-- 设计要点：
-- - status='proposed'（作者从未确认）的条目在检测侧**只记 hint、不计 gate**——
--   没告诉过作者的规则不能拿来扣分；
-- - status='confirmed' 且 tier='zero'：并入门禁零容忍清单；tier='density'：并入密度词表；
-- - tier='exempt' 是反向规则（作者反复把某短语**加回**）：从 builtin/preset 清单里豁免，
--   防止门禁误伤作者自己的习惯用语；
-- - deleted_count / kept_count 是回炼时的证据计数（删了几次 / 改后稿里仍出现几次），
--   供 UI 说明「为什么建议删这条」；
-- - sample_json 存最多 3 条例句（章号 + 片段），只做展示不入检测。
--
-- **本迁移新增 1 张表**（表数 +1，见 storage/schema-meta.ts 的 EXPECTED_BUSINESS_TABLE_COUNT）。

CREATE TABLE IF NOT EXISTS style_personal_lexicon (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id       uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  phrase        text NOT NULL CHECK (phrase <> ''),
  tier          text NOT NULL DEFAULT 'zero' CHECK (tier IN ('zero', 'density', 'exempt')),
  status        text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'confirmed', 'dismissed')),
  deleted_count integer NOT NULL DEFAULT 0 CHECK (deleted_count >= 0),
  kept_count    integer NOT NULL DEFAULT 0 CHECK (kept_count >= 0),
  sample_json   jsonb NOT NULL DEFAULT '[]',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (work_id, phrase)
);

CREATE INDEX IF NOT EXISTS style_personal_lexicon_work_status_idx
  ON style_personal_lexicon (work_id, status);
