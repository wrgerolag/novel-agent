/**
 * 导出/导入运行时（S1-API-03）。
 *
 * - 导出：导出任务落 exports 表，后台渲染 txt/docx/epub，完成后可下载；
 * - 导入：上传建作品 → 解析（EX-19 无标题按 3000 字降级）→ 人工调章 → 提交建档；
 *   提交时写 own_manuscript 档案、自动创建 consistency-check 任务并产出 issues。
 */
'use strict';

import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

import {
  detectManuscriptContradictions,
  parseBook,
  type ManuscriptIssue,
} from '@novel/ai-engine';
import {
  createAuthoringStore,
  createChapterStore,
  createPoolExecutor,
  createRepositories,
  createTransferStore,
  type AuthoringStore,
  type ChapterStore,
  type ExportFormat,
  type ExportRecord,
  type ExportScope,
  type ImportChapterRecord,
  type ImportRecord,
  type PgPool,
  type RepositorySet,
  type TransferStore,
} from '@novel/storage';
import { ApiError, limitError, notFoundError, validationError } from '../api/errors';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { buildExport } from './exporter';
import { buildReadableExport } from './readable-export';

const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
const CHAR_FALLBACK = 3000;

export interface TransferRuntimeOptions {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly pool: PgPool | null;
  readonly transferStore?: TransferStore;
  readonly authoringStore?: AuthoringStore;
  readonly chapterStore?: ChapterStore;
}

export interface TransferRuntime {
  createExport(
    workId: string,
    input: { format: unknown; scope?: unknown },
  ): Promise<{ exportId: string; status: string; progress: number }>;
  getExport(id: string): Promise<ExportRecord>;
  downloadExport(id: string): Promise<{ path: string; fileName: string; mimeType: string }>;

  createImport(input: {
    workId?: string | null;
    title?: string | null;
    filePath: string;
    fileName: string;
    sizeBytes: number;
  }): Promise<{ importId: string; workId: string; status: string }>;
  listImports(workId?: string): Promise<{ items: readonly ImportRecord[] }>;
  getImport(id: string): Promise<ImportRecord>;
  parseImport(id: string): Promise<{
    importId: string;
    status: string;
    detectedChapters: number;
    wordCount: number;
    strategy: string;
  }>;
  updateImportChapters(id: string, chapters: unknown): Promise<ImportRecord>;
  /** 逐章指纹预览（FR-12 v1.3）：提交前分类 新章/重复/冲突，并给出下一章号与缺口。 */
  previewImport(id: string): Promise<{
    importId: string;
    items: readonly {
      no: number;
      title: string;
      wordCount: number;
      hash: string;
      status: 'new' | 'duplicate' | 'conflict';
    }[];
    summary: { new: number; duplicate: number; conflict: number };
    nextChapterNumber: number;
    firstGap: number | null;
  }>;
  commitImport(id: string): Promise<{
    importId: string;
    workId: string;
    chapterCount: number;
    taskId: string;
    consistency: { issues: number; detected: number; taskStatus: string };
  }>;
  /**
   * 续写桥接（FR-12 增强）：把**库内参考书**的正文落地成本作品自有章节。
   *
   * 为什么必须落地成 `chapters`，而不是让生成器直接读参考书：单章生成的
   * `previous_chapter` / `summary` / `recall`（`scope='work'` 向量按 `chapter_versions.id` 存）
   * 三段全部只读作品正文；`refs` 是检索用的素材池，进不了这三段。
   * 不落地就续写 = 生成器眼里"前面什么都没有"，它会自创一套人物接着写。
   *
   * 章号按**正文章的出现顺序**连续排（`role='content'`，感言/简介被排除），
   * 已存在的章号一律跳过——中途失败可以原地重跑，不会产生第二版本。
   */
  materializeManuscriptFromRef(workId: string, refId: string): Promise<{
    workId: string;
    refId: string;
    sourceTitle: string;
    created: number;
    skipped: number;
    emptyChapters: number;
    maxChapterNo: number;
    totalWords: number;
    consistency: { taskId: string; issues: number };
    /** 落地后必须补自有档案，否则文风样本与逐章梗概都是空的。 */
    requiresOwnArchive: true;
    /** 源书原本挂在本书上并参与注入：落地时已把它退出参与集合（前端据此说明，不静默改状态）。 */
    sourceStoppedParticipating: boolean;
  }>;
  listIssues(
    workId: string,
    input?: { detector?: string; status?: string; limit?: number },
  ): Promise<{ items: readonly Record<string, unknown>[] }>;

