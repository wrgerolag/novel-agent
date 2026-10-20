-- 0001_schema_v1.sql
-- down: 整库丢弃即可（本项目为新建库，无存量数据；架构 §5.4-6 明确不做反向迁移）。
--
-- 架构 §5.2：**48 张 = 47 张业务表 + 1 张 schema_migrations**。
-- 本文件建 47 张业务表；schema_migrations 由迁移器在建表前创建（migrator 是账本的唯一事实源，
-- 避免「迁移器 DDL」与「迁移文件 DDL」两处定义漂移）。
--
-- 计数口径：information_schema.tables 会多出 __drizzle_migrations 之类的工具表，
-- 断言必须排除非业务表（S1-DATA-01 验收②）。
--
-- 通用约定（§5.1）：uuid 主键（应用侧 UUIDv7；DB 默认 gen_random_uuid 仅作兜底）、
-- timestamptz、text + CHECK 枚举（不用 PG ENUM）、jsonb、真外键、软删 deleted_at。

-- ════════════════════════════════════════════════════════════════════
-- A. 元信息与配置（4 张业务表；schema_migrations 由迁移器建）
-- ════════════════════════════════════════════════════════════════════

-- 版本哨兵：schema_version / app_version / db_created_at / vector_dim
CREATE TABLE IF NOT EXISTS schema_meta (
  key        text PRIMARY KEY,
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO schema_meta (key, value) VALUES
  ('schema_version', '1'),
  ('vector_dim', '1024'),
  ('db_created_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
ON CONFLICT (key) DO NOTHING;

-- 应用设置（数据目录、出域确认、字号主题、备份加密开关）
CREATE TABLE IF NOT EXISTS app_settings (
  key        text PRIMARY KEY,
  value_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 备份索引（从备份恢复的入口；sha256 用于恢复前完整性校验）
CREATE TABLE IF NOT EXISTS backups (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  path           text NOT NULL,
  size_bytes     bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  kind           text NOT NULL CHECK (kind IN ('manual', 'daily', 'pre_upgrade', 'pre_delete')),
  schema_version integer NOT NULL DEFAULT 1,
  encrypted      boolean NOT NULL DEFAULT false,
  sha256         text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS backups_created_at_idx ON backups (created_at DESC);

-- 敏感操作审计（Key 增删、数据删除、升级、任务对账）
CREATE TABLE IF NOT EXISTS audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ts          timestamptz NOT NULL DEFAULT now(),
  actor       text NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
  action      text NOT NULL,
  target      text,
  detail_json jsonb
);
CREATE INDEX IF NOT EXISTS audit_log_ts_idx ON audit_log (ts DESC);
CREATE INDEX IF NOT EXISTS audit_log_action_idx ON audit_log (action);

-- ════════════════════════════════════════════════════════════════════
-- B. 作品与参考书（6）
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS works (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title                text NOT NULL,
  genre                text,
  status               text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'planning', 'writing', 'paused', 'completed', 'archived')),
  pov                  text,
  target_length        integer CHECK (target_length IS NULL OR target_length > 0),
  word_count_cached    integer NOT NULL DEFAULT 0 CHECK (word_count_cached >= 0),
  chapter_count_cached integer NOT NULL DEFAULT 0 CHECK (chapter_count_cached >= 0),
  cover_json           jsonb,
  memory_file_json     jsonb,
  row_version          integer NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  deleted_at           timestamptz
);
CREATE INDEX IF NOT EXISTS works_status_updated_idx ON works (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS works_deleted_at_idx ON works (deleted_at);

-- FR-05 参数快照；pipeline_json 为 FR-22.3 三档流水线配置
CREATE TABLE IF NOT EXISTS work_settings (
  work_id            uuid PRIMARY KEY REFERENCES works (id) ON DELETE CASCADE,
  ref_count          integer NOT NULL DEFAULT 3 CHECK (ref_count BETWEEN 1 AND 10),
  imitation_strength text NOT NULL DEFAULT 'medium' CHECK (imitation_strength IN ('light', 'medium', 'heavy')),
  autonomy_mode      text NOT NULL DEFAULT 'auto_after_outline'
                     CHECK (autonomy_mode IN ('step', 'auto_after_outline', 'checkpoint')),
  auto_revise        boolean NOT NULL DEFAULT true,
  embedding_mode     text NOT NULL DEFAULT 'remote' CHECK (embedding_mode IN ('local', 'remote')),
  pipeline_json      jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS refs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id        uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  title          text NOT NULL,
  format         text NOT NULL CHECK (format IN ('txt', 'docx', 'epub')),
  file_path      text NOT NULL,
  file_hash      text NOT NULL,
  size_bytes     bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  word_count     integer NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  chapter_count  integer NOT NULL DEFAULT 0 CHECK (chapter_count >= 0),
  status         text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'parsing', 'ready', 'failed')),
  error_code     text,
  parse_version  integer NOT NULL DEFAULT 1,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refs_work_file_hash_key UNIQUE (work_id, file_hash)
);
CREATE INDEX IF NOT EXISTS refs_work_status_idx ON refs (work_id, status);

