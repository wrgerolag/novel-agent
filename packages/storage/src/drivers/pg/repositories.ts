/**
 * PG 仓储实现（ADR-21 的「实现」一侧；接口在 `repository/ports.ts`）。
 *
 * 约定：
 * - 所有 SQL 参数化（`$1..`），禁止拼串；
 * - 可写实体更新一律 `WHERE id=$ AND row_version=$`，影响 0 行抛 `RowVersionConflictError`（409）；
 * - partial unique 冲突（23505）映射成 `ActiveConflictError`，不把 PG 原文抛给上层；
 * - `cost_micro` 是 bigint：入参按**十进制字符串**传给 PG，读回由调用方显式转换（§9.4 陷阱）。
 */
'use strict';

import type { Pool } from 'pg';
import {
  ActiveConflictError,
  RowVersionConflictError,
  StateConflictError,
  UNIQUE_CONSTRAINT_HINTS,
  isUniqueViolation,
} from '../../repository/errors';
import type {
  BudgetRecord,
  BudgetsRepository,
  EventRecord,
  EventsRepository,
  GenerationAttemptRecord,
  GenerationAttemptsRepository,
  ChapterRecord,
  ChapterVersionRecord,
  ChaptersRepository,
  CommitChapterInput,
  CommitChapterResult,
  GenerationRecord,
  GenerationsRepository,
  MemoryFileState,
  ModelConfigRecord,
  ModelKind,
  ModelConfigsRepository,
  ModelRouteRecord,
  ModelRoutesRepository,
  PriceRecord,
  PriceTableRepository,
  RefRecord,
  RefsRepository,
  TaskRecord,
  TaskStepRecord,
  TasksRepository,
  UsageAggregate,
  UsageLedgerRepository,
  TxContext,
  WorkRecord,
  WorksRepository,
} from '../../repository/ports';
import { createExecutor } from './executor';

/** 字数口径：去掉空白字符的字符数（中文按字计，英文按字符计，与 PRD「字数」一致到量级）。 */
export function countWords(body: string): number {
  return body.replace(/\s+/gu, '').length;
}

interface AttemptRow extends Record<string, unknown> {
  id: string;
  generation_id: string;
  attempt_no: number;
  model_id: string | null;
  error_code: string | null;
  http_status: number | null;
  started_at: Date | null;
  ended_at: Date | null;
}

const ATTEMPT_COLUMNS =
  'id, generation_id, attempt_no, model_id, error_code, http_status, started_at, ended_at';

const toAttempt = (row: AttemptRow): GenerationAttemptRecord => ({
  id: row.id,
  generationId: row.generation_id,
  attemptNo: row.attempt_no,
  modelId: row.model_id,
  errorCode: row.error_code,
  httpStatus: row.http_status,
  startedAt: row.started_at,
  endedAt: row.ended_at,
});

interface EventRow extends Record<string, unknown> {
  id: string;
  ts: Date;
  name: string;
  work_id: string | null;
  chapter_id: string | null;
  task_id: string | null;
  props_json: Record<string, unknown> | null;
}

const toEvent = (row: EventRow): EventRecord => ({
  id: row.id,
  ts: row.ts,
  name: row.name,
  workId: row.work_id,
  chapterId: row.chapter_id,
  taskId: row.task_id,
  props: row.props_json,
});

interface ModelRouteRow extends Record<string, unknown> {
  task_type: string;
  primary_model_id: string | null;
  fallback_json: unknown;
  params_json: Record<string, unknown> | null;
}

const toModelRoute = (row: ModelRouteRow): ModelRouteRecord => {
  const fallback = row.fallback_json as { ids?: unknown } | readonly string[] | null;
  const ids = Array.isArray(fallback)
    ? (fallback as readonly string[])
    : Array.isArray((fallback as { ids?: unknown } | null)?.ids)
      ? ((fallback as { ids: readonly string[] }).ids)
      : [];
  return {
    taskType: row.task_type,
    primaryModelId: row.primary_model_id,
    fallbackModelIds: ids.filter((id): id is string => typeof id === 'string'),
    params: row.params_json,
  };
};

interface PriceRow extends Record<string, unknown> {
  model_name: string;
  currency: string;
  input_per_1m_micro: string;
  output_per_1m_micro: string;
  cache_hit_input_per_1m_micro: string | null;
  peak_multiplier: string | null;
  offpeak_windows_json: { windows?: PriceRecord['windows'] } | null;
  effective_from: Date;
}

const toPrice = (row: PriceRow): PriceRecord => ({
  modelName: row.model_name,
  currency: row.currency,
  inputPer1mMicro: BigInt(row.input_per_1m_micro),
  outputPer1mMicro: BigInt(row.output_per_1m_micro),
  cacheHitInputPer1mMicro:
    row.cache_hit_input_per_1m_micro === null ? null : BigInt(row.cache_hit_input_per_1m_micro),
  peakMultiplier: row.peak_multiplier === null ? null : Number(row.peak_multiplier),
  windows: row.offpeak_windows_json?.windows ?? [],
  effectiveFrom: row.effective_from,
});

interface BudgetRow extends Record<string, unknown> {
  work_id: string;
  limit_micro: string;
  alert_80_sent: boolean;
  alert_100_sent: boolean;
  action: 'warn' | 'pause';
}

const toBudget = (row: BudgetRow): BudgetRecord => ({
  workId: row.work_id,
  limitMicro: BigInt(row.limit_micro),
  alert80Sent: row.alert_80_sent,
  alert100Sent: row.alert_100_sent,
  action: row.action,
});

interface AggregateRow extends Record<string, unknown> {
  tokens_in: number;
  tokens_out: number;
  cache_hit: number;
  cache_miss: number;
  cost_micro: string;
  calls: number;
}

const toAggregate = (row: AggregateRow | undefined): UsageAggregate => ({
  tokensIn: row?.tokens_in ?? 0,
  tokensOut: row?.tokens_out ?? 0,
  cacheHitTokens: row?.cache_hit ?? 0,
  cacheMissTokens: row?.cache_miss ?? 0,
  costMicro: BigInt(row?.cost_micro ?? '0'),
  calls: row?.calls ?? 0,
});

const WORK_COLUMNS = 'id, title, status, row_version, created_at, updated_at, deleted_at';
/**
 * 字数与章数现算（works 上的两个缓存列已由迁移 0050 删除：全仓没有写入方，
 * 作品库因此长期显示 0 字 0 章）。相关子查询只在 works 作为唯一主表的 SELECT 里可用，
 * 所以 INSERT/UPDATE 的 RETURNING 一律只取 WORK_COLUMNS，再走 readWork 回读。
 */
const WORK_STATS_COLUMNS = `(SELECT count(*)::int FROM chapters c
                              WHERE c.work_id = works.id AND c.deleted_at IS NULL) AS chapter_count,
        (SELECT coalesce(sum(c.word_count), 0)::int FROM chapters c
                              WHERE c.work_id = works.id AND c.deleted_at IS NULL) AS word_count`;
const CHAPTER_COLUMNS =
  'id, work_id, chapter_no, status, row_version, current_version_id, word_count, deleted_at';
const TASK_COLUMNS =
  'id, work_id, type, status, done_units, total_units, current_unit, row_version, pause_requested, autonomy_mode, payload_json, resume_cursor_json, error_code, error_message_json, heartbeat_at, started_at, paused_at, finished_at, runner_id, lease_until, requeue_count';
