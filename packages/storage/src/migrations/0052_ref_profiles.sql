-- 0052_ref_profiles.sql
-- 参考书「书籍画像」：每本书一条画像向量，支撑新建向导的参考书推荐。
--
-- 背景（新建向导推荐层方案 v1，2026-11-06）：素材池百本级、分块向量 7 万+ 条时，
-- 拿用户提示词直接扫分块向量再聚合成「书级相关度」冷查询约 1.1s 且随书量线性变慢；
-- 而书级画像的精确扫描实测 1.5ms。因此推荐走「离线建画像 + 在线一次扫描」：
--   1. 画像文本 = 书名 + 均匀抽样的章节标题（≤40 条）+ 5 段位置均匀的正文节选
--      （开头/1/4/中/3/4/结尾，每段 ≤400 字），总量控制在约 3000 字；
--   2. 用当前嵌入模型对整段画像嵌一次，得到「书籍画像向量」；
--   3. 推荐时查询文本（题材+想法）嵌一次，在画像表上做精确余弦扫描。
--
-- 为什么不用分块向量求平均（质心）：分块质心会被文风相近的书拉走；
-- 画像里显式放进书名与章节标题后，「末世」「修仙」这类题材词能直接命中标题。
--
-- 设计口径：
--   - 一本书一行（ref_id 主键），随 refs 级联删除；
--   - `model_id` 隔离旧画像：换嵌入模型后只匹配当前模型的画像，旧的留库不参与；
--   - `source_hash`（画像文本的 sha256）：重跑时文本没变就跳过重嵌；
--   - `dim` 与 CHECK 同 0023 口径（halfvec(2560)，写入侧冗余留痕）；
--   - **第一版不建 HNSW 索引**：精确扫描在几千本以内都是毫秒级（128 本实测 1.5ms），
--     索引在书量破 5000 后再加（届时走 no-transaction 迁移补 CONCURRENTLY）。
--
-- 表数：+1（ref_profiles）= 60。
CREATE TABLE IF NOT EXISTS ref_profiles (
  ref_id       uuid PRIMARY KEY REFERENCES refs (id) ON DELETE CASCADE,
  profile_text text NOT NULL,
  embedding    halfvec(2560) NOT NULL,
  dim          integer NOT NULL DEFAULT 2560 CHECK (dim = 2560),
  model_id     uuid REFERENCES model_configs (id) ON DELETE SET NULL,
  source_hash  text NOT NULL,
  embedded_at  timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE ref_profiles IS
  '参考书书籍画像：每本书一条画像向量（书名+章节标题抽样+5段正文节选的嵌入），新建向导参考书推荐用';
