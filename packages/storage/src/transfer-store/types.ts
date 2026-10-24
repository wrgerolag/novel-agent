/**
 * 导出/导入存储面（S1-API-03；接口 #49/#50）。
 */
'use strict';

export type ExportFormat = 'txt' | 'docx' | 'epub' | 'print';
export type ExportScopeKind = 'all' | 'volume' | 'range';

export interface ExportScope {
  readonly scope: ExportScopeKind;
  readonly volumeNo?: number;
  readonly fromChapter?: number;
  readonly toChapter?: number;
}

export interface ExportRecord {
  readonly id: string;
  readonly workId: string;
  readonly format: ExportFormat;
  readonly status: 'queued' | 'running' | 'completed' | 'failed';
  readonly scope: ExportScope;
  readonly progress: number;
  readonly filePath: string | null;
  readonly fileName: string | null;
  readonly sizeBytes: number | null;
  readonly wordCount: number;
  readonly errorCode: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ExportChapterRecord {
  readonly chapterNo: number;
  readonly volumeNo: number;
  readonly title: string;
  readonly body: string;
}

export interface ImportChapterRecord {
  readonly no: number;
  readonly title: string;
  readonly charStart: number;
  readonly charEnd: number;
  readonly wordCount: number;
}

export interface ImportRecord {
  readonly id: string;
  readonly workId: string;
  readonly fileName: string;
  readonly filePath: string | null;
  readonly format: string | null;
  readonly status: 'pending' | 'parsing' | 'ready' | 'failed';
  readonly detectedChapters: number;
  readonly wordCount: number;
  readonly strategy: string | null;
  readonly chapters: readonly ImportChapterRecord[];
  readonly parseReport: Record<string, unknown> | null;
  readonly errorCode: string | null;
  readonly committedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ConsistencyIssueInput {
  readonly chapterId: string;
  readonly versionId: string;
  readonly dimension: 'char' | 'timeline' | 'foreshadow' | 'outline';
  readonly severity: 'hint' | 'warn';
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly quote: string;
  readonly evidence: Record<string, unknown>;
  readonly detectorVersion?: string;
}

export interface ConsistencyIssueRecord extends ConsistencyIssueInput {
  readonly id: string;
  readonly workId: string;
  readonly status: 'open' | 'ignored' | 'resolved';
  readonly detector: string;
  readonly createdAt: Date;
}

export interface TransferStore {
  createImport(input: {
    workId: string;
    fileName: string;
    filePath: string;
    fileHash: string;
    format: string;
  }): Promise<ImportRecord>;
  getImport(id: string): Promise<ImportRecord | null>;
  listImports(workId?: string): Promise<readonly ImportRecord[]>;
  markImportParsing(id: string): Promise<void>;
  markImportParsed(
    id: string,
    input: {
      wordCount: number;
      strategy: string;
      chapters: readonly ImportChapterRecord[];
      report: Record<string, unknown>;
    },
  ): Promise<ImportRecord>;
  updateImportChapters(id: string, chapters: readonly ImportChapterRecord[]): Promise<ImportRecord>;
  markImportFailed(id: string, errorCode: string, report?: Record<string, unknown>): Promise<void>;
  markImportCommitted(id: string, report: Record<string, unknown>): Promise<void>;

  createExport(input: {
    workId: string;
    format: ExportFormat;
    scope: ExportScope;
    options?: Record<string, unknown> | null;
  }): Promise<ExportRecord>;
  getExport(id: string): Promise<ExportRecord | null>;
  markExportRunning(id: string): Promise<void>;
  updateExportProgress(id: string, progress: number): Promise<void>;
  completeExport(id: string, input: {
    filePath: string;
    fileName: string;
    sizeBytes: number;
    wordCount: number;
  }): Promise<void>;
  failExport(id: string, errorCode: string): Promise<void>;
  getExportChapters(workId: string, scope: ExportScope): Promise<readonly ExportChapterRecord[]>;

  insertConsistencyIssues(workId: string, issues: readonly ConsistencyIssueInput[]): Promise<number>;
  listConsistencyIssues(
    workId: string,
    input?: { detector?: string; status?: string; limit?: number },
  ): Promise<readonly ConsistencyIssueRecord[]>;
}
