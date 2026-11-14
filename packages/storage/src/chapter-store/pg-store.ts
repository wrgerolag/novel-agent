/**
 * 章节 API 的 PG 实现（S1-API-02）。
 *
 * 与 RepositorySet 的边界：
 * - 章边界提交（版本/章节/step/任务游标/账本 5 条）仍由 `commitChapter` 负责；
 * - 这里负责 API 读写、手动版本、采纳/回退、生成幂等（EX-15）与任务控制。
 */
'use strict';

import { computeDiffStats, originForRatio } from '@novel/core-domain';
import { isNumberRecord, isPlainObject, isStringRecord, parseJsonColumn } from '../lib/json-column';
import type { Pool, PoolClient } from 'pg';
import {
  ActiveConflictError,
  RowVersionConflictError,
  StateConflictError,
  isUniqueViolation,
} from '../repository/errors';
import type {
  AuditRunRecord,
  ChapterDetailRecord,
  ChapterOutlineRecord,
  ChapterStore,
  ChapterSummaryRecord,
  ChapterVersionBodyRecord,
  ConsistencyIssueRecord,
  ConstraintBundleRecord,
  ChapterBatchUnit,
  CreateChapterBatchResult,
  CreateChapterGenerationResult,
  CreateChapterInput,
  GenerationDetailRecord,
  ListChaptersInput,
  NewConsistencyIssueInput,
  RecoveryCandidateRecord,
  ReviewSnapshotItem,
  ReviewSnapshotRecord,
  SaveConstraintBundleInput,
  SaveVersionInput,
  SaveStyleReportInput,
  StyleFindingCalibration,
  StyleFindingRecord,
  StyleReportRecord,
  TaskDetailRecord,
  StyleRevisionRecord,
  TaskSummaryRecord,
  UpdateChapterPatch,
  EntityMentionRecord,
  ProcessMetricsRecord,
  WorkspaceStatsRecord,
  WritingDailyRecord,
} from './types';

interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

function countWords(body: string): number {
  return body.replace(/\s+/gu, '').length;
}

/**
 * 净增字数按桶聚合（日 / 小时）——写作日报与过程仪表共用同一口径，避免两套算法漂移：
 * 每个桶内每章取最后一个版本，与该章「桶开始前的最后一版」比字数，正差求和。
 * `bucket` 只接受字面量联合，格式化串由它决定，不拼接外部输入。
 */
async function queryNetWords(
  pool: Pool,
  input: { readonly workId: string; readonly since: Date; readonly bucket: 'day' | 'hour' },
): Promise<{ key: string; words: number }[]> {
  const format = input.bucket === 'day' ? 'YYYY-MM-DD' : 'HH24';
  const result = await pool.query<{ bucket: string; words: number }>(
    `WITH scoped AS (
       SELECT v.chapter_id, v.version_no, v.word_count, v.created_at
         FROM chapter_versions v
         JOIN chapters c ON c.id = v.chapter_id
        WHERE c.work_id = $1 AND c.deleted_at IS NULL
     ),
     bucket_last AS (
       SELECT chapter_id,
              date_trunc('${input.bucket}', created_at) AS bucket,
              max(version_no) AS version_no
         FROM scoped
        WHERE created_at >= $2
        GROUP BY 1, 2
     )
     SELECT to_char(bl.bucket, '${format}') AS bucket,
            COALESCE(SUM(GREATEST(cur.word_count - COALESCE(prev.word_count, 0), 0)), 0)::int AS words
       FROM bucket_last bl
       JOIN scoped cur ON cur.chapter_id = bl.chapter_id AND cur.version_no = bl.version_no
       LEFT JOIN LATERAL (
         SELECT p.word_count
           FROM scoped p
          WHERE p.chapter_id = bl.chapter_id AND p.created_at < bl.bucket
          ORDER BY p.created_at DESC, p.version_no DESC
          LIMIT 1
       ) prev ON true
      GROUP BY bl.bucket
      ORDER BY bl.bucket`,
    [input.workId, input.since],
  );
  return result.rows.map((row) => ({ key: row.bucket, words: row.words }));
}

function encodeCursor(parts: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): readonly string[] | null {
  if (cursor === undefined || cursor === '') return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return Array.isArray(parsed) ? parsed.map((item: unknown) => String(item)) : null;
  } catch {
    return null;
  }
}

async function inTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

interface ChapterRow extends Record<string, unknown> {
  stale_at?: Date | null;
  stale_reason?: string | null;
  id: string;
  work_id: string;
  chapter_no: number;
  volume_no: number;
  title: string | null;
  order_index: number;
  status: string;
  current_version_id: string | null;
  adopted_version_id: string | null;
  word_count: number;
  row_version: number;
  outline_chapter_id: string | null;
  updated_at: Date;
}

const CHAPTER_COLUMNS =
  'id, work_id, chapter_no, volume_no, title, order_index, status, current_version_id, adopted_version_id, word_count, row_version, stale_at, stale_reason, outline_chapter_id, updated_at';

const toChapter = (row: ChapterRow): ChapterSummaryRecord => ({
  id: row.id,
  workId: row.work_id,
  chapterNo: row.chapter_no,
  volumeNo: row.volume_no,
  title: row.title,
  orderIndex: row.order_index,
  status: row.status,
  currentVersionId: row.current_version_id,
  adoptedVersionId: row.adopted_version_id,
  wordCount: row.word_count,
  rowVersion: row.row_version,
  staleAt: row.stale_at ?? null,
  staleReason: row.stale_reason ?? null,
  outlineChapterId: row.outline_chapter_id ?? null,
  updatedAt: row.updated_at,
});

interface OutlineChapterBriefRow extends Record<string, unknown> {
  id: string;
  chapter_no: number;
  title: string | null;
  events_json: unknown;
  characters_json: unknown;
  info_gain: string | null;
  hook: string | null;
  word_target: number | null;
  function: string | null;
  status: string;
}

const outlineChapterBriefColumns = (prefix = ''): string =>
  ['id', 'chapter_no', 'title', 'events_json', 'characters_json', 'info_gain', 'hook', 'word_target', '"function"', 'status']
    .map((column) => `${prefix}${column}`)
    .join(', ');

const OUTLINE_CHAPTER_BRIEF_COLUMNS = outlineChapterBriefColumns();

const toChapterOutline = (row: OutlineChapterBriefRow): ChapterOutlineRecord => ({
  id: row.id,
  chapterNo: row.chapter_no,
  title: row.title,
  events: row.events_json,
  characters: row.characters_json,
  infoGain: row.info_gain,
  hook: row.hook,
  wordTarget: row.word_target,
  function: row.function,
  status: row.status,
});

/**
 * 批次 6.3：取本章章纲。
 *
 * 优先走 `chapters.outline_chapter_id`（生成时写入的权威绑定）；
 * 老数据没有绑定，或绑定的章纲已被删除时，按章号在**已确认**的大纲里回退查一条，
 * 保证合并面板在历史章节上也能显示章纲对照。
 */
async function readChapterOutline(
  q: Queryable,
  chapter: ChapterSummaryRecord,
): Promise<ChapterOutlineRecord | null> {
  if (chapter.outlineChapterId != null) {
    const direct = await q.query<OutlineChapterBriefRow>(
      `SELECT ${OUTLINE_CHAPTER_BRIEF_COLUMNS} FROM outline_chapters WHERE id = $1`,
      [chapter.outlineChapterId],
    );
    if (direct.rows[0] !== undefined) return toChapterOutline(direct.rows[0]);
  }
  const fallback = await q.query<OutlineChapterBriefRow>(
    `SELECT ${outlineChapterBriefColumns('oc.')}
       FROM outline_chapters oc
       JOIN outlines o ON o.id = oc.outline_id
      WHERE o.work_id = $1 AND oc.chapter_no = $2
      ORDER BY (o.status = 'confirmed') DESC, o.version DESC, o.updated_at DESC
      LIMIT 1`,
    [chapter.workId, chapter.chapterNo],
  );
  return fallback.rows[0] === undefined ? null : toChapterOutline(fallback.rows[0]);
}

interface VersionRow extends Record<string, unknown> {
  id: string;
  chapter_id: string;
  version_no: number;
  body: string;
  word_count: number;
  origin: string;
  state?: string;
  word_count_unit?: string;
  generation_id?: string | null;
  created_at: Date;
}

const toVersion = (row: VersionRow): ChapterVersionBodyRecord => ({
  id: row.id,
  chapterId: row.chapter_id,
  versionNo: row.version_no,
  body: row.body,
  wordCount: row.word_count,
  origin: row.origin,
  ...(row.state === undefined ? {} : { state: row.state }),
  ...(row.word_count_unit === undefined ? {} : { wordCountUnit: row.word_count_unit }),
  ...(row.generation_id === undefined ? {} : { generationId: row.generation_id }),
  createdAt: row.created_at,
});

interface SnapshotRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  chapter_id: string;
  source_version_id: string;
  source_review_ids: unknown;
  items_json: unknown;
  guidance: string | null;
  created_at: Date;
}

const toSnapshot = (row: SnapshotRow): ReviewSnapshotRecord => ({
  id: row.id,
  workId: row.work_id,
  chapterId: row.chapter_id,
  sourceVersionId: row.source_version_id,
  sourceReviewIds: Array.isArray(row.source_review_ids)
    ? row.source_review_ids.map((value) => String(value))
    : [],
  items: Array.isArray(row.items_json) ? (row.items_json as ReviewSnapshotItem[]) : [],
  guidance: row.guidance,
  createdAt: row.created_at,
});

interface RecoveryRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  chapter_id: string;
  generation_id: string | null;
  kind: string;
  partial_text: string;
  base_version_id: string | null;
  source_hash: string | null;
  status: string;
  created_at: Date;
}

const toRecoveryCandidate = (row: RecoveryRow): RecoveryCandidateRecord => ({
  id: row.id,
  workId: row.work_id,
  chapterId: row.chapter_id,
  generationId: row.generation_id,
  kind: row.kind === 'batch' ? 'batch' : 'draft',
  partialText: row.partial_text,
  baseVersionId: row.base_version_id,
  sourceHash: row.source_hash,
  status: row.status === 'resumed' || row.status === 'discarded' ? row.status : 'open',
  createdAt: row.created_at,
});

interface StyleRevisionRow extends Record<string, unknown> {
  id: string;
  chapter_id: string;
  source_version_id: string;
  result_version_id: string | null;
  diff_json: Record<string, unknown> | null;
  accepted: boolean | null;
  reject_reason: string | null;
  generation_id: string | null;
  created_at: Date;
}

const toStyleRevision = (row: StyleRevisionRow): StyleRevisionRecord => ({
  id: row.id,
  chapterId: row.chapter_id,
  sourceVersionId: row.source_version_id,
  resultVersionId: row.result_version_id,
  diff: row.diff_json,
  accepted: row.accepted,
  rejectReason: row.reject_reason,
  generationId: row.generation_id,
  createdAt: row.created_at,
});

interface StyleReportRow extends Record<string, unknown> {
  id: string;
  chapter_id: string;
  version_id: string | null;
  metrics_json: Record<string, unknown> | null;
  hits_json: Record<string, unknown> | null;
  detector_version: string | null;
  created_at: Date;
}

const toStyleReport = (row: StyleReportRow): StyleReportRecord => ({
  id: row.id,
  chapterId: row.chapter_id,
  versionId: row.version_id,
  metricsJson: row.metrics_json ?? {},
  hitsJson: row.hits_json,
  detectorVersion: row.detector_version,
  createdAt: row.created_at,
});

interface StyleFindingRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  chapter_id: string | null;
  version_id: string | null;
  kind: string;
  severity: 'hint' | 'warn';
  span_start: number;
  span_end: number;
  quote: string | null;
  evidence_json: Record<string, unknown> | null;
  metric_json: Record<string, unknown> | null;
  score: string | number | null;
  band: 'low' | 'watch' | 'high' | 'very_high' | null;
  confidence: 'low' | 'medium' | 'high' | null;
  detector_version: string;
  issue_key: string;
  status: 'open' | 'ignored' | 'resolved';
  ignore_reason: string | null;
  feedback_label: string | null;
  ignored_at: Date | null;
  created_at: Date;
}

const toStyleFinding = (row: StyleFindingRow): StyleFindingRecord => ({
  id: row.id,
  workId: row.work_id,
  chapterId: row.chapter_id,
  versionId: row.version_id,
  kind: row.kind,
  severity: row.severity,
  spanStart: row.span_start,
  spanEnd: row.span_end,
  quote: row.quote,
  evidence: row.evidence_json ?? {},
  metric: row.metric_json ?? {},
  score: row.score === null ? null : Number(row.score),
  band: row.band,
  confidence: row.confidence,
  detectorVersion: row.detector_version,
  issueKey: row.issue_key,
  status: row.status,
  ignoreReason: row.ignore_reason,
  feedbackLabel:
    row.feedback_label === 'tp' || row.feedback_label === 'fp' || row.feedback_label === 'unsure'
      ? row.feedback_label
      : null,
  ignoredAt: row.ignored_at,
  createdAt: row.created_at,
});

interface AuditRunRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  task_id: string | null;
  status: string;
  scope: string;
  from_chapter: number | null;
  to_chapter: number | null;
  issue_count: number;
  constraint_bundle_hash: string | null;
  cross_chapter_refs_json: unknown;
  summary: string | null;
  model_name: string | null;
  cost_micro: string;
  duration_ms: number | null;
  error_code: string | null;
  created_at: Date;
  finished_at: Date | null;
}

