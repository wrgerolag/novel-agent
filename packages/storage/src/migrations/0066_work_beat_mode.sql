-- 0066_work_beat_mode.sql
-- C1 两段式生成（精修档）的作品级开关。
-- down: ALTER TABLE work_settings DROP COLUMN IF EXISTS beat_mode;

-- direct = 单次直出（默认，P95 指标不变）；refined = 先规划拍点再写正文（+1 次轻量调用）。
-- 拍点规划失败时服务端自动降级回直出，本列只是作者意图，不是运行时事实。
ALTER TABLE work_settings ADD COLUMN IF NOT EXISTS beat_mode text NOT NULL DEFAULT 'direct'
  CHECK (beat_mode IN ('direct', 'refined'));
