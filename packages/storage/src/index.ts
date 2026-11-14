/**
 * 存储与基础设施层对外出口（架构 §3.2）。
 *
 * 业务层（server / ai-engine）只经此文件消费存储能力：
 * 驱动（pg / drizzle-orm / ioredis / better-sqlite3）只出现在
 * src/drivers/** 与 src/redis/**（ADR-21 的缝，见 drivers/pg/README.md）。
 */
import type { DomainId, TransitionResult } from '@novel/core-domain';
import type { NovelId } from '@novel/shared-types';

/** 仓储层主键（与领域层同口径，避免跨层转换）。 */
export type RepoId = NovelId;

/** 仓储操作结果（复用领域层结果形状，保持错误码一致）。 */
export type RepoResult<T> = TransitionResult<T>;

export type { DomainId };

// ── 驱动与探针（S1-INF-02） ──
export { createPgPool, NOVEL_APPLICATION_NAME } from './drivers/pg/pool';
export type { PgPool } from './drivers/pg/pool';
export { createPgProbe, mapPgErrorCause } from './drivers/pg/probe';
export { createRedisProbe } from './redis/probe';

// ── 迁移（EX-14 / §11 启动序） ──
export {
  computeChecksum,
  isNoTransaction,
  loadMigrationFiles,
  MigrationChecksumError,
  MIGRATIONS_DIR,
  runMigrations,
  SCHEMA_VERSION,
  SchemaVersionError,
  sortMigrationIds,
} from './migrator';
export type {
  AppliedMigration,
  MigrateOptions,
  MigrateReport,
  MigrationFile,
} from './migrator';
// P2-5：迁移的可回滚块解析（ops/db-rollback 用）
export { assertNoTransactionControl, extractDownBlock } from './migrations/down-block';
export type { DownBlock } from './migrations/down-block';

// ── 备份与恢复（FR-17 / §5.4-2） ──
export {
  assertBackupableDatabase,
  backupFileName,
  createDatabaseFrom,
  DEFAULT_PG_BIN_DIR,
  drillDatabaseName,
  dropDatabaseFrom,
  dumpDatabase,
  inspectDrillDatabase,
  restoreDump,
  sha256File,
  withDatabaseName,
} from './backup';
export type {
  BackupKind,
  DrillInspection,
  DumpOptions,
  DumpResult,
  RestoreOptions,
} from './backup';

// ── 仓储层（S1-DATA-02；ADR-21 接口 + PG 实现） ──
export { createPoolExecutor, createRepositories } from './repositories';
export type { CreateRepositoriesOptions } from './repositories';
export {
  ActiveConflictError,
  DiskFullError,
  RowVersionConflictError,
  StateConflictError,
} from './repository/errors';
export type {
  BudgetRecord,
  BudgetsRepository,
  ChapterRecord,
  ChaptersRepository,
  ChapterVersionRecord,
  EventRecord,
  EventsRepository,
  CommitChapterInput,
  CommitChapterResult,
  Executor,
  GenerationAttemptRecord,
  GenerationAttemptsRepository,
  GenerationRecord,
  GenerationsRepository,
  MemoryFileState,
  ModelConfigRecord,
  ModelConfigsRepository,
  ModelRouteRecord,
  ModelRoutesRepository,
  PriceRecord,
  PriceTableRepository,
  QueryResult,
  RefChapterUpsertRow,
  RefChunkUpsertRow,
  RefRecord,
  RefsRepository,
  RepositorySet,
  StorageCapabilities,
  TaskRecord,
  TasksRepository,
  TaskStepRecord,
  TxContext,
  UnitOfWork,
  UsageAggregate,
  UsageAggregateByModel,
  UsageAggregateByRole,
  UsageLedgerRepository,
  UsageRecordInput,
  WorkRecord,
  WorksRepository,
} from './repository/ports';