const toConsistencyIssue = (row: Record<string, unknown>): ConsistencyIssueRecord => ({
  id: String(row.id),
  workId: String(row.work_id),
  ...(row.chapter_id === null || row.chapter_id === undefined ? {} : { chapterId: String(row.chapter_id) }),
  ...(row.version_id === null || row.version_id === undefined ? {} : { versionId: String(row.version_id) }),
  dimension: row.dimension as 'char' | 'timeline' | 'foreshadow' | 'outline',
  severity: row.severity as 'hint' | 'warn',
  quote: (row.quote as string | null) ?? null,
  evidence: (row.evidence_json as Record<string, unknown> | null) ?? {},
  status: row.status as 'open' | 'ignored' | 'resolved',
  detector: row.detector as 'rule' | 'llm' | 'fullbook_llm',
  detectorVersion: (row.detector_version as string | null) ?? null,
  ...(row.audit_run_id === null || row.audit_run_id === undefined ? {} : { auditRunId: String(row.audit_run_id) }),
  ...(row.issue_key === null || row.issue_key === undefined ? {} : { issueKey: String(row.issue_key) }),
  ignoreReason: (row.ignore_reason as string | null) ?? null,
  ignoredAt: (row.ignored_at as Date | null) ?? null,
  calibrationVerdict:
    row.calibration_verdict === 'true_positive' || row.calibration_verdict === 'false_positive'
      ? row.calibration_verdict
      : null,
  createdAt: row.created_at as Date,
});

const toAuditRun = (row: AuditRunRow): AuditRunRecord => ({
  id: row.id,
  workId: row.work_id,
  taskId: row.task_id,
  status:
    row.status === 'running' ||
    row.status === 'completed' ||
    row.status === 'skipped' ||
    row.status === 'failed'
      ? row.status
      : 'queued',
  scope: 'fullbook',
  fromChapter: row.from_chapter,
  toChapter: row.to_chapter,
  issueCount: row.issue_count,
  constraintBundleHash: row.constraint_bundle_hash,
  crossChapterRefs: Array.isArray(row.cross_chapter_refs_json)
    ? row.cross_chapter_refs_json.map((value) => Number(value)).filter((value) => Number.isFinite(value))
    : [],
  summary: row.summary,
  modelName: row.model_name,
  costMicro: BigInt(row.cost_micro ?? '0'),
  durationMs: row.duration_ms,
  errorCode: row.error_code,
  createdAt: row.created_at,
  finishedAt: row.finished_at,
});

