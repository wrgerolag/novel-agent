/**
 * 导出/导入 PG 实现（S1-API-03）。
 */
'use strict';

import type { Pool } from 'pg';
import { StateConflictError } from '../repository/errors';
import type {
  ConsistencyIssueRecord,
  ExportChapterRecord,
  ExportRecord,
  ExportScope,
  ImportChapterRecord,
  ImportRecord,
  TransferStore,
} from './types';

interface ImportRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  file_name: string;
  file_path: string | null;
  format: string | null;
  status: ImportRecord['status'];
  detected_chapters: number;
  word_count: number;
  strategy: string | null;
  chapters_json: unknown;
  parse_report_json: Record<string, unknown> | null;
  error_code: string | null;
  committed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface ExportRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  format: ExportRecord['format'];
  status: ExportRecord['status'];
  scope_json: ExportScope;
  progress: number;
  file_path: string | null;
  file_name: string | null;
  size_bytes: string | null;
  word_count: number;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
}

const IMPORT_COLUMNS =
  'id, work_id, file_name, file_path, format, status, detected_chapters, word_count, strategy, chapters_json, parse_report_json, error_code, committed_at, created_at, updated_at';
const EXPORT_COLUMNS =
  'id, work_id, format, status, scope_json, progress, file_path, file_name, size_bytes, word_count, error_code, created_at, updated_at';

function asChapters(value: unknown): ImportChapterRecord[] {
  if (!Array.isArray(value)) return [];
  const out: ImportChapterRecord[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const row = item as Record<string, unknown>;
    const no = Number(row.no);
    const charStart = Number(row.charStart);
    const charEnd = Number(row.charEnd);
    const wordCount = Number(row.wordCount);
    if (!Number.isInteger(no) || !Number.isInteger(charStart) || !Number.isInteger(charEnd)) continue;
    out.push({
      no,
      title: typeof row.title === 'string' ? row.title : `第${String(no)}章`,
      charStart,
      charEnd,
      wordCount: Number.isFinite(wordCount) ? wordCount : 0,
    });
  }
  return out;
}

