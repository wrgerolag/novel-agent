/**
 * 章节 / 版本 / 生成 / 任务读取面（S1-API-02）。
 *
 * 章边界提交仍走 RepositorySet.chapters.commitChapter（5 条语句同事务）；
 * 这里只补 API 需要的查询、手动版本、采纳/回退、生成幂等与任务控制。
 */
'use strict';

export interface ChapterSummaryRecord {
  readonly id: string;
  readonly workId: string;
  readonly chapterNo: number;
  readonly volumeNo: number;
  readonly title: string | null;
  readonly orderIndex: number;
  readonly status: string;
  readonly currentVersionId: string | null;
  readonly adoptedVersionId: string | null;
  readonly wordCount: number;
  readonly rowVersion: number;
  readonly updatedAt: Date;
}

export interface ChapterVersionBodyRecord {
  readonly id: string;
  readonly chapterId: string;
  readonly versionNo: number;
  readonly body: string;
  readonly wordCount: number;
  readonly origin: string;
  readonly createdAt: Date;
}

export interface ChapterDetailRecord {
  readonly chapter: ChapterSummaryRecord;
  readonly currentVersion: ChapterVersionBodyRecord | null;
  readonly meta: Record<string, unknown> | null;
}

export interface ListChaptersInput {
  readonly cursor?: string;
  readonly limit?: number;
  readonly volumeNo?: number;
  readonly status?: string;
}

export interface CreateChapterInput {
  readonly workId: string;
  readonly chapterNo?: number;
  readonly title?: string | null;
  readonly volumeNo?: number;
  readonly orderIndex?: number;
  readonly outlineChapterId?: string | null;
}

export interface UpdateChapterPatch {
  readonly title?: string | null;
  readonly volumeNo?: number;
  readonly orderIndex?: number;
}

export interface SaveVersionInput {
  readonly chapterId: string;
  readonly body: string;
  readonly origin?: 'human' | 'mixed' | 'import';
  readonly parentVersionId?: string | null;
  readonly generationId?: string | null;
  readonly expectedRowVersion?: number;
}

export interface TaskSummaryRecord {
  readonly id: string;
  readonly workId: string;
  readonly type: string;
  readonly status: string;
  readonly autonomyMode: string | null;
  readonly doneUnits: number;
  readonly totalUnits: number;
  readonly currentUnit: string | null;
  readonly rowVersion: number;
  readonly errorCode: string | null;
  readonly errorMessageJson: Record<string, unknown> | null;
  readonly heartbeatAt: Date | null;
  readonly startedAt: Date | null;
  readonly pausedAt: Date | null;
  readonly finishedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface TaskStepSummaryRecord {
  readonly id: string;
  readonly unitKey: string;
  readonly status: string;
  readonly attempt: number;
  readonly resultVersionId: string | null;
  readonly checkpoint: Record<string, unknown> | null;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
}

export interface TaskDetailRecord {
  readonly task: TaskSummaryRecord;
  readonly steps: readonly TaskStepSummaryRecord[];
}

export interface GenerationSummaryRecord {
  readonly id: string;
  readonly workId: string;
  readonly chapterId: string | null;
  readonly taskId: string | null;
  readonly kind: string;
  readonly role: string | null;
  readonly status: string;
  readonly modelId: string | null;
  readonly mode: string | null;
  readonly promptBundleHash: string | null;
  readonly cachePrefixHash: string | null;
  readonly contextManifest: Record<string, unknown> | null;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly costMicro: string;
  readonly durationMs: number | null;
  readonly ttftMs: number | null;
  readonly errorCode: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface GenerationDetailRecord extends GenerationSummaryRecord {
  readonly usage: {
    readonly tokensIn: number;
    readonly tokensOut: number;
    readonly costMicro: string;
    readonly calls: number;
  };
  readonly version: {
    readonly id: string;
    readonly versionNo: number;
    readonly wordCount: number;
  } | null;
}

export interface CreateChapterGenerationInput {
  readonly workId: string;
  readonly chapterId: string;
  readonly autonomyMode?: string;
  readonly mode?: 'byok' | 'platform';
  /** 已含 5 分钟时间桶；null = 未使用幂等键。 */
  readonly dedupeKey?: string | null;
}

export interface CreateChapterGenerationResult {
  readonly generationId: string;
  readonly taskId: string;
  readonly unitKey: string;
  readonly chapterNo: number;
  readonly deduped: boolean;
}

export interface UpdateGenerationMetaInput {
  readonly promptBundleHash: string;
  readonly cachePrefixHash: string;
  readonly contextManifest: Record<string, unknown>;
  readonly promptVersions?: Record<string, unknown> | null;
  readonly outlineVersion?: number | null;
}

export interface TaskControlResult {
  readonly task: TaskSummaryRecord;
}

export interface ChapterStore {
  listChapters(workId: string, input?: ListChaptersInput): Promise<{ items: readonly ChapterSummaryRecord[]; nextCursor: string | null }>;
  getChapter(id: string): Promise<ChapterSummaryRecord | null>;
  getChapterDetail(id: string): Promise<ChapterDetailRecord | null>;
  createChapter(input: CreateChapterInput): Promise<ChapterSummaryRecord>;
  updateChapter(id: string, expectedRowVersion: number, patch: UpdateChapterPatch): Promise<ChapterSummaryRecord>;

  saveVersion(input: SaveVersionInput): Promise<{ version: ChapterVersionBodyRecord; chapter: ChapterSummaryRecord }>;
  getVersion(id: string): Promise<ChapterVersionBodyRecord | null>;
  listVersionDetails(chapterId: string): Promise<readonly ChapterVersionBodyRecord[]>;
  rollback(chapterId: string, targetVersionId: string): Promise<{ version: ChapterVersionBodyRecord; chapter: ChapterSummaryRecord }>;
  adopt(chapterId: string, versionId?: string): Promise<ChapterSummaryRecord>;

  /** 取消同作品 chapter_write 的 paused 任务（重试生成前调用，释放 ux_active_task）。 */
  cancelPausedChapterTasks(workId: string): Promise<number>;
  createChapterGeneration(input: CreateChapterGenerationInput): Promise<CreateChapterGenerationResult>;
  markGenerationRunning(id: string): Promise<void>;
  updateGenerationMeta(id: string, input: UpdateGenerationMetaInput): Promise<void>;
  updateGenerationUsage(id: string, input: { durationMs: number; ttftMs: number | null; usage: { tokensIn: number; tokensOut: number; costMicro: bigint } }): Promise<void>;
  finishGeneration(id: string, status: 'completed' | 'failed' | 'aborted', errorCode?: string | null): Promise<void>;
  getGeneration(id: string): Promise<GenerationDetailRecord | null>;
  resetChapterAfterGeneration(chapterId: string): Promise<void>;

  listTasks(input: { workId?: string; status?: string; cursor?: string; limit?: number }): Promise<{ items: readonly TaskSummaryRecord[]; nextCursor: string | null }>;
  getTaskDetail(id: string): Promise<TaskDetailRecord | null>;
  controlTask(id: string, action: 'pause' | 'resume' | 'cancel' | 'retry'): Promise<TaskControlResult>;
}