interface TaskRow extends Record<string, unknown> {
  // jsonb 列统一走 parseJsonColumn 守卫（P1-D）：类型标 unknown，形状不符回落 null
  payload_json?: unknown;
  id: string;
  work_id: string;
  /** `listTasks` 联查的作品标题；其它查询不带这一列。 */
  work_title?: string | null;
  type: string;
  status: string;
  autonomy_mode: string | null;
  done_units: number;
  total_units: number;
  current_unit: string | null;
  row_version: number;
  error_code: string | null;
  error_message_json: unknown;
  heartbeat_at: Date | null;
  started_at: Date | null;
  paused_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const TASK_COLUMNS =
  'id, work_id, type, status, autonomy_mode, done_units, total_units, current_unit, payload_json, row_version, error_code, error_message_json, heartbeat_at, started_at, paused_at, finished_at, created_at, updated_at, requeue_count';

const toTask = (row: TaskRow): TaskSummaryRecord => ({
  id: row.id,
  workId: row.work_id,
  // 只有 listTasks 会联查这一列：缺省时按 null 返回，不编造标题
  workTitle: row.work_title ?? null,
  type: row.type,
  status: row.status,
  autonomyMode: row.autonomy_mode,
  doneUnits: row.done_units,
  totalUnits: row.total_units,
  currentUnit: row.current_unit,
  payload: parseJsonColumn(row.payload_json, {
    label: 'tasks.payload_json',
    guard: isPlainObject,
    fallback: null,
  }),
  rowVersion: row.row_version,
  errorCode: row.error_code,
  errorMessageJson: parseJsonColumn(row.error_message_json, {
    label: 'tasks.error_message_json',
    guard: isPlainObject,
    fallback: null,
  }),
  heartbeatAt: row.heartbeat_at,
  startedAt: row.started_at,
  pausedAt: row.paused_at,
  finishedAt: row.finished_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  requeueCount: (row as TaskRow & { requeue_count?: number }).requeue_count ?? 0,
});

interface GenerationRow extends Record<string, unknown> {
  // jsonb 列统一走 parseJsonColumn 守卫（P1-D）：类型标 unknown，形状不符回落 null
  prompt_versions_json?: unknown;
  id: string;
  work_id: string;
  chapter_id: string | null;
  task_id: string | null;
  kind: string;
  role: string | null;
  status: string;
  model_id: string | null;
  mode: string | null;
  prompt_bundle_hash: string | null;
  cache_prefix_hash: string | null;
  /** S2-AI-06；部分查询不带此列（列表接口为 undefined → 归一成 null）。 */
  constraint_bundle_hash?: string | null;
  context_manifest_json: unknown;
  tokens_in: number;
  tokens_out: number;
  cost_micro: string;
  duration_ms: number | null;
  ttft_ms: number | null;
  /** S-13；部分查询不带此列（undefined → 归一成 null）。 */
  stage_timings_json?: unknown;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
}

const toGeneration = (row: GenerationRow): Omit<GenerationDetailRecord, 'usage' | 'version'> => ({
  id: row.id,
  workId: row.work_id,
  chapterId: row.chapter_id,
  taskId: row.task_id,
  kind: row.kind,
  role: row.role,
  status: row.status,
  modelId: row.model_id,
  mode: row.mode,
  promptBundleHash: row.prompt_bundle_hash,
  cachePrefixHash: row.cache_prefix_hash,
  constraintBundleHash: row.constraint_bundle_hash ?? null,
  contextManifest: parseJsonColumn(row.context_manifest_json, {
    label: 'generations.context_manifest_json',
    guard: isPlainObject,
    fallback: null,
  }),
  promptVersions: parseJsonColumn(row.prompt_versions_json, {
    label: 'generations.prompt_versions_json',
    guard: isStringRecord,
    fallback: null,
  }),
  tokensIn: row.tokens_in,
  tokensOut: row.tokens_out,
  costMicro: row.cost_micro,
  durationMs: row.duration_ms,
  ttftMs: row.ttft_ms,
  stageTimings: parseJsonColumn(row.stage_timings_json, {
    label: 'generations.stage_timings_json',
    guard: isNumberRecord,
    fallback: null,
  }),
  errorCode: row.error_code,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

async function readTaskDetail(q: Queryable, id: string): Promise<TaskDetailRecord | null> {
  const taskResult = await q.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1`, [id]);
  const row = taskResult.rows[0];
  if (row === undefined) return null;
  const steps = await q.query<Record<string, unknown>>(
    `SELECT id, unit_key, status, attempt, result_version_id, checkpoint_json, started_at, finished_at
       FROM task_steps WHERE task_id = $1 ORDER BY created_at, unit_key`,
    [id],
  );
  return {
    task: toTask(row),
    steps: steps.rows.map((step) => ({
      id: String(step.id),
      unitKey: String(step.unit_key),
      status: String(step.status),
      attempt: Number(step.attempt),
      resultVersionId: (step.result_version_id as string | null) ?? null,
      checkpoint: (step.checkpoint_json as Record<string, unknown> | null) ?? null,
      startedAt: (step.started_at as Date | null) ?? null,
      finishedAt: (step.finished_at as Date | null) ?? null,
    })),
  };
}

/**
 * 标记 > chapterNo 的有正文章节为 stale（返回完整受影响清单，重复调用结果一致）。
 *
 * 外部落地稿（`chapter_versions.origin='import'`，含 FR-12 导入旧稿与续写桥接落地的正文）
 * 一律排除：stale 的语义是「前文改了，由它派生出来的后文要重看」，
 * 而落地稿是**既成事实**，不是派生产物。不排除的后果是续写作品里改一句原文第 8 章，
 * 9–46 章整片被标脏、工作台催作者重写别人写的书。
 */
async function markStale(
  q: Queryable,
  workId: string,
  chapterNo: number,
  reason: string,
): Promise<readonly { readonly id: string; readonly chapterNo: number }[]> {
  const result = await q.query<{ id: string; chapter_no: number }>(
    `UPDATE chapters
        SET stale_at = COALESCE(stale_at, now()), stale_reason = $3, updated_at = now()
      WHERE work_id = $1 AND chapter_no > $2 AND deleted_at IS NULL
        AND current_version_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM chapter_versions v
           WHERE v.id = chapters.current_version_id AND v.origin = 'import'
        )
      RETURNING id, chapter_no`,
    [workId, chapterNo, reason],
  );
  return result.rows
    .map((row) => ({ id: row.id, chapterNo: row.chapter_no }))
    .sort((a, b) => a.chapterNo - b.chapterNo);
}

/** 批量任务的幂等键存在 `tasks.payload_json` 里（不为此加列：一个键对应 N 条生成记录）。 */
function batchDedupeKeyOf(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const key = (payload as Record<string, unknown>).dedupeKey;
  return typeof key === 'string' ? key : null;
}

/** 认回已有批次的每一章：幂等命中时要能立刻报进度，而不是让作者重发一遍。 */
async function readBatchUnits(
  q: Queryable,
  taskId: string,
): Promise<readonly ChapterBatchUnit[]> {
  const result = await q.query<{
    id: string;
    chapter_id: string;
    chapter_no: number;
    base_version_id: string | null;
  }>(
    `SELECT g.id, g.chapter_id, c.chapter_no, g.base_version_id
       FROM generations g JOIN chapters c ON c.id = g.chapter_id
      WHERE g.task_id = $1 AND g.kind = 'chapter'
      ORDER BY c.chapter_no`,
    [taskId],
  );
  return result.rows.map((row) => ({
    generationId: row.id,
    chapterId: row.chapter_id,
    chapterNo: row.chapter_no,
    unitKey: `ch-${String(row.chapter_no)}`,
    baseVersionId: row.base_version_id ?? null,
  }));
}

export function createChapterStore(pool: Pool): ChapterStore {
  return {
    async listChapters(workId: string, input: ListChaptersInput = {}) {
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
      const cursor = decodeCursor(input.cursor);
      const result = await pool.query<ChapterRow>(
        `SELECT ${CHAPTER_COLUMNS} FROM chapters
          WHERE work_id = $1 AND deleted_at IS NULL
            AND ($2::int IS NULL OR volume_no = $2)
            AND ($3::text IS NULL OR status = $3)
            AND ($4::int IS NULL OR (order_index, id) > ($4, $5::uuid))
          ORDER BY order_index, id LIMIT $6`,
        [
          workId,
          input.volumeNo ?? null,
          input.status ?? null,
          cursor?.[0] === undefined ? null : Number(cursor[0]),
          cursor?.[1] ?? '00000000-0000-0000-0000-000000000000',
          limit,
        ],
      );
      const last = result.rows[result.rows.length - 1];
      return {
        items: result.rows.map(toChapter),
        nextCursor:
          result.rows.length === limit && last !== undefined
            ? encodeCursor([last.order_index, last.id])
            : null,
      };
    },

    async getChapter(id) {
      const result = await pool.query<ChapterRow>(
        `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toChapter(row);
    },

    async getChapterDetail(id) {
      const chapter = await this.getChapter(id);
      if (chapter === null) return null;
      const version =
        chapter.currentVersionId === null
          ? null
          : await this.getVersion(chapter.currentVersionId);
      const meta = await pool.query<Record<string, unknown>>(
        'SELECT * FROM chapter_meta WHERE chapter_id = $1',
        [id],
      );
      return {
        chapter,
        currentVersion: version,
        meta: meta.rows[0] ?? null,
        outlineChapter: await readChapterOutline(pool, chapter),
      } satisfies ChapterDetailRecord;
    },

    async getChapterBodyByNo(workId, chapterNo) {
      const result = await pool.query<{ chapter_id: string; chapter_no: number; version_id: string; body: string; word_count: number }>(
        `SELECT c.id AS chapter_id, c.chapter_no, v.id AS version_id, v.body, v.word_count
           FROM chapters c
           JOIN chapter_versions v ON v.id = c.current_version_id
          WHERE c.work_id = $1 AND c.chapter_no = $2 AND c.deleted_at IS NULL
          LIMIT 1`,
        [workId, chapterNo],
      );
      const row = result.rows[0];
      return row === undefined
        ? null
        : {
            chapterId: row.chapter_id,
            chapterNo: row.chapter_no,
            versionId: row.version_id,
            body: row.body,
            wordCount: row.word_count,
          };
    },

    async getRecentSummaries(workId, beforeChapterNo, limit) {
      const bounded = Math.min(Math.max(limit, 1), 20);
      const result = await pool.query<{ chapter_no: number; summary: string }>(
        `SELECT c.chapter_no, s.summary
           FROM chapter_summaries s
           JOIN chapters c ON c.id = s.chapter_id
          WHERE c.work_id = $1 AND c.chapter_no < $2 AND c.deleted_at IS NULL
            AND s.level = 'chapter'
          ORDER BY c.chapter_no DESC
          LIMIT $3`,
        [workId, beforeChapterNo, bounded],
      );
      return result.rows.map((row) => ({ chapterNo: row.chapter_no, summary: row.summary }));
    },

    async createChapter(input: CreateChapterInput) {
      return inTransaction(pool, async (client) => {
        const next = await client.query<{ chapter_no: number; order_index: number }>(
          `SELECT COALESCE(MAX(chapter_no), 0) + 1 AS chapter_no,
                  COALESCE(MAX(order_index), 0) + 1 AS order_index
             FROM chapters WHERE work_id = $1`,
          [input.workId],
        );
        const chapterNo = input.chapterNo ?? next.rows[0]?.chapter_no ?? 1;
        const orderIndex = input.orderIndex ?? next.rows[0]?.order_index ?? 1;
        const result = await client
          .query<ChapterRow>(
            `INSERT INTO chapters (work_id, chapter_no, title, volume_no, order_index, outline_chapter_id)
             VALUES ($1,$2,$3,COALESCE($4,1),$5,$6)
             RETURNING ${CHAPTER_COLUMNS}`,
            [
              input.workId,
              chapterNo,
              input.title ?? null,
              input.volumeNo ?? null,
              orderIndex,
              input.outlineChapterId ?? null,
            ],
          )
          .catch((error: unknown) => {
            if (isUniqueViolation(error)) {
              throw new StateConflictError(
                'chapters',
                `作品 ${input.workId} 已存在第 ${String(chapterNo)} 章`,
              );
            }
            throw error;
          });
        return toChapter(result.rows[0] as ChapterRow);
      });
    },

    async updateChapter(id, expectedRowVersion, patch: UpdateChapterPatch) {
      const hasTitle = Object.prototype.hasOwnProperty.call(patch, 'title');
      const result = await pool.query<ChapterRow>(
        `UPDATE chapters
            SET title = CASE WHEN $3::boolean THEN $4::text ELSE title END,
                volume_no = COALESCE($5::int, volume_no),
                order_index = COALESCE($6::int, order_index),
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND row_version = $2 AND deleted_at IS NULL
          RETURNING ${CHAPTER_COLUMNS}`,
        [id, expectedRowVersion, hasTitle, patch.title ?? null, patch.volumeNo ?? null, patch.orderIndex ?? null],
      );
      const row = result.rows[0];
      if (row === undefined) throw new RowVersionConflictError('chapters', id, expectedRowVersion);
      return toChapter(row);
    },

    async saveVersion(input: SaveVersionInput) {
      return inTransaction(pool, async (client) => {
        const current = await client.query<ChapterRow>(
          `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [input.chapterId],
        );
        const chapter = current.rows[0];
        if (chapter === undefined) throw new StateConflictError('chapters', `章节 ${input.chapterId} 不存在`);
        if (input.expectedRowVersion !== undefined && chapter.row_version !== input.expectedRowVersion) {
          throw new RowVersionConflictError('chapters', input.chapterId, input.expectedRowVersion);
        }
        const wordCount = countWords(input.body);
        const parentId = input.parentVersionId ?? chapter.current_version_id;
        // 修改率（FR-09）：以父版本为基准做句段级 LCS；与看板同一算法（core-domain）。
        const parentRow =
          parentId === null
            ? undefined
            : (
                await client.query<VersionRow>('SELECT * FROM chapter_versions WHERE id = $1', [
                  parentId,
                ])
              ).rows[0];
        const diff = computeDiffStats(parentRow?.body ?? null, input.body);
        const origin = originForRatio(diff.humanEditRatio, input.origin ?? 'human');
        const inserted = await client.query<VersionRow>(
          `INSERT INTO chapter_versions
             (chapter_id, version_no, body, word_count, origin, parent_version_id, generation_id,
              ai_char_count, human_edit_chars, human_edit_ratio, diff_stats_json)
           SELECT $1::uuid, COALESCE(MAX(version_no), 0) + 1, $2::text, $3::int, $4::text,
                  COALESCE($5::uuid, $6::uuid), $7::uuid, $8::int, $9::int, $10::numeric, $11::jsonb
             FROM chapter_versions WHERE chapter_id = $1
           RETURNING *`,
          [
            input.chapterId,
            input.body,
            wordCount,
            origin,
            input.parentVersionId ?? null,
            chapter.current_version_id,
            input.generationId ?? null,
            diff.aiCharCount,
            diff.humanEditChars,
            diff.humanEditRatio,
            JSON.stringify(diff),
          ],
        );
        const version = toVersion(inserted.rows[0] as VersionRow);
        const updated = await client.query<ChapterRow>(
          `UPDATE chapters
              SET current_version_id = $2, word_count = $3, status = 'draft',
                  stale_at = NULL, stale_reason = NULL,
                  row_version = row_version + 1, updated_at = now()
            WHERE id = $1 RETURNING ${CHAPTER_COLUMNS}`,
          [input.chapterId, version.id, wordCount],
        );
        return { version, chapter: toChapter(updated.rows[0] as ChapterRow) };
      });
    },

    async getVersion(id) {
      const result = await pool.query<VersionRow>(
        'SELECT * FROM chapter_versions WHERE id = $1',
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toVersion(row);
    },

    async listVersionDetails(chapterId) {
      const result = await pool.query<VersionRow>(
        'SELECT * FROM chapter_versions WHERE chapter_id = $1 ORDER BY version_no',
        [chapterId],
      );
      return result.rows.map(toVersion);
    },

    async rollback(chapterId, targetVersionId) {
      return inTransaction(pool, async (client) => {
        const current = await client.query<ChapterRow>(
          `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [chapterId],
        );
        const chapter = current.rows[0];
        if (chapter === undefined) throw new StateConflictError('chapters', `章节 ${chapterId} 不存在`);
        const target = await client.query<VersionRow>(
          'SELECT * FROM chapter_versions WHERE id = $1 AND chapter_id = $2',
          [targetVersionId, chapterId],
        );
        const targetRow = target.rows[0];
        if (targetRow === undefined) {
          throw new StateConflictError('chapter_versions', `版本 ${targetVersionId} 不属于章节 ${chapterId}`);
        }
        const inserted = await client.query<VersionRow>(
          `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin, parent_version_id)
           SELECT $1, COALESCE(MAX(version_no), 0) + 1, $2, $3, 'human', $4
             FROM chapter_versions WHERE chapter_id = $1
           RETURNING *`,
          [chapterId, targetRow.body, targetRow.word_count, chapter.current_version_id],
        );
        const version = toVersion(inserted.rows[0] as VersionRow);
        const updated = await client.query<ChapterRow>(
          `UPDATE chapters
              SET current_version_id = $2, word_count = $3, status = 'draft',
                  stale_at = NULL, stale_reason = NULL,
                  row_version = row_version + 1, updated_at = now()
            WHERE id = $1 RETURNING ${CHAPTER_COLUMNS}`,
          [chapterId, version.id, version.wordCount],
        );
        return { version, chapter: toChapter(updated.rows[0] as ChapterRow) };
      });
    },

    async adopt(chapterId, versionId) {
      return inTransaction(pool, async (client) => {
        const current = await client.query<ChapterRow>(
          `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [chapterId],
        );
        const chapter = current.rows[0];
        if (chapter === undefined) throw new StateConflictError('chapters', `章节 ${chapterId} 不存在`);
        const target = versionId ?? chapter.current_version_id;
        if (target === null) throw new StateConflictError('chapters', `章节 ${chapterId} 还没有可采纳的版本`);
        const version = await client.query<{ id: string }>(
          'SELECT id FROM chapter_versions WHERE id = $1 AND chapter_id = $2',
          [target, chapterId],
        );
        if (version.rows[0] === undefined) {
          throw new StateConflictError('chapter_versions', `版本 ${target} 不属于章节 ${chapterId}`);
        }
        const updated = await client.query<ChapterRow>(
          `UPDATE chapters
              SET status = 'adopted', adopted_version_id = $2, current_version_id = $2,
                  row_version = row_version + 1, updated_at = now()
            WHERE id = $1 RETURNING ${CHAPTER_COLUMNS}`,
          [chapterId, target],
        );
        return toChapter(updated.rows[0] as ChapterRow);
      });
    },

    async adoptChapters(input) {
      return inTransaction(pool, async (client) => {
        const adopted: ChapterSummaryRecord[] = [];
        const skipped: { id: string; chapterNo: number }[] = [];
        for (const chapterId of input.chapterIds) {
          const current = await client.query<ChapterRow>(
            `SELECT ${CHAPTER_COLUMNS} FROM chapters
              WHERE id = $1 AND work_id = $2 AND deleted_at IS NULL FOR UPDATE`,
            [chapterId, input.workId],
          );
          const chapter = current.rows[0];
          if (chapter === undefined) {
            throw new StateConflictError('chapters', `章节 ${chapterId} 不存在或不属于本作品`);
          }
          const target = chapter.current_version_id;
          if (target === null) {
            throw new StateConflictError('chapters', `第 ${String(chapter.chapter_no)} 章还没有可采纳的版本`);
          }
          if (chapter.status === 'adopted' && chapter.adopted_version_id === target) {
            skipped.push({ id: chapter.id, chapterNo: chapter.chapter_no });
            continue;
          }
          const updated = await client.query<ChapterRow>(
            `UPDATE chapters
                SET status = 'adopted', adopted_version_id = $2, current_version_id = $2,
                    row_version = row_version + 1, updated_at = now()
              WHERE id = $1 RETURNING ${CHAPTER_COLUMNS}`,
            [chapter.id, target],
          );
          adopted.push(toChapter(updated.rows[0] as ChapterRow));
        }
        return { adopted, skipped };
      });
    },

    async listPendingRevisions(chapterId) {
      const result = await pool.query<VersionRow>(
        `SELECT * FROM chapter_versions
          WHERE chapter_id = $1 AND state = 'pending'
          ORDER BY version_no DESC`,
        [chapterId],
      );
      return result.rows.map((row) => ({
        id: row.id,
        chapterId: row.chapter_id,
        versionNo: row.version_no,
        body: row.body,
        wordCount: row.word_count,
        origin: row.origin,
        wordCountUnit: row.word_count_unit ?? 'cjk-v1',
        generationId: row.generation_id ?? null,
        createdAt: row.created_at,
      }));
    },

    async mergeRevision(input) {
      return inTransaction(pool, async (client) => {
        const current = await client.query<ChapterRow>(
          `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [input.chapterId],
        );
        const chapter = current.rows[0];
        if (chapter === undefined) throw new StateConflictError('chapters', `章节 ${input.chapterId} 不存在`);

        const source = await client.query<VersionRow>(
          'SELECT * FROM chapter_versions WHERE id = $1 AND chapter_id = $2',
          [input.sourceVersionId, input.chapterId],
        );
        const sourceRow = source.rows[0];
        if (sourceRow === undefined) {
          throw new StateConflictError('chapter_versions', `版本 ${input.sourceVersionId} 不属于章节 ${input.chapterId}`);
        }
        if (sourceRow.state !== 'pending') {
          throw new StateConflictError('chapter_versions', `版本 ${input.sourceVersionId} 不是待合并修订稿（state=${String(sourceRow.state)}）`);
        }

        const wordCount = countWords(input.body);
        // 合并结果的修改率：以「合并前当前版本」为基准（用户逐段取舍后的实际改动量）。
        const baseRow =
          chapter.current_version_id === null
            ? undefined
            : (
                await client.query<VersionRow>('SELECT * FROM chapter_versions WHERE id = $1', [
                  chapter.current_version_id,
                ])
              ).rows[0];
        const diff = computeDiffStats(baseRow?.body ?? sourceRow.body, input.body);
        const inserted = await client.query<VersionRow>(
          `INSERT INTO chapter_versions
             (chapter_id, version_no, body, word_count, origin, parent_version_id,
              generation_id, state, word_count_unit, ai_char_count, human_edit_chars,
              human_edit_ratio, diff_stats_json)
           SELECT $1, COALESCE(MAX(version_no), 0) + 1, $2, $3, 'mixed', $4, $5, 'normal', $6,
                  $7, $8, $9, $10::jsonb
             FROM chapter_versions WHERE chapter_id = $1
           RETURNING *`,
          [
            input.chapterId,
            input.body,
            wordCount,
            sourceRow.id,
            sourceRow.generation_id ?? null,
            sourceRow.word_count_unit ?? 'cjk-v1',
            diff.aiCharCount,
            diff.humanEditChars,
            diff.humanEditRatio,
            JSON.stringify(diff),
          ],
        );
        const version = toVersion(inserted.rows[0] as VersionRow);
        await client.query(`UPDATE chapter_versions SET state = 'merged' WHERE id = $1`, [sourceRow.id]);

        const hasExpected = input.expectedRowVersion !== undefined;
        const updated = await client.query<ChapterRow>(
          `UPDATE chapters
              SET current_version_id = $2, word_count = $3, status = 'draft',
                  row_version = row_version + 1, updated_at = now()
            WHERE id = $1${hasExpected ? ' AND row_version = $4' : ''}
            RETURNING ${CHAPTER_COLUMNS}`,
          hasExpected
            ? [input.chapterId, version.id, wordCount, input.expectedRowVersion]
            : [input.chapterId, version.id, wordCount],
        );
        const row = updated.rows[0];
        if (row === undefined) {
          throw new RowVersionConflictError('chapters', input.chapterId, input.expectedRowVersion ?? 0);
        }
        return { version, chapter: toChapter(row) };
      });
    },

    async savePendingVersion(input) {
      return inTransaction(pool, async (client) => {
        const chapter = await client.query<ChapterRow>(
          `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL`,
          [input.chapterId],
        );
        const row = chapter.rows[0];
        if (row === undefined) throw new StateConflictError('chapters', `章节 ${input.chapterId} 不存在`);
        const parentId = input.parentVersionId ?? row.current_version_id;
        const parent =
          parentId === null
            ? undefined
            : (
                await client.query<VersionRow>('SELECT * FROM chapter_versions WHERE id = $1', [
                  parentId,
                ])
              ).rows[0];
        const diff = computeDiffStats(parent?.body ?? null, input.body);
        const wordCount = countWords(input.body);
        const inserted = await client.query<VersionRow>(
          `INSERT INTO chapter_versions
             (chapter_id, version_no, body, word_count, origin, parent_version_id, generation_id,
              state, word_count_unit, ai_char_count, human_edit_chars, human_edit_ratio, diff_stats_json)
           SELECT $1, COALESCE(MAX(version_no), 0) + 1, $2, $3, $4, $5, $6, 'pending', 'cjk-v1',
                  $7, $8, $9, $10::jsonb
             FROM chapter_versions WHERE chapter_id = $1
           RETURNING *`,
          [
            input.chapterId,
            input.body,
            wordCount,
            input.origin,
            parentId,
            input.generationId ?? null,
            diff.aiCharCount,
            diff.humanEditChars,
            diff.humanEditRatio,
            JSON.stringify(diff),
          ],
        );
        return toVersion(inserted.rows[0] as VersionRow);
      });
    },

    async createStyleRevision(input) {
      const result = await pool.query<StyleRevisionRow>(
        `INSERT INTO style_revisions (chapter_id, source_version_id, generation_id)
         VALUES ($1, $2, $3) RETURNING *`,
        [input.chapterId, input.sourceVersionId, input.generationId ?? null],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('style_revisions', '修订记录插入失败');
      return toStyleRevision(row);
    },

    async finishStyleRevision(id, input) {
      const result = await pool.query<StyleRevisionRow>(
        `UPDATE style_revisions
            SET result_version_id = COALESCE($2, result_version_id),
                diff_json = COALESCE($3::jsonb, diff_json),
                accepted = $4,
                reject_reason = $5
          WHERE id = $1 RETURNING *`,
        [
          id,
          input.resultVersionId ?? null,
          input.diff === undefined || input.diff === null ? null : JSON.stringify(input.diff),
          input.accepted ?? null,
          input.rejectReason ?? null,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('style_revisions', `修订记录 ${id} 不存在`);
      return toStyleRevision(row);
    },

    async listStyleRevisions(chapterId, limit = 20) {
      const result = await pool.query<StyleRevisionRow>(
        `SELECT * FROM style_revisions WHERE chapter_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [chapterId, Math.min(Math.max(limit, 1), 100)],
      );
      return result.rows.map(toStyleRevision);
    },

    async saveStyleReport(input: SaveStyleReportInput) {
      const existing = await pool.query<StyleReportRow>(
        `SELECT * FROM style_reports
          WHERE chapter_id = $1
            AND (($2::uuid IS NULL AND version_id IS NULL) OR version_id = $2)
            AND detector_version = $3
          ORDER BY created_at DESC LIMIT 1`,
        [input.chapterId, input.versionId ?? null, input.detectorVersion],
      );
      if (existing.rows[0] !== undefined) return toStyleReport(existing.rows[0]);
      const result = await pool.query<StyleReportRow>(
        `INSERT INTO style_reports (chapter_id, version_id, metrics_json, hits_json, detector_version)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5) RETURNING *`,
        [
          input.chapterId,
          input.versionId ?? null,
          JSON.stringify(input.metricsJson),
          input.hitsJson === undefined || input.hitsJson === null ? null : JSON.stringify(input.hitsJson),
          input.detectorVersion,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('style_reports', '文风报告插入失败');
      return toStyleReport(row);
    },

    async getLatestStyleReport(chapterId, input = {}) {
      const result = await pool.query<StyleReportRow>(
        `SELECT * FROM style_reports
          WHERE chapter_id = $1
            AND ($2::uuid IS NULL OR version_id = $2)
            AND ($3::text IS NULL OR detector_version = $3)
          ORDER BY created_at DESC LIMIT 1`,
        [chapterId, input.versionId ?? null, input.detectorVersion ?? null],
      );
      const row = result.rows[0];
      return row === undefined ? null : toStyleReport(row);
    },

    async listRecentWorkStyleReports(workId, input) {
      const result = await pool.query<StyleReportRow>(
        `SELECT * FROM (
           SELECT DISTINCT ON (sr.chapter_id) sr.*
             FROM style_reports sr
             JOIN chapters c ON c.id = sr.chapter_id
            WHERE c.work_id = $1
              AND c.deleted_at IS NULL
              AND sr.chapter_id <> $2::uuid
              AND ($3::int IS NULL OR c.chapter_no < $3::int)
            ORDER BY sr.chapter_id, sr.created_at DESC
         ) latest
         ORDER BY latest.chapter_no DESC
         LIMIT $4`,
        [
          workId,
          input.excludeChapterId,
          input.beforeChapterNo ?? null,
          Math.min(Math.max(input.limit, 1), 50),
        ],
      );
      return result.rows.map(toStyleReport);
    },

    async saveStyleFindings(inputs) {
      if (inputs.length === 0) return 0;
      const params: unknown[] = [];
      for (const finding of inputs) {
        params.push(
          finding.workId,
          finding.chapterId ?? null,
          finding.versionId ?? null,
          finding.kind,
          finding.severity,
          finding.spanStart,
          finding.spanEnd,
          finding.quote ?? null,
          JSON.stringify(finding.evidence ?? {}),
          JSON.stringify(finding.metric ?? {}),
          finding.score ?? null,
          finding.band ?? null,
          finding.confidence ?? null,
          finding.detectorVersion,
          finding.issueKey,
        );
      }
      const columns = inputs
        .map((_, index) => {
          const base = index * 15;
          return `($${String(base + 1)}, $${String(base + 2)}, $${String(base + 3)}, $${String(base + 4)}, $${String(base + 5)}, $${String(base + 6)}, $${String(base + 7)}, $${String(base + 8)}, $${String(base + 9)}::jsonb, $${String(base + 10)}::jsonb, $${String(base + 11)}::numeric, $${String(base + 12)}, $${String(base + 13)}, $${String(base + 14)}, $${String(base + 15)})`;
        })
        .join(', ');
      const result = await pool.query(
        `INSERT INTO style_findings
           (work_id, chapter_id, version_id, kind, severity, span_start, span_end, quote,
            evidence_json, metric_json, score, band, confidence, detector_version, issue_key)
         VALUES ${columns}
         ON CONFLICT (work_id, detector_version, issue_key) DO UPDATE
           SET chapter_id = EXCLUDED.chapter_id,
               version_id = EXCLUDED.version_id,
               severity = EXCLUDED.severity,
               span_start = EXCLUDED.span_start,
               span_end = EXCLUDED.span_end,
               quote = EXCLUDED.quote,
               evidence_json = EXCLUDED.evidence_json,
               metric_json = EXCLUDED.metric_json,
               score = EXCLUDED.score,
               band = EXCLUDED.band,
               confidence = EXCLUDED.confidence,
               updated_at = now()
           -- 只刷新内容快照；status / ignore_reason / feedback_label 是人工决定，保持原值。
         `,
        params,
      );
      return result.rowCount ?? 0;
    },

    async listStyleFindings(input) {
      const result = await pool.query<StyleFindingRow>(
        `SELECT * FROM style_findings
          WHERE work_id = $1
            AND ($2::uuid IS NULL OR chapter_id = $2)
            AND ($3::text IS NULL OR status = $3)
            AND ($4::text IS NULL OR detector_version = $4)
          ORDER BY created_at DESC
          LIMIT $5`,
        [input.workId, input.chapterId ?? null, input.status ?? null, input.detectorVersion ?? null, input.limit ?? 100],
      );
      return result.rows.map(toStyleFinding);
    },

    async getStyleFinding(id) {
      const result = await pool.query<StyleFindingRow>('SELECT * FROM style_findings WHERE id = $1', [id]);
      const row = result.rows[0];
      return row === undefined ? null : toStyleFinding(row);
    },

    async ignoreStyleFinding(id, reason) {
      const result = await pool.query<StyleFindingRow>(
        `UPDATE style_findings
            SET status = 'ignored', ignore_reason = $2, ignored_at = now(), updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [id, reason.trim()],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('style_findings', `审查项 ${id} 不存在`);
      return toStyleFinding(row);
    },

    async reopenStyleFinding(id) {
      const result = await pool.query<StyleFindingRow>(
        `UPDATE style_findings
            SET status = 'open', ignore_reason = NULL, ignored_at = NULL, updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [id],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('style_findings', `审查项 ${id} 不存在`);
      return toStyleFinding(row);
    },

    async resolveStyleFinding(id) {
      const result = await pool.query<StyleFindingRow>(
        `UPDATE style_findings
            SET status = 'resolved', updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [id],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('style_findings', `审查项 ${id} 不存在`);
      return toStyleFinding(row);
    },

    async setStyleFindingFeedback(id, label) {
      const result = await pool.query<StyleFindingRow>(
        `UPDATE style_findings
            SET feedback_label = $2, updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [id, label],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('style_findings', `审查项 ${id} 不存在`);
      return toStyleFinding(row);
    },

    async listIgnoredStyleIssueKeys(workId, detectorVersion) {
      const result = await pool.query<{ issue_key: string }>(
        `SELECT issue_key FROM style_findings
          WHERE work_id = $1 AND detector_version = $2 AND status = 'ignored'`,
        [workId, detectorVersion],
      );
      return result.rows.map((row) => row.issue_key);
    },

    async listStyleBaselineSamples(workId, input = {}) {
      const maxChapters = Math.max(1, Math.trunc(input.maxChapters ?? 600));
      const minBodyChars = Math.max(0, Math.trunc(input.minBodyChars ?? 200));
      const result = await pool.query<{
        chapter_no: number;
        version_id: string;
        body: string;
        origin: 'ai' | 'human' | 'mixed' | 'import';
        ratio: string | null;
      }>(
        // 每章只取最新一版：旧版本是历史稿，混进来会稀释「作者现在的笔法」
        `SELECT c.chapter_no, v.id AS version_id, v.body, v.origin,
                v.human_edit_ratio::text AS ratio
           FROM chapters c
           JOIN LATERAL (
             SELECT id, body, origin, human_edit_ratio
               FROM chapter_versions
              WHERE chapter_id = c.id
              ORDER BY version_no DESC
              LIMIT 1
           ) v ON true
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
            AND (v.origin IN ('human','import')
                 OR (v.origin = 'mixed' AND v.human_edit_ratio >= 0.3))
            AND length(v.body) >= $2
          ORDER BY c.chapter_no
          LIMIT $3`,
        [workId, minBodyChars, maxChapters],
      );
      return result.rows.map((row) => ({
        chapterNo: row.chapter_no,
        versionId: row.version_id,
        body: row.body,
        origin: row.origin,
        humanEditRatio: row.ratio === null ? null : Number(row.ratio),
      }));
    },

    async getStyleFindingTrend(workId, detectorVersion) {
      const result = await pool.query<{
        chapter_no: number;
        chapter_id: string;
        version_id: string | null;
        score: string | number | null;
        band: string | null;
        confidence: string | null;
        findings: string;
        open_findings: string;
        detected_at: Date | null;
      }>(
        `WITH latest AS (
           SELECT DISTINCT ON (sr.chapter_id)
                  sr.chapter_id, sr.version_id, sr.created_at,
                  (sr.metrics_json -> 'aiStyle' ->> 'score')::numeric AS score,
                  sr.metrics_json -> 'aiStyle' ->> 'band' AS band,
                  sr.metrics_json -> 'aiStyle' ->> 'confidence' AS confidence
             FROM style_reports sr
             JOIN chapters c ON c.id = sr.chapter_id
            WHERE c.work_id = $1
              AND ($2::text IS NULL OR sr.detector_version = $2)
              AND sr.metrics_json ? 'aiStyle'
            ORDER BY sr.chapter_id, sr.created_at DESC
         )
         SELECT c.chapter_no, c.id AS chapter_id, l.version_id, l.score, l.band, l.confidence,
                count(f.id)::int AS findings,
                count(f.id) FILTER (WHERE f.status = 'open')::int AS open_findings,
                l.created_at AS detected_at
           FROM latest l
           JOIN chapters c ON c.id = l.chapter_id
           LEFT JOIN style_findings f ON f.version_id = l.version_id
          GROUP BY c.chapter_no, c.id, l.version_id, l.score, l.band, l.confidence, l.created_at
          ORDER BY c.chapter_no`,
        [workId, detectorVersion ?? null],
      );
      return result.rows.map((row) => ({
        chapterNo: row.chapter_no,
        chapterId: row.chapter_id,
        versionId: row.version_id,
        score: row.score === null ? null : Number(row.score),
        band: row.band,
        confidence: row.confidence,
        findings: Number(row.findings),
        openFindings: Number(row.open_findings),
        detectedAt: row.detected_at,
      }));
    },

    async getStyleFindingCalibration(workId, detectorVersion): Promise<StyleFindingCalibration> {
      const counts = await pool.query<{ label: string | null; status: string; n: string }>(
        `SELECT feedback_label AS label, status, count(*)::text AS n
           FROM style_findings
          WHERE work_id = $1 AND detector_version = $2
          GROUP BY feedback_label, status`,
        [workId, detectorVersion],
      );
      let tp = 0;
      let fp = 0;
      let unsure = 0;
      let ignored = 0;
      for (const row of counts.rows) {
        if (row.label === 'tp') tp += Number(row.n);
        else if (row.label === 'fp') fp += Number(row.n);
        else if (row.label === 'unsure') unsure += Number(row.n);
        if (row.status === 'ignored') ignored += Number(row.n);
      }
      const reasons = await pool.query<{ kind: string; reason: string; n: string }>(
        `SELECT kind, ignore_reason AS reason, count(*)::text AS n
           FROM style_findings
          WHERE work_id = $1 AND detector_version = $2 AND status = 'ignored' AND ignore_reason IS NOT NULL
          GROUP BY kind, ignore_reason
          ORDER BY count(*) DESC, kind
          LIMIT 20`,
        [workId, detectorVersion],
      );
      return {
        detectorVersion,
        tp,
        fp,
        unsure,
        ignored,
        precision: tp + fp === 0 ? null : Math.round((tp / (tp + fp)) * 10_000) / 10_000,
        reasons: reasons.rows.map((row) => ({ kind: row.kind, reason: row.reason, count: Number(row.n) })),
      };
    },

    async discardRevision(chapterId, versionId) {
      const result = await pool.query(
        `UPDATE chapter_versions SET state = 'discarded', updated_at = now()
          WHERE id = $1 AND chapter_id = $2 AND state = 'pending'`,
        [versionId, chapterId],
      );
      if ((result.rowCount ?? 0) === 0) {
        throw new StateConflictError('chapter_versions', `版本 ${versionId} 不是章节 ${chapterId} 的待合并修订稿`);
      }
    },

    async createReviewSnapshot(input) {
      const result = await pool.query<SnapshotRow>(
        `INSERT INTO review_snapshots
           (work_id, chapter_id, source_version_id, source_review_ids, items_json, guidance)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)
         RETURNING *`,
        [
          input.workId,
          input.chapterId,
          input.sourceVersionId,
          JSON.stringify(input.sourceReviewIds),
          JSON.stringify(input.items),
          input.guidance ?? null,
        ],
      );
      return toSnapshot(result.rows[0] as SnapshotRow);
    },

    async listReviewSnapshots(chapterId) {
      const result = await pool.query<SnapshotRow>(
        `SELECT * FROM review_snapshots WHERE chapter_id = $1 ORDER BY created_at DESC, id DESC`,
        [chapterId],
      );
      return result.rows.map((row) => toSnapshot(row));
    },

    async getBookText(workId, input): Promise<{ text: string; chapterNos: readonly number[]; chars: number }> {
      const result = await pool.query<{ chapter_no: number; body: string }>(
        `SELECT c.chapter_no, v.body
           FROM chapters c
           JOIN chapter_versions v
             ON v.id = COALESCE(c.adopted_version_id, c.current_version_id)
          WHERE c.work_id = $1
            AND c.deleted_at IS NULL
            AND ($2::int IS NULL OR c.chapter_no <= $2)
            AND ($3::int IS NULL OR c.chapter_no >= $3)
          ORDER BY c.chapter_no ASC`,
        [workId, input?.uptoChapterNo ?? null, input?.fromChapterNo ?? null],
      );
      const maxChars = input?.maxChars ?? Number.MAX_SAFE_INTEGER;
      const parts: string[] = [];
      const chapterNos: number[] = [];
      let chars = 0;
      for (const row of result.rows) {
        if (chars >= maxChars) break;
        const head = `\n\n=== 第 ${String(row.chapter_no)} 章 ===\n`;
        const take = Math.max(0, maxChars - chars - head.length);
        const piece = row.body.slice(0, take);
        parts.push(head + piece);
        chapterNos.push(row.chapter_no);
        chars += head.length + piece.length;
      }
      return { text: parts.join(''), chapterNos, chars };
    },

    async getWorkWordCount(workId) {
      const result = await pool.query<{ total: number }>(
        'SELECT COALESCE(SUM(word_count), 0)::int AS total FROM chapters WHERE work_id = $1 AND deleted_at IS NULL',
        [workId],
      );
      return result.rows[0]?.total ?? 0;
    },

    async getLastMemoryChapterNo(workId): Promise<number | null> {
      const result = await pool.query<{ n: number | null }>(
        `SELECT max(c.chapter_no)::int AS n
           FROM chapter_meta m
           JOIN chapters c ON c.id = m.chapter_id
          WHERE c.work_id = $1
            AND c.deleted_at IS NULL
            AND m.constraint_bundle_hash IS NOT NULL`,
        [workId],
      );
      const value = result.rows[0]?.n ?? null;
      return typeof value === 'number' ? value : null;
    },

    async saveConstraintBundle(input: SaveConstraintBundleInput) {
      await pool.query(
        `INSERT INTO chapter_meta (chapter_id, constraint_bundle_json, constraint_bundle_hash)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (chapter_id) DO UPDATE SET
           constraint_bundle_json = EXCLUDED.constraint_bundle_json,
           constraint_bundle_hash = EXCLUDED.constraint_bundle_hash,
           updated_at = now()`,
        [input.chapterId, JSON.stringify(input.bundle), input.hash],
      );
      if (input.generationId !== undefined && input.generationId !== null) {
        await pool.query(
          'UPDATE generations SET constraint_bundle_hash = $2, updated_at = now() WHERE id = $1',
          [input.generationId, input.hash],
        );
      }
    },

    async getConstraintBundle(chapterId): Promise<ConstraintBundleRecord | null> {
      const result = await pool.query<{
        constraint_bundle_json: Record<string, unknown> | null;
        constraint_bundle_hash: string | null;
        updated_at: Date;
      }>(
        'SELECT constraint_bundle_json, constraint_bundle_hash, updated_at FROM chapter_meta WHERE chapter_id = $1',
        [chapterId],
      );
      const row = result.rows[0];
      if (row === undefined || row.constraint_bundle_json === null || row.constraint_bundle_hash === null) {
        return null;
      }
      return { bundle: row.constraint_bundle_json, hash: row.constraint_bundle_hash, updatedAt: row.updated_at };
    },

    async createConsistencyIssues(inputs: readonly NewConsistencyIssueInput[]): Promise<number> {
      if (inputs.length === 0) return 0;
      const params: unknown[] = [];
      const tuples = inputs.map((issue, index) => {
        const base = index * 11;
        params.push(
          issue.workId,
          issue.chapterId ?? null,
          issue.versionId ?? null,
          issue.dimension,
          issue.severity,
          issue.quote ?? null,
          JSON.stringify(issue.evidence),
          issue.detector ?? 'fullbook_llm',
          issue.detectorVersion ?? null,
          issue.auditRunId ?? null,
          issue.issueKey ?? null,
        );
        return `($${String(base + 1)}, $${String(base + 2)}, $${String(base + 3)}, $${String(base + 4)}, $${String(base + 5)}, $${String(base + 6)}, $${String(base + 7)}::jsonb, $${String(base + 8)}, $${String(base + 9)}, $${String(base + 10)}, $${String(base + 11)})`;
      });
      const result = await pool.query(
        `INSERT INTO consistency_issues
           (work_id, chapter_id, version_id, dimension, severity, quote, evidence_json,
            detector, detector_version, audit_run_id, issue_key)
         VALUES ${tuples.join(', ')}
         ON CONFLICT DO NOTHING`,
        params,
      );
      return result.rowCount ?? 0;
    },

    async listConsistencyIssues(input): Promise<readonly ConsistencyIssueRecord[]> {
      const result = await pool.query<{
        id: string;
        work_id: string;
        chapter_id: string | null;
        version_id: string | null;
        dimension: 'char' | 'timeline' | 'foreshadow' | 'outline';
        severity: 'hint' | 'warn';
        quote: string | null;
        evidence_json: Record<string, unknown> | null;
        status: 'open' | 'ignored' | 'resolved';
        detector: 'rule' | 'llm' | 'fullbook_llm';
        detector_version: string | null;
        audit_run_id: string | null;
        issue_key: string | null;
        ignore_reason: string | null;
        ignored_at: Date | null;
        calibration_verdict: string | null;
        created_at: Date;
      }>(
        `SELECT id, work_id, chapter_id, version_id, dimension, severity, quote, evidence_json,
                status, detector, detector_version, audit_run_id, issue_key,
                ignore_reason, ignored_at, calibration_verdict, created_at
           FROM consistency_issues
          WHERE work_id = $1
            AND ($2::text IS NULL OR detector = $2)
            AND ($3::text IS NULL OR status = $3)
            AND ($4::uuid IS NULL OR audit_run_id = $4)
          ORDER BY created_at DESC
          LIMIT $5`,
        [input.workId, input.detector ?? null, input.status ?? null, input.auditRunId ?? null, input.limit ?? 50],
      );
      return result.rows.map((row) => ({
        id: row.id,
        workId: row.work_id,
        ...(row.chapter_id === null ? {} : { chapterId: row.chapter_id }),
        ...(row.version_id === null ? {} : { versionId: row.version_id }),
        dimension: row.dimension,
        severity: row.severity,
        quote: row.quote,
        evidence: row.evidence_json ?? {},
        status: row.status,
        detector: row.detector,
        detectorVersion: row.detector_version,
        ...(row.audit_run_id === null ? {} : { auditRunId: row.audit_run_id }),
        ...(row.issue_key === null ? {} : { issueKey: row.issue_key }),
        ignoreReason: row.ignore_reason,
        ignoredAt: row.ignored_at,
        calibrationVerdict:
          row.calibration_verdict === 'true_positive' || row.calibration_verdict === 'false_positive'
            ? row.calibration_verdict
            : null,
        createdAt: row.created_at,
      }));
    },

    async listIgnoredIssueKeys(workId, detector) {
      const result = await pool.query<{ issue_key: string }>(
        `SELECT issue_key FROM consistency_issues
          WHERE work_id = $1 AND detector = $2 AND status = 'ignored' AND issue_key IS NOT NULL`,
        [workId, detector],
      );
      return result.rows.map((row) => row.issue_key);
    },

    async ignoreConsistencyIssue(id, reason) {
      const result = await pool.query<Record<string, unknown>>(
        `UPDATE consistency_issues
            SET status = 'ignored', ignore_reason = $2, ignored_at = now(), updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [id, reason],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('consistency_issues', `问题 ${id} 不存在`);
      return toConsistencyIssue(row);
    },

    async reopenConsistencyIssue(id) {
      const result = await pool.query<Record<string, unknown>>(
        `UPDATE consistency_issues
            SET status = 'open', ignore_reason = NULL, ignored_at = NULL, updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [id],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('consistency_issues', `问题 ${id} 不存在`);
      return toConsistencyIssue(row);
    },

    async applyConsistencyCalibration(workId, items) {
      if (items.length === 0) return 0;
      let updated = 0;
      for (const item of items) {
        const result =
          item.verdict === 'true_positive'
            ? await pool.query(
                `UPDATE consistency_issues
                    SET status = 'resolved', calibration_verdict = 'true_positive',
                        ignore_reason = COALESCE($3, ignore_reason), updated_at = now()
                  WHERE id = $1 AND work_id = $2`,
                [item.issueId, workId, item.note ?? null],
              )
            : await pool.query(
                `UPDATE consistency_issues
                    SET status = 'ignored', calibration_verdict = 'false_positive',
                        ignore_reason = COALESCE($3, '人工判定误报'),
                        ignored_at = COALESCE(ignored_at, now()), updated_at = now()
                  WHERE id = $1 AND work_id = $2`,
                [item.issueId, workId, item.note ?? null],
              );
        updated += result.rowCount ?? 0;
      }
      return updated;
    },

    async createAuditRun(input) {
      const result = await pool.query<AuditRunRow>(
        `INSERT INTO audit_runs (work_id, task_id, scope, from_chapter, to_chapter)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [input.workId, input.taskId ?? null, input.scope ?? 'fullbook', input.fromChapter, input.toChapter],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('audit_runs', '巡检运行插入失败');
      return toAuditRun(row);
    },

    async finishAuditRun(id, input) {
      const result = await pool.query<AuditRunRow>(
        `UPDATE audit_runs
            SET status = $2, issue_count = $3,
                constraint_bundle_hash = $4, cross_chapter_refs_json = $5::jsonb,
                summary = $6, model_name = $7, cost_micro = $8, duration_ms = $9,
                error_code = $10, finished_at = now()
          WHERE id = $1
          RETURNING *`,
        [
          id,
          input.status,
          input.issueCount,
          input.constraintBundleHash ?? null,
          input.crossChapterRefs === undefined ? null : JSON.stringify(input.crossChapterRefs),
          input.summary ?? null,
          input.modelName ?? null,
          (input.costMicro ?? 0n).toString(),
          input.durationMs ?? null,
          input.errorCode ?? null,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('audit_runs', `巡检运行 ${id} 不存在`);
      return toAuditRun(row);
    },

    async getAuditRun(id) {
      const result = await pool.query<AuditRunRow>('SELECT * FROM audit_runs WHERE id = $1', [id]);
      const row = result.rows[0];
      return row === undefined ? null : toAuditRun(row);
    },

    async findRecentTask(input) {
      // payloadKey 只来自调用方常量（不拼用户输入）。
      const result = await pool.query<{ id: string; status: string; created_at: Date }>(
        `SELECT id, status, created_at FROM tasks
          WHERE work_id = $1 AND type = $2
            AND payload_json ->> $3 = $4
            AND created_at > now() - ($5::int * interval '1 second')
          ORDER BY created_at DESC
          LIMIT 1`,
        [input.workId, input.type, input.payloadKey, input.payloadValue, input.withinSeconds],
      );
      const row = result.rows[0];
      return row === undefined ? null : { id: row.id, status: row.status, createdAt: row.created_at };
    },

    async getWorkspaceStats(input) {
      const params = [
        input.workId,
        input.volumeNo ?? null,
        input.from ?? null,
        input.to ?? null,
      ];

      const content = await pool.query<{
        chapter_count: number;
        word_count: number;
        ai_char_count: number;
        human_edit_chars: number;
      }>(
        `SELECT count(*)::int AS chapter_count,
                COALESCE(SUM(c.word_count), 0)::int AS word_count,
                COALESCE(SUM(v.ai_char_count), 0)::int AS ai_char_count,
                COALESCE(SUM(v.human_edit_chars), 0)::int AS human_edit_chars
           FROM chapters c
           LEFT JOIN chapter_versions v ON v.id = c.current_version_id
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
            AND ($2::int IS NULL OR c.volume_no = $2)
            AND ($3::timestamptz IS NULL OR c.updated_at >= $3)
            AND ($4::timestamptz IS NULL OR c.updated_at < $4)`,
        params,
      );

      const duration = await pool.query<{ generations: number; avg_duration_ms: number | null }>(
        `SELECT count(*)::int AS generations,
                AVG(g.duration_ms)::int AS avg_duration_ms
           FROM generations g
           JOIN chapters c ON c.id = g.chapter_id
          WHERE g.work_id = $1 AND g.kind = 'chapter' AND g.status = 'completed'
            AND g.duration_ms IS NOT NULL
            AND ($2::int IS NULL OR c.volume_no = $2)
            AND ($3::timestamptz IS NULL OR g.created_at >= $3)
            AND ($4::timestamptz IS NULL OR g.created_at < $4)`,
        params,
      );

      const style = await pool.query<{
        chapter_no: number;
        metrics_json: Record<string, unknown> | null;
        created_at: Date;
      }>(
        `SELECT DISTINCT ON (c.chapter_no) c.chapter_no, s.metrics_json, s.created_at
           FROM style_reports s
           JOIN chapters c ON c.id = s.chapter_id
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
            AND ($2::int IS NULL OR c.volume_no = $2)
            AND ($3::timestamptz IS NULL OR s.created_at >= $3)
            AND ($4::timestamptz IS NULL OR s.created_at < $4)
          ORDER BY c.chapter_no, s.created_at DESC`,
        params,
      );

      const volumes = await pool.query<{ volume_no: number; chapter_count: number; word_count: number }>(
        `SELECT c.volume_no,
                count(*)::int AS chapter_count,
                COALESCE(SUM(c.word_count), 0)::int AS word_count
           FROM chapters c
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
            AND ($2::int IS NULL OR c.volume_no = $2)
            AND ($3::timestamptz IS NULL OR c.updated_at >= $3)
            AND ($4::timestamptz IS NULL OR c.updated_at < $4)
          GROUP BY c.volume_no ORDER BY c.volume_no`,
        params,
      );

      const row = content.rows[0];
      const aiCharCount = row?.ai_char_count ?? 0;
      const humanEditChars = row?.human_edit_chars ?? 0;
      const denom = aiCharCount + humanEditChars;
      return {
        content: {
          chapterCount: row?.chapter_count ?? 0,
          wordCount: row?.word_count ?? 0,
          aiCharCount,
          humanEditChars,
          humanEditRatio: denom === 0 ? 0 : Math.round((humanEditChars / denom) * 10_000) / 10_000,
        },
        duration: {
          generations: duration.rows[0]?.generations ?? 0,
          avgDurationMs: duration.rows[0]?.avg_duration_ms ?? null,
        },
        styleTrend: style.rows.map((item) => {
          const charCount = Number(item.metrics_json?.charCount ?? 0);
          const negativeHits = Number(item.metrics_json?.negativeHits ?? 0);
          return {
            chapterNo: item.chapter_no,
            charCount,
            negativeHits,
            clicheDensity:
              charCount === 0 ? 0 : Math.round(((negativeHits * 1000) / charCount) * 10_000) / 10_000,
            createdAt: item.created_at,
          };
        }),
        byVolume: volumes.rows.map((item) => ({
          volumeNo: item.volume_no,
          chapterCount: item.chapter_count,
          wordCount: item.word_count,
        })),
      } satisfies WorkspaceStatsRecord;
    },

    async getWritingDaily(input) {
      const days = Math.min(Math.max(input.days ?? 30, 1), 180);
      const since = new Date();
      since.setHours(0, 0, 0, 0);
      since.setDate(since.getDate() - (days - 1));

      const points = await queryNetWords(pool, { workId: input.workId, since, bucket: 'day' });
      const byDate = new Map(points.map((point) => [point.key, point.words]));
      const key = (date: Date): string => {
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${String(date.getFullYear())}-${month}-${day}`;
      };
      const todayWords = byDate.get(key(new Date())) ?? 0;

      // 连续天数：今日写了就从今日数；今日还没写就从昨日数（不把「今天还没开始」算成断更）
      const cursor = new Date();
      cursor.setHours(12, 0, 0, 0);
      if (todayWords === 0) cursor.setDate(cursor.getDate() - 1);
      let streakDays = 0;
      while ((byDate.get(key(cursor)) ?? 0) > 0) {
        streakDays += 1;
        cursor.setDate(cursor.getDate() - 1);
      }

      return {
        points: points.map((point) => ({ date: point.key, words: point.words })),
        todayWords,
        streakDays,
      } satisfies WritingDailyRecord;
    },

    async getProcessMetrics(input) {
      const days = Math.min(Math.max(input.days ?? 30, 1), 365);
      const since = new Date();
      since.setHours(0, 0, 0, 0);
      since.setDate(since.getDate() - (days - 1));

      const [dailyPoints, hourPoints, chapterRows, ratioRows, workRow] = await Promise.all([
        queryNetWords(pool, { workId: input.workId, since, bucket: 'day' }),
        queryNetWords(pool, { workId: input.workId, since, bucket: 'hour' }),
        pool.query<{
          chapter_no: number;
          title: string | null;
          word_count: number;
          status: string;
          generations: number;
          versions: number;
          first_at: Date | null;
          last_at: Date | null;
        }>(
          `SELECT c.chapter_no, c.title, c.word_count, c.status,
                  COALESCE(g.generations, 0)::int AS generations,
                  COALESCE(v.versions, 0)::int AS versions,
                  v.first_at, v.last_at
             FROM chapters c
             LEFT JOIN (
               SELECT chapter_id, count(*)::int AS generations
                 FROM generations
                WHERE work_id = $1 AND kind = 'chapter' AND status = 'completed'
                GROUP BY chapter_id
             ) g ON g.chapter_id = c.id
             LEFT JOIN (
               SELECT chapter_id, count(*)::int AS versions, min(created_at) AS first_at, max(created_at) AS last_at
                 FROM chapter_versions
                GROUP BY chapter_id
             ) v ON v.chapter_id = c.id
            WHERE c.work_id = $1 AND c.deleted_at IS NULL
              AND ($2::int IS NULL OR c.volume_no = $2)
            ORDER BY c.chapter_no`,
          [input.workId, input.volumeNo ?? null],
        ),
        pool.query<{ chapter_no: number; ratio: string; created_at: Date }>(
          `SELECT c.chapter_no, v.human_edit_ratio::text AS ratio, v.created_at
             FROM chapter_versions v
             JOIN chapters c ON c.id = v.chapter_id
            WHERE c.work_id = $1 AND c.deleted_at IS NULL
              AND v.human_edit_ratio IS NOT NULL
              AND ($2::int IS NULL OR c.volume_no = $2)
            ORDER BY v.created_at DESC
            LIMIT 300`,
          [input.workId, input.volumeNo ?? null],
        ),
        pool.query<{ target_length: number | null; written: number }>(
          `SELECT w.target_length,
                  COALESCE((SELECT SUM(c.word_count) FROM chapters c
                             WHERE c.work_id = w.id AND c.deleted_at IS NULL), 0)::int AS written
             FROM works w WHERE w.id = $1`,
          [input.workId],
        ),
      ]);

      const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, words: 0 }));
      for (const point of hourPoints) {
        const hour = Number(point.key);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
        // 同一个「几点」会横跨多天：必须累加，不能覆盖（否则时/日总量对不上）
        hours[hour] = { hour, words: (hours[hour]?.words ?? 0) + point.words };
      }

      return {
        daily: dailyPoints.map((point) => ({ date: point.key, words: point.words })),
        hours,
        chapters: chapterRows.rows.map((row) => ({
          chapterNo: row.chapter_no,
          title: row.title,
          wordCount: row.word_count,
          status: row.status,
          generations: row.generations,
          versions: row.versions,
          firstAt: row.first_at,
          lastAt: row.last_at,
        })),
        // UI 要时间升序画趋势；SQL 取最近 300 条（倒序），这里翻回来
        editRatio: ratioRows.rows
          .map((row) => ({ chapterNo: row.chapter_no, ratio: Number(row.ratio), at: row.created_at }))
          .reverse(),
        targetLength: workRow.rows[0]?.target_length ?? null,
        writtenWords: workRow.rows[0]?.written ?? 0,
      } satisfies ProcessMetricsRecord;
    },

    async listRecentChapterBodies(input) {
      const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
      const result = await pool.query<{ body: string }>(
        `SELECT v.body
           FROM chapters c
           JOIN chapter_versions v ON v.id = c.current_version_id
          WHERE c.work_id = $1
            AND c.deleted_at IS NULL
            AND ($2::uuid IS NULL OR c.id <> $2)
          ORDER BY c.chapter_no DESC
          LIMIT $3`,
        [input.workId, input.excludeChapterId ?? null, limit],
      );
      return result.rows.map((row) => row.body);
    },

    async findEntityMentions(input) {
      const out: EntityMentionRecord[] = [];
      for (const entity of input.entities) {
        const name = entity.name.trim().toLowerCase();
        // 单字名会把整本书都算命中，直接视为「无法判定」
        if (name.length < 2) {
          out.push({ id: entity.id, chapters: [] });
          continue;
        }
        const result = await pool.query<{ chapter_no: number; chapter_id: string | null; title: string | null; source: 'body' | 'outline' }>(
          `SELECT c.chapter_no, c.id AS chapter_id, c.title, 'body'::text AS source
             FROM chapters c
             JOIN chapter_versions v ON v.id = c.current_version_id
            WHERE c.work_id = $1 AND c.deleted_at IS NULL
              AND position($2::text in lower(v.body)) > 0
           UNION ALL
           SELECT oc.chapter_no,
                  (SELECT c2.id FROM chapters c2
                    WHERE c2.work_id = $1 AND c2.chapter_no = oc.chapter_no AND c2.deleted_at IS NULL
                    LIMIT 1) AS chapter_id,
                  oc.title,
                  'outline'::text AS source
             FROM outline_chapters oc
             JOIN (
               SELECT id FROM outlines
                WHERE work_id = $1 AND level = 'L2'
                ORDER BY (status = 'confirmed') DESC, version DESC
                LIMIT 1
             ) latest ON latest.id = oc.outline_id
            WHERE position(
                    $2::text in lower(
                      coalesce(oc.events_json::text, '') || ' ' ||
                      coalesce(oc.info_gain, '') || ' ' ||
                      coalesce(oc.hook, '')
                    )
                  ) > 0
            ORDER BY chapter_no`,
          [input.workId, name],
        );
        const byChapter = new Map<number, { chapterId: string | null; title: string | null; sources: Set<'body' | 'outline'> }>();
        for (const row of result.rows) {
          const entry = byChapter.get(row.chapter_no) ?? {
            chapterId: row.chapter_id,
            title: row.title,
            sources: new Set<'body' | 'outline'>(),
          };
          if (entry.chapterId === null) entry.chapterId = row.chapter_id;
          if (entry.title === null) entry.title = row.title;
          entry.sources.add(row.source);
          byChapter.set(row.chapter_no, entry);
        }
        out.push({
          id: entity.id,
          chapters: [...byChapter.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([chapterNo, entry]) => ({
              chapterNo,
              chapterId: entry.chapterId,
              title: entry.title,
              sources: [...entry.sources].sort() as ('body' | 'outline')[],
            })),
        });
      }
      return out;
    },

    async markChaptersStaleByIds(workId, chapterIds, reason) {
      if (chapterIds.length === 0) return 0;
      const result = await pool.query(
        `UPDATE chapters
            SET stale_at = COALESCE(stale_at, now()), stale_reason = $3, updated_at = now()
          WHERE work_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL
            AND current_version_id IS NOT NULL`,
        [workId, [...new Set(chapterIds)], reason],
      );
      return result.rowCount ?? 0;
    },

    async listManuscript(input) {
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 5000);
      const result = await pool.query<{
        chapter_no: number;
        volume_no: number;
        title: string | null;
        status: string;
        word_count: number;
        body: string | null;
      }>(
        `SELECT c.chapter_no, c.volume_no, c.title, c.status, c.word_count, v.body
           FROM chapters c
           LEFT JOIN chapter_versions v ON v.id = c.current_version_id
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
            AND ($2::int IS NULL OR c.chapter_no >= $2)
          ORDER BY c.chapter_no
          LIMIT $3`,
        [input.workId, input.fromChapterNo ?? null, limit],
      );
      return result.rows.map((row) => ({
        chapterNo: row.chapter_no,
        volumeNo: row.volume_no,
        title: row.title,
        status: row.status,
        wordCount: row.word_count,
        body: row.body ?? '',
      }));
    },

    async listMilestoneVersions(workId, options) {
      const result = await pool.query<{
        chapter_no: number;
        version_no: number;
        origin: string;
        state: string;
        word_count: number;
        created_at: Date;
        body: string;
      }>(
        `SELECT c.chapter_no, v.version_no, v.origin, v.state, v.word_count, v.created_at, v.body
           FROM chapter_versions v
           JOIN chapters c ON c.id = v.chapter_id
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
            AND (
              $2::boolean
              OR v.origin IN ('ai', 'import', 'mixed')
              OR v.state IN ('merged', 'pending')
              OR c.current_version_id = v.id
              OR c.adopted_version_id = v.id
            )
          ORDER BY c.chapter_no, v.version_no`,
        [workId, options?.includeAll === true],
      );
      return result.rows.map((row) => ({
        chapterNo: row.chapter_no,
        versionNo: row.version_no,
        origin: row.origin,
        state: row.state,
        wordCount: row.word_count,
        createdAt: row.created_at,
        body: row.body,
      }));
    },

    async createRecoveryCandidate(input) {
      const result = await pool.query<RecoveryRow>(
        `INSERT INTO recovery_candidates
           (work_id, chapter_id, generation_id, kind, partial_text, base_version_id, source_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          input.workId,
          input.chapterId,
          input.generationId ?? null,
          input.kind ?? 'draft',
          input.partialText,
          input.baseVersionId ?? null,
          input.sourceHash ?? null,
        ],
      );
      return toRecoveryCandidate(result.rows[0] as RecoveryRow);
    },

    async listRecoveryCandidates(workId, status = 'open') {
      const result = await pool.query<RecoveryRow>(
        `SELECT * FROM recovery_candidates
          WHERE work_id = $1 AND status = $2
          ORDER BY created_at DESC, id DESC`,
        [workId, status],
      );
      return result.rows.map((row) => toRecoveryCandidate(row));
    },

    async resolveRecoveryCandidate(id, action) {
      const next = action === 'resume' ? 'resumed' : 'discarded';
      const result = await pool.query<RecoveryRow>(
        `UPDATE recovery_candidates
            SET status = $2, updated_at = now()
          WHERE id = $1 AND status = 'open'
          RETURNING *`,
        [id, next],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('recovery_candidates', `恢复候选 ${id} 不存在或已处理`);
      return toRecoveryCandidate(row);
    },

    async cancelPausedChapterTasks(workId) {
      const result = await pool.query(
        `UPDATE tasks t
            SET status = 'cancelled', pause_requested = false, finished_at = now(),
                row_version = row_version + 1, updated_at = now()
          WHERE t.work_id = $1 AND t.type = 'chapter_write' AND t.status = 'paused'
            AND NOT EXISTS (
              SELECT 1 FROM generations g
               WHERE g.task_id = t.id AND g.status IN ('queued', 'running')
            )`,
        [workId],
      );
      return result.rowCount ?? 0;
    },

    async createChapterGeneration(input) {
      try {
        return await inTransaction(pool, async (client) => {
          const chapterResult = await client.query<ChapterRow>(
            `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
            [input.chapterId],
          );
          const chapter = chapterResult.rows[0];
          if (chapter === undefined || chapter.work_id !== input.workId) {
            throw new StateConflictError('chapters', `章节 ${input.chapterId} 不属于作品 ${input.workId}`);
          }
          if (input.dedupeKey !== undefined && input.dedupeKey !== null) {
            const existing = await client.query<{ id: string; task_id: string | null }>(
              'SELECT id, task_id FROM generations WHERE chapter_id = $1 AND dedupe_key = $2',
              [input.chapterId, input.dedupeKey],
            );
            const row = existing.rows[0];
            if (row !== undefined && row.task_id !== null) {
              return {
                generationId: row.id,
                taskId: row.task_id,
                unitKey: `ch-${String(chapter.chapter_no)}`,
                chapterNo: chapter.chapter_no,
                deduped: true,
              } satisfies CreateChapterGenerationResult;
            }
          }
          const active = await client.query<{ id: string }>(
            `SELECT id FROM generations
              WHERE chapter_id = $1 AND kind = 'chapter' AND status IN ('queued', 'running', 'paused')
              LIMIT 1`,
            [input.chapterId],
          );
          if (active.rows[0] !== undefined) {
            throw new ActiveConflictError(
              'generations',
              'ux_active_generation',
              `章节 ${input.chapterId} 已有活跃生成 ${active.rows[0].id}`,
            );
          }
          const taskResult = await client.query<TaskRow>(
            `INSERT INTO tasks (work_id, type, status, total_units, autonomy_mode, payload_json)
             VALUES ($1, 'chapter_write', 'queued', 1, $2, $3::jsonb)
             RETURNING ${TASK_COLUMNS}`,
            [
              input.workId,
              input.autonomyMode ?? null,
              JSON.stringify({ chapterId: input.chapterId, chapterNo: chapter.chapter_no }),
            ],
          );
          const task = taskResult.rows[0] as TaskRow;
          const unitKey = `ch-${String(chapter.chapter_no)}`;
          await client.query(
            `INSERT INTO task_steps (task_id, unit_key, status) VALUES ($1, $2, 'pending')`,
            [task.id, unitKey],
          );
          const generationResult = await client.query<{ id: string }>(
            `INSERT INTO generations
               (work_id, chapter_id, task_id, kind, role, mode, status, dedupe_key, base_version_id, model_id)
             VALUES ($1,$2,$3,'chapter','writer',$4,'queued',$5,$6,$7)
             RETURNING id`,
            [
              input.workId,
              input.chapterId,
              task.id,
              input.mode ?? 'byok',
              input.dedupeKey ?? null,
              input.baseVersionId ?? null,
              input.modelId ?? null,
            ],
          );
          const generationId = generationResult.rows[0]?.id;
          if (generationId === undefined) throw new StateConflictError('generations', '生成记录插入失败');
          await client.query(
            `UPDATE chapters SET status = 'generating', row_version = row_version + 1, updated_at = now()
              WHERE id = $1`,
            [input.chapterId],
          );
          return {
            generationId,
            taskId: task.id,
            unitKey,
            chapterNo: chapter.chapter_no,
            deduped: false,
          } satisfies CreateChapterGenerationResult;
        });
      } catch (error) {
        if (isUniqueViolation(error) && error.constraint === 'ux_generation_dedupe') {
          const existing = await pool.query<{ id: string; task_id: string | null }>(
            'SELECT id, task_id FROM generations WHERE chapter_id = $1 AND dedupe_key = $2',
            [input.chapterId, input.dedupeKey ?? null],
          );
          const row = existing.rows[0];
          if (row !== undefined && row.task_id !== null) {
            const chapter = await this.getChapter(input.chapterId);
            return {
              generationId: row.id,
              taskId: row.task_id,
              unitKey: `ch-${String(chapter?.chapterNo ?? 1)}`,
              chapterNo: chapter?.chapterNo ?? 1,
              deduped: true,
            };
          }
        }
        if (isUniqueViolation(error)) {
          throw new ActiveConflictError(
            'generations',
            error.constraint ?? 'ux_active_generation',
            '同一章只允许一个活跃的正文生成',
          );
        }
        throw error;
      }
    },

    async createChapterBatchGeneration(input): Promise<CreateChapterBatchResult> {
      return inTransaction(pool, async (client) => {
        const activeBatch = await client.query<TaskRow>(
          `SELECT ${TASK_COLUMNS} FROM tasks
            WHERE work_id = $1 AND type = 'chapter_write_batch'
              AND status IN ('queued', 'running', 'paused')
            ORDER BY created_at LIMIT 1`,
          [input.workId],
        );
        const running = activeBatch.rows[0];
        if (running !== undefined) {
          if (
            input.dedupeKey !== undefined &&
            input.dedupeKey !== null &&
            batchDedupeKeyOf(running.payload_json) === input.dedupeKey
          ) {
            return {
              taskId: running.id,
              units: await readBatchUnits(client, running.id),
              deduped: true,
            };
          }
          throw new StateConflictError(
            'tasks',
            `本作品这一批还在跑（任务 ${running.id}）：等当前章写完可暂停，也可直接取消`,
          );
        }

        const locked: { chapterId: string; chapterNo: number; baseVersionId: string | null }[] = [];
        for (const chapterId of input.chapterIds) {
          const chapterResult = await client.query<ChapterRow>(
            `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
            [chapterId],
          );
          const chapter = chapterResult.rows[0];
          if (chapter === undefined || chapter.work_id !== input.workId) {
            throw new StateConflictError('chapters', `章节 ${chapterId} 不存在或不属于作品 ${input.workId}`);
          }
          const active = await client.query<{ id: string }>(
            `SELECT id FROM generations
              WHERE chapter_id = $1 AND kind = 'chapter' AND status IN ('queued', 'running', 'paused')
              LIMIT 1`,
            [chapterId],
          );
          if (active.rows[0] !== undefined) {
            throw new StateConflictError(
              'generations',
              `第 ${String(chapter.chapter_no)} 章已有活跃的正文生成，不能同时并入批量`,
            );
          }
          locked.push({
            chapterId,
            chapterNo: chapter.chapter_no,
            baseVersionId: chapter.current_version_id,
          });
        }

        const taskResult = await client.query<TaskRow>(
          `INSERT INTO tasks (work_id, type, status, total_units, autonomy_mode, payload_json)
           VALUES ($1, 'chapter_write_batch', 'queued', $2, $3, $4::jsonb)
           RETURNING ${TASK_COLUMNS}`,
          [
            input.workId,
            locked.length,
            input.autonomyMode ?? null,
            JSON.stringify({
              chapterNos: locked.map((row) => row.chapterNo),
              ...(input.dedupeKey === undefined || input.dedupeKey === null
                ? {}
                : { dedupeKey: input.dedupeKey }),
              // 巡检参数进 payload：续跑/巡检节奏不依赖内存闭包，重启后读任务记录也能还原。
              ...(input.autoAudit === undefined ? {} : { autoAudit: input.autoAudit }),
              ...(input.auditEvery === undefined ? {} : { auditEvery: input.auditEvery }),
            }),
          ],
        );
        const task = taskResult.rows[0] as TaskRow;
        const units: ChapterBatchUnit[] = [];
        for (const chapter of locked) {
          const unitKey = `ch-${String(chapter.chapterNo)}`;
          await client.query(
            `INSERT INTO task_steps (task_id, unit_key, status) VALUES ($1, $2, 'pending')`,
            [task.id, unitKey],
          );
          const generationResult = await client.query<{ id: string }>(
            `INSERT INTO generations
               (work_id, chapter_id, task_id, kind, role, mode, status, base_version_id, model_id)
             VALUES ($1,$2,$3,'chapter','writer',$4,'queued',$5,$6)
             RETURNING id`,
            [
              input.workId,
              chapter.chapterId,
              task.id,
              input.mode ?? 'byok',
              chapter.baseVersionId,
              input.modelId ?? null,
            ],
          );
          const generationId = generationResult.rows[0]?.id;
          if (generationId === undefined) throw new StateConflictError('generations', '批量生成记录插入失败');
          await client.query(
            `UPDATE chapters SET status = 'generating', row_version = row_version + 1, updated_at = now()
              WHERE id = $1`,
            [chapter.chapterId],
          );
          units.push({
            generationId,
            chapterId: chapter.chapterId,
            chapterNo: chapter.chapterNo,
            unitKey,
            baseVersionId: chapter.baseVersionId,
          });
        }
        return { taskId: task.id, units, deduped: false };
      });
    },

    async releaseBatchPendingUnits(taskId, reason) {
      return inTransaction(pool, async (client) => {
        const freed = await client.query<{ id: string }>(
          `WITH freed AS (
             UPDATE generations
                SET status = CASE WHEN $2 = 'user_cancelled' THEN 'aborted' ELSE 'paused' END,
                    abort_reason = CASE WHEN $2 = 'user_cancelled' THEN 'user_cancelled' ELSE abort_reason END,
                    updated_at = now()
              WHERE task_id = $1 AND kind = 'chapter' AND status = 'queued'
              RETURNING chapter_id
           )
           UPDATE chapters c
              SET status = CASE WHEN c.current_version_id IS NULL THEN 'planned' ELSE 'draft' END,
                  row_version = row_version + 1, updated_at = now()
             FROM freed
            WHERE c.id = freed.chapter_id AND c.status = 'generating'
           RETURNING c.id`,
          [taskId, reason],
        );
        return freed.rows.length;
      });
    },

    async inspectBatchChapters(workId, chapterNos) {
      const result = await pool.query<{ chapter_id: string; chapter_no: number; has_outline: boolean; has_body: boolean }>(
        `SELECT c.id AS chapter_id, c.chapter_no,
                EXISTS (
                  SELECT 1 FROM outline_chapters oc
                    JOIN outlines o ON o.id = oc.outline_id
                   WHERE o.work_id = c.work_id AND o.level = 'L2' AND o.status = 'confirmed'
                     AND oc.chapter_no = c.chapter_no
                ) AS has_outline,
                (c.current_version_id IS NOT NULL) AS has_body
           FROM chapters c
          WHERE c.work_id = $1 AND c.deleted_at IS NULL AND c.chapter_no = ANY($2::int[])
          ORDER BY c.chapter_no`,
        [workId, chapterNos],
      );
      return result.rows.map((row) => ({
        chapterId: row.chapter_id,
        chapterNo: row.chapter_no,
        hasOutline: row.has_outline,
        hasBody: row.has_body,
      }));
    },

    async cancelPausedBatchTasks(workId) {
      return inTransaction(pool, async (client) => {
        const result = await client.query<{ id: string }>(
          `WITH targets AS (
             SELECT t.id FROM tasks t
              WHERE t.work_id = $1 AND t.type = 'chapter_write_batch' AND t.status = 'paused'
                AND NOT EXISTS (
                  SELECT 1 FROM generations g
                   WHERE g.task_id = t.id AND g.status IN ('queued', 'running')
                )
             FOR UPDATE OF t
           ), freed AS (
             UPDATE generations g
                SET status = 'aborted', abort_reason = 'batch_superseded', updated_at = now()
               FROM targets
              WHERE g.task_id = targets.id AND g.status = 'paused'
              RETURNING g.chapter_id
           ), reset AS (
             UPDATE chapters c
                SET status = CASE WHEN c.current_version_id IS NULL THEN 'planned' ELSE 'draft' END,
                    row_version = row_version + 1, updated_at = now()
               FROM freed
              WHERE c.id = freed.chapter_id AND c.status = 'generating'
              RETURNING c.id
           )
           UPDATE tasks t
              SET status = 'cancelled', pause_requested = false, finished_at = now(),
                  row_version = row_version + 1, updated_at = now()
             FROM targets
            WHERE t.id = targets.id
            RETURNING t.id`,
          [workId],
        );
        return result.rows.length;
      });
    },

    async markGenerationRunning(id) {
      // S-13：入队→开跑的等待在这里落一次，运行期就不用再猜（批量连写时这段能到几十秒）。
      await pool.query(
        `UPDATE generations
            SET status = 'running',
                stage_timings_json = COALESCE(stage_timings_json, '{}'::jsonb) || jsonb_build_object(
                  'queueMs', GREATEST(0, (EXTRACT(EPOCH FROM (now() - created_at)) * 1000))::int
                ),
                updated_at = now()
          WHERE id = $1 AND status IN ('queued', 'running')`,
        [id],
      );
    },

    async updateGenerationMeta(id, input) {
      await pool.query(
        `UPDATE generations
            SET prompt_bundle_hash = $2, cache_prefix_hash = $3,
                context_manifest_json = $4::jsonb, prompt_versions_json = $5::jsonb,
                outline_version = $6, updated_at = now()
          WHERE id = $1`,
        [
          id,
          input.promptBundleHash,
          input.cachePrefixHash,
          JSON.stringify(input.contextManifest),
          input.promptVersions === undefined || input.promptVersions === null
            ? null
            : JSON.stringify(input.promptVersions),
          input.outlineVersion ?? null,
        ],
      );
    },

    async updateGenerationUsage(id, input) {
      await pool.query(
        `UPDATE generations
            SET duration_ms = $2, ttft_ms = $3,
                tokens_in = (SELECT COALESCE(SUM(tokens_in), 0)::int FROM usage_ledger WHERE generation_id = $1),
                tokens_out = (SELECT COALESCE(SUM(tokens_out), 0)::int FROM usage_ledger WHERE generation_id = $1),
                cost_micro = (SELECT COALESCE(SUM(cost_micro), 0) FROM usage_ledger WHERE generation_id = $1),
                stage_timings_json = COALESCE(stage_timings_json, '{}'::jsonb)
                                     || COALESCE($4::jsonb, '{}'::jsonb),
                updated_at = now()
          WHERE id = $1`,
        [
          id,
          input.durationMs,
          input.ttftMs,
          input.stageTimings === undefined || input.stageTimings === null
            ? null
            : JSON.stringify(input.stageTimings),
        ],
      );
    },

    async finishGeneration(id, status, errorCode) {
      await pool.query(
        `UPDATE generations SET status = $2, error_code = $3, updated_at = now() WHERE id = $1`,
        [id, status, errorCode ?? null],
      );
    },

    async updateGenerationModel(id, input) {
      await pool.query(
        `UPDATE generations SET model_id = $2, mode = COALESCE($3, mode), updated_at = now() WHERE id = $1`,
        [id, input.modelId, input.mode ?? null],
      );
    },

    async setGenerationResult(id, input) {
      await pool.query(
        `UPDATE generations
            SET result_version_id = COALESCE($2, result_version_id),
                stale_reason = $3,
                updated_at = now()
          WHERE id = $1`,
        [id, input.resultVersionId ?? null, input.staleReason ?? null],
      );
    },

    async getGeneration(id) {
      const result = await pool.query<GenerationRow>(
        `SELECT id, work_id, chapter_id, task_id, kind, role, status, model_id, mode,
                prompt_bundle_hash, cache_prefix_hash, constraint_bundle_hash, context_manifest_json,
                prompt_versions_json,
                tokens_in, tokens_out, cost_micro::text AS cost_micro, duration_ms, ttft_ms,
                stage_timings_json, error_code, created_at, updated_at
           FROM generations WHERE id = $1`,
        [id],
      );
      const row = result.rows[0];
      if (row === undefined) return null;
      const [usage, version] = await Promise.all([
        pool.query<{
          tokens_in: number;
          tokens_out: number;
          cache_hit: number;
          cache_miss: number;
          cost_micro: string;
          calls: number;
        }>(
          `SELECT COALESCE(SUM(tokens_in),0)::int AS tokens_in,
                  COALESCE(SUM(tokens_out),0)::int AS tokens_out,
                  COALESCE(SUM(cache_hit_input_tokens),0)::int AS cache_hit,
                  COALESCE(SUM(cache_miss_input_tokens),0)::int AS cache_miss,
                  COALESCE(SUM(cost_micro),0)::text AS cost_micro,
                  count(*)::int AS calls
             FROM usage_ledger WHERE generation_id = $1`,
          [id],
        ),
        pool.query<{ id: string; version_no: number; word_count: number }>(
          `SELECT id, version_no, word_count FROM chapter_versions
            WHERE generation_id = $1 ORDER BY version_no DESC LIMIT 1`,
          [id],
        ),
      ]);
      return {
        ...toGeneration(row),
        usage: {
          tokensIn: usage.rows[0]?.tokens_in ?? 0,
          tokensOut: usage.rows[0]?.tokens_out ?? 0,
          cacheHitTokens: usage.rows[0]?.cache_hit ?? 0,
          cacheMissTokens: usage.rows[0]?.cache_miss ?? 0,
          costMicro: usage.rows[0]?.cost_micro ?? '0',
          calls: usage.rows[0]?.calls ?? 0,
        },
        version:
          version.rows[0] === undefined
            ? null
            : {
                id: version.rows[0].id,
                versionNo: version.rows[0].version_no,
                wordCount: version.rows[0].word_count,
              },
      } satisfies GenerationDetailRecord;
    },

    async latestChapterGeneration(chapterId) {
      const result = await pool.query<GenerationRow>(
        `SELECT id, work_id, chapter_id, task_id, kind, role, status, model_id, mode,
                prompt_bundle_hash, cache_prefix_hash, constraint_bundle_hash, context_manifest_json,
                prompt_versions_json,
                tokens_in, tokens_out, cost_micro::text AS cost_micro, duration_ms, ttft_ms,
                stage_timings_json, error_code, created_at, updated_at
           FROM generations
          WHERE chapter_id = $1 AND kind = 'chapter'
          ORDER BY created_at DESC
          LIMIT 1`,
        [chapterId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toGeneration(row);
    },

    async resetChapterAfterGeneration(chapterId) {
      await pool.query(
        `UPDATE chapters SET status = 'draft', row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND status = 'generating'`,
        [chapterId],
      );
    },

    async listTasks(input) {
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
      const cursor = decodeCursor(input.cursor);
      const result = await pool.query<TaskRow>(
        // work_title：任务中心默认跨作品列任务，卡片要能显示「这是哪本书的任务」。
        // 用相关子查询而不是 JOIN，避免 works 侧同名行把任务行放大（tasks.work_id 有外键，恒一行）。
        `SELECT ${TASK_COLUMNS},
                (SELECT w.title FROM works w WHERE w.id = tasks.work_id) AS work_title
          FROM tasks
          WHERE ($1::uuid IS NULL OR work_id = $1)
            AND ($2::text IS NULL OR status = $2)
            AND ($3::timestamptz IS NULL OR (created_at, id) < ($3, $4::uuid))
          ORDER BY created_at DESC, id DESC LIMIT $5`,
        [
          input.workId ?? null,
          input.status ?? null,
          cursor?.[0] ?? null,
          cursor?.[1] ?? '00000000-0000-0000-0000-000000000000',
          limit,
        ],
      );
      const last = result.rows[result.rows.length - 1];
      return {
        items: result.rows.map(toTask),
        nextCursor:
          result.rows.length === limit && last !== undefined
            ? encodeCursor([last.created_at.toISOString(), last.id])
            : null,
      };
    },

    async getTaskDetail(id) {
      return readTaskDetail(pool, id);
    },

    async markChaptersStaleAfter(workId, chapterNo, reason) {
      return markStale(pool, workId, chapterNo, reason);
    },

    async controlTask(id, action, options) {
      return inTransaction(pool, async (client) => {
        const current = await client.query<TaskRow>(
          `SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1 FOR UPDATE`,
          [id],
        );
        const task = current.rows[0];
        if (task === undefined) throw new StateConflictError('tasks', `任务 ${id} 不存在`);
        if (action === 'pause') {
          const updated = await client.query<TaskRow>(
            `UPDATE tasks
                SET pause_requested = (status = 'running'),
                    status = CASE WHEN status = 'queued' THEN 'paused' ELSE status END,
                    paused_at = CASE WHEN status = 'queued' THEN now() ELSE paused_at END,
                    error_code = CASE WHEN status = 'queued' THEN 'E_USER_PAUSED' ELSE error_code END,
                    row_version = row_version + 1, updated_at = now()
              WHERE id = $1 RETURNING ${TASK_COLUMNS}`,
            [id],
          );
          return { task: toTask(updated.rows[0] as TaskRow) };
        }
        if (action === 'resume' || action === 'retry') {
          if (action === 'retry' && !['paused', 'failed'].includes(task.status)) {
            if (['queued', 'running'].includes(task.status)) {
              return { task: toTask(task) };
            }
            throw new StateConflictError('tasks', `任务 ${id} 状态为 ${task.status}，不能重试`);
          }
          if (!['paused', 'failed'].includes(task.status)) {
            return { task: toTask(task) };
          }
          const updated = await client.query<TaskRow>(
            // S-01：resume = 重新入队（queued），由执行器领取；直接置 running 没有执行体会被对账暂停。
            `WITH resumed AS (
               UPDATE tasks
                  SET status = 'queued', pause_requested = false, paused_at = NULL,
                      error_code = NULL, error_message_json = NULL, heartbeat_at = NULL,
                      runner_id = NULL, lease_until = NULL,
                      requeue_count = requeue_count + 1,
                      row_version = row_version + 1, updated_at = now()
                WHERE id = $1 AND status IN ('paused', 'failed', 'queued')
                RETURNING ${TASK_COLUMNS}
             ), reset_steps AS (
               UPDATE task_steps SET status = 'pending', attempt = 0, checkpoint_json = NULL,
                      finished_at = NULL, updated_at = now()
                WHERE task_id = $1 AND status IN ('failed', 'running')
             )
             SELECT * FROM resumed`,
            [id],
          );
          return { task: toTask(updated.rows[0] as TaskRow) };
        }
        if (action === 'rollback') {
          const toChapterNo = options?.toChapterNo;
          if (!Number.isInteger(toChapterNo) || (toChapterNo as number) < 1) {
            throw new StateConflictError('tasks', 'rollback 必须提供正整数 toChapterNo');
          }
          const target = toChapterNo as number;
          await client.query(
            `UPDATE task_steps
                SET status = 'pending', attempt = 0, checkpoint_json = NULL,
                    finished_at = NULL, result_version_id = NULL, updated_at = now()
              WHERE task_id = $1 AND unit_key ~ '^ch-[0-9]+$'
                AND ((substring(unit_key from 4))::int) > $2`,
            [id, target],
          );
          await client.query(
            `UPDATE tasks
                SET status = CASE WHEN status IN ('completed', 'cancelled') THEN status ELSE 'paused' END,
                    pause_requested = false,
                    paused_at = CASE WHEN status IN ('completed', 'cancelled') THEN paused_at ELSE COALESCE(paused_at, now()) END,
                    current_unit = $2,
                    done_units = (SELECT count(*) FROM task_steps WHERE task_id = $1 AND status = 'done'),
                    resume_cursor_json = $3::jsonb,
                    row_version = row_version + 1, updated_at = now()
              WHERE id = $1
              RETURNING ${TASK_COLUMNS}`,
            [id, `ch-${String(target)}`, JSON.stringify({ chapterNo: target })],
          );
          const stale = await markStale(
            client,
            task.work_id,
            target,
            options?.reason ?? 'task_rollback',
          );
          const fresh = await client.query<TaskRow>(
            `SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1`,
            [id],
          );
          return { task: toTask(fresh.rows[0] as TaskRow), staleChapters: stale };
        }

        // cancel：幂等；已完成/已取消直接返回当前状态
        if (['completed', 'cancelled'].includes(task.status)) return { task: toTask(task) };
        const updated = await client.query<TaskRow>(
          `UPDATE tasks SET status = 'cancelled', pause_requested = false,
                  finished_at = now(), row_version = row_version + 1, updated_at = now()
            WHERE id = $1 RETURNING ${TASK_COLUMNS}`,
          [id],
        );
        await client.query(
          `UPDATE generations SET status = 'aborted', abort_reason = 'user_cancelled', updated_at = now()
            WHERE task_id = $1 AND status IN ('queued', 'running', 'paused')`,
          [id],
        );
        await client.query(
          `UPDATE chapters SET status = 'draft', row_version = row_version + 1, updated_at = now()
            WHERE id IN (SELECT chapter_id FROM generations WHERE task_id = $1)
              AND status = 'generating'`,
          [id],
        );
        return { task: toTask(updated.rows[0] as TaskRow) };
      });
    },
  };
}