CREATE TABLE IF NOT EXISTS ref_chapters (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref_id     uuid NOT NULL REFERENCES refs (id) ON DELETE CASCADE,
  idx        integer NOT NULL CHECK (idx >= 0),
  title      text,
  char_start integer NOT NULL DEFAULT 0 CHECK (char_start >= 0),
  char_end   integer NOT NULL DEFAULT 0 CHECK (char_end >= 0),
  word_count integer NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  summary    text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ref_chapters_ref_idx_key UNIQUE (ref_id, idx)
);

-- 分块（500 字 / 80 重叠）；work_id 冗余列让「按作品缩范围」免 join（ADR-05 核心手法）
CREATE TABLE IF NOT EXISTS ref_chunks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref_id          uuid NOT NULL REFERENCES refs (id) ON DELETE CASCADE,
  ref_chapter_id  uuid NOT NULL REFERENCES ref_chapters (id) ON DELETE CASCADE,
  work_id         uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  idx             integer NOT NULL CHECK (idx >= 0),
  body            text NOT NULL,
  char_len        integer NOT NULL DEFAULT 0 CHECK (char_len >= 0),
  token_est       integer NOT NULL DEFAULT 0 CHECK (token_est >= 0),
  scene_tags      text[] NOT NULL DEFAULT '{}'::text[],
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ref_chunks_ref_idx_key UNIQUE (ref_id, idx)
);
-- 中文词法通道：就地 GIN，无 FTS 虚拟表（v1.3 删除 ref_fts）
CREATE INDEX IF NOT EXISTS ref_chunks_body_trgm ON ref_chunks USING gin (body gin_trgm_ops);
CREATE INDEX IF NOT EXISTS ref_chunks_chapter_idx ON ref_chunks (ref_chapter_id);
CREATE INDEX IF NOT EXISTS ref_chunks_work_idx ON ref_chunks (work_id);