  /** 可读全量导出（批次 7.4）：JSON + Markdown 结构包，立即返回内存缓冲。 */
  buildReadableArchive(workId: string, options?: { allVersions?: boolean }): Promise<{ buffer: Buffer; fileName: string }>;

  drain(): Promise<void>;
}

function formatOf(value: unknown): ExportFormat {
  if (value === 'txt' || value === 'docx' || value === 'epub' || value === 'print') return value;
  throw validationError('format 必须是 txt/docx/epub/print');
}

function scopeOf(value: unknown): ExportScope {
  if (value === undefined || value === null) return { scope: 'all' };
  if (typeof value !== 'object' || Array.isArray(value)) throw validationError('scope 必须是对象');
  const raw = value as Record<string, unknown>;
  const scope = raw.scope ?? 'all';
  if (scope === 'all') return { scope: 'all' };
  if (scope === 'volume') {
    const volumeNo = Number(raw.volumeNo ?? raw.volume_no);
    if (!Number.isInteger(volumeNo) || volumeNo < 1) throw validationError('volumeNo 必须是正整数');
    return { scope: 'volume', volumeNo };
  }
  if (scope === 'range') {
    const from = Number(raw.fromChapter ?? raw.from_chapter);
    const to = Number(raw.toChapter ?? raw.to_chapter);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
      throw validationError('range 需要 fromChapter ≤ toChapter 且均为正整数');
    }
    return { scope: 'range', fromChapter: from, toChapter: to };
  }
  throw validationError('scope 必须是 all/volume/range');
}

