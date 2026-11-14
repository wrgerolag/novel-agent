/**
 * 章节 / 版本 / 生成 / 任务读取面（S1-API-02）。
 *
 * 章边界提交仍走 RepositorySet.chapters.commitChapter（5 条语句同事务）；
 * 这里只补 API 需要的查询、手动版本、采纳/回退、生成幂等与任务控制。
 */
'use strict';

/**
 * 章节「待复核」原因码（迁移 0051 的 CHECK 值域）。
 *
 * 用联合类型而不是 string：库里已有 CHECK 兜底，但编译器这一层能更早挡住
 * 「随手传一句中文」的老写法（全仓曾同时存在中文整句与两种码值）。
 * 加新原因要同时改：这里、迁移里的 CHECK、`ui/lib/stale-reason.ts` 的文案表。
 */
export type StaleReason = 'chapter_rollback' | 'task_rollback' | 'outline_changed' | 'setting_changed';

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
  /** S2-AI-05：回退导致的上游变更标记。 */
  readonly staleAt?: Date | null;
  readonly staleReason?: string | null;
  /** 绑定的章纲条目（生成时写入；批次 6.3 的「章纲对照」靠它）。 */
  readonly outlineChapterId?: string | null;
  readonly updatedAt: Date;
}

/**
 * 批次 6.3：章节详情附带的章纲快照。
 *
 * 只给合并面板做「这段对应章纲哪一条」的对照，不承担章纲编辑职责，
 * 因此是只读结构，字段与 `outline_chapters` 一一对应。
 */
export interface ChapterOutlineRecord {
  readonly id: string;
  readonly chapterNo: number;
  readonly title: string | null;
  readonly events: unknown;
  readonly characters: unknown;
  readonly infoGain: string | null;
  readonly hook: string | null;
  readonly wordTarget: number | null;
  readonly function: string | null;
  readonly status: string;
}

export interface ChapterVersionBodyRecord {
  readonly id: string;
  readonly chapterId: string;
  readonly versionNo: number;
  readonly body: string;
  readonly wordCount: number;
  readonly origin: string;
  readonly state?: string;
  readonly wordCountUnit?: string;
  readonly generationId?: string | null;
  readonly createdAt: Date;
}