-- 向量表（合并 v1.2 的 chunk_vec_map）：chunk_id 为多态主键（ref_chunks.id 或 chapter_versions.id），
-- 由 scope 区分，故不建外键（PG 无法对多态列建 FK）；scope 与 scope_id 必须同时给。
CREATE TABLE IF NOT EXISTS chunk_vec (
  chunk_id   uuid PRIMARY KEY,
  embedding  vector(1024) NOT NULL,
  model_id   uuid,
  dim        integer NOT NULL DEFAULT 1024 CHECK (dim = 1024),
  scope      text NOT NULL CHECK (scope IN ('work', 'ref')),
  scope_id   uuid NOT NULL,
  work_id    uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- 架构 §5.2.1：唯一的向量索引，参数 m=16 / ef_construction=64 由 /doctor 与索引断言逐条比对
CREATE INDEX IF NOT EXISTS chunk_vec_hnsw ON chunk_vec
  USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX IF NOT EXISTS chunk_vec_work_idx ON chunk_vec (work_id);
CREATE INDEX IF NOT EXISTS chunk_vec_scope_idx ON chunk_vec (scope, scope_id);

-- ════════════════════════════════════════════════════════════════════
-- C. 档案与设定圣经（10）
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS archives (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id                     uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  version                     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  source_kind                 text NOT NULL CHECK (source_kind IN ('reference', 'own_manuscript')),
  status                      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed')),
  plot_summary                text,
  generated_by_generation_id  uuid,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT archives_work_version_key UNIQUE (work_id, version)
);

CREATE TABLE IF NOT EXISTS archive_characters (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  archive_id       uuid NOT NULL REFERENCES archives (id) ON DELETE CASCADE,
  name             text NOT NULL,
  aliases_json     jsonb,
  role             text,
  identity         text,
  traits           text,
  speech           text,
  first_chapter_no integer,
  confidence       numeric(4, 3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  evidence_json    jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS archive_characters_archive_idx ON archive_characters (archive_id);
CREATE INDEX IF NOT EXISTS archive_characters_name_idx ON archive_characters (archive_id, name);

CREATE TABLE IF NOT EXISTS archive_relations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  archive_id    uuid NOT NULL REFERENCES archives (id) ON DELETE CASCADE,
  from_name     text NOT NULL,
  relation      text NOT NULL,
  to_name       text NOT NULL,
  confidence    numeric(4, 3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  evidence_json jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS archive_relations_archive_idx ON archive_relations (archive_id);

CREATE TABLE IF NOT EXISTS archive_world (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  archive_id    uuid NOT NULL REFERENCES archives (id) ON DELETE CASCADE,
  name          text NOT NULL,
  rule          text,
  taboo         text,
  evidence_json jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS archive_world_archive_idx ON archive_world (archive_id);

-- L2 风格档案数据源（六条可执行特征 → features_json）
CREATE TABLE IF NOT EXISTS archive_style (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  archive_id       uuid NOT NULL REFERENCES archives (id) ON DELETE CASCADE,
  avg_sentence_len numeric(8, 2),
  sentence_cv      numeric(8, 4),
  dialogue_ratio   numeric(6, 4),
  metaphor_density numeric(8, 4),
  idiom_density    numeric(8, 4),
  pov              text,
  paragraph_rhythm text,
  features_json    jsonb,
  samples_json     jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS archive_style_archive_idx ON archive_style (archive_id);

CREATE TABLE IF NOT EXISTS story_bible (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id    uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  version    integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT story_bible_work_version_key UNIQUE (work_id, version)
);

CREATE TABLE IF NOT EXISTS bible_characters (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bible_id         uuid NOT NULL REFERENCES story_bible (id) ON DELETE CASCADE,
  name             text NOT NULL,
  role             text,
  appearance       text,
  identity         text,
  ability          text,
  traits           text,
  speech           text,
  first_chapter_no integer,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'dead')),
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bible_characters_bible_name_key UNIQUE (bible_id, name)
);

CREATE TABLE IF NOT EXISTS bible_world_rules (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bible_id   uuid NOT NULL REFERENCES story_bible (id) ON DELETE CASCADE,
  name       text NOT NULL,
  rule       text,
  taboo      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bible_world_rules_bible_idx ON bible_world_rules (bible_id);

CREATE TABLE IF NOT EXISTS bible_timeline (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bible_id        uuid NOT NULL REFERENCES story_bible (id) ON DELETE CASCADE,
  label           text NOT NULL,
  story_time      text,
  chapter_no      integer,
  event           text,
  characters_json jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bible_timeline_bible_chapter_idx ON bible_timeline (bible_id, chapter_no);

CREATE TABLE IF NOT EXISTS bible_foreshadows (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bible_id                    uuid NOT NULL REFERENCES story_bible (id) ON DELETE CASCADE,
  label                       text NOT NULL,
  set_chapter_no              integer,
  planned_payoff_chapter_no   integer,
  status                      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'abandoned')),
  notes                       text,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bible_foreshadows_bible_status_idx ON bible_foreshadows (bible_id, status);

-- ════════════════════════════════════════════════════════════════════
-- D. 大纲与章节（8）
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS outlines (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id              uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  level                text NOT NULL CHECK (level IN ('L0', 'L1', 'L2')),
  version              integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  status               text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'confirmed', 'superseded', 'invalidated')),
  parent_id            uuid REFERENCES outlines (id) ON DELETE SET NULL,
  payload_json         jsonb,
  outline_version_tag  text,
  confirmed_at         timestamptz,
  invalidated_reason   text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS outlines_work_level_status_idx ON outlines (work_id, level, status);
CREATE INDEX IF NOT EXISTS outlines_parent_idx ON outlines (parent_id);

CREATE TABLE IF NOT EXISTS outline_chapters (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outline_id      uuid NOT NULL REFERENCES outlines (id) ON DELETE CASCADE,
  chapter_no      integer NOT NULL CHECK (chapter_no > 0),
  title           text,
  events_json     jsonb,
  characters_json jsonb,
  info_gain       text,
  hook            text,
  word_target     integer CHECK (word_target IS NULL OR word_target > 0),
  status          text NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft', 'confirmed', 'invalidated')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outline_chapters_outline_chapter_key UNIQUE (outline_id, chapter_no)
);
CREATE INDEX IF NOT EXISTS outline_chapters_chapter_no_idx ON outline_chapters (chapter_no);

CREATE TABLE IF NOT EXISTS chapters (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id             uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  chapter_no          integer NOT NULL CHECK (chapter_no > 0),
  volume_no           integer NOT NULL DEFAULT 1 CHECK (volume_no > 0),
  title               text,
  order_index         integer NOT NULL DEFAULT 0,
  status              text NOT NULL DEFAULT 'planned'
                      CHECK (status IN ('planned', 'draft', 'generating', 'revised', 'adopted', 'archived')),
  current_version_id  uuid,
  adopted_version_id  uuid,
  word_count          integer NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  outline_chapter_id  uuid REFERENCES outline_chapters (id) ON DELETE SET NULL,
  row_version         integer NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  deleted_at          timestamptz,
  CONSTRAINT chapters_work_chapter_no_key UNIQUE (work_id, chapter_no)
);
CREATE INDEX IF NOT EXISTS chapters_work_order_idx ON chapters (work_id, order_index);

-- tasks：长任务（FR-16）；heartbeat 是 ADR-07 对账的唯一依据
CREATE TABLE IF NOT EXISTS tasks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id            uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  type               text NOT NULL,
  status             text NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled')),
  autonomy_mode      text,
  total_units        integer NOT NULL DEFAULT 0 CHECK (total_units >= 0),
  done_units         integer NOT NULL DEFAULT 0 CHECK (done_units >= 0),
  current_unit       text,
  payload_json       jsonb,
  resume_cursor_json jsonb,
  error_code         text,
  error_message      text,
  error_message_json jsonb,
  heartbeat_at       timestamptz,
  started_at         timestamptz,
  paused_at          timestamptz,
  finished_at        timestamptz,
  row_version        integer NOT NULL DEFAULT 0,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_work_status_idx ON tasks (work_id, status);
CREATE INDEX IF NOT EXISTS tasks_status_heartbeat_idx ON tasks (status, heartbeat_at);
-- ADR-14：同一作品同一类型只允许一个活跃任务
CREATE UNIQUE INDEX IF NOT EXISTS ux_active_task ON tasks (work_id, type)
  WHERE status IN ('queued', 'running', 'paused');

-- generations：生成记录（EX-15 由 partial unique 实现；kind 必须带 'chapter' 才不会与记忆/巡检互撞）
CREATE TABLE IF NOT EXISTS generations (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id                 uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  chapter_id              uuid REFERENCES chapters (id) ON DELETE CASCADE,
  task_id                 uuid REFERENCES tasks (id) ON DELETE SET NULL,
  role                    text CHECK (role IN ('memory', 'writer', 'auditor')),
  kind                    text NOT NULL DEFAULT 'chapter'
                          CHECK (kind IN ('chapter', 'outline', 'archive', 'clarify', 'revise', 'check', 'embed', 'memory_extract', 'audit')),
  model_id                uuid,
  mode                    text CHECK (mode IN ('byok', 'platform')),
  prompt_bundle_hash      text,
  cache_prefix_hash       text,
  constraint_bundle_hash  text,
  prompt_versions_json    jsonb,
  outline_version         integer,
  context_manifest_json   jsonb,
  tokens_in               integer NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out              integer NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cost_micro              bigint NOT NULL DEFAULT 0 CHECK (cost_micro >= 0),
  duration_ms             integer,
  ttft_ms                 integer,
  status                  text NOT NULL DEFAULT 'queued'
                          CHECK (status IN ('queued', 'running', 'paused', 'completed', 'failed', 'aborted')),
  error_code              text,
  abort_reason            text,
  retry_of                uuid REFERENCES generations (id) ON DELETE SET NULL,
  dedupe_key              text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS generations_chapter_idx ON generations (chapter_id);
CREATE INDEX IF NOT EXISTS generations_work_created_idx ON generations (work_id, created_at DESC);
CREATE INDEX IF NOT EXISTS generations_bundle_hash_idx ON generations (prompt_bundle_hash);
CREATE INDEX IF NOT EXISTS generations_role_work_idx ON generations (role, work_id, created_at DESC);
-- ADR-14：一章同时只能有一个活跃的**正文**生成（记忆/巡检 kind 不受限）
CREATE UNIQUE INDEX IF NOT EXISTS ux_active_generation ON generations (chapter_id)
  WHERE status IN ('queued', 'running', 'paused') AND kind = 'chapter';

CREATE TABLE IF NOT EXISTS generation_attempts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  generation_id uuid NOT NULL REFERENCES generations (id) ON DELETE CASCADE,
  attempt_no    integer NOT NULL CHECK (attempt_no > 0),
  model_id      uuid,
  error_code    text,
  http_status   integer,
  started_at    timestamptz,
  ended_at      timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS generation_attempts_generation_idx ON generation_attempts (generation_id);

-- 不可变版本链（FR-09：永不删除）
CREATE TABLE IF NOT EXISTS chapter_versions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chapter_id        uuid NOT NULL REFERENCES chapters (id) ON DELETE CASCADE,
  version_no        integer NOT NULL CHECK (version_no > 0),
  body              text NOT NULL,
  word_count        integer NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  origin            text NOT NULL CHECK (origin IN ('ai', 'human', 'mixed', 'import')),
  parent_version_id uuid REFERENCES chapter_versions (id) ON DELETE SET NULL,
  ai_char_count     integer NOT NULL DEFAULT 0 CHECK (ai_char_count >= 0),
  human_edit_chars  integer NOT NULL DEFAULT 0 CHECK (human_edit_chars >= 0),
  human_edit_ratio  numeric(6, 4) CHECK (human_edit_ratio IS NULL OR (human_edit_ratio >= 0 AND human_edit_ratio <= 1)),
  generation_id     uuid REFERENCES generations (id) ON DELETE SET NULL,
  diff_stats_json   jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chapter_versions_chapter_version_key UNIQUE (chapter_id, version_no)
);
CREATE INDEX IF NOT EXISTS chapter_versions_generation_idx ON chapter_versions (generation_id);

-- 检查点：unit_key 唯一键是「不重复扣费」的根（C3：done 必须有 result_version_id）
CREATE TABLE IF NOT EXISTS task_steps (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id           uuid NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  unit_key          text NOT NULL,
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
  attempt           integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  checkpoint_json   jsonb,
  result_version_id uuid REFERENCES chapter_versions (id) ON DELETE SET NULL,
  started_at        timestamptz,
  finished_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_steps_task_unit_key UNIQUE (task_id, unit_key),
  CONSTRAINT task_steps_done_needs_version CHECK (status <> 'done' OR result_version_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS task_steps_task_status_idx ON task_steps (task_id, status);

CREATE TABLE IF NOT EXISTS chapter_meta (
  chapter_id               uuid PRIMARY KEY REFERENCES chapters (id) ON DELETE CASCADE,
  events_actual_json       jsonb,
  characters_used_json     jsonb,
  foreshadow_settled_json  jsonb,
  foreshadow_set_json      jsonb,
  notes                    text,
  consistency_summary_json jsonb,
  style_summary_json       jsonb,
  constraint_bundle_json   jsonb,
  constraint_bundle_hash   text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS outline_change_requests (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id               uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  proposed_at_chapter   integer,
  original_json         jsonb,
  proposed_json         jsonb,
  affected_from_chapter integer,
  affected_to_chapter   integer,
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'rejected', 'partial')),
  decided_at            timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS outline_change_requests_work_status_idx ON outline_change_requests (work_id, status);

CREATE TABLE IF NOT EXISTS chapter_summaries (
  chapter_id     uuid PRIMARY KEY REFERENCES chapters (id) ON DELETE CASCADE,
  summary        text NOT NULL,
  key_events_json jsonb,
  word_count     integer NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  level          text NOT NULL DEFAULT 'chapter' CHECK (level IN ('chapter', 'volume')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chapter_summaries_level_idx ON chapter_summaries (level);

CREATE TABLE IF NOT EXISTS volume_summaries (
  work_id    uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  volume_no  integer NOT NULL CHECK (volume_no > 0),
  summary    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (work_id, volume_no)
);

-- 一致性提示（只提示不阻断，FR-07）；detector='fullbook_llm' 时 chapter_id 可为空
CREATE TABLE IF NOT EXISTS consistency_issues (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id          uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  chapter_id       uuid REFERENCES chapters (id) ON DELETE CASCADE,
  version_id       uuid REFERENCES chapter_versions (id) ON DELETE CASCADE,
  dimension        text NOT NULL CHECK (dimension IN ('char', 'timeline', 'foreshadow', 'outline')),
  severity         text NOT NULL CHECK (severity IN ('hint', 'warn')),
  span_start       integer,
  span_end         integer,
  quote            text,
  evidence_json    jsonb,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'ignored', 'resolved')),
  ignore_reason    text,
  detector         text NOT NULL DEFAULT 'rule' CHECK (detector IN ('rule', 'llm', 'fullbook_llm')),
  detector_version text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS consistency_issues_chapter_status_idx ON consistency_issues (chapter_id, status);
CREATE INDEX IF NOT EXISTS consistency_issues_work_dimension_idx ON consistency_issues (work_id, dimension);
CREATE INDEX IF NOT EXISTS consistency_issues_detector_idx ON consistency_issues (detector, work_id, created_at DESC);

CREATE TABLE IF NOT EXISTS style_reports (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chapter_id       uuid NOT NULL REFERENCES chapters (id) ON DELETE CASCADE,
  version_id       uuid REFERENCES chapter_versions (id) ON DELETE CASCADE,
  metrics_json     jsonb,
  hits_json        jsonb,
  detector_version text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS style_reports_chapter_idx ON style_reports (chapter_id);

CREATE TABLE IF NOT EXISTS style_revisions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chapter_id        uuid NOT NULL REFERENCES chapters (id) ON DELETE CASCADE,
  source_version_id uuid NOT NULL REFERENCES chapter_versions (id) ON DELETE CASCADE,
  result_version_id uuid REFERENCES chapter_versions (id) ON DELETE CASCADE,
  diff_json         jsonb,
  accepted          boolean,
  reject_reason     text,
  generation_id     uuid REFERENCES generations (id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS style_revisions_chapter_idx ON style_revisions (chapter_id);

-- ════════════════════════════════════════════════════════════════════
-- F. 提示词与模型（7）
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS prompt_templates (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  layer              text NOT NULL CHECK (layer IN ('L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7')),
  key                text NOT NULL,
  name               text,
  scope              text NOT NULL CHECK (scope IN ('global', 'work')),
  work_id            uuid REFERENCES works (id) ON DELETE CASCADE,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  current_version_id uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- scope='global' 时 work_id 为 NULL；PG 的唯一约束对 NULL 不去重，故拆成两条 partial unique
  CONSTRAINT prompt_templates_scope_work_shape CHECK ((scope = 'work') = (work_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS prompt_templates_global_key ON prompt_templates (layer, key)
  WHERE scope = 'global';
CREATE UNIQUE INDEX IF NOT EXISTS prompt_templates_work_key ON prompt_templates (work_id, layer, key)
  WHERE scope = 'work';

CREATE TABLE IF NOT EXISTS prompt_versions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id       uuid NOT NULL REFERENCES prompt_templates (id) ON DELETE CASCADE,
  version_no        integer NOT NULL CHECK (version_no > 0),
  content           text NOT NULL,
  content_hash      text NOT NULL,
  params_json       jsonb,
  purity_result_json jsonb,
  created_by        text NOT NULL CHECK (created_by IN ('user', 'seed', 'import')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prompt_versions_template_version_key UNIQUE (template_id, version_no),
  CONSTRAINT prompt_versions_template_hash_key UNIQUE (template_id, content_hash)
);

CREATE TABLE IF NOT EXISTS prompt_calibrations (
  model_id              uuid NOT NULL,
  layer                 text NOT NULL CHECK (layer IN ('L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7')),
  version_id            uuid,
  temperature           numeric(4, 3) CHECK (temperature IS NULL OR (temperature >= 0 AND temperature <= 2)),
  top_p                 numeric(4, 3) CHECK (top_p IS NULL OR (top_p >= 0 AND top_p <= 1)),
  negative_list_version text,
  score                 numeric(6, 4),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (model_id, layer)
);

CREATE TABLE IF NOT EXISTS prompt_ab_tests (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chapter_id              uuid NOT NULL REFERENCES chapters (id) ON DELETE CASCADE,
  version_a               uuid REFERENCES prompt_versions (id) ON DELETE SET NULL,
  version_b               uuid REFERENCES prompt_versions (id) ON DELETE SET NULL,
  result_a_generation_id  uuid REFERENCES generations (id) ON DELETE SET NULL,
  result_b_generation_id  uuid REFERENCES generations (id) ON DELETE SET NULL,
  chosen                  boolean,
  reason                  text,
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS prompt_ab_tests_chapter_idx ON prompt_ab_tests (chapter_id);

CREATE TABLE IF NOT EXISTS model_configs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mode              text NOT NULL CHECK (mode IN ('byok', 'platform')),
  provider          text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('chat', 'embedding')),
  model_name        text NOT NULL,
  base_url          text,
  key_cipher        text,
  key_last4         text,
  capabilities_json jsonb,
  status            text NOT NULL DEFAULT 'unverified'
                    CHECK (status IN ('unverified', 'verified', 'disabled')),
  priority          integer NOT NULL DEFAULT 0,
  last_tested_at    timestamptz,
  test_result_json  jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_configs_identity_key UNIQUE (mode, provider, model_name, kind)
);
CREATE INDEX IF NOT EXISTS model_configs_kind_status_idx ON model_configs (kind, status);

CREATE TABLE IF NOT EXISTS model_routes (
  task_type        text PRIMARY KEY,
  primary_model_id uuid REFERENCES model_configs (id) ON DELETE SET NULL,
  fallback_json    jsonb,
  params_json      jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS price_table (
  model_name                   text NOT NULL,
  currency                     text NOT NULL DEFAULT 'CNY',
  input_per_1m_micro           bigint NOT NULL CHECK (input_per_1m_micro >= 0),
  output_per_1m_micro          bigint NOT NULL CHECK (output_per_1m_micro >= 0),
  cache_hit_input_per_1m_micro bigint CHECK (cache_hit_input_per_1m_micro IS NULL OR cache_hit_input_per_1m_micro >= 0),
  peak_multiplier              numeric(6, 3) CHECK (peak_multiplier IS NULL OR peak_multiplier > 0),
  offpeak_windows_json         jsonb,
  effective_from               timestamptz NOT NULL DEFAULT now(),
  created_at                   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (model_name, effective_from)
);

-- ════════════════════════════════════════════════════════════════════
-- G. 计量、素材与事件（5）
-- ════════════════════════════════════════════════════════════════════

-- 成本看板唯一数据源（FR-14/18）；审计性要求：上游被删时只置空，绝不删账
CREATE TABLE IF NOT EXISTS usage_ledger (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id                 uuid REFERENCES works (id) ON DELETE SET NULL,
  chapter_id              uuid REFERENCES chapters (id) ON DELETE SET NULL,
  task_id                 uuid REFERENCES tasks (id) ON DELETE SET NULL,
  generation_id           uuid REFERENCES generations (id) ON DELETE SET NULL,
  model_id                uuid REFERENCES model_configs (id) ON DELETE SET NULL,
  mode                    text CHECK (mode IN ('byok', 'platform')),
  role                    text CHECK (role IN ('memory', 'writer', 'auditor')),
  tokens_in               integer NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out              integer NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cache_hit_input_tokens  integer NOT NULL DEFAULT 0 CHECK (cache_hit_input_tokens >= 0),
  cache_miss_input_tokens integer NOT NULL DEFAULT 0 CHECK (cache_miss_input_tokens >= 0),
  cost_micro              bigint NOT NULL DEFAULT 0 CHECK (cost_micro >= 0),
  occurred_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_ledger_work_occurred_idx ON usage_ledger (work_id, occurred_at);
CREATE INDEX IF NOT EXISTS usage_ledger_chapter_idx ON usage_ledger (chapter_id);
CREATE INDEX IF NOT EXISTS usage_ledger_role_occurred_idx ON usage_ledger (role, occurred_at);

CREATE TABLE IF NOT EXISTS budgets (
  work_id        uuid PRIMARY KEY REFERENCES works (id) ON DELETE CASCADE,
  limit_micro    bigint NOT NULL CHECK (limit_micro >= 0),
  alert_80_sent  boolean NOT NULL DEFAULT false,
  alert_100_sent boolean NOT NULL DEFAULT false,
  action         text NOT NULL DEFAULT 'warn' CHECK (action IN ('warn', 'pause')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS materials (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id    uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('snippet', 'synopsis', 'idea', 'excerpt')),
  title      text,
  content    text NOT NULL,
  tags_json  jsonb,
  source_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS materials_work_kind_idx ON materials (work_id, kind);
CREATE INDEX IF NOT EXISTS materials_tags_gin ON materials USING gin (tags_json);

CREATE TABLE IF NOT EXISTS imports (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id           uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  file_name         text NOT NULL,
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'parsing', 'ready', 'failed')),
  detected_chapters integer NOT NULL DEFAULT 0 CHECK (detected_chapters >= 0),
  parse_report_json jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS imports_work_idx ON imports (work_id);

-- 埋点：写入放大敏感，索引**只允许两个**（§5.2.1 禁止事项②）
CREATE TABLE IF NOT EXISTS events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ts         timestamptz NOT NULL DEFAULT now(),
  name       text NOT NULL,
  work_id    uuid REFERENCES works (id) ON DELETE SET NULL,
  chapter_id uuid REFERENCES chapters (id) ON DELETE SET NULL,
  task_id    uuid REFERENCES tasks (id) ON DELETE SET NULL,
  props_json jsonb
);
CREATE INDEX IF NOT EXISTS events_name_ts_idx ON events (name, ts);
CREATE INDEX IF NOT EXISTS events_work_ts_idx ON events (work_id, ts);

-- ════════════════════════════════════════════════════════════════════
-- 跨段外键（建表顺序解耦：被引用表在引用方之后创建时才在此补）
-- ════════════════════════════════════════════════════════════════════
ALTER TABLE chapters
  ADD CONSTRAINT chapters_current_version_fkey
  FOREIGN KEY (current_version_id) REFERENCES chapter_versions (id) ON DELETE SET NULL;
ALTER TABLE chapters
  ADD CONSTRAINT chapters_adopted_version_fkey
  FOREIGN KEY (adopted_version_id) REFERENCES chapter_versions (id) ON DELETE SET NULL;

ALTER TABLE generations
  ADD CONSTRAINT generations_model_fkey
  FOREIGN KEY (model_id) REFERENCES model_configs (id) ON DELETE SET NULL;
ALTER TABLE generation_attempts
  ADD CONSTRAINT generation_attempts_model_fkey
  FOREIGN KEY (model_id) REFERENCES model_configs (id) ON DELETE SET NULL;
ALTER TABLE chunk_vec
  ADD CONSTRAINT chunk_vec_model_fkey
  FOREIGN KEY (model_id) REFERENCES model_configs (id) ON DELETE SET NULL;
ALTER TABLE prompt_calibrations
  ADD CONSTRAINT prompt_calibrations_model_fkey
  FOREIGN KEY (model_id) REFERENCES model_configs (id) ON DELETE CASCADE;
ALTER TABLE prompt_calibrations
  ADD CONSTRAINT prompt_calibrations_version_fkey
  FOREIGN KEY (version_id) REFERENCES prompt_versions (id) ON DELETE SET NULL;
ALTER TABLE archives
  ADD CONSTRAINT archives_generation_fkey
  FOREIGN KEY (generated_by_generation_id) REFERENCES generations (id) ON DELETE SET NULL;