// ── 创作域存储面（S1-API-01：作品/设置/参考书/档案/大纲/素材/全局设置） ──
export { createAuthoringStore } from './authoring';
// 参考书书籍画像的取样口径常量（0052；画像文本拼装与存储取样 SQL 共用）。
export {
  REF_PROFILE_EXCERPT_CHARS,
  REF_PROFILE_EXCERPT_SLOTS,
  REF_PROFILE_MAX_CHARS,
  REF_PROFILE_MIN_CHUNK_CHARS,
  REF_PROFILE_TITLE_SLOTS,
} from './authoring';
export type {
  ArchiveCharacterRecord,
  ArchiveInput,
  ArchiveRecord,
  ArchiveRelationRecord,
  ArchiveStyleRecord,
  ArchiveWorldRecord,
  AuthoringStore,
  BibleCharacterRecord,
  BibleEntity,
  BibleForeshadowRecord,
  BibleRecord,
  BibleTimelineRecord,
  BibleWorldRecord,
  CreateMaterialInput,
  CreateOutlineCandidateBatchInput,
  CreateFusionPlanInput,
  CreateOutlineInput,
  ForeshadowDraftInput,
  FusionPlanItem,
  FusionPlanRecord,
  FusionRefExclusion,
  FusionRole,
  KnowledgeHit,
  ListMaterialsInput,
  ListWorksInput,
  ManuscriptSummaryRecord,
  MaterializeChaptersResult,
  MaterializedChapterRecord,
  MaterialRecord,
  OutlineCandidate,
  OutlineCandidateBatchRecord,
  OutlineCascadeResult,
  OutlineChapterInput,
  OutlineChapterRecord,
  OutlineDetailRecord,
  OutlineRecord,
  OutlineVolumeRange,
  Page,
  PoolRefRecord,
  RefChapterRecord,
  RefChapterSpanRecord,
  RefFileRecord,
  RefListRecord,
  RefProfileCountsRecord,
  RefProfileHitRecord,
  RefProfileRecord,
  RefProfileSourceRecord,
  ResearchBatchRecord,
  ResearchBatchStatus,
  ResearchItemInput,
  ResearchItemRecord,
  ResearchProviderRecord,
  CreateResearchBatchInput,
  UpdateResearchBatchInput,
  SequelSourceRecord,
  UpdateMaterialInput,
  UpdateOutlineCandidateBatchInput,
  UpdateFusionPlanInput,
  UpdateOutlineInput,
  UpdateWorkPatch,
  UpdateWorkSettingsPatch,
  WorkDeleteSnapshot,
  WorkDetailRecord,
  WorkListRecord,
  WorkSettingsRecord,
  WorkStyleBaselineRecord,
  QaRatingRecord,
  SaveQaRatingInput,
  PersonalLexiconRecord,
  UpsertPersonalLexiconInput,
} from './authoring';

// ── 章节/版本/生成/任务读取面（S1-API-02） ──
export { createChapterStore } from './chapter-store';
export type {
  AdoptChaptersResult,
  AuditRunRecord,
  ChapterBatchUnit,
  ChapterBodyByNoRecord,
  ChapterDetailRecord,
  ChapterStore,
  ChapterSummaryRecord,
  ChapterSummaryTextRecord,
  StaleReason,
  ChapterVersionBodyRecord,
  CreateAuditRunInput,
  CreateChapterBatchInput,
  CreateChapterBatchResult,
  CreateChapterGenerationInput,
  CreateChapterGenerationResult,
  CreateChapterInput,
  CreateRecoveryCandidateInput,
  CreateReviewSnapshotInput,
  CreateStyleRevisionInput,
  FinishAuditRunInput,
  GenerationDetailRecord,
  GenerationSummaryRecord,
  ListChaptersInput,
  ListManuscriptInput,
  ManuscriptChapterRecord,
  ManuscriptVersionRecord,
  MergeRevisionInput,
  NewConsistencyIssueInput,
  PendingRevisionRecord,
  RecentTaskRef,
  RecoveryCandidateRecord,
  ReviewSnapshotItem,
  ReviewSnapshotRecord,
  SavePendingVersionInput,
  SaveVersionInput,
  StyleFindingRecord,
  StyleRevisionRecord,
  TaskControlResult,
  TaskDetailRecord,
  TaskStepSummaryRecord,
  TaskSummaryRecord,
  UpdateChapterPatch,
  UpdateGenerationMetaInput,
  WorkspaceContentStats,
  WorkspaceDurationStats,
  WorkspaceStatsInput,
  WorkspaceStatsRecord,
  WorkspaceStylePoint,
  WorkspaceVolumeStats,
  StyleBaselineSampleRecord,
} from './chapter-store';