export interface ChapterDetailRecord {
  readonly chapter: ChapterSummaryRecord;
  readonly currentVersion: ChapterVersionBodyRecord | null;
  readonly meta: Record<string, unknown> | null;
  /** 批次 6.3：本章章纲（无绑定/无章纲时为 null）。 */
  readonly outlineChapter?: ChapterOutlineRecord | null;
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
  /**
   * 所属作品标题（`listTasks` 联查返回）。
   * 任务中心默认列全部作品，没有它就只能显示一串 uuid，作者分不清是哪本书的任务。
   */
  readonly workTitle?: string | null;
  readonly type: string;
  readonly status: string;
  readonly autonomyMode: string | null;
  readonly doneUnits: number;
  readonly totalUnits: number;
  readonly currentUnit: string | null;
  /** 任务入参（含 chapterNo/auditRunId 等；S2-UI-03 任务卡展示用）。 */
  readonly payload?: Record<string, unknown> | null;
  readonly rowVersion: number;
  readonly errorCode: string | null;
  readonly errorMessageJson: Record<string, unknown> | null;
  readonly heartbeatAt: Date | null;
  readonly startedAt: Date | null;
  readonly pausedAt: Date | null;
  readonly finishedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** 已自动退回队列的次数（S-01）；>0 表示这条任务是「继续」后被重新排队的。 */
  readonly requeueCount?: number;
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
  /** 本次生成使用的提示词版本（S2-AI-02：L1/L2/L4/L5 → versionId）。 */
  readonly promptVersions?: Record<string, unknown> | null;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly costMicro: string;
  readonly durationMs: number | null;
  readonly ttftMs: number | null;
  /**
   * 阶段耗时（S-13，毫秒）：`queueMs`（入队→开跑，存储层写）+ 运行期补的
   * `writerMs` / `styleCheckMs` / `reviseMs` / `auditMs` / `totalMs`。
   * 老记录为 null（迁移前没有这项），界面按「未采集」显示，不要当 0 处理。
   */
  readonly stageTimings?: Readonly<Record<string, number>> | null;
  readonly errorCode: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface GenerationDetailRecord extends GenerationSummaryRecord {
  /** S2-AI-06：本次生成实际使用的约束包哈希（记忆官产出）。 */
  readonly constraintBundleHash: string | null;
  readonly usage: {
    readonly tokensIn: number;
    readonly tokensOut: number;
    readonly cacheHitTokens: number;
    readonly cacheMissTokens: number;
    readonly costMicro: string;
    readonly calls: number;
  };
  readonly version: {
    readonly id: string;
    readonly versionNo: number;
    readonly wordCount: number;
  } | null;
}

/** 约束包落库（S2-AI-06；chapter_meta + generations.context_manifest 同源）。 */
export interface SaveConstraintBundleInput {
  readonly chapterId: string;
  readonly bundle: Record<string, unknown>;
  readonly hash: string;
  readonly generationId?: string | null;
  readonly tokens?: number;
  readonly trimmed?: boolean;
}

export interface ConstraintBundleRecord {
  readonly bundle: Record<string, unknown>;
  readonly hash: string;
  readonly updatedAt: Date;
}

/** 全书巡检产出的问题（detector='fullbook_llm'；chapter_id 可为空）。 */
export interface NewConsistencyIssueInput {
  readonly workId: string;
  readonly chapterId?: string | null;
  readonly versionId?: string | null;
  readonly dimension: 'char' | 'timeline' | 'foreshadow' | 'outline';
  readonly severity: 'hint' | 'warn';
  readonly quote?: string | null;
  readonly evidence: Record<string, unknown>;
  readonly detector?: 'rule' | 'llm' | 'fullbook_llm';
  readonly detectorVersion?: string | null;
  /** 巡检运行 ID（S2-API-03）：手工/规则校验为 NULL。 */
  readonly auditRunId?: string | null;
  /** 问题指纹（S2-AI-03）：同 work+detector+key 唯一，用于去重与忽略回流。 */
  readonly issueKey?: string | null;
}

export interface ConsistencyIssueRecord extends NewConsistencyIssueInput {
  readonly id: string;
  readonly status: 'open' | 'ignored' | 'resolved';
  readonly ignoreReason?: string | null;
  readonly ignoredAt?: Date | null;
  readonly calibrationVerdict?: 'true_positive' | 'false_positive' | null;
  readonly createdAt: Date;
}

export interface CreateChapterGenerationInput {
  readonly workId: string;
  readonly chapterId: string;
  readonly autonomyMode?: string;
  readonly mode?: 'byok' | 'platform';
  /** 源稿冻结（PRD FR-09）：发起生成时的 current_version_id。 */
  readonly baseVersionId?: string | null;
  /** 已含 5 分钟时间桶；null = 未使用幂等键。 */
  readonly dedupeKey?: string | null;
  /** 发起时选中的模型（S2-AI-01：故障切换后会被 updateGenerationModel 改成实际模型）。 */
  readonly modelId?: string | null;
}

export interface CreateChapterGenerationResult {
  readonly generationId: string;
  readonly taskId: string;
  readonly unitKey: string;
  readonly chapterNo: number;
  readonly deduped: boolean;
}

export interface CreateChapterBatchInput {
  readonly workId: string;
  readonly chapterIds: readonly string[];
  readonly autonomyMode?: string;
  readonly mode?: 'byok' | 'platform';
  readonly modelId?: string | null;
  /** EX-15：重复点「批量生成」要幂等回已有批，而不是两条批互相抢同一批章。 */
  readonly dedupeKey?: string | null;
  /** 批量期间接管巡检节奏（每 N 章 + 收尾各巡检一次），并跳过章内按频率的自动巡检。 */
  readonly autoAudit?: boolean;
  /** 巡检间隔（每 N 章），默认 5；仅在 autoAudit 生效时使用。 */
  readonly auditEvery?: number;
}

export interface ChapterBatchUnit {
  readonly generationId: string;
  readonly chapterId: string;
  readonly chapterNo: number;
  readonly unitKey: string;
  /** 源稿冻结（PRD FR-09）：发起生成时该章的 current_version_id。 */
  readonly baseVersionId: string | null;
}

export interface CreateChapterBatchResult {
  readonly taskId: string;
  readonly units: readonly ChapterBatchUnit[];
  readonly deduped: boolean;
}

export interface AdoptChaptersResult {
  readonly adopted: readonly ChapterSummaryRecord[];
  readonly skipped: readonly { readonly id: string; readonly chapterNo: number }[];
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
  /** 回退动作：被标记 stale 的后继章节（task rollback 才有）。 */
  readonly staleChapters?: readonly { readonly id: string; readonly chapterNo: number }[];
}

/** 回退任务到某个章检查点（S2-AI-05）。 */
export interface TaskRollbackInput {
  readonly toChapterNo: number;
  readonly reason?: string;
}

/** 指定章号的当前正文（上一章必需前驱，PRD FR-06 v1.3）。 */
export interface ChapterBodyByNoRecord {
  readonly chapterId: string;
  readonly chapterNo: number;
  readonly versionId: string;
  readonly body: string;
  readonly wordCount: number;
}

/** 近章摘要（上下文 summaryDetail）。 */
export interface ChapterSummaryTextRecord {
  readonly chapterNo: number;
  readonly summary: string;
}

/** 待合并修订稿（PRD FR-08）。 */
export interface PendingRevisionRecord {
  readonly id: string;
  readonly chapterId: string;
  readonly versionNo: number;
  readonly body: string;
  readonly wordCount: number;
  readonly origin: string;
  readonly wordCountUnit: string;
  readonly generationId: string | null;
  readonly createdAt: Date;
}

export interface MergeRevisionInput {
  readonly chapterId: string;
  readonly sourceVersionId: string;
  /** 用户在逐段 diff 里选定的合并结果正文。 */
  readonly body: string;
  readonly expectedRowVersion?: number;
}

export interface ReviewSnapshotItem {
  readonly issueId?: string;
  readonly dimension?: string;
  readonly severity?: string;
  readonly description: string;
  /** apply=纳入修稿 / ignore=忽略 / waive=确认不修改（作者决定） */
  readonly decision: 'apply' | 'ignore' | 'waive';
  readonly origin: 'ai' | 'author';
}

export interface CreateReviewSnapshotInput {
  readonly workId: string;
  readonly chapterId: string;
  readonly sourceVersionId: string;
  readonly sourceReviewIds: readonly string[];
  readonly items: readonly ReviewSnapshotItem[];
  readonly guidance?: string | null;
}

export interface ReviewSnapshotRecord {
  readonly id: string;
  readonly workId: string;
  readonly chapterId: string;
  readonly sourceVersionId: string;
  readonly sourceReviewIds: readonly string[];
  readonly items: readonly ReviewSnapshotItem[];
  readonly guidance: string | null;
  readonly createdAt: Date;
}

/** 恢复候选（PRD FR-16）：失败/中断产物，不进入正式草稿。 */
export interface RecoveryCandidateRecord {
  readonly id: string;
  readonly workId: string;
  readonly chapterId: string;
  readonly generationId: string | null;
  readonly kind: 'draft' | 'batch';
  readonly partialText: string;
  readonly baseVersionId: string | null;
  readonly sourceHash: string | null;
  readonly status: 'open' | 'resumed' | 'discarded';
  readonly createdAt: Date;
}

export interface CreateRecoveryCandidateInput {
  readonly workId: string;
  readonly chapterId: string;
  readonly generationId?: string | null;
  readonly kind?: 'draft' | 'batch';
  readonly partialText: string;
  readonly baseVersionId?: string | null;
  readonly sourceHash?: string | null;
}

/** 巡检运行（S2-API-03；架构接口 59）。 */
export interface AuditRunRecord {
  readonly id: string;
  readonly workId: string;
  readonly taskId: string | null;
  readonly status: 'queued' | 'running' | 'completed' | 'skipped' | 'failed';
  readonly scope: 'fullbook';
  readonly fromChapter: number | null;
  readonly toChapter: number | null;
  readonly issueCount: number;
  readonly constraintBundleHash: string | null;
  readonly crossChapterRefs: readonly number[];
  readonly summary: string | null;
  readonly modelName: string | null;
  readonly costMicro: bigint;
  readonly durationMs: number | null;
  readonly errorCode: string | null;
  readonly createdAt: Date;
  readonly finishedAt: Date | null;
}

export interface CreateAuditRunInput {
  readonly workId: string;
  readonly taskId?: string | null;
  readonly scope?: 'fullbook';
  readonly fromChapter: number;
  readonly toChapter: number;
}

export interface FinishAuditRunInput {
  readonly status: AuditRunRecord['status'];
  readonly issueCount: number;
  readonly constraintBundleHash?: string | null;
  readonly crossChapterRefs?: readonly number[];
  readonly summary?: string | null;
  readonly modelName?: string | null;
  readonly costMicro?: bigint;
  readonly durationMs?: number | null;
  readonly errorCode?: string | null;
}

/** 最近任务引用（记忆刷新幂等：同 contentHash 30s 内复用 taskId）。 */
export interface RecentTaskRef {
  readonly id: string;
  readonly status: string;
  readonly createdAt: Date;
}

/** 统计看板筛选（S2-UI-01）：按卷 + 时间窗（对内容用 chapters.updated_at、对生成用 created_at）。 */
export interface WorkspaceStatsInput {
  readonly workId: string;
  readonly volumeNo?: number;
  readonly from?: Date;
  readonly to?: Date;
}

export interface WorkspaceContentStats {
  readonly chapterCount: number;
  readonly wordCount: number;
  /** 当前版本中来自 AI 的字符数（chapter_versions.ai_char_count 聚合）。 */
  readonly aiCharCount: number;
  /** 当前版本中人工新写的字符数。 */
  readonly humanEditChars: number;
  /** humanEditChars / (aiCharCount + humanEditChars)；无内容为 0。 */
  readonly humanEditRatio: number;
}

export interface WorkspaceDurationStats {
  readonly generations: number;
  /** 已完成的 chapter 生成平均耗时（ms，整数）；无样本为 null。 */
  readonly avgDurationMs: number | null;
}

/** 套话密度点（style_reports.metrics_json：negativeHits / charCount × 1000）。 */
export interface WorkspaceStylePoint {
  readonly chapterNo: number;
  readonly charCount: number;
  readonly negativeHits: number;
  /** 每千字套话命中数（4 位小数）。 */
  readonly clicheDensity: number;
  readonly createdAt: Date;
}

export interface WorkspaceVolumeStats {
  readonly volumeNo: number;
  readonly chapterCount: number;
  readonly wordCount: number;
}

export interface WorkspaceStatsRecord {
  readonly content: WorkspaceContentStats;
  readonly duration: WorkspaceDurationStats;
  readonly styleTrend: readonly WorkspaceStylePoint[];
  readonly byVolume: readonly WorkspaceVolumeStats[];
}

/**
 * 写作日报（批次 2.4「今日目标条」）：只用现有 chapter_versions 聚合，不新增埋点。
 * 口径：当日每章取最后一个版本，与该章此前最近版本比字数，正差求和（删减不抵扣）。
 */
export interface WritingDailyInput {
  readonly workId: string;
  /** 回溯天数（含今天），默认 30，夹在 1–180。 */
  readonly days?: number;
}

export interface WritingDailyPoint {
  /** 本地日期 YYYY-MM-DD。 */
  readonly date: string;
  readonly words: number;
}

export interface WritingDailyRecord {
  readonly points: readonly WritingDailyPoint[];
  readonly todayWords: number;
  /** 连续有产出的天数（今日尚未写则从昨日往前数）。 */
  readonly streakDays: number;
}

/** 通读 / 可读导出用的章节正文（批次 7.2 / 7.4）：只取当前版本，按章号升序。 */
export interface ManuscriptChapterRecord {
  readonly chapterNo: number;
  readonly volumeNo: number;
  readonly title: string | null;
  readonly status: string;
  readonly wordCount: number;
  readonly body: string;
}

/** 里程碑版本（批次 7.4）：AI/导入/合并产物、当前版与被采纳版；不含每次自动保存。 */
export interface ManuscriptVersionRecord {
  readonly chapterNo: number;
  readonly versionNo: number;
  readonly origin: string;
  readonly state: string;
  readonly wordCount: number;
  readonly createdAt: Date;
  readonly body: string;
}

export interface ListManuscriptInput {
  readonly workId: string;
  /** 从该章号（含）开始，便于通读分页。 */
  readonly fromChapterNo?: number;
  /** 默认 50，上限 5000。 */
  readonly limit?: number;
}

/**
 * 设定实体 → 章节反查（批次 6.4）。只做只读「影响面」，
 * 不触发章纲重算：改一个设定该重算哪几章是 EX-16 的遗留，另行立项。
 */
export interface EntityMentionInput {
  readonly workId: string;
  readonly entities: readonly { readonly id: string; readonly name: string }[];
}

export interface EntityMentionChapter {
  readonly chapterNo: number;
  /** 章节已建档时才有 id；只在章纲里出现的章号为 null。 */
  readonly chapterId: string | null;
  readonly title: string | null;
  /** 命中位置：正文 / 章纲（同一章可能两边都中）。 */
  readonly sources: readonly ('body' | 'outline')[];
}

export interface EntityMentionRecord {
  readonly id: string;
  readonly chapters: readonly EntityMentionChapter[];
}

/**
 * 过程仪表（批次 4）：时速 / 卡文 / 修改率 / 完稿预测的原料，全部只读聚合。
 * 章节维度不按时间窗裁（卡文要看完整历史），日/时维度按 days 裁。
 */
export interface ProcessMetricsInput {
  readonly workId: string;
  /** 日/时维度回溯天数，默认 30，夹在 1–365。 */
  readonly days?: number;
  readonly volumeNo?: number;
}

export interface ProcessChapterPoint {
  readonly chapterNo: number;
  readonly title: string | null;
  readonly wordCount: number;
  readonly status: string;
  readonly generations: number;
  readonly versions: number;
  /** 首个版本创建时间；无版本为 null。 */
  readonly firstAt: Date | null;
  /** 最后版本创建时间；无版本为 null。 */
  readonly lastAt: Date | null;
}

export interface ProcessMetricsRecord {
  readonly daily: readonly WritingDailyPoint[];
  /** 0–23 时 × 净增字数（同一套「当日/当小时最后一版 vs 之前最近版」口径）。 */
  readonly hours: readonly { readonly hour: number; readonly words: number }[];
  readonly chapters: readonly ProcessChapterPoint[];
  /** 修改率趋势：每条为某章某版本的 human_edit_ratio（时间升序）。 */
  readonly editRatio: readonly { readonly chapterNo: number; readonly ratio: number; readonly at: Date }[];
  /** 作品目标字数（works.target_length）；未设置为 null。 */
  readonly targetLength: number | null;
  readonly writtenWords: number;
}

/** 待合并修订稿（AI 修订/仿写优化，S2-AI-04）。 */
export interface SavePendingVersionInput {
  readonly chapterId: string;
  readonly body: string;
  readonly origin: 'ai' | 'human' | 'mixed';
  readonly parentVersionId?: string | null;
  readonly generationId?: string | null;
}

/** 文风修订记录（style_revisions 表）。 */
export interface StyleRevisionRecord {
  readonly id: string;
  readonly chapterId: string;
  readonly sourceVersionId: string;
  readonly resultVersionId: string | null;
  readonly diff: Record<string, unknown> | null;
  readonly accepted: boolean | null;
  readonly rejectReason: string | null;
  readonly generationId: string | null;
  readonly createdAt: Date;
}

export interface CreateStyleRevisionInput {
  readonly chapterId: string;
  readonly sourceVersionId: string;
  readonly generationId?: string | null;
}

/** 文风检测报告（style_reports 表；S3-AI-02 复用 metrics_json.aiStyle）。 */
export interface StyleReportRecord {
  readonly id: string;
  readonly chapterId: string;
  readonly versionId: string | null;
  readonly metricsJson: Record<string, unknown>;
  readonly hitsJson: Record<string, unknown> | null;
  readonly detectorVersion: string | null;
  readonly createdAt: Date;
}

export interface StyleBaselineSampleRecord {
  readonly chapterNo: number;
  readonly versionId: string;
  readonly body: string;
  readonly origin: 'ai' | 'human' | 'mixed' | 'import';
  /** 人改占比（0–1）；origin=ai 时为 0，读不到时为 null。 */
  readonly humanEditRatio: number | null;
}

export interface SaveStyleReportInput {
  readonly chapterId: string;
  readonly versionId?: string | null;
  readonly metricsJson: Record<string, unknown>;
  readonly hitsJson?: Record<string, unknown> | null;
  readonly detectorVersion: string;
}

/** AI 文风风险审查项（style_findings 表；S3-AI-03；不复用 consistency_issues）。 */
export interface NewStyleFindingInput {
  readonly workId: string;
  readonly chapterId?: string | null;
  readonly versionId?: string | null;
  readonly kind: string;
  readonly severity: 'hint' | 'warn';
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly quote?: string | null;
  readonly evidence?: Record<string, unknown>;
  readonly metric?: Record<string, unknown>;
  readonly score?: number | null;
  readonly band?: 'low' | 'watch' | 'high' | 'very_high' | null;
  readonly confidence?: 'low' | 'medium' | 'high' | null;
  readonly detectorVersion: string;
  readonly issueKey: string;
}

export interface StyleFindingRecord extends NewStyleFindingInput {
  readonly id: string;
  readonly status: 'open' | 'ignored' | 'resolved';
  readonly ignoreReason?: string | null;
  readonly feedbackLabel?: 'tp' | 'fp' | 'unsure' | null;
  readonly ignoredAt?: Date | null;
  readonly createdAt: Date;
}

export interface StyleFindingTrendRow {
  readonly chapterNo: number;
  readonly chapterId: string;
  readonly versionId: string | null;
  readonly score: number | null;
  readonly band: string | null;
  readonly confidence: string | null;
  readonly findings: number;
  readonly openFindings: number;
  readonly detectedAt: Date | null;
}

/** 人工判定回流（#63）：TP/FP/unsure 计数 + 忽略原因，供季度重校准。 */
export interface StyleFindingCalibration {
  readonly detectorVersion: string;
  readonly tp: number;
  readonly fp: number;
  readonly unsure: number;
  readonly ignored: number;
  readonly precision: number | null;
  readonly reasons: readonly { readonly kind: string; readonly reason: string; readonly count: number }[];
}

export interface ChapterStore {
  listChapters(workId: string, input?: ListChaptersInput): Promise<{ items: readonly ChapterSummaryRecord[]; nextCursor: string | null }>;
  getChapter(id: string): Promise<ChapterSummaryRecord | null>;
  getChapterDetail(id: string): Promise<ChapterDetailRecord | null>;
  /** 按章号取当前正文（用于「上一章全文」必需前驱）。 */
  getChapterBodyByNo(workId: string, chapterNo: number): Promise<ChapterBodyByNoRecord | null>;
  /** 取指定章号之前最近 N 章的摘要（新→旧）。 */
  getRecentSummaries(workId: string, beforeChapterNo: number, limit: number): Promise<readonly ChapterSummaryTextRecord[]>;
  createChapter(input: CreateChapterInput): Promise<ChapterSummaryRecord>;
  updateChapter(id: string, expectedRowVersion: number, patch: UpdateChapterPatch): Promise<ChapterSummaryRecord>;