function mimeOf(format: ExportFormat): string {
  if (format === 'epub') return 'application/epub+zip';
  if (format === 'docx' || format === 'print') {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  return 'text/plain; charset=utf-8';
}

function importFormatOf(fileName: string): 'txt' | 'docx' | 'epub' {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.txt' || ext === '.text') return 'txt';
  if (ext === '.docx') return 'docx';
  if (ext === '.epub') return 'epub';
  throw new ApiError(415, 'E_UNSUPPORTED_FORMAT', `不支持的导入格式：${ext || '(无扩展名)'}`);
}

function importChaptersFromParsed(parsed: Awaited<ReturnType<typeof parseBook>>): {
  chapters: ImportChapterRecord[];
  strategy: 'heading' | 'char_count';
} {
  if (parsed.chapters.length > 1 || (parsed.chapters.length === 1 && parsed.text.length <= CHAR_FALLBACK)) {
    return {
      strategy: 'heading',
      chapters: parsed.chapters.map((chapter, index) => ({
        no: index + 1,
        title: chapter.title ?? `第${String(index + 1)}章`,
        charStart: chapter.charStart,
        charEnd: chapter.charEnd,
        wordCount: chapter.wordCount,
      })),
    };
  }
  const chapters: ImportChapterRecord[] = [];
  let start = 0;
  let no = 1;
  while (start < parsed.text.length) {
    const end = Math.min(start + CHAR_FALLBACK, parsed.text.length);
    const body = parsed.text.slice(start, end);
    chapters.push({
      no,
      title: `第${String(no)}章`,
      charStart: start,
      charEnd: end,
      wordCount: body.replace(/\s+/gu, '').length,
    });
    start = end;
    no += 1;
  }
  return { chapters, strategy: 'char_count' };
}

function validateChapters(chapters: readonly ImportChapterRecord[], textLength: number): void {
  if (chapters.length === 0) throw validationError('chapters 不能为空');
  let previousEnd = -1;
  for (const chapter of chapters) {
    if (
      !Number.isInteger(chapter.charStart) ||
      !Number.isInteger(chapter.charEnd) ||
      chapter.charStart < 0 ||
      chapter.charEnd <= chapter.charStart ||
      chapter.charEnd > textLength
    ) {
      throw validationError(`章节 ${String(chapter.no)} 的字符区间非法`);
    }
    if (chapter.charStart < previousEnd) {
      throw validationError(`章节 ${String(chapter.no)} 与上一章区间重叠`);
    }
    previousEnd = chapter.charEnd;
  }
}

function issueDimension(issue: ManuscriptIssue): 'char' | 'timeline' | 'foreshadow' | 'outline' {
  return issue.dimension;
}

export function createTransferRuntime(options: TransferRuntimeOptions): TransferRuntime {
  const { config, logger, pool } = options;
  const transfers = options.transferStore ?? (pool === null ? null : createTransferStore(pool));
  const authoring = options.authoringStore ?? (pool === null ? null : createAuthoringStore(pool));
  const chapters = options.chapterStore ?? (pool === null ? null : createChapterStore(pool));
  const repos: RepositorySet | null = pool === null ? null : createRepositories(pool, { dataDir: config.dataDir });
  const executor = pool === null ? null : createPoolExecutor(pool);
  const jobs = new Set<Promise<void>>();

  const hashOf = (text: string): string =>
    createHash('sha256').update(text.trim(), 'utf8').digest('hex');

  /** 已有章节的当前正文（逐章指纹预览与去重用，PRD FR-12 v1.3）。 */
  async function readExistingBodies(
    workId: string,
  ): Promise<Map<number, { chapterId: string; body: string | null }>> {
    const map = new Map<number, { chapterId: string; body: string | null }>();
    if (executor === null) return map;
    const result = await executor.query<{ chapter_no: number; chapter_id: string; body: string | null }>(
      `SELECT c.chapter_no, c.id AS chapter_id, v.body
         FROM chapters c
         LEFT JOIN chapter_versions v ON v.id = c.current_version_id
        WHERE c.work_id = $1 AND c.deleted_at IS NULL
        ORDER BY c.chapter_no`,
      [workId],
    );
    for (const row of result.rows) map.set(row.chapter_no, { chapterId: row.chapter_id, body: row.body });
    return map;
  }

  function track(job: Promise<void>): void {
    const guarded = job.catch((error: unknown) => {
      logger.error('导出后台任务异常', { err: error instanceof Error ? error.message : String(error) });
    });
    jobs.add(guarded);
    void guarded.finally(() => jobs.delete(guarded));
  }

  function requireTransfers(): TransferStore {
    if (transfers === null) {
      throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：写操作暂不可用（EX-22）', {
        cause: 'connect_failed',
      }, 2);
    }
    return transfers;
  }

  function requireAuthoring(): AuthoringStore {
    if (authoring === null) throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接（EX-22）');
    return authoring;
  }

  function requireChapters(): ChapterStore {
    if (chapters === null) throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接（EX-22）');
    return chapters;
  }

  function requireRepos(): RepositorySet {
    if (repos === null) throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接（EX-22）');
    return repos;
  }

  function errorCodeOf(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === 'string' && code !== '' ? code : 'E_EXPORT_FAILED';
  }

  return {
    async createExport(workId, input) {
      const format = formatOf(input.format);
      const scope = scopeOf(input.scope);
      // 先同步校验范围（避免建了任务才发现无可导出章节）；真正的渲染在后台。
      const store = requireTransfers();
      const work = await requireAuthoring().getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const rows = await store.getExportChapters(workId, scope);
      if (rows.length === 0) {
        throw new ApiError(409, 'E_STATE_CONFLICT', '所选范围内没有可导出的章节');
      }
      const record = await store.createExport({ workId, format, scope });
      track(
        (async (): Promise<void> => {
          try {
            await store.markExportRunning(record.id);
            await store.updateExportProgress(record.id, 40);
            const built = await buildExport({
              title: work.title,
              format,
              chapters: rows,
              includeAiNotice: true,
            });
            await store.updateExportProgress(record.id, 90);
            const outDir = join(config.dataDir, 'exports');
            await mkdir(outDir, { recursive: true });
            const outPath = join(outDir, `${record.id}.${format === 'print' ? 'docx' : format}`);
            await writeFile(outPath, built.buffer);
            await store.completeExport(record.id, {
              filePath: outPath,
              fileName: built.fileName,
              sizeBytes: built.buffer.byteLength,
              wordCount: built.wordCount,
            });
            logger.info('导出完成', { exportId: record.id, format, bytes: built.buffer.byteLength });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.error('导出失败', { exportId: record.id, err: message });
            await store.failExport(record.id, errorCodeOf(error)).catch(() => undefined);
          }
        })(),
      );
      return { exportId: record.id, status: record.status, progress: record.progress };
    },

    async getExport(id) {
      const record = await requireTransfers().getExport(id);
      if (record === null) throw notFoundError(`导出 ${id} 不存在`);
      return record;
    },

    async downloadExport(id) {
      const store = requireTransfers();
      const record = await store.getExport(id);
      if (record === null) throw notFoundError(`导出 ${id} 不存在`);
      if (record.status !== 'completed' || record.filePath === null || record.fileName === null) {
        throw new ApiError(409, 'E_STATE_CONFLICT', `导出尚未完成（当前 ${record.status}）`);
      }
      try {
        await stat(record.filePath);
      } catch {
        throw notFoundError(`导出文件不存在：${record.fileName}`);
      }
      return {
        path: record.filePath,
        fileName: record.fileName,
        mimeType: mimeOf(record.format),
      };
    },

    async createImport(input) {
      const format = importFormatOf(input.fileName);
      if (input.sizeBytes > MAX_IMPORT_BYTES) throw limitError('导入文件上限 200MB');
      const store = requireTransfers();
      const authoringStore = requireAuthoring();
      let workId = input.workId ?? null;
      if (workId === null) {
        const created = await authoringStore.createWork({
          title: input.title ?? basename(input.fileName, extname(input.fileName)) ?? '导入作品',
        });
        workId = created.work.id;
      } else {
        const work = await authoringStore.getWork(workId);
        if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      }
      const bytes = await readFile(input.filePath);
      const fileHash = createHash('sha256').update(bytes).digest('hex');
      const dir = join(config.dataDir, 'imports', workId);
      await mkdir(dir, { recursive: true });
      const targetPath = join(dir, `${fileHash.slice(0, 16)}${extname(input.fileName).toLowerCase()}`);
      await copyFile(input.filePath, targetPath);
      const record = await store.createImport({
        workId,
        fileName: input.fileName,
        filePath: targetPath,
        fileHash,
        format,
      });
      return { importId: record.id, workId, status: record.status };
    },

    async listImports(workId) {
      return { items: await requireTransfers().listImports(workId) };
    },

    async getImport(id) {
      const record = await requireTransfers().getImport(id);
      if (record === null) throw notFoundError(`导入 ${id} 不存在`);
      return record;
    },

    async parseImport(id) {
      const store = requireTransfers();
      const record = await store.getImport(id);
      if (record === null) throw notFoundError(`导入 ${id} 不存在`);
      if (record.committedAt !== null) throw new ApiError(409, 'E_STATE_CONFLICT', '导入已提交，不能重新解析');
      if (record.filePath === null) throw notFoundError(`导入 ${id} 缺少文件`);
      await store.markImportParsing(id);
      try {
        const parsed = await parseBook({ filePath: record.filePath, splitOversizedChapters: false });
        const { chapters, strategy } = importChaptersFromParsed(parsed);
        const report = {
          strategy,
          degraded: strategy === 'char_count',
          chapterCount: chapters.length,
          wordCount: parsed.wordCount,
          timings: parsed.timings,
        };
        const updated = await store.markImportParsed(id, {
          wordCount: parsed.wordCount,
          strategy,
          chapters,
          report,
        });
        if (strategy === 'char_count' && executor !== null) {
          await executor
            .query(
              `INSERT INTO events (name, work_id, props_json) VALUES ('import_degraded', $1, $2::jsonb)`,
              [record.workId, JSON.stringify({ importId: id, chapterCount: chapters.length })],
            )
            .catch(() => undefined);
        }
        return {
          importId: id,
          status: updated.status,
          detectedChapters: updated.chapters.length,
          wordCount: updated.wordCount,
          strategy: updated.strategy ?? strategy,
        };
      } catch (error) {
        const code = errorCodeOf(error) === 'E_EXPORT_FAILED' ? 'E_REF_PARSE_FAILED' : errorCodeOf(error);
        await store.markImportFailed(id, code, { error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    },

    async updateImportChapters(id, value) {
      const record = await requireTransfers().getImport(id);
      if (record === null) throw notFoundError(`导入 ${id} 不存在`);
      if (record.status !== 'ready') throw new ApiError(409, 'E_STATE_CONFLICT', '导入尚未解析完成');
      if (!Array.isArray(value)) throw validationError('chapters 必须是数组');
      const chapters: ImportChapterRecord[] = value.map((item, index) => {
        if (typeof item !== 'object' || item === null) {
          throw validationError(`chapters[${String(index)}] 必须是对象`);
        }
        const row = item as Record<string, unknown>;
        return {
          no: Number(row.no ?? index + 1),
          title: typeof row.title === 'string' ? row.title : `第${String(index + 1)}章`,
          charStart: Number(row.charStart ?? row.char_start),
          charEnd: Number(row.charEnd ?? row.char_end),
          wordCount: Number(row.wordCount ?? row.word_count ?? 0),
        };
      });
      return requireTransfers().updateImportChapters(id, chapters);
    },

    async previewImport(id) {
      const record = await requireTransfers().getImport(id);
      if (record === null) throw notFoundError(`导入 ${id} 不存在`);
      if (record.committedAt !== null) throw new ApiError(409, 'E_STATE_CONFLICT', '导入已提交，不能预览');
      if (record.status !== 'ready') throw new ApiError(409, 'E_STATE_CONFLICT', '导入尚未解析完成');
      if (record.filePath === null) throw notFoundError(`导入 ${id} 缺少文件`);
      const parsed = await parseBook({ filePath: record.filePath, splitOversizedChapters: false });
      const sourceChapters = record.chapters;
      validateChapters(sourceChapters, parsed.text.length);
      const existing = await readExistingBodies(record.workId);

      const items = sourceChapters.map((chapter) => {
        const body = parsed.text.slice(chapter.charStart, chapter.charEnd);
        const hash = hashOf(body);
        const prior = existing.get(chapter.no);
        const status: 'new' | 'duplicate' | 'conflict' =
          prior === undefined
            ? 'new'
            : prior.body !== null && hashOf(prior.body) === hash
              ? 'duplicate'
              : 'conflict';
        return { no: chapter.no, title: chapter.title, wordCount: chapter.wordCount, hash, status };
      });

      const maxExisting = existing.size === 0 ? 0 : Math.max(...existing.keys());
      let firstGap: number | null = null;
      for (let no = 1; no <= maxExisting; no += 1) {
        if (!existing.has(no)) {
          firstGap = no;
          break;
        }
      }
      return {
        importId: id,
        items,
        summary: {
          new: items.filter((item) => item.status === 'new').length,
          duplicate: items.filter((item) => item.status === 'duplicate').length,
          conflict: items.filter((item) => item.status === 'conflict').length,
        },
        nextChapterNumber: maxExisting + 1,
        firstGap,
      };
    },

    async commitImport(id) {
      const store = requireTransfers();
      const chapterStore = requireChapters();
      const reposStore = requireRepos();
      const record = await store.getImport(id);
      if (record === null) throw notFoundError(`导入 ${id} 不存在`);
      if (record.committedAt !== null) throw new ApiError(409, 'E_STATE_CONFLICT', '导入已提交');
      if (record.status !== 'ready') throw new ApiError(409, 'E_STATE_CONFLICT', '导入尚未解析完成');
      if (record.filePath === null) throw notFoundError(`导入 ${id} 缺少文件`);
      const parsed = await parseBook({ filePath: record.filePath, splitOversizedChapters: false });
      const sourceChapters = record.chapters;
      validateChapters(sourceChapters, parsed.text.length);

      // 逐章指纹：重复章跳过、冲突章拒绝提交（PRD FR-12 v1.3）。
      const existing = await readExistingBodies(record.workId);
      const duplicateNos = new Set<number>();
      const conflicts: number[] = [];
      for (const chapter of sourceChapters) {
        const body = parsed.text.slice(chapter.charStart, chapter.charEnd);
        const prior = existing.get(chapter.no);
        if (prior === undefined) continue;
        if (prior.body !== null && hashOf(prior.body) === hashOf(body)) duplicateNos.add(chapter.no);
        else conflicts.push(chapter.no);
      }
      if (conflicts.length > 0) {
        throw new ApiError(
          409,
          'E_STATE_CONFLICT',
          `第 ${conflicts.join('、')} 章与既有正文冲突，请先调整章节号或内容后再提交`,
          { conflicts },
        );
      }

      const createdChapters: { chapterId: string; versionId: string; chapterNo: number; body: string }[] = [];
      for (const chapter of sourceChapters) {
        if (duplicateNos.has(chapter.no)) continue;
        const body = parsed.text.slice(chapter.charStart, chapter.charEnd);
        const created = await chapterStore.createChapter({
          workId: record.workId,
          chapterNo: chapter.no,
          title: chapter.title,
          volumeNo: 1,
          orderIndex: chapter.no,
        });
        const saved = await chapterStore.saveVersion({
          chapterId: created.id,
          body,
          origin: 'import',
        });
        createdChapters.push({
          chapterId: created.id,
          versionId: saved.version.id,
          chapterNo: chapter.no,
          body,
        });
      }

      await requireAuthoring().createArchive(record.workId, {
        sourceKind: 'own_manuscript',
        plotSummary: parsed.text.slice(0, 500),
        characters: [],
        relations: [],
        world: [],
        style: null,
      });

      const detected = detectManuscriptContradictions(
        createdChapters.map((chapter) => ({
          chapterNo: chapter.chapterNo,
          title: sourceChapters.find((item) => item.no === chapter.chapterNo)?.title ?? '',
          body: chapter.body,
        })),
      );
      const byChapterNo = new Map(createdChapters.map((chapter) => [chapter.chapterNo, chapter]));
      const task = await reposStore.tasks.create({
        workId: record.workId,
        type: 'consistency_check',
        totalUnits: createdChapters.length,
        payload: { importId: id, detector: 'import_rule_v1' },
      });
      await reposStore.tasks.start(task.id);
      const issues = detected.map((issue) => {
        const target = byChapterNo.get(issue.chapterNo);
        if (target === undefined) throw new Error(`矛盾定位到不存在的章节 ${String(issue.chapterNo)}`);
        return {
          chapterId: target.chapterId,
          versionId: target.versionId,
          dimension: issueDimension(issue),
          severity: 'warn' as const,
          spanStart: issue.spanStart,
          spanEnd: issue.spanEnd,
          quote: issue.quote,
          evidence: issue.evidence as unknown as Record<string, unknown>,
          detectorVersion: 'import-rule-v1',
        };
      });
      const inserted = await store.insertConsistencyIssues(record.workId, issues);
      if (executor !== null) {
        await executor.query(
          `UPDATE tasks SET done_units = total_units, current_unit = 'consistency', updated_at = now()
            WHERE id = $1`,
          [task.id],
        );
      }
      await reposStore.tasks.complete(task.id);
      await store.markImportCommitted(id, {
        committedAt: new Date().toISOString(),
        chapterCount: createdChapters.length,
        consistency: { taskId: task.id, issues: inserted, detector: 'import_rule_v1' },
      });
      return {
        importId: id,
        workId: record.workId,
        chapterCount: createdChapters.length,
        taskId: task.id,
        consistency: { issues: inserted, detected: detected.length, taskStatus: 'completed' },
      };
    },

    async materializeManuscriptFromRef(workId, refId) {
      const authoringStore = requireAuthoring();
      const chapterStore = requireChapters();
      const reposStore = requireRepos();
      const work = await authoringStore.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const ref = await authoringStore.getRef(refId);
      if (ref === null) throw notFoundError(`参考书 ${refId} 不存在`);
      if (ref.status !== 'ready') {
        throw new ApiError(
          409,
          'E_STATE_CONFLICT',
          `《${ref.title}》尚未解析完成（当前 ${ref.status}），先解析再落地为续写正文`,
        );
      }

      const before = await authoringStore.getManuscriptSummary(workId);
      // 允许重跑的唯一前提：这些章就是**同一本书**上一次落地出来的（全是 import 来源）。
      // 别的混合一律拒绝——两本书的正文前后相接，人物与时间线必然打架，没有可解释的续写基线。
      const sameSource =
        work.sequelSource !== null && work.sequelSource.kind === 'ref' && work.sequelSource.refId === refId;
      if (before.chapterCount > 0 && !(sameSource && before.importedCount === before.chapterCount)) {
        throw new ApiError(
          409,
          'E_STATE_CONFLICT',
          `本作品已有 ${String(before.chapterCount)} 章正文；续写落地只能对「还没有正文的作品」或「同一本书上次只落地了一半」的作品执行`,
          { actionHint: '新建一部作品来续写，或先清理已有章节' },
        );
      }

      const spans = await authoringStore.listRefChapterSpans(refId);
      if (spans.length === 0) {
        throw new ApiError(409, 'E_STATE_CONFLICT', `《${ref.title}》没有可落地的正文章（全书被标成感言/简介）`);
      }
      // 用落盘文件按 ref_chapters 的字符区间切片：`ref_chunks` 有 80 字重叠，拼起来会重复。
      const parsed = await parseBook({ filePath: ref.filePath });
      const existing = await readExistingBodies(workId);
      const createdChapters: { chapterId: string; versionId: string; chapterNo: number; title: string; body: string }[] = [];
      let skipped = 0;
      let emptyChapters = 0;
      let totalWords = 0;
      for (const [position, span] of spans.entries()) {
        const chapterNo = position + 1;
        const body = parsed.text.slice(span.charStart, span.charEnd).trim();
        if (body === '') {
          // 空章不落库：`chapters` 里有章但没正文，会让工作台显示一个无法生成的空章
          emptyChapters += 1;
          continue;
        }
        if (existing.has(chapterNo)) {
          skipped += 1;
          continue;
        }
        const title = span.title ?? `第${String(chapterNo)}章`;
        const created = await chapterStore.createChapter({
          workId,
          chapterNo,
          title,
          volumeNo: 1,
          orderIndex: chapterNo,
        });
        const saved = await chapterStore.saveVersion({ chapterId: created.id, body, origin: 'import' });
        createdChapters.push({
          chapterId: created.id,
          versionId: saved.version.id,
          chapterNo,
          title,
          body,
        });
        totalWords += body.length;
      }

      const after = await authoringStore.getManuscriptSummary(workId);
      await authoringStore.setWorkSequelSource(workId, {
        kind: 'ref',
        refId,
        importId: null,
        sourceTitle: ref.title,
        chapterCount: after.chapterCount,
        maxChapterNo: after.maxChapterNo,
        totalWords,
        materializedAt: new Date().toISOString(),
      });

      // 源书一旦成为前文，就不该再当参考书：它已逐章进了 `previous_chapter`，
      // 再留在参与集合里就是同一本书注入两遍，还白占 10 本名额之一。
      // 作者常常先自己挂载再落地（素材池挂载入口在参考书页），所以这一步归落地管，不归界面管。
      const sourceStoppedParticipating = await authoringStore.setRefParticipate(workId, refId, false);

      // 与导入旧稿同一口径：落地完立刻跑规则体检（不调模型、零成本），疑点不阻断只列清单。
      const detected =
        createdChapters.length === 0
          ? []
          : detectManuscriptContradictions(
              createdChapters.map((chapter) => ({
                chapterNo: chapter.chapterNo,
                title: chapter.title,
                body: chapter.body,
              })),
            );
      const task = await reposStore.tasks.create({
        workId,
        type: 'consistency_check',
        totalUnits: Math.max(createdChapters.length, 1),
        payload: { refId, detector: 'sequel_materialize_v1' },
      });
      await reposStore.tasks.start(task.id);
      const byChapterNo = new Map(createdChapters.map((chapter) => [chapter.chapterNo, chapter]));
      const issues = detected.map((issue) => {
        const target = byChapterNo.get(issue.chapterNo);
        if (target === undefined) throw new Error(`矛盾定位到不存在的章节 ${String(issue.chapterNo)}`);
        return {
          chapterId: target.chapterId,
          versionId: target.versionId,
          dimension: issueDimension(issue),
          severity: 'warn' as const,
          spanStart: issue.spanStart,
          spanEnd: issue.spanEnd,
          quote: issue.quote,
          evidence: issue.evidence as unknown as Record<string, unknown>,
          detectorVersion: 'sequel-materialize-v1',
        };
      });
      const inserted = issues.length === 0 ? 0 : await requireTransfers().insertConsistencyIssues(workId, issues);
      if (executor !== null) {
        await executor.query(
          `UPDATE tasks SET done_units = total_units, current_unit = 'consistency', updated_at = now()
            WHERE id = $1`,
          [task.id],
        );
      }
      await reposStore.tasks.complete(task.id);
      logger.info('参考书正文落地为续写作品完成', {
        workId,
        refId,
        created: createdChapters.length,
        skipped,
        emptyChapters,
        maxChapterNo: after.maxChapterNo,
      });
      return {
        workId,
        refId,
        sourceTitle: ref.title,
        created: createdChapters.length,
        skipped,
        emptyChapters,
        maxChapterNo: after.maxChapterNo,
        totalWords,
        consistency: { taskId: task.id, issues: inserted },
        requiresOwnArchive: true,
        /** 落地前源书挂在本书上且正在参与注入时，这里为 true：界面据此说明「它已退出检索段」。 */
        sourceStoppedParticipating,
      };
    },

    async listIssues(workId, input) {
      const items = await requireTransfers().listConsistencyIssues(workId, input);
      return { items: items as unknown as Record<string, unknown>[] };
    },

    async buildReadableArchive(workId, options) {
      const authoringStore = requireAuthoring();
      const chapterStore = requireChapters();
      const work = await authoringStore.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);

      const [bible, archive, outlines, manuscript, versions] = await Promise.all([
        authoringStore.getLatestBible(workId).catch(() => null),
        authoringStore.getLatestArchive(workId).catch(() => null),
        authoringStore.listOutlines(workId, 'L2').catch(() => []),
        chapterStore.listManuscript({ workId, limit: 5000 }),
        chapterStore.listMilestoneVersions(workId, { includeAll: options?.allVersions === true }),
      ]);
      if (manuscript.length === 0) throw new ApiError(409, 'E_STATE_CONFLICT', '没有可导出的章节');

      // 最新 L2：已确认优先，其次版本号最大
      const latest = [...outlines].sort((a, b) =>
        a.status === b.status ? b.version - a.version : a.status === 'confirmed' ? -1 : 1,
      )[0];
      const outlineDetail = latest === undefined
        ? null
        : await authoringStore.getOutline(latest.id, { chapterLimit: 5000 }).catch(() => null);

      return buildReadableExport({
        work: {
          title: work.title,
          genre: work.genre,
          status: work.status,
          targetLength: work.targetLength ?? null,
          wordCount: manuscript.reduce((sum, chapter) => sum + chapter.wordCount, 0),
          chapterCount: manuscript.length,
          createdAt: work.createdAt.toISOString(),
          updatedAt: work.updatedAt.toISOString(),
        },
        bible: bible === null ? null : {
          version: bible.version,
          characters: bible.characters.map((item) => ({
            name: item.name,
            role: item.role,
            identity: item.identity,
            traits: item.traits,
            firstChapterNo: item.firstChapterNo,
            notes: item.notes,
          })),
          world: bible.world.map((item) => ({ name: item.name, rule: item.rule, taboo: item.taboo })),
          timeline: bible.timeline.map((item) => ({
            label: item.label,
            storyTime: item.storyTime,
            chapterNo: item.chapterNo,
            event: item.event,
          })),
          foreshadows: bible.foreshadows.map((item) => ({
            label: item.label,
            setChapterNo: item.setChapterNo,
            plannedPayoffChapterNo: item.plannedPayoffChapterNo,
            status: item.status,
            notes: item.notes,
          })),
        },
        archive: archive === null ? null : {
          version: archive.version,
          sourceKind: archive.sourceKind,
          status: archive.status,
          plotSummary: archive.plotSummary,
          characters: archive.characters.map((item) => ({
            name: item.name,
            role: item.role,
            identity: item.identity,
            traits: item.traits,
          })),
          relations: archive.relations.map((item) => ({
            fromName: item.fromName,
            toName: item.toName,
            relation: item.relation,
          })),
          world: archive.world.map((item) => ({ name: item.name, rule: item.rule, taboo: item.taboo })),
          style: archive.style === null ? null : {
            pov: archive.style.pov,
            avgSentenceLen: archive.style.avgSentenceLen,
            sentenceCv: archive.style.sentenceCv,
            dialogueRatio: archive.style.dialogueRatio,
            metaphorDensity: archive.style.metaphorDensity,
            idiomDensity: archive.style.idiomDensity,
            paragraphRhythm: archive.style.paragraphRhythm,
          },
        },
        outline: outlineDetail === null ? null : {
          level: outlineDetail.level,
          version: outlineDetail.version,
          status: outlineDetail.status,
          payload: outlineDetail.payload,
          chapters: outlineDetail.chapters.map((chapter) => ({
            chapterNo: chapter.chapterNo,
            title: chapter.title,
            events: chapter.events,
            infoGain: chapter.infoGain,
            hook: chapter.hook,
            function: chapter.function,
            wordTarget: chapter.wordTarget,
            status: chapter.status,
          })),
        },
        chapters: manuscript,
        versions,
        allVersions: options?.allVersions === true,
      });
    },

    async drain() {
      while (jobs.size > 0) {
        await Promise.allSettled([...jobs]);
      }
    },
  };
}