const STEP_COLUMNS =
  'id, task_id, unit_key, status, attempt, result_version_id, checkpoint_json, started_at, finished_at';
const GENERATION_COLUMNS = 'id, work_id, chapter_id, kind, role, status';
const MODEL_COLUMNS =
  'id, mode, provider, kind, model_name, base_url, key_last4, capabilities_json, status, priority';

const REF_COLUMNS =
  'id, title, format, file_path, file_hash, size_bytes, word_count, chapter_count, status, error_code, parse_version';

/**
 * 批量写入的批大小：**500 行/批**（验收硬指标）。
 * 上限来自 PG 的参数上限 65535：ref_chunks 每行 6 个参数，500 行 = 3000，安全；
 * 每行 body 只占 1 个参数（不展开成大对象），所以这里不会被大文本顶爆。
 */
export const REF_BATCH_SIZE = 500;

interface WorkRow extends Record<string, unknown> {
  id: string;
  title: string;
  status: string;
  row_version: number;
  word_count: number;
  chapter_count: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}
interface ChapterRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  chapter_no: number;
  status: string;
  row_version: number;
  current_version_id: string | null;
  word_count: number;
  deleted_at: Date | null;
}
interface TaskRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  type: string;
  status: string;
  done_units: number;
  total_units: number;
  current_unit: string | null;
  row_version: number;
  pause_requested: boolean;
  autonomy_mode: string | null;
  payload_json: Record<string, unknown> | null;
  resume_cursor_json: Record<string, unknown> | null;
  error_code: string | null;
  error_message_json: Record<string, unknown> | null;
  heartbeat_at: Date | null;
  started_at: Date | null;
  paused_at: Date | null;
  finished_at: Date | null;
  runner_id: string | null;
  lease_until: Date | null;
  requeue_count: number;
}
interface StepRow extends Record<string, unknown> {
  id: string;
  task_id: string;
  unit_key: string;
  status: string;
  attempt: number;
  result_version_id: string | null;
  checkpoint_json: Record<string, unknown> | null;
  started_at: Date | null;
  finished_at: Date | null;
}
interface GenerationRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  chapter_id: string | null;
  kind: string;
  role: string | null;
  status: string;
}
interface VersionRow extends Record<string, unknown> {
  id: string;
  chapter_id: string;
  version_no: number;
  word_count: number;
  origin: string;
  created_at: Date;
}

const toWork = (row: WorkRow): WorkRecord => ({
  id: row.id,
  title: row.title,
  status: row.status,
  rowVersion: row.row_version,
  wordCount: row.word_count,
  chapterCount: row.chapter_count,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  deletedAt: row.deleted_at,
});
const toChapter = (row: ChapterRow): ChapterRecord => ({
  id: row.id,
  workId: row.work_id,
  chapterNo: row.chapter_no,
  status: row.status,
  rowVersion: row.row_version,
  currentVersionId: row.current_version_id,
  wordCount: row.word_count,
  deletedAt: row.deleted_at,
});
const toTask = (row: TaskRow): TaskRecord => ({
  id: row.id,
  workId: row.work_id,
  type: row.type,
  status: row.status,
  doneUnits: row.done_units,
  totalUnits: row.total_units,
  currentUnit: row.current_unit,
  rowVersion: row.row_version,
  pauseRequested: row.pause_requested,
  autonomyMode: row.autonomy_mode,
  payload: row.payload_json,
  resumeCursor: row.resume_cursor_json,
  errorCode: row.error_code,
  errorMessageJson: row.error_message_json,
  heartbeatAt: row.heartbeat_at,
  startedAt: row.started_at,
  pausedAt: row.paused_at,
  finishedAt: row.finished_at,
  runnerId: row.runner_id ?? null,
  leaseUntil: row.lease_until ?? null,
  requeueCount: row.requeue_count ?? 0,
});
const toStep = (row: StepRow): TaskStepRecord => ({
  id: row.id,
  taskId: row.task_id,
  unitKey: row.unit_key,
  status: row.status,
  attempt: row.attempt,
  resultVersionId: row.result_version_id,
  checkpoint: row.checkpoint_json,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});
const toGeneration = (row: GenerationRow): GenerationRecord => ({
  id: row.id,
  workId: row.work_id,
  chapterId: row.chapter_id,
  kind: row.kind,
  role: row.role,
  status: row.status,
});
interface RefRow extends Record<string, unknown> {
  id: string;
  title: string;
  format: string;
  file_path: string;
  file_hash: string;
  size_bytes: string;
  word_count: number;
  chapter_count: number;
  status: string;
  error_code: string | null;
  parse_version: number;
}

const toRef = (row: RefRow): RefRecord => ({
  id: row.id,
  title: row.title,
  format: row.format,
  filePath: row.file_path,
  fileHash: row.file_hash,
  sizeBytes: Number(row.size_bytes),
  wordCount: row.word_count,
  chapterCount: row.chapter_count,
  status: row.status,
  errorCode: row.error_code,
  parseVersion: row.parse_version,
});

interface ModelRow extends Record<string, unknown> {
  id: string;
  mode: 'byok' | 'platform';
  provider: string;
  kind: ModelKind;
  model_name: string;
  base_url: string | null;
  key_last4: string | null;
  capabilities_json: Record<string, unknown> | null;
  status: 'unverified' | 'verified' | 'disabled';
  priority: number;
}
const toModel = (row: ModelRow): ModelConfigRecord => ({
  id: row.id,
  mode: row.mode,
  provider: row.provider,
  kind: row.kind,
  modelName: row.model_name,
  baseUrl: row.base_url,
  keyLast4: row.key_last4,
  capabilities: row.capabilities_json,
  status: row.status,
  priority: row.priority,
});
const toVersion = (row: VersionRow): ChapterVersionRecord => ({
  id: row.id,
  chapterId: row.chapter_id,
  versionNo: row.version_no,
  wordCount: row.word_count,
  origin: row.origin,
  createdAt: row.created_at,
});

/** 唯一约束冲突 → 业务错误。 */
function mapUnique(entity: string, error: unknown): never {
  if (isUniqueViolation(error)) {
    const constraint = (error as { constraint?: string }).constraint ?? '未知唯一约束';
    throw new ActiveConflictError(entity, constraint, UNIQUE_CONSTRAINT_HINTS[constraint] ?? '唯一约束冲突');
  }
  throw error;
}