  saveVersion(input: SaveVersionInput): Promise<{ version: ChapterVersionBodyRecord; chapter: ChapterSummaryRecord }>;
  getVersion(id: string): Promise<ChapterVersionBodyRecord | null>;
  listVersionDetails(chapterId: string): Promise<readonly ChapterVersionBodyRecord[]>;
  rollback(chapterId: string, targetVersionId: string): Promise<{ version: ChapterVersionBodyRecord; chapter: ChapterSummaryRecord }>;
  adopt(chapterId: string, versionId?: string): Promise<ChapterSummaryRecord>;
  /**
   * 批量采纳（一键定稿多章草稿）：一个事务里逐章置 `adopted`。
   *
   * 有 id 不存在或没有可采纳版本 → 整批 409，绝不「点 5 章实际定了 3 章」；
   * 已经是 adopted 的计入 skipped（重复提交不该报错）。
   */
  adoptChapters(input: { readonly workId: string; readonly chapterIds: readonly string[] }): Promise<AdoptChaptersResult>;

  /** 待合并修订稿（state='pending'）。 */
  listPendingRevisions(chapterId: string): Promise<readonly PendingRevisionRecord[]>;
  /** 逐段 diff 确认后合并：新建版本并推进章节指针，源 pending 版本标 merged。 */
  mergeRevision(input: MergeRevisionInput): Promise<{ version: ChapterVersionBodyRecord; chapter: ChapterSummaryRecord }>;
  /** 丢弃修订稿（只改 state，不删行）。 */
  discardRevision(chapterId: string, versionId: string): Promise<void>;
  /** 落一个待合并版本（不动章节指针；S2-AI-04 文风修订/仿写优化）。 */
  savePendingVersion(input: SavePendingVersionInput): Promise<ChapterVersionBodyRecord>;