const toImport = (row: ImportRow): ImportRecord => ({
  id: row.id,
  workId: row.work_id,
  fileName: row.file_name,
  filePath: row.file_path,
  format: row.format,
  status: row.status,
  detectedChapters: row.detected_chapters,
  wordCount: row.word_count,
  strategy: row.strategy,
  chapters: asChapters(row.chapters_json),
  parseReport: row.parse_report_json,
  errorCode: row.error_code,
  committedAt: row.committed_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toExport = (row: ExportRow): ExportRecord => ({
  id: row.id,
  workId: row.work_id,
  format: row.format,
  status: row.status,
  scope: row.scope_json,
  progress: row.progress,
  filePath: row.file_path,
  fileName: row.file_name,
  sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
  wordCount: row.word_count,
  errorCode: row.error_code,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export function createTransferStore(pool: Pool): TransferStore {
  return {
    async createImport(input) {
      const result = await pool.query<ImportRow>(
        `INSERT INTO imports (work_id, file_name, file_path, file_hash, format, status)
         VALUES ($1,$2,$3,$4,$5,'pending') RETURNING ${IMPORT_COLUMNS}`,
        [input.workId, input.fileName, input.filePath, input.fileHash, input.format],
      );
      return toImport(result.rows[0] as ImportRow);
    },

    async getImport(id) {
      const result = await pool.query<ImportRow>(
        `SELECT ${IMPORT_COLUMNS} FROM imports WHERE id = $1`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toImport(row);
    },

    async listImports(workId) {
      const result = await pool.query<ImportRow>(
        `SELECT ${IMPORT_COLUMNS} FROM imports
          WHERE ($1::uuid IS NULL OR work_id = $1)
          ORDER BY created_at DESC, id DESC LIMIT 100`,
        [workId ?? null],
      );
      return result.rows.map(toImport);
    },

    async markImportParsing(id) {
      await pool.query(
        `UPDATE imports SET status = 'parsing', error_code = NULL, updated_at = now() WHERE id = $1`,
        [id],
      );
    },

    async markImportParsed(id, input) {
      const result = await pool.query<ImportRow>(
        `UPDATE imports
            SET status = 'ready', word_count = $2, strategy = $3, chapters_json = $4::jsonb,
                detected_chapters = $5, parse_report_json = $6::jsonb,
                error_code = NULL, updated_at = now()
          WHERE id = $1 RETURNING ${IMPORT_COLUMNS}`,
        [
          id,
          input.wordCount,
          input.strategy,
          JSON.stringify(input.chapters),
          input.chapters.length,
          JSON.stringify(input.report),
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('imports', `导入 ${id} 不存在`);
      return toImport(row);
    },

    async updateImportChapters(id, chapters) {
      const result = await pool.query<ImportRow>(
        `UPDATE imports
            SET chapters_json = $2::jsonb, detected_chapters = $3,
                strategy = 'manual', updated_at = now()
          WHERE id = $1 AND status = 'ready'
          RETURNING ${IMPORT_COLUMNS}`,
        [id, JSON.stringify(chapters), chapters.length],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('imports', `导入 ${id} 不存在或未解析完成`);
      return toImport(row);
    },

    async markImportFailed(id, errorCode, report) {
      await pool.query(
        `UPDATE imports SET status = 'failed', error_code = $2,
                parse_report_json = COALESCE($3::jsonb, parse_report_json), updated_at = now()
          WHERE id = $1`,
        [id, errorCode, report === undefined ? null : JSON.stringify(report)],
      );
    },

    async markImportCommitted(id, report) {
      const result = await pool.query(
        `UPDATE imports
            SET committed_at = now(),
                parse_report_json = COALESCE(parse_report_json, '{}'::jsonb) || $2::jsonb,
                updated_at = now()
          WHERE id = $1 AND committed_at IS NULL`,
        [id, JSON.stringify(report)],
      );
      if ((result.rowCount ?? 0) === 0) {
        throw new StateConflictError('imports', `导入 ${id} 已提交或不存在`);
      }
    },

    async createExport(input) {
      const result = await pool.query<ExportRow>(
        `INSERT INTO exports (work_id, format, scope_json, options_json, status)
         VALUES ($1,$2,$3::jsonb,$4::jsonb,'queued') RETURNING ${EXPORT_COLUMNS}`,
        [
          input.workId,
          input.format,
          JSON.stringify(input.scope),
          input.options === undefined || input.options === null ? null : JSON.stringify(input.options),
        ],
      );
      return toExport(result.rows[0] as ExportRow);
    },

    async getExport(id) {
      const result = await pool.query<ExportRow>(
        `SELECT ${EXPORT_COLUMNS} FROM exports WHERE id = $1`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toExport(row);
    },

    async markExportRunning(id) {
      await pool.query(
        `UPDATE exports SET status = 'running', progress = 5, updated_at = now() WHERE id = $1`,
        [id],
      );
    },

    async updateExportProgress(id, progress) {
      await pool.query(
        `UPDATE exports SET progress = $2, updated_at = now() WHERE id = $1`,
        [id, Math.max(0, Math.min(100, Math.trunc(progress)))],
      );
    },

    async completeExport(id, input) {
      await pool.query(
        `UPDATE exports
            SET status = 'completed', progress = 100, file_path = $2, file_name = $3,
                size_bytes = $4, word_count = $5, error_code = NULL, updated_at = now()
          WHERE id = $1`,
        [id, input.filePath, input.fileName, input.sizeBytes, input.wordCount],
      );
    },

    async failExport(id, errorCode) {
      await pool.query(
        `UPDATE exports SET status = 'failed', error_code = $2, updated_at = now() WHERE id = $1`,
        [id, errorCode],
      );
    },

    async getExportChapters(workId, scope) {
      const result = await pool.query<{
        chapter_no: number;
        volume_no: number;
        title: string | null;
        body: string;
      }>(
        `SELECT c.chapter_no, c.volume_no, c.title, v.body
           FROM chapters c
           JOIN chapter_versions v ON v.id = COALESCE(c.adopted_version_id, c.current_version_id)
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
            AND ($2::text = 'all'
                 OR ($2::text = 'volume' AND c.volume_no = $3)
                 OR ($2::text = 'range' AND c.chapter_no BETWEEN $4 AND $5))
          ORDER BY c.order_index, c.chapter_no`,
        [
          workId,
          scope.scope,
          scope.volumeNo ?? null,
          scope.fromChapter ?? null,
          scope.toChapter ?? null,
        ],
      );
      return result.rows.map(
        (row): ExportChapterRecord => ({
          chapterNo: row.chapter_no,
          volumeNo: row.volume_no,
          title: row.title ?? `第${String(row.chapter_no)}章`,
          body: row.body,
        }),
      );
    },

    async insertConsistencyIssues(workId, issues) {
      let inserted = 0;
      for (const issue of issues) {
        await pool.query(
          `INSERT INTO consistency_issues
             (work_id, chapter_id, version_id, dimension, severity, span_start, span_end,
              quote, evidence_json, status, detector, detector_version)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'open','rule',$10)`,
          [
            workId,
            issue.chapterId,
            issue.versionId,
            issue.dimension,
            issue.severity,
            issue.spanStart,
            issue.spanEnd,
            issue.quote,
            JSON.stringify(issue.evidence),
            issue.detectorVersion ?? 'import-rule-v1',
          ],
        );
        inserted += 1;
      }
      return inserted;
    },

    async listConsistencyIssues(workId, input) {
      const result = await pool.query<{
        id: string;
        chapter_id: string;
        version_id: string;
        dimension: ConsistencyIssueRecord['dimension'];
        severity: ConsistencyIssueRecord['severity'];
        span_start: number | null;
        span_end: number | null;
        quote: string | null;
        evidence_json: Record<string, unknown> | null;
        status: ConsistencyIssueRecord['status'];
        detector: string;
        created_at: Date;
      }>(
        `SELECT id, chapter_id, version_id, dimension, severity, span_start, span_end,
                quote, evidence_json, status, detector, created_at
           FROM consistency_issues
          WHERE work_id = $1
            AND ($2::text IS NULL OR detector = $2)
            AND ($3::text IS NULL OR status = $3)
          ORDER BY created_at DESC, id
          LIMIT $4`,
        [workId, input?.detector ?? null, input?.status ?? null, input?.limit ?? 50],
      );
      return result.rows.map(
        (row): ConsistencyIssueRecord => ({
          id: row.id,
          workId,
          chapterId: row.chapter_id,
          versionId: row.version_id,
          dimension: row.dimension,
          severity: row.severity,
          spanStart: row.span_start ?? 0,
          spanEnd: row.span_end ?? 0,
          quote: row.quote ?? '',
          evidence: row.evidence_json ?? {},
          status: row.status,
          detector: row.detector,
          createdAt: row.created_at,
        }),
      );
    },
  };
}