// ── 导出/导入（S1-API-03） ──
export { createTransferStore } from './transfer-store';
export type {
  ConsistencyIssueInput,
  ConsistencyIssueRecord,
  ExportChapterRecord,
  ExportFormat,
  ExportRecord,
  ExportScope,
  ExportScopeKind,
  ImportChapterRecord,
  ImportRecord,
  TransferStore,
} from './transfer-store';

// ── 队列 / 对账（S1-DATA-03；ADR-07 / ADR-20） ──
export { createRedisQueue, queueKeys } from './redis/queue';
export type {
  LeaseResult,
  LeaseSnapshot,
  PrimitiveResult,
  QueueCommands,
  QueueStore,
  RedisQueueOptions,
} from './redis/queue';
export { reconcileOnBoot, reconcileTick } from './reconcile/reconcile';
export type {
  ReconcileDetail,
  ReconcileMode,
  ReconcileOptions,
  ReconcileReport,
  ReconcileScope,
} from './reconcile/reconcile';
export {
  checkInvariants,
  diffProgress,
  PROGRESS_ROLLBACK_ACTIONS,
  snapshotProgress,
} from './reconcile/invariants';
export type {
  InvariantCheck,
  InvariantId,
  InvariantReport,
  LeaseSource,
  MonotonicViolation,
  ProgressSnapshot,
} from './reconcile/invariants';

// ── 测试注入点（§3.4；S1-QA-06 注册替身） ──
export {
  clearSeams,
  getOverride,
  isProbeMode,
  seam,
  setSeam,
} from './probes/registry';
export {
  createRealSseRecorder,
  realClock,
  realDiskProbe,
  realFetchStub,
  unconfiguredKeyVault,
} from './probes/real';
export type {
  Clock,
  DbFailCause,
  DbPingResult,
  DbProbe,
  DiskProbe,
  FetchStub,
  KeyVault,
  KeyVaultStatus,
  RedisPingResult,
  RedisProbe,
  SeamName,
  SseFrame,
  SseRecorder,
} from './probes/types';

// ── Key 保险箱（S2-API-01；ADR-13） ──
export { EncryptedFileVault } from './security/encrypted-file-vault';
/** 测试替身（生产禁用）：CI 无 DPAPI 时替代 EncryptedFileVault。 */
export { MemoryVault } from './probes/fakes/memory-vault';
export type { EncryptedFileVaultOptions } from './security/encrypted-file-vault';

// ── 提示词版本库（S2-AI-02） ──
export { createPromptStore } from './prompt-store';
export type {
  CreatePromptVersionInput,
  PromptAbTestRecord,
  PromptCalibrationRecord,
  PromptLayerCode,
  PromptStore,
  PromptTemplateRecord,
  PromptVersionRecord,
  ResolvedPromptLayer,
  UpsertCalibrationInput,
} from './prompt-store';

// ── 备份账本（S2-DATA-01） ──
export { createBackupStore } from './backup-store';
export type { BackupRecord, BackupStore } from './backup-store';

// ── schema 规模单一常量（审查 S-10） ──
export {
  EXPECTED_BUSINESS_TABLE_COUNT,
  EXPECTED_TABLE_COUNT,
  LEDGER_TABLE,
  TABLE_COUNT_NOTE,
} from './schema-meta';

// ── 迁移表集合比对（审查 S-10；ops/schema-drift 与单测共用） ──
export {
  diffSchemaTables,
  readMigrationTableNames,
  tableNamesInSql,
  type SchemaDriftReport,
} from './schema-tables';