  /** 文风修订记录（style_revisions）：创建 / 结束 / 列表。 */
  createStyleRevision(input: CreateStyleRevisionInput): Promise<StyleRevisionRecord>;
  finishStyleRevision(
    id: string,
    input: {
      resultVersionId?: string | null;
      diff?: Record<string, unknown> | null;
      accepted?: boolean | null;
      rejectReason?: string | null;
    },
  ): Promise<StyleRevisionRecord>;
  listStyleRevisions(chapterId: string, limit?: number): Promise<readonly StyleRevisionRecord[]>;

  /** 文风检测报告（S3-AI-02；按 chapter + version + detector 幂等）。 */
  saveStyleReport(input: SaveStyleReportInput): Promise<StyleReportRecord>;
  getLatestStyleReport(
    chapterId: string,
    input?: { versionId?: string | null; detectorVersion?: string | null },
  ): Promise<StyleReportRecord | null>;

  /**
   * 章族基线（2026-11-08 反AI味闭环）：按作品取「当前章之前 N 章」各章最新的
   * 文风报告（每章一条），供新章生成后的文风漂移对比。
   */
  listRecentWorkStyleReports(
    workId: string,
    input: { excludeChapterId: string; beforeChapterNo: number | null; limit: number },
  ): Promise<StyleReportRecord[]>;

