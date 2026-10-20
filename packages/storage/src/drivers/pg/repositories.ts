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
  ChapterRecord,
  ChapterVersionRecord,
  ChaptersRepository,
  CommitChapterInput,
  CommitChapterResult,
  GenerationRecord,
  GenerationsRepository,
  ModelConfigRecord,
  ModelConfigsRepository,
  TaskRecord,
  TaskStepRecord,
  TasksRepository,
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

const WORK_COLUMNS =
  'id, title, status, row_version, word_count_cached, chapter_count_cached, created_at, updated_at, deleted_at';
const CHAPTER_COLUMNS =
  'id, work_id, chapter_no, status, row_version, current_version_id, word_count, deleted_at';
const TASK_COLUMNS =
  'id, work_id, type, status, done_units, total_units, current_unit, row_version';
const STEP_COLUMNS = 'id, task_id, unit_key, status, attempt, result_version_id';
const GENERATION_COLUMNS = 'id, work_id, chapter_id, kind, role, status';
const MODEL_COLUMNS =
  'id, mode, provider, kind, model_name, base_url, key_last4, capabilities_json, status, priority';

interface WorkRow extends Record<string, unknown> {
  id: string;
  title: string;
  status: string;
  row_version: number;
  word_count_cached: number;
  chapter_count_cached: number;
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
}
interface StepRow extends Record<string, unknown> {
  id: string;
  task_id: string;
  unit_key: string;
  status: string;
  attempt: number;
  result_version_id: string | null;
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
  wordCountCached: row.word_count_cached,
  chapterCountCached: row.chapter_count_cached,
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
});
const toStep = (row: StepRow): TaskStepRecord => ({
  id: row.id,
  taskId: row.task_id,
  unitKey: row.unit_key,
  status: row.status,
  attempt: row.attempt,
  resultVersionId: row.result_version_id,
});
const toGeneration = (row: GenerationRow): GenerationRecord => ({
  id: row.id,
  workId: row.work_id,
  chapterId: row.chapter_id,
  kind: row.kind,
  role: row.role,
  status: row.status,
});
interface ModelRow extends Record<string, unknown> {
  id: string;
  mode: 'byok' | 'platform';
  provider: string;
  kind: 'chat' | 'embedding';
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
  usage: UsageLedgerRepository;
} {
  const db = createExecutor(pool);

  const works: WorksRepository = {
    async create(input) {
      const result = await db.query<WorkRow>(
        `INSERT INTO works (title, genre, status) VALUES ($1, $2, COALESCE($3, 'draft'))
         RETURNING ${WORK_COLUMNS}`,
        [input.title, input.genre ?? null, input.status ?? null],
      );
      return toWork(result.rows[0] as WorkRow);
    },

    async getById(id) {
      const result = await db.query<WorkRow>(
        `SELECT ${WORK_COLUMNS} FROM works WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toWork(row);
    },

    async list(input = {}) {
      const result = await db.query<WorkRow>(
        `SELECT ${WORK_COLUMNS} FROM works
          WHERE deleted_at IS NULL AND ($1::text IS NULL OR status = $1)
          ORDER BY updated_at DESC LIMIT $2`,
        [input.status ?? null, input.limit ?? 50],
      );
      return result.rows.map(toWork);
    },

    async updateStatus(id, expectedRowVersion, status) {
      const result = await db.query<WorkRow>(
        `UPDATE works SET status = $3, row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND row_version = $2 AND deleted_at IS NULL
         RETURNING ${WORK_COLUMNS}`,
        [id, expectedRowVersion, status],
      );
      const row = result.rows[0];
      if (row === undefined) throw new RowVersionConflictError('works', id, expectedRowVersion);
      return toWork(row);
    },

    async softDelete(id, expectedRowVersion) {
      const result = await db.query<{ id: string }>(
        `UPDATE works SET deleted_at = now(), row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND row_version = $2 AND deleted_at IS NULL RETURNING id`,
        [id, expectedRowVersion],
      );
      if ((result.rowCount ?? 0) === 0) throw new RowVersionConflictError('works', id, expectedRowVersion);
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

      // ① 版本插入
      const versionResult = await tx.executor.query<{ id: string; version_no: number }>(
        `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin, generation_id)
         SELECT $1, COALESCE(MAX(version_no), 0) + 1, $2, $3, $4, $5
           FROM chapter_versions WHERE chapter_id = $1
         RETURNING id, version_no`,
        [input.chapterId, input.body, wordCount, input.origin, input.generationId ?? null],
      );
      const version = versionResult.rows[0];
      if (version === undefined) throw new StateConflictError('chapter_versions', '版本插入未返回行');

      // ② 磁盘闸门（失败 → 整章回滚，不产生半成品版本）+ 章节更新（乐观锁）
      await tx.ensureDiskCapacity(Buffer.byteLength(input.body, 'utf8') * 2);
      const chapterResult = await tx.executor.query<ChapterRow>(
        `UPDATE chapters
            SET status = 'draft', current_version_id = $2, word_count = $3,
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND row_version = $4 AND deleted_at IS NULL
         RETURNING ${CHAPTER_COLUMNS}`,
        [input.chapterId, version.id, wordCount, input.expectedChapterRowVersion],
      );
      const chapterRow = chapterResult.rows[0];
      if (chapterRow === undefined) {
        throw new RowVersionConflictError('chapters', input.chapterId, input.expectedChapterRowVersion);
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
            tokens_in, tokens_out, cost_micro)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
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
          input.usage.costMicro.toString(),
        ],
      );

      return {
        versionId: version.id,
        versionNo: version.version_no,
        chapter: toChapter(chapterRow),
      };
    },
  };

  const tasks: TasksRepository = {
    async create(input) {
      const result = await db.query<TaskRow>(
        `INSERT INTO tasks (work_id, type, total_units, status, autonomy_mode)
         VALUES ($1, $2, COALESCE($3, 0), COALESCE($4, 'queued'), $5)
         RETURNING ${TASK_COLUMNS}`,
        [input.workId, input.type, input.totalUnits ?? null, input.status ?? null, input.autonomyMode ?? null],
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
            (mode, provider, kind, model_name, base_url, key_cipher, key_last4, capabilities_json, status)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, COALESCE($9, 'unverified'))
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
  };

  return { works, chapters, tasks, generations, models, usage };
}