/** 构造四个仓储 + 事务（共用同一 pool，保证事务内可复用同一 client 的执行器）。 */
export function createPgRepositories(pool: Pool): {
  works: WorksRepository;
  chapters: ChaptersRepository;
  tasks: TasksRepository;
  generations: GenerationsRepository;
  models: ModelConfigsRepository;
  modelRoutes: ModelRoutesRepository;
  prices: PriceTableRepository;
  budgets: BudgetsRepository;
  generationAttempts: GenerationAttemptsRepository;
  events: EventsRepository;
  usage: UsageLedgerRepository;
  refs: RefsRepository;
} {
  const db = createExecutor(pool);

  /** 带现算统计的单本回读；INSERT/UPDATE 之后一律走它，不再依赖已删除的缓存列。 */
  async function readWork(id: string): Promise<WorkRecord | null> {
    const result = await db.query<WorkRow>(
      `SELECT ${WORK_COLUMNS}, ${WORK_STATS_COLUMNS} FROM works WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    const row = result.rows[0];
    return row === undefined ? null : toWork(row);
  }

  const works: WorksRepository = {
    async create(input) {
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO works (title, genre, status) VALUES ($1, $2, COALESCE($3, 'draft'))
         RETURNING id`,
        [input.title, input.genre ?? null, input.status ?? null],
      );
      const created = await readWork((inserted.rows[0] as { id: string }).id);
      if (created === null) throw new Error(`新建作品回读失败：${String(inserted.rows[0]?.id)}`);
      return created;
    },

    async getById(id) {
      return readWork(id);
    },

    async list(input = {}) {
      const result = await db.query<WorkRow>(
        `SELECT ${WORK_COLUMNS}, ${WORK_STATS_COLUMNS} FROM works
          WHERE deleted_at IS NULL AND ($1::text IS NULL OR status = $1)
          ORDER BY updated_at DESC LIMIT $2`,
        [input.status ?? null, input.limit ?? 50],
      );
      return result.rows.map(toWork);
    },

    async updateStatus(id, expectedRowVersion, status) {
      const result = await db.query<{ id: string }>(
        `UPDATE works SET status = $3, row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND row_version = $2 AND deleted_at IS NULL
         RETURNING id`,
        [id, expectedRowVersion, status],
      );
      if (result.rows[0] === undefined) throw new RowVersionConflictError('works', id, expectedRowVersion);
      const updated = await readWork(id);
      if (updated === null) throw new RowVersionConflictError('works', id, expectedRowVersion);
      return updated;
    },

    async softDelete(id, expectedRowVersion) {
      const result = await db.query<{ id: string }>(
        `UPDATE works SET deleted_at = now(), row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND row_version = $2 AND deleted_at IS NULL RETURNING id`,
        [id, expectedRowVersion],
      );
      if ((result.rowCount ?? 0) === 0) throw new RowVersionConflictError('works', id, expectedRowVersion);
    },

    async getMemoryFile(workId) {
      const result = await db.query<{ memory_file_json: MemoryFileState | null }>(
        'SELECT memory_file_json FROM works WHERE id = $1 AND deleted_at IS NULL',
        [workId],
      );
      return result.rows[0]?.memory_file_json ?? null;
    },

    async updateMemoryFile(workId, state) {
      await db.query('UPDATE works SET memory_file_json = $2::jsonb, updated_at = now() WHERE id = $1', [
        workId,
        state === null ? null : JSON.stringify(state),
      ]);
    },
  };

  const chapters: ChaptersRepository = {
    async create(input) {
      const result = await db.query<ChapterRow>(
        `INSERT INTO chapters (work_id, chapter_no, title, status, volume_no)
         VALUES ($1, $2, $3, COALESCE($4, 'planned'), COALESCE($5, 1))
         RETURNING ${CHAPTER_COLUMNS}`,
        [input.workId, input.chapterNo, input.title ?? null, input.status ?? null, input.volumeNo ?? null],
      );
      return toChapter(result.rows[0] as ChapterRow);
    },

    async getById(id) {
      const result = await db.query<ChapterRow>(
        `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toChapter(row);
    },

    async updateStatus(id, expectedRowVersion, status) {
      const result = await db.query<ChapterRow>(
        `UPDATE chapters SET status = $3, row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND row_version = $2 AND deleted_at IS NULL
         RETURNING ${CHAPTER_COLUMNS}`,
        [id, expectedRowVersion, status],
      );
      const row = result.rows[0];
      if (row === undefined) throw new RowVersionConflictError('chapters', id, expectedRowVersion);
      return toChapter(row);
    },

    async listVersions(chapterId) {
      const result = await db.query<VersionRow>(
        `SELECT id, chapter_id, version_no, word_count, origin, created_at
           FROM chapter_versions WHERE chapter_id = $1 ORDER BY version_no`,
        [chapterId],
      );
      return result.rows.map(toVersion);
    },

    /**
     * 章边界事务（§9.3）：5 条语句，同一 client，任一失败整章回滚。
     * ①插入版本（version_no 在 SQL 内取 MAX+1，避免并发重号）
     * ②磁盘闸门 + 更新章节（乐观锁）
     * ③检查点置 done（绑定 result_version_id，保证「不重复扣费」）
     * ④任务游标前进
     * ⑤用量账本
     */
    async commitChapter(tx: TxContext, input: CommitChapterInput): Promise<CommitChapterResult> {
      const wordCount = countWords(input.body);
      const pending = input.pending === true;

      // ① 版本插入（pending = 只落版本、不推进章节指针：PRD FR-08/FR-09）
      const versionResult = await tx.executor.query<{ id: string; version_no: number }>(
        `INSERT INTO chapter_versions
           (chapter_id, version_no, body, word_count, origin, generation_id,
            parent_version_id, state, word_count_unit, ai_char_count, human_edit_chars,
            human_edit_ratio, diff_stats_json)
         SELECT $1, COALESCE(MAX(version_no), 0) + 1, $2, $3, $4, $5, $6, $7, $8,
                $9, 0, 0, $10::jsonb
           FROM chapter_versions WHERE chapter_id = $1
         RETURNING id, version_no`,
        [
          input.chapterId,
          input.body,
          wordCount,
          input.origin,
          input.generationId ?? null,
          input.parentVersionId ?? null,
          pending ? 'pending' : 'normal',
          input.wordCountUnit ?? 'cjk-v1',
          // AI 生成稿：全部字符记为 AI 血统（人工编辑会在 saveVersion 重新计算）。
          wordCount,
          JSON.stringify({ algorithm: 'segment-lcs-v1', aiCharCount: wordCount, humanEditChars: 0, humanEditRatio: 0, insertedChars: 0, deletedChars: 0, segmentCount: 0 }),
        ],
      );
      const version = versionResult.rows[0];
      if (version === undefined) throw new StateConflictError('chapter_versions', '版本插入未返回行');

      // ② 磁盘闸门（失败 → 整章回滚，不产生半成品版本）
      await tx.ensureDiskCapacity(Buffer.byteLength(input.body, 'utf8') * 2);

      let chapterRow: ChapterRow | undefined;
      if (pending) {
        // pending 版本允许源稿已变（这正是落 pending 的原因）：不做乐观锁更新。
        const existing = await tx.executor.query<ChapterRow>(
          `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE id = $1 AND deleted_at IS NULL`,
          [input.chapterId],
        );
        chapterRow = existing.rows[0];
        if (chapterRow === undefined) {
          throw new StateConflictError('chapters', `章节 ${input.chapterId} 不存在`);
        }
        // 状态修复：生成期间章节被置 generating；pending 提交后指针未变，需退回可编辑态。
        if (chapterRow.status === 'generating') {
          const repaired = await tx.executor.query<ChapterRow>(
            `UPDATE chapters
                SET status = CASE WHEN current_version_id IS NULL THEN 'planned' ELSE 'draft' END,
                    updated_at = now()
              WHERE id = $1 AND status = 'generating'
              RETURNING ${CHAPTER_COLUMNS}`,
            [input.chapterId],
          );
          chapterRow = repaired.rows[0] ?? chapterRow;
        }
      } else {
        const chapterResult = await tx.executor.query<ChapterRow>(
          `UPDATE chapters
              SET status = 'draft', current_version_id = $2, word_count = $3,
                  row_version = row_version + 1, updated_at = now()
            WHERE id = $1 AND row_version = $4 AND deleted_at IS NULL
           RETURNING ${CHAPTER_COLUMNS}`,
          [input.chapterId, version.id, wordCount, input.expectedChapterRowVersion],
        );
        chapterRow = chapterResult.rows[0];
        if (chapterRow === undefined) {
          throw new RowVersionConflictError('chapters', input.chapterId, input.expectedChapterRowVersion);
        }
      }

      // ③ 检查点置 done（必须绑定版本；0 行 = 已完成或不存在 → 拒绝重复扣费）
      const stepResult = await tx.executor.query<{ id: string }>(
        `UPDATE task_steps
            SET status = 'done', result_version_id = $3, finished_at = now(), updated_at = now()
          WHERE task_id = $1 AND unit_key = $2 AND status IN ('pending', 'running')
         RETURNING id`,
        [input.taskId, input.unitKey, version.id],
      );
      if ((stepResult.rowCount ?? 0) === 0) {
        throw new StateConflictError(
          'task_steps',
          `检查点 ${input.unitKey} 不存在或已完成（不允许重复提交同一章，防重复扣费）`,
        );
      }

      // ④ 任务游标前进（只有 running 才允许推进）
      const taskResult = await tx.executor.query<{ id: string }>(
        `UPDATE tasks
            SET done_units = done_units + 1, current_unit = $2, heartbeat_at = now(),
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND status = 'running'
         RETURNING id`,
        [input.taskId, input.unitKey],
      );
      if ((taskResult.rowCount ?? 0) === 0) {
        throw new StateConflictError('tasks', `任务 ${input.taskId} 不在 running 状态，拒绝推进游标`);
      }

      // ⑤ 用量账本（审计性写入，与章节同事务提交；bigint 用字符串传）
      await tx.executor.query(
        `INSERT INTO usage_ledger
           (work_id, chapter_id, task_id, generation_id, model_id, mode, role,
            tokens_in, tokens_out, cache_hit_input_tokens, cache_miss_input_tokens, cost_micro)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          input.workId,
          input.chapterId,
          input.taskId,
          input.generationId ?? null,
          input.usage.modelId ?? null,
          input.usage.mode ?? null,
          input.usage.role ?? null,
          input.usage.tokensIn,
          input.usage.tokensOut,
          input.usage.cacheHitInputTokens ?? 0,
          input.usage.cacheMissInputTokens ?? input.usage.tokensIn,
          input.usage.costMicro.toString(),
        ],
      );

      return {
        versionId: version.id,
        versionNo: version.version_no,
        chapter: toChapter(chapterRow),
        pending,
      };
    },
  };

  const tasks: TasksRepository = {
    async create(input) {
      const payload =
        input.payload === undefined || input.payload === null ? null : JSON.stringify(input.payload);
      const result = await db.query<TaskRow>(
        `INSERT INTO tasks (work_id, type, total_units, status, autonomy_mode, payload_json)
         VALUES ($1, $2, COALESCE($3, 0), COALESCE($4, 'queued'), $5, $6::jsonb)
         RETURNING ${TASK_COLUMNS}`,
        [
          input.workId,
          input.type,
          input.totalUnits ?? null,
          input.status ?? null,
          input.autonomyMode ?? null,
          payload,
        ],
      ).catch((error: unknown) => mapUnique('tasks', error));
      return toTask(result.rows[0] as TaskRow);
    },

    async getById(id) {
      const result = await db.query<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toTask(row);
    },

    async findLatest(workId, type) {
      const result = await db.query<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM tasks
          WHERE work_id = $1 AND type = $2
          ORDER BY created_at DESC
          LIMIT 1`,
        [workId, type],
      );
      const row = result.rows[0];
      return row === undefined ? null : toTask(row);
    },

    async listByStatus(statuses, limit) {
      const list = typeof statuses === 'string' ? [statuses] : [...statuses];
      const result = await db.query<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM tasks
          WHERE status = ANY($1::text[])
          ORDER BY created_at, id
          LIMIT $2`,
        [list, limit ?? 100],
      );
      return result.rows.map(toTask);
    },

    async start(id, claim) {
      // S-01：执行器领取时同时写 runner_id + lease_until；不传则只改状态（历史行为）。
      const leaseMs = claim?.leaseMs ?? 120_000;
      const result = await db.query<TaskRow>(
        `UPDATE tasks
            SET status = 'running', pause_requested = false,
                started_at = COALESCE(started_at, now()),
                heartbeat_at = now(),
                runner_id = COALESCE($2, runner_id),
                lease_until = CASE WHEN $2::text IS NULL THEN lease_until
                                   ELSE now() + ($3::int * interval '1 millisecond') END,
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND status IN ('queued', 'running')
          RETURNING ${TASK_COLUMNS}`,
        [id, claim?.runnerId ?? null, leaseMs],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('tasks', `任务 ${id} 不在 queued/running，无法启动`);
      return toTask(row);
    },

    async claim(id, input) {
      // 原子领取：只有 queued 能领到。两个执行体同时扫到同一行时只有一个拿到行。
      const leaseMs = input.leaseMs ?? 120_000;
      const result = await db.query<TaskRow>(
        `UPDATE tasks
            SET status = 'running', pause_requested = false,
                started_at = COALESCE(started_at, now()),
                heartbeat_at = now(),
                runner_id = $2,
                lease_until = now() + ($3::int * interval '1 millisecond'),
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND status = 'queued'
          RETURNING ${TASK_COLUMNS}`,
        [id, input.runnerId, leaseMs],
      );
      const row = result.rows[0];
      return row === undefined ? null : toTask(row);
    },

    async listRequeued(limit) {
      const result = await db.query<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM tasks
          WHERE status = 'queued' AND requeue_count > 0
          ORDER BY updated_at, id
          LIMIT $1`,
        [limit ?? 20],
      );
      return result.rows.map(toTask);
    },

    async release(id) {
      await db.query(
        `UPDATE tasks SET runner_id = NULL, lease_until = NULL, updated_at = now()
          WHERE id = $1 AND status <> 'running'`,
        [id],
      );
    },

    async heartbeat(id) {
      // 心跳只更新时间戳，不 bump row_version：否则每 10s 都会与用户操作抢乐观锁。
      // S-01：心跳同时续租（lease 120s，心跳 20s 一次，留 6 倍余量）。
      await db.query(
        `UPDATE tasks
            SET heartbeat_at = now(),
                lease_until = now() + interval '120 seconds',
                updated_at = now()
          WHERE id = $1 AND status = 'running'`,
        [id],
      );
    },

    async pause(id, input) {
      const result = await db.query<TaskRow>(
        `UPDATE tasks
            SET status = 'paused', pause_requested = false,
                paused_at = COALESCE(paused_at, now()),
                error_code = $2, error_message_json = $3::jsonb,
                heartbeat_at = now(), runner_id = NULL, lease_until = NULL,
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND status IN ('running', 'paused')
          RETURNING ${TASK_COLUMNS}`,
        [id, input.errorCode, JSON.stringify(input.errorMessageJson)],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('tasks', `任务 ${id} 不在 running/paused，无法暂停`);
      return toTask(row);
    },

    async requestPause(id) {
      const result = await db.query<TaskRow>(
        `UPDATE tasks
            SET pause_requested = (status = 'running'),
                status = CASE WHEN status = 'queued' THEN 'paused' ELSE status END,
                paused_at = CASE WHEN status = 'queued' THEN now() ELSE paused_at END,
                error_code = CASE WHEN status = 'queued' THEN 'E_USER_PAUSED' ELSE error_code END,
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND status IN ('queued', 'running', 'paused')
          RETURNING ${TASK_COLUMNS}`,
        [id],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new StateConflictError('tasks', `任务 ${id} 不可暂停（completed/cancelled）`);
      }
      return toTask(row);
    },

    async resume(id) {
      // S-01：resume = **重新入队**。置 running 但没有执行体是假动作（60s 后被对账暂停），
      // 只有 queued 才会被执行器领取。requeue_count 记录自动重试次数。
      const result = await db.query<TaskRow>(
        `WITH resumed AS (
           UPDATE tasks
              SET status = 'queued', pause_requested = false,
                  paused_at = NULL, error_code = NULL,
                  error_message_json = NULL, heartbeat_at = NULL,
                  runner_id = NULL, lease_until = NULL,
                  requeue_count = requeue_count + 1,
                  row_version = row_version + 1, updated_at = now()
            WHERE id = $1 AND status IN ('paused', 'failed', 'queued')
            RETURNING ${TASK_COLUMNS}
         ), reset_failed_steps AS (
           UPDATE task_steps
              SET status = 'pending', attempt = 0, checkpoint_json = NULL,
                  finished_at = NULL, updated_at = now()
            WHERE task_id = $1 AND status IN ('failed', 'running')
         )
         SELECT * FROM resumed`,
        [id],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('tasks', `任务 ${id} 不在 paused/failed，无法恢复`);
      return toTask(row);
    },

    async complete(id) {
      const result = await db.query<TaskRow>(
        `UPDATE tasks
            SET status = 'completed', pause_requested = false,
                finished_at = COALESCE(finished_at, now()),
                heartbeat_at = now(), runner_id = NULL, lease_until = NULL,
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND status IN ('running', 'completed')
          RETURNING ${TASK_COLUMNS}`,
        [id],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('tasks', `任务 ${id} 不在 running/completed，无法完成`);
      return toTask(row);
    },

    /**
     * 作废任务（续跑接替用）。已 cancelled/completed 时直接返回现状，不抛错——
     * 派发器与人工操作可能同时到达，幂等比报错有用。
     */
    async cancel(id) {
      const result = await db.query<TaskRow>(
        `UPDATE tasks
            SET status = 'cancelled', pause_requested = false,
                finished_at = COALESCE(finished_at, now()),
                heartbeat_at = now(), runner_id = NULL, lease_until = NULL,
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND status IN ('queued', 'running', 'paused', 'failed')
          RETURNING ${TASK_COLUMNS}`,
        [id],
      );
      const row = result.rows[0];
      if (row !== undefined) return toTask(row);
      const current = await db.query<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1`,
        [id],
      );
      const existing = current.rows[0];
      if (existing === undefined) throw new StateConflictError('tasks', `任务 ${id} 不存在`);
      return toTask(existing);
    },

    async addStep(input) {
      const result = await db.query<StepRow>(
        `INSERT INTO task_steps (task_id, unit_key, status)
         VALUES ($1, $2, COALESCE($3, 'pending'))
         RETURNING ${STEP_COLUMNS}`,
        [input.taskId, input.unitKey, input.status ?? null],
      );
      return toStep(result.rows[0] as StepRow);
    },

    async getStep(taskId, unitKey) {
      const result = await db.query<StepRow>(
        `SELECT ${STEP_COLUMNS} FROM task_steps WHERE task_id = $1 AND unit_key = $2`,
        [taskId, unitKey],
      );
      const row = result.rows[0];
      return row === undefined ? null : toStep(row);
    },

    async listSteps(taskId, statuses) {
      const list = statuses === undefined ? null : typeof statuses === 'string' ? [statuses] : [...statuses];
      const result = await db.query<StepRow>(
        `SELECT ${STEP_COLUMNS} FROM task_steps
          WHERE task_id = $1
            AND ($2::text[] IS NULL OR status = ANY($2::text[]))
          ORDER BY created_at, unit_key`,
        [taskId, list],
      );
      return result.rows.map(toStep);
    },

    async startStep(taskId, unitKey) {
      const result = await db.query<StepRow>(
        `UPDATE task_steps
            SET status = 'running', attempt = attempt + 1,
                started_at = COALESCE(started_at, now()), finished_at = NULL,
                updated_at = now()
          WHERE task_id = $1 AND unit_key = $2
            AND status IN ('pending', 'running', 'failed')
          RETURNING ${STEP_COLUMNS}`,
        [taskId, unitKey],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new StateConflictError('task_steps', `检查点 ${unitKey} 不可重试（可能已完成）`);
      }
      return toStep(row);
    },

    async failStep(taskId, unitKey, checkpoint) {
      const result = await db.query<StepRow>(
        `UPDATE task_steps
            SET status = 'failed', checkpoint_json = $3::jsonb,
                finished_at = now(), updated_at = now()
          WHERE task_id = $1 AND unit_key = $2 AND status = 'running'
          RETURNING ${STEP_COLUMNS}`,
        [taskId, unitKey, JSON.stringify(checkpoint)],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new StateConflictError('task_steps', `检查点 ${unitKey} 不在 running，无法记失败`);
      }
      return toStep(row);
    },

    async updateStatus(id, expectedRowVersion, status) {
      const result = await db.query<TaskRow>(
        `UPDATE tasks SET status = $3, row_version = row_version + 1, updated_at = now(),
                heartbeat_at = now()
          WHERE id = $1 AND row_version = $2
         RETURNING ${TASK_COLUMNS}`,
        [id, expectedRowVersion, status],
      );
      const row = result.rows[0];
      if (row === undefined) throw new RowVersionConflictError('tasks', id, expectedRowVersion);
      return toTask(row);
    },
  };

  const generations: GenerationsRepository = {
    async create(input) {
      const result = await db
        .query<GenerationRow>(
          `INSERT INTO generations (work_id, chapter_id, kind, role, task_id, mode, status)
           VALUES ($1, $2, COALESCE($3, 'chapter'), $4, $5, $6, 'queued')
           RETURNING ${GENERATION_COLUMNS}`,
          [
            input.workId,
            input.chapterId ?? null,
            input.kind ?? null,
            input.role ?? null,
            input.taskId ?? null,
            input.mode ?? null,
          ],
        )
        .catch((error: unknown) => mapUnique('generations', error));
      return toGeneration(result.rows[0] as GenerationRow);
    },

    async getById(id) {
      const result = await db.query<GenerationRow>(
        `SELECT ${GENERATION_COLUMNS} FROM generations WHERE id = $1`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toGeneration(row);
    },

    async finish(id, status) {
      const result = await db.query<GenerationRow>(
        `UPDATE generations SET status = $2, updated_at = now()
          WHERE id = $1 RETURNING ${GENERATION_COLUMNS}`,
        [id, status],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('generations', `生成记录 ${id} 不存在`);
      return toGeneration(row);
    },
  };

  const models: ModelConfigsRepository = {
    async create(input) {
      const result = await db.query<ModelRow>(
        `INSERT INTO model_configs
            (mode, provider, kind, model_name, base_url, key_cipher, key_last4, capabilities_json, status, priority)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, COALESCE($9, 'unverified'), COALESCE($10, 0))
          RETURNING ${MODEL_COLUMNS}`,
        [
          input.mode,
          input.provider,
          input.kind,
          input.modelName,
          input.baseUrl ?? null,
          input.keyCipher ?? null,
          input.keyLast4 ?? null,
          input.capabilities === undefined || input.capabilities === null
            ? null
            : JSON.stringify(input.capabilities),
          input.status ?? null,
          input.priority ?? null,
        ],
      );
      return toModel(result.rows[0] as ModelRow);
    },

    async getById(id) {
      const result = await db.query<ModelRow>(
        `SELECT ${MODEL_COLUMNS} FROM model_configs WHERE id = $1`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toModel(row);
    },

    async listByKind(kind, status) {
      const result = await db.query<ModelRow>(
        `SELECT ${MODEL_COLUMNS} FROM model_configs
           WHERE kind = $1 AND ($2::text IS NULL OR status = $2) AND status <> 'disabled'
           ORDER BY priority DESC, created_at`,
        [kind, status ?? null],
      );
      return result.rows.map(toModel);
    },

    async findByUnique(input) {
      const result = await db.query<ModelRow>(
        `SELECT ${MODEL_COLUMNS} FROM model_configs
          WHERE mode = $1 AND provider = $2 AND model_name = $3 AND kind = $4
          LIMIT 1`,
        [input.mode, input.provider, input.modelName, input.kind],
      );
      const row = result.rows[0];
      return row === undefined ? null : toModel(row);
    },

    async listAll() {
      const result = await db.query<ModelRow>(
        `SELECT ${MODEL_COLUMNS} FROM model_configs
          ORDER BY mode, kind, priority DESC, created_at`,
      );
      return result.rows.map(toModel);
    },

    async update(id, patch) {
      const columns: string[] = [];
      const values: unknown[] = [];
      const push = (column: string, value: unknown): void => {
        columns.push(`${column} = $${String(values.length + 2)}`);
        values.push(value);
      };
      if (patch.modelName !== undefined) push('model_name', patch.modelName);
      if (patch.baseUrl !== undefined) push('base_url', patch.baseUrl);
      if (patch.keyCipher !== undefined) push('key_cipher', patch.keyCipher);
      if (patch.keyLast4 !== undefined) push('key_last4', patch.keyLast4);
      if (patch.capabilities !== undefined) {
        push('capabilities_json', patch.capabilities === null ? null : JSON.stringify(patch.capabilities));
      }
      if (patch.status !== undefined) push('status', patch.status);
      if (patch.priority !== undefined) push('priority', patch.priority);
      if (patch.lastTestedAt !== undefined) push('last_tested_at', patch.lastTestedAt);
      if (patch.testResult !== undefined) {
        push('test_result_json', patch.testResult === null ? null : JSON.stringify(patch.testResult));
      }
      if (columns.length === 0) throw new StateConflictError('model_configs', '没有可更新的字段');
      const result = await db.query<ModelRow>(
        `UPDATE model_configs SET ${columns.join(', ')}, updated_at = now()
          WHERE id = $1 RETURNING ${MODEL_COLUMNS}`,
        [id, ...values],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('model_configs', `模型配置 ${id} 不存在`);
      return toModel(row);
    },

    async delete(id) {
      const result = await db.query('DELETE FROM model_configs WHERE id = $1', [id]);
      if ((result.rowCount ?? 0) === 0) {
        throw new StateConflictError('model_configs', `模型配置 ${id} 不存在`);
      }
    },

    async setStatus(id, status) {
      const result = await db.query<ModelRow>(
        `UPDATE model_configs SET status = $2, updated_at = now()
           WHERE id = $1 RETURNING ${MODEL_COLUMNS}`,
        [id, status],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('model_configs', `模型配置 ${id} 不存在`);
      return toModel(row);
    },
  };

  const modelRoutes: ModelRoutesRepository = {
    async list() {
      const result = await db.query<ModelRouteRow>(
        'SELECT task_type, primary_model_id, fallback_json, params_json FROM model_routes ORDER BY task_type',
      );
      return result.rows.map(toModelRoute);
    },

    async get(taskType) {
      const result = await db.query<ModelRouteRow>(
        'SELECT task_type, primary_model_id, fallback_json, params_json FROM model_routes WHERE task_type = $1',
        [taskType],
      );
      return result.rows[0] === undefined ? null : toModelRoute(result.rows[0]);
    },

    async upsert(input) {
      const result = await db.query<ModelRouteRow>(
        `INSERT INTO model_routes (task_type, primary_model_id, fallback_json, params_json)
         VALUES ($1, $2, $3::jsonb, $4::jsonb)
         ON CONFLICT (task_type) DO UPDATE SET
           primary_model_id = EXCLUDED.primary_model_id,
           fallback_json = EXCLUDED.fallback_json,
           params_json = EXCLUDED.params_json,
           updated_at = now()
         RETURNING task_type, primary_model_id, fallback_json, params_json`,
        [
          input.taskType,
          input.primaryModelId,
          JSON.stringify({ ids: input.fallbackModelIds ?? [] }),
          input.params === undefined || input.params === null ? null : JSON.stringify(input.params),
        ],
      );
      return toModelRoute(result.rows[0] as ModelRouteRow);
    },

    async remove(taskType) {
      await db.query('DELETE FROM model_routes WHERE task_type = $1', [taskType]);
    },
  };

  const prices: PriceTableRepository = {
    async list() {
      const result = await db.query<PriceRow>(
        `SELECT model_name, currency, input_per_1m_micro::text AS input_per_1m_micro,
                output_per_1m_micro::text AS output_per_1m_micro,
                cache_hit_input_per_1m_micro::text AS cache_hit_input_per_1m_micro,
                peak_multiplier::text AS peak_multiplier, offpeak_windows_json, effective_from
           FROM price_table ORDER BY model_name, effective_from DESC`,
      );
      return result.rows.map(toPrice);
    },

    async resolve(modelName, at) {
      const result = await db.query<PriceRow>(
        `SELECT model_name, currency, input_per_1m_micro::text AS input_per_1m_micro,
                output_per_1m_micro::text AS output_per_1m_micro,
                cache_hit_input_per_1m_micro::text AS cache_hit_input_per_1m_micro,
                peak_multiplier::text AS peak_multiplier, offpeak_windows_json, effective_from
           FROM price_table
          WHERE model_name = $1 AND effective_from <= $2
          ORDER BY effective_from DESC LIMIT 1`,
        [modelName, at],
      );
      return result.rows[0] === undefined ? null : toPrice(result.rows[0]);
    },

    async upsert(input) {
      const result = await db.query<PriceRow>(
        `INSERT INTO price_table
           (model_name, currency, input_per_1m_micro, output_per_1m_micro,
            cache_hit_input_per_1m_micro, peak_multiplier, offpeak_windows_json, effective_from)
         VALUES ($1, COALESCE($2, 'CNY'), $3, $4, $5, $6, $7::jsonb, COALESCE($8, now()))
         ON CONFLICT (model_name, effective_from) DO UPDATE SET
           input_per_1m_micro = EXCLUDED.input_per_1m_micro,
           output_per_1m_micro = EXCLUDED.output_per_1m_micro,
           cache_hit_input_per_1m_micro = EXCLUDED.cache_hit_input_per_1m_micro,
           peak_multiplier = EXCLUDED.peak_multiplier,
           offpeak_windows_json = EXCLUDED.offpeak_windows_json,
           currency = EXCLUDED.currency
         RETURNING model_name, currency, input_per_1m_micro::text AS input_per_1m_micro,
                   output_per_1m_micro::text AS output_per_1m_micro,
                   cache_hit_input_per_1m_micro::text AS cache_hit_input_per_1m_micro,
                   peak_multiplier::text AS peak_multiplier, offpeak_windows_json, effective_from`,
        [
          input.modelName,
          input.currency ?? null,
          input.inputPer1mMicro.toString(),
          input.outputPer1mMicro.toString(),
          input.cacheHitInputPer1mMicro === undefined || input.cacheHitInputPer1mMicro === null
            ? null
            : input.cacheHitInputPer1mMicro.toString(),
          input.peakMultiplier ?? null,
          input.windows === undefined || input.windows === null
            ? null
            : JSON.stringify({ windows: input.windows }),
          input.effectiveFrom ?? null,
        ],
      );
      return toPrice(result.rows[0] as PriceRow);
    },
  };

  const budgets: BudgetsRepository = {
    async get(workId) {
      const result = await db.query<BudgetRow>(
        'SELECT work_id, limit_micro::text AS limit_micro, alert_80_sent, alert_100_sent, action FROM budgets WHERE work_id = $1',
        [workId],
      );
      return result.rows[0] === undefined ? null : toBudget(result.rows[0]);
    },

    async upsert(input) {
      const result = await db.query<BudgetRow>(
        `INSERT INTO budgets (work_id, limit_micro, action)
         VALUES ($1, $2, $3)
         ON CONFLICT (work_id) DO UPDATE SET
           alert_80_sent = CASE WHEN budgets.limit_micro <> EXCLUDED.limit_micro THEN false ELSE budgets.alert_80_sent END,
           alert_100_sent = CASE WHEN budgets.limit_micro <> EXCLUDED.limit_micro THEN false ELSE budgets.alert_100_sent END,
           limit_micro = EXCLUDED.limit_micro,
           action = EXCLUDED.action,
           updated_at = now()
         RETURNING work_id, limit_micro::text AS limit_micro, alert_80_sent, alert_100_sent, action`,
        [input.workId, input.limitMicro.toString(), input.action],
      );
      return toBudget(result.rows[0] as BudgetRow);
    },

    async markAlert(workId, threshold) {
      const column = threshold === 80 ? 'alert_80_sent' : 'alert_100_sent';
      const result = await db.query<{ work_id: string }>(
        `UPDATE budgets SET ${column} = true, updated_at = now()
          WHERE work_id = $1 AND ${column} = false
         RETURNING work_id`,
        [workId],
      );
      return (result.rowCount ?? 0) > 0;
    },
  };

  const generationAttempts: GenerationAttemptsRepository = {
    async record(input) {
      const result = await db.query<AttemptRow>(
        `INSERT INTO generation_attempts
           (generation_id, attempt_no, model_id, error_code, http_status, started_at, ended_at)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6, now()), COALESCE($7, now()))
         RETURNING ${ATTEMPT_COLUMNS}`,
        [
          input.generationId,
          input.attemptNo,
          input.modelId ?? null,
          input.errorCode ?? null,
          input.httpStatus ?? null,
          input.startedAt ?? null,
          input.endedAt ?? null,
        ],
      );
      return toAttempt(result.rows[0] as AttemptRow);
    },

    async listByGeneration(generationId) {
      const result = await db.query<AttemptRow>(
        `SELECT ${ATTEMPT_COLUMNS} FROM generation_attempts
          WHERE generation_id = $1 ORDER BY attempt_no`,
        [generationId],
      );
      return result.rows.map(toAttempt);
    },
  };

  const events: EventsRepository = {
    async record(input) {
      const result = await db.query<{ id: string }>(
        `INSERT INTO events (name, work_id, chapter_id, task_id, props_json)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         RETURNING id`,
        [
          input.name,
          input.workId ?? null,
          input.chapterId ?? null,
          input.taskId ?? null,
          input.props === undefined || input.props === null ? null : JSON.stringify(input.props),
        ],
      );
      return { id: result.rows[0]?.id ?? '' };
    },

    async listByName(name, input) {
      const result = await db.query<EventRow>(
        `SELECT id, ts, name, work_id, chapter_id, task_id, props_json
           FROM events
          WHERE name = $1 AND ($2::uuid IS NULL OR work_id = $2)
          ORDER BY ts DESC
          LIMIT $3`,
        [name, input?.workId ?? null, input?.limit ?? 50],
      );
      return result.rows.map(toEvent);
    },
  };

  const usage: UsageLedgerRepository = {
    async record(input) {
      const result = await db.query<{ id: string }>(
        `INSERT INTO usage_ledger
            (work_id, chapter_id, task_id, generation_id, model_id, mode, role,
             tokens_in, tokens_out, cache_hit_input_tokens, cache_miss_input_tokens, cost_micro)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          RETURNING id`,
        [
          input.workId ?? null,
          input.chapterId ?? null,
          input.taskId ?? null,
          input.generationId ?? null,
          input.modelId ?? null,
          input.mode ?? null,
          input.role ?? null,
          input.tokensIn,
          input.tokensOut,
          input.cacheHitInputTokens ?? 0,
          input.cacheMissInputTokens ?? input.tokensIn,
          input.costMicro.toString(),
        ],
      );
      return { id: result.rows[0]?.id ?? '' };
    },

    async sumCostMicro(workId) {
      // bigint 走字符串读回再转 BigInt（§9.4：禁止 SUM 后直接当 number）
      const result = await db.query<{ total: string }>(
        'SELECT COALESCE(SUM(cost_micro), 0)::text AS total FROM usage_ledger WHERE work_id = $1',
        [workId],
      );
      return BigInt(result.rows[0]?.total ?? '0');
    },

    async countByGeneration(generationId) {
      const result = await db.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM usage_ledger WHERE generation_id = $1',
        [generationId],
      );
      return result.rows[0]?.n ?? 0;
    },

    async aggregate(workId, range) {
      const result = await db.query<AggregateRow>(
        `SELECT COALESCE(SUM(tokens_in), 0)::int AS tokens_in,
                COALESCE(SUM(tokens_out), 0)::int AS tokens_out,
                COALESCE(SUM(cache_hit_input_tokens), 0)::int AS cache_hit,
                COALESCE(SUM(cache_miss_input_tokens), 0)::int AS cache_miss,
                COALESCE(SUM(cost_micro), 0)::text AS cost_micro,
                count(*)::int AS calls
           FROM usage_ledger
          WHERE work_id = $1
            AND ($2::timestamptz IS NULL OR occurred_at >= $2)
            AND ($3::timestamptz IS NULL OR occurred_at < $3)`,
        [workId, range?.from ?? null, range?.to ?? null],
      );
      return toAggregate(result.rows[0] as AggregateRow | undefined);
    },

    async aggregateByRole(workId, range) {
      const result = await db.query<
        AggregateRow & { role: 'memory' | 'writer' | 'auditor' | 'embedding' | 'research' }
      >(
        `SELECT role,
                COALESCE(SUM(tokens_in), 0)::int AS tokens_in,
                COALESCE(SUM(tokens_out), 0)::int AS tokens_out,
                COALESCE(SUM(cache_hit_input_tokens), 0)::int AS cache_hit,
                COALESCE(SUM(cache_miss_input_tokens), 0)::int AS cache_miss,
                COALESCE(SUM(cost_micro), 0)::text AS cost_micro,
                count(*)::int AS calls
           FROM usage_ledger
          WHERE work_id = $1 AND role IS NOT NULL
            AND ($2::timestamptz IS NULL OR occurred_at >= $2)
            AND ($3::timestamptz IS NULL OR occurred_at < $3)
          GROUP BY role ORDER BY role`,
        [workId, range?.from ?? null, range?.to ?? null],
      );
      return result.rows.map((row) => ({ ...toAggregate(row), role: row.role }));
    },

    async aggregateByModel(workId, range) {
      const result = await db.query<AggregateRow & { model_id: string | null; model_name: string | null }>(
        `SELECT u.model_id, m.model_name,
                COALESCE(SUM(u.tokens_in), 0)::int AS tokens_in,
                COALESCE(SUM(u.tokens_out), 0)::int AS tokens_out,
                COALESCE(SUM(u.cache_hit_input_tokens), 0)::int AS cache_hit,
                COALESCE(SUM(u.cache_miss_input_tokens), 0)::int AS cache_miss,
                COALESCE(SUM(u.cost_micro), 0)::text AS cost_micro,
                count(*)::int AS calls
           FROM usage_ledger u
           LEFT JOIN model_configs m ON m.id = u.model_id
          WHERE u.work_id = $1
            AND ($2::timestamptz IS NULL OR u.occurred_at >= $2)
            AND ($3::timestamptz IS NULL OR u.occurred_at < $3)
          GROUP BY u.model_id, m.model_name ORDER BY cost_micro DESC NULLS LAST`,
        [workId, range?.from ?? null, range?.to ?? null],
      );
      return result.rows.map((row) => ({
        ...toAggregate(row),
        modelId: row.model_id,
        modelName: row.model_name,
      }));
    },
  };

  const refs: RefsRepository = {
    async create(input) {
      const result = await db.query<RefRow>(
        `INSERT INTO refs (title, format, file_path, file_hash, size_bytes)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (file_hash) DO UPDATE
             SET file_path = EXCLUDED.file_path, updated_at = now()
           RETURNING ${REF_COLUMNS}`,
        [input.title, input.format, input.filePath, input.fileHash, input.sizeBytes],
      );
      return toRef(result.rows[0] as RefRow);
    },

    async getById(id) {
      const result = await db.query<RefRow>(
        `SELECT ${REF_COLUMNS} FROM refs WHERE id = $1`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toRef(row);
    },

    async findByHash(fileHash) {
      const result = await db.query<RefRow>(
        `SELECT ${REF_COLUMNS} FROM refs WHERE file_hash = $1`,
        [fileHash],
      );
      const row = result.rows[0];
      return row === undefined ? null : toRef(row);
    },

    async attach(workId, refId, participate) {
      await db.query(
        `INSERT INTO work_refs (work_id, ref_id, participate)
           VALUES ($1, $2, $3)
           ON CONFLICT (work_id, ref_id) DO NOTHING`,
        [workId, refId, participate ?? true],
      );
    },

    async detach(workId, refId) {
      await db.query('DELETE FROM work_refs WHERE work_id = $1 AND ref_id = $2', [workId, refId]);
      const rest = await db.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM work_refs WHERE ref_id = $1',
        [refId],
      );
      return { otherWorks: rest.rows[0]?.n ?? 0 };
    },

    async upsertChapters(tx, refId, rows, options) {
      const batch = options?.batchSize ?? REF_BATCH_SIZE;
      const out: { id: string; idx: number }[] = [];
      for (let i = 0; i < rows.length; i += batch) {
        const slice = rows.slice(i, i + batch);
        const params: unknown[] = [refId];
        const tuples: string[] = [];
        slice.forEach((row, k) => {
          const base = k * 6;
          // ref_id 是 $1（整批共用），其余 6 列逐行排到 $2..
          tuples.push(
            `($1, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`,
          );
          params.push(
            row.idx,
            row.title,
            row.charStart,
            row.charEnd,
            row.wordCount,
            row.role ?? 'content',
          );
        });
        const result = await tx.executor.query<{ id: string; idx: number }>(
          `INSERT INTO ref_chapters (ref_id, idx, title, char_start, char_end, word_count, role)
             VALUES ${tuples.join(', ')}
             ON CONFLICT (ref_id, idx) DO UPDATE
               SET title = EXCLUDED.title,
                   char_start = EXCLUDED.char_start,
                   char_end = EXCLUDED.char_end,
                   word_count = EXCLUDED.word_count,
                   role = EXCLUDED.role,
                   updated_at = now()
             RETURNING id, idx`,
          params,
        );
        out.push(...result.rows);
      }
      return out;
    },

    async upsertChunks(tx, refId, rows, options) {
      const batch = options?.batchSize ?? REF_BATCH_SIZE;
      let written = 0;
      for (let i = 0; i < rows.length; i += batch) {
        const slice = rows.slice(i, i + batch);
        const params: unknown[] = [refId];
        const tuples: string[] = [];
        slice.forEach((row, k) => {
          const base = 1 + k * 5;
          // $1=ref_id 整批共用，其余 5 列逐行
          tuples.push(
            `($1, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`,
          );
          params.push(row.chapterId, row.idx, row.body, row.charLen, row.tokenEst);
        });
        const result = await tx.executor.query(
          `INSERT INTO ref_chunks (ref_id, ref_chapter_id, idx, body, char_len, token_est)
             VALUES ${tuples.join(', ')}
             ON CONFLICT (ref_id, idx) DO UPDATE
               SET ref_chapter_id = EXCLUDED.ref_chapter_id,
                   body = EXCLUDED.body,
                   char_len = EXCLUDED.char_len,
                   token_est = EXCLUDED.token_est,
                   updated_at = now()`,
          params,
        );
        written += result.rowCount ?? slice.length;
      }
      return written;
    },

    async deleteChaptersFrom(tx, refId, fromIdx) {
      const result = await tx.executor.query(
        'DELETE FROM ref_chapters WHERE ref_id = $1 AND idx >= $2',
        [refId, fromIdx],
      );
      return result.rowCount ?? 0;
    },

    async markReady(tx, id, patch) {
      const result = await tx.executor.query<RefRow>(
        `UPDATE refs SET word_count = $2, chapter_count = $3, status = 'ready',
                error_code = NULL, updated_at = now()
           WHERE id = $1 RETURNING ${REF_COLUMNS}`,
        [id, patch.wordCount, patch.chapterCount],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('refs', `参考书 ${id} 不存在`);
      return toRef(row);
    },

    async markFailed(id, errorCode, message) {
      const result = await db.query<RefRow>(
        `UPDATE refs SET status = 'failed', error_code = $2,
                error_message = $3, updated_at = now()
           WHERE id = $1 RETURNING ${REF_COLUMNS}`,
        [id, errorCode, message ?? null],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('refs', `参考书 ${id} 不存在`);
      return toRef(row);
    },

    async setFilePath(id, filePath) {
      const result = await db.query<RefRow>(
        `UPDATE refs SET file_path = $2, updated_at = now()
          WHERE id = $1 RETURNING ${REF_COLUMNS}`,
        [id, filePath],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('refs', `参考书 ${id} 不存在`);
      return toRef(row);
    },
  };

  return {
    works,
    chapters,
    tasks,
    generations,
    models,
    modelRoutes,
    prices,
    budgets,
    generationAttempts,
    events,
    usage,
    refs,
  };
}