  /**
   * 作品自身的文风基线样本（D2）：每章取最新一版正文，只保留「作者写的」。
   *
   * 判定口径（与迁移 0060 的注释同源）：
   * - `origin IN ('human','import')` → 作者手写 / 导入的旧稿；
   * - `origin='mixed'` 且 `human_edit_ratio >= 0.3` → 作者实质改过的 AI 稿；
   * - `origin='ai'` **一律不进**：基线一旦吃进模型自己的产出，就会向模型收敛，
   *   越写越"自己像自己"，这是最隐蔽的失败模式。
   */
  listStyleBaselineSamples(
    workId: string,
    input?: { readonly maxChapters?: number; readonly minBodyChars?: number },
  ): Promise<readonly StyleBaselineSampleRecord[]>;

  /**
   * AI 文风风险审查项（S3-AI-03；#63）。
   * 同 `work_id + detector_version + issue_key` 重复写入只刷新内容快照，
   * 人工决定（status / ignore_reason / feedback_label）保持不变。
   */
  saveStyleFindings(inputs: readonly NewStyleFindingInput[]): Promise<number>;
  listStyleFindings(input: {
    workId: string;
    chapterId?: string | null;
    status?: 'open' | 'ignored' | 'resolved' | null;
    detectorVersion?: string | null;
    limit?: number;
  }): Promise<readonly StyleFindingRecord[]>;
  getStyleFinding(id: string): Promise<StyleFindingRecord | null>;
  /** 忽略：`reason` 必填（#63 口径），空原因由调用方拒绝，不写库。 */
  ignoreStyleFinding(id: string, reason: string): Promise<StyleFindingRecord>;
  reopenStyleFinding(id: string): Promise<StyleFindingRecord>;
  resolveStyleFinding(id: string): Promise<StyleFindingRecord>;
  setStyleFindingFeedback(id: string, label: 'tp' | 'fp' | 'unsure'): Promise<StyleFindingRecord>;
  /** 已忽略的问题键：重算时同键不再提示（与 S2-AI-03 同一口径）。 */
  listIgnoredStyleIssueKeys(workId: string, detectorVersion: string): Promise<readonly string[]>;
  /** 按章趋势（#63 趋势）：每章一条，取该章最新一次检测。 */
  getStyleFindingTrend(workId: string, detectorVersion?: string): Promise<readonly StyleFindingTrendRow[]>;
  getStyleFindingCalibration(workId: string, detectorVersion: string): Promise<StyleFindingCalibration>;

  /** 审稿清单不可变快照（FR-07）。 */
  createReviewSnapshot(input: CreateReviewSnapshotInput): Promise<ReviewSnapshotRecord>;
  listReviewSnapshots(chapterId: string): Promise<readonly ReviewSnapshotRecord[]>;

  /** 恢复候选（FR-16）。 */
  createRecoveryCandidate(input: CreateRecoveryCandidateInput): Promise<RecoveryCandidateRecord>;
  listRecoveryCandidates(workId: string, status?: RecoveryCandidateRecord['status']): Promise<readonly RecoveryCandidateRecord[]>;
  resolveRecoveryCandidate(id: string, action: 'resume' | 'discard'): Promise<RecoveryCandidateRecord>;

  /** 取消同作品 chapter_write 的 paused 任务（重试生成前调用，释放 ux_active_task）。 */
  cancelPausedChapterTasks(workId: string): Promise<number>;
  createChapterGeneration(input: CreateChapterGenerationInput): Promise<CreateChapterGenerationResult>;
  /**
   * 批量串行生成（PRD FR-06.8）：**一条** `chapter_write_batch` 任务挂 N 章，
   * 每章一个检查点（`task_steps.unit_key = ch-N`）与一条生成记录。
   *
   * 之所以不建 N 条任务：`ux_active_task` 限定同作品同类型只能有一条活跃任务，
   * 而「暂停=当前章写完后生效、取消=阻止下一章」需要一个能整体控制的游标。
   */
  createChapterBatchGeneration(input: CreateChapterBatchInput): Promise<CreateChapterBatchResult>;
  /**
   * 批量停在半途时释放**还没开始**的章：生成记录落 aborted/paused，
   * 章节从 generating 回 planned（有旧稿的回落 draft）。返回放回的章数。
   *
   * 正在跑的那章不由本方法收尾——它的完成/失败归生成流程自己管。
   */
  releaseBatchPendingUnits(taskId: string, reason: 'user_cancelled' | 'user_paused'): Promise<number>;
  /**
   * 启动新批前作废旧的 `paused` 批量任务（与单章的 `cancelPausedChapterTasks` 同构）。
   *
   * `retry` 只清状态、不接手执行（执行器在内存里，重启即失），所以停在半途的旧批
   * 必须有明确下场：作废它并释放未开始的章，否则它会永远挡着作者重开一批。
   */
  cancelPausedBatchTasks(workId: string): Promise<number>;
  /**
   * 批量生成的前置校验读数：这些章号里哪些真的有章节行、是否有生效章纲、是否已有正文。
   *
   * 一次查回来（而不是运行时逐章问两次），是因为批量要同时报出「哪几章不存在」
   * 「哪几章缺章纲」和「断档处哪些章没有正文」——PRD 验收要求点名到具体章号，
   * 不能只说「章纲不连续」。
   */
  inspectBatchChapters(
    workId: string,
    chapterNos: readonly number[],
  ): Promise<readonly {
    readonly chapterId: string;
    readonly chapterNo: number;
    readonly hasOutline: boolean;
    /** current_version_id 非空 = 已有正文（adopted/draft 都算），批量断档放行靠它。 */
    readonly hasBody: boolean;
  }[]>;
  markGenerationRunning(id: string): Promise<void>;
  updateGenerationMeta(id: string, input: UpdateGenerationMetaInput): Promise<void>;
  /**
   * 回填耗时并**从 usage_ledger 重算** token/成本（入参 usage 仅保留兼容，不参与计算）。
   *
   * `stageTimings`（S-13）与 stage_timings_json **合并**而非覆盖：
   * queueMs 在 queued→running 时由存储层写好，运行期只补 writer/styleCheck/revise/audit。
   */
  updateGenerationUsage(
    id: string,
    input: {
      durationMs: number;
      ttftMs: number | null;
      usage?: { tokensIn: number; tokensOut: number; costMicro: bigint };
      stageTimings?: Readonly<Record<string, number>> | null;
    },
  ): Promise<void>;
  finishGeneration(id: string, status: 'completed' | 'failed' | 'aborted', errorCode?: string | null): Promise<void>;
  /** 回写生成结果版本与 stale 原因（PRD FR-09）。 */
  setGenerationResult(id: string, input: { resultVersionId?: string | null; staleReason?: string | null }): Promise<void>;
  /**
   * 全书正文（S2-AI-06 记忆官上传 / 巡检窗口）：按章号升序拼接「已采纳或当前版本」正文，
   * 区间 `[fromChapterNo, uptoChapterNo]`（都含），上限 `maxChars`；返回文本与参与拼接的章号。
   *
   * `fromChapterNo` 是给巡检窗口用的：只给 `maxChars` 而不给下界时，截断永远落在**最前面的章**，
   * 超过约 40 章的书就取不到「最近 N 章」，调用方拿到的是一本开头。
   */
  getBookText(
    workId: string,
    input?: {
      readonly fromChapterNo?: number;
      readonly uptoChapterNo?: number;
      readonly maxChars?: number;
    },
  ): Promise<{ readonly text: string; readonly chapterNos: readonly number[]; readonly chars: number }>;
  /** 最近一次成功产出约束包的章号（S2-AI-06 频率判定；无则 null）。 */
  getLastMemoryChapterNo(workId: string): Promise<number | null>;
  /** 作品累计字数（S2-QA-07：记忆频率按全书字数分档，不是单章字数）。 */
  getWorkWordCount(workId: string): Promise<number>;

  /** 约束包（S2-AI-06）：写 chapter_meta；若给 generationId 同时写 generations.constraint_bundle_hash。 */
  saveConstraintBundle(input: SaveConstraintBundleInput): Promise<void>;
  getConstraintBundle(chapterId: string): Promise<ConstraintBundleRecord | null>;
  /** 全书巡检问题（只追加；巡检不改变章节状态）。同 work+detector+issueKey 去重。 */
  createConsistencyIssues(inputs: readonly NewConsistencyIssueInput[]): Promise<number>;
  /** 某 detector 下已忽略的问题指纹（LLM 复检时跳过）。 */
  listIgnoredIssueKeys(workId: string, detector: string): Promise<readonly string[]>;
  /** 忽略问题（必须给 reason；同键后续不再提示）。 */
  ignoreConsistencyIssue(id: string, reason: string): Promise<ConsistencyIssueRecord>;
  /** 撤销忽略（回到 open）。 */
  reopenConsistencyIssue(id: string): Promise<ConsistencyIssueRecord>;
  /** 导入人工判定：TP → resolved；FP → ignored（并记录判定结果）。 */
  applyConsistencyCalibration(
    workId: string,
    items: readonly { issueId: string; verdict: 'true_positive' | 'false_positive'; note?: string | null }[],
  ): Promise<number>;
  listConsistencyIssues(input: {
    workId: string;
    detector?: string;
    status?: string;
    limit?: number;
    /** 只看某次巡检的产出（S2-API-03）。 */
    auditRunId?: string;
  }): Promise<readonly ConsistencyIssueRecord[]>;

  /** 巡检运行（S2-API-03）：创建 / 结束 / 读取。 */
  createAuditRun(input: CreateAuditRunInput): Promise<AuditRunRecord>;
  finishAuditRun(id: string, input: FinishAuditRunInput): Promise<AuditRunRecord>;
  getAuditRun(id: string): Promise<AuditRunRecord | null>;

  /** 幂等查询：同作品同类型且 payload[key]=value 的最近任务（30s 窗口）。 */
  findRecentTask(input: {
    workId: string;
    type: string;
    payloadKey: string;
    payloadValue: string;
    withinSeconds: number;
  }): Promise<RecentTaskRef | null>;

  /** 统计看板（S2-UI-01）：7 项指标的内容/耗时/文风部分（成本由 usage 仓储同源提供）。 */
  getWorkspaceStats(input: WorkspaceStatsInput): Promise<WorkspaceStatsRecord>;
  /** 写作日报（批次 2.4）：按章按日净增字数，复用 chapter_versions，不新增埋点。 */
  getWritingDaily(input: WritingDailyInput): Promise<WritingDailyRecord>;
  /** 过程仪表（批次 4）：时速/卡文/修改率/完稿预测原料。 */
  getProcessMetrics(input: ProcessMetricsInput): Promise<ProcessMetricsRecord>;
  /** 最近 N 章（不含指定章）的当前版本正文：供校对层从作者自己的稿件学口头禅（批次 6.1）。 */
  listRecentChapterBodies(input: {
    readonly workId: string;
    readonly excludeChapterId?: string;
    readonly limit?: number;
  }): Promise<readonly string[]>;
  /** 实体名 → 章节反查（批次 6.4）：正文与章纲两处命中，只读。 */
  findEntityMentions(input: EntityMentionInput): Promise<readonly EntityMentionRecord[]>;
  /** 6.4 补漏：把指定章节标为待复核（设定变更后的人工动作，不自动改稿）。 */
  markChaptersStaleByIds(
    workId: string,
    chapterIds: readonly string[],
    reason: StaleReason,
  ): Promise<number>;
  /** 通读 / 可读导出（批次 7.2 / 7.4）：当前版本正文，按章号升序。 */
  listManuscript(input: ListManuscriptInput): Promise<readonly ManuscriptChapterRecord[]>;
  /** 可读导出（批次 7.4）：默认里程碑版本；includeAll=true 时导出全部历史。 */
  listMilestoneVersions(
    workId: string,
    options?: { readonly includeAll?: boolean },
  ): Promise<readonly ManuscriptVersionRecord[]>;
  /** 记录实际使用的模型（EX-04：切换后与发起时不同）。 */
  updateGenerationModel(id: string, input: { modelId: string | null; mode?: 'byok' | 'platform' | null }): Promise<void>;
  getGeneration(id: string): Promise<GenerationDetailRecord | null>;
  /**
   * 本章最近一次主笔生成（上下文清单用）。
   *
   * 不能改用 `currentVersion.generationId`：作者手改一段正文就会产一条 origin=human 的新版本，
   * 它的 generationId 是空的，而「这次生成发了什么」并不会因此消失。
   */
  latestChapterGeneration(
    chapterId: string,
  ): Promise<(Omit<GenerationDetailRecord, 'usage' | 'version'>) | null>;
  resetChapterAfterGeneration(chapterId: string): Promise<void>;

  listTasks(input: { workId?: string; status?: string; cursor?: string; limit?: number }): Promise<{ items: readonly TaskSummaryRecord[]; nextCursor: string | null }>;
  getTaskDetail(id: string): Promise<TaskDetailRecord | null>;
  controlTask(
    id: string,
    action: 'pause' | 'resume' | 'cancel' | 'retry' | 'rollback',
    options?: TaskRollbackInput,
  ): Promise<TaskControlResult>;
  /** 回退后把 > chapterNo 的有正文章节标记 stale，返回受影响清单（幂等：重复调用返回同一清单）。 */
  markChaptersStaleAfter(
    workId: string,
    chapterNo: number,
    reason: StaleReason,
  ): Promise<readonly { readonly id: string; readonly chapterNo: number }[]>;
}
