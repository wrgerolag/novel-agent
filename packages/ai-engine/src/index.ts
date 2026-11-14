import type { DomainId } from '@novel/core-domain';
import type { PromptLayer } from '@novel/prompt-kit';
import type { NovelId } from '@novel/shared-types';

// S-02：本机模型调用的资源租约钩子（服务端在启动时注入调度器）
export {
  getLocalCallLeaseHook,
  setLocalCallLeaseHook,
  withLocalCallLease,
  type LocalCallLeaseHook,
} from './gateway/lease-hook';
import type { RepoId } from '@novel/storage';

/**
 * AI 引擎（架构 §3.2：上下文 / 网关 / 校验 / 文风 / 计量 / 摘要 + 任务引擎；
 * 允许依赖 shared-types、core-domain、prompt-kit、storage，**不依赖 server**）。
 *
 * S1-AI-01 起提供：`gateway/`（OpenAI 兼容 + FakeProvider + SSE 解析 + 错误映射）
 * 与 `meter/`（每次调用写 usage_ledger）。其余模块在 S1-AI-* 展开。
 */

/** 引擎侧主键（任务 / 生成记录，与领域层同口径）。 */
export type EngineId = NovelId;

// ── 网关（S1-AI-01） ──
export { classifyFetchFailure, errorForStatus, ModelGatewayError, parseRetryAfterMs } from './gateway/errors';
export type { ModelErrorCode, ModelErrorOptions } from './gateway/errors';
export {
  assertAsciiConfig,
  badCharMessage,
  findBadChar,
  normalizeAsciiPunctuation,
} from './gateway/ascii-guard';
export type { BadChar } from './gateway/ascii-guard';
export { inspectKeyShape } from './gateway/key-shape';
export type { KeyShapeCode, KeyShapeProblem } from './gateway/key-shape';
export { createFakeGateway, FAKE_CHUNK_SIZE } from './gateway/fake-provider';
export { createGatewayFromConfig, resolveGatewayTimeoutMs } from './gateway/from-config';
export type { FromConfigOptions } from './gateway/from-config';
export type { FakeGateway, FakeTurn } from './gateway/fake-provider';
export { createOpenAiCompatibleFileAdapter } from './gateway/files';
export type { FileAdapter, OpenAiCompatibleFileAdapterOptions } from './gateway/files';
export { createOpenAiCompatibleGateway } from './gateway/openai-compatible';
export type { OpenAiCompatibleOptions } from './gateway/openai-compatible';
export { parseFrame, parseSse } from './gateway/sse';
export type { SseEvent } from './gateway/sse';
export type {
  ChatGateway,
  ChatMessage,
  ChatRequest,
  ChatResult,
  ChatRole,
  ChatUsage,
  ChunkHandler,
} from './gateway/types';

// ── 参考书解析与切块（S1-AI-02；FR-01） ──
export {
  CHAPTER_WINDOW_WORDS,
  detectChapters,
  matchHeading,
  MAX_CHAPTER_WORDS,
  MAX_TITLE_LEN,
  splitOversizedChapters,
} from './refs/chapter-split';
export type { DetectedChapter } from './refs/chapter-split';
export { chunkDocument, DEFAULT_CHUNK_OVERLAP, DEFAULT_CHUNK_SIZE } from './refs/chunk';
export type { ChunkDraft, ChunkOptions } from './refs/chunk';
export { asRefParseError, RefParseError } from './refs/errors';
export type { RefErrorCode } from './refs/errors';
export { MAX_REF_BYTES, detectFormat, parseBook } from './refs/parse-ref';
export type { ParsedBook, ParseBookInput, RefFormat } from './refs/parse-ref';
export { countWords, normalizeText, xmlToText } from './refs/text';

// ── 嵌入（S1-AI-03；ADR-06） ──
export { createEmbeddingProviderFromConfig } from './embedding/from-config';
export type { FromEmbeddingConfigOptions } from './embedding/from-config';
export { EmbeddingError } from './embedding/errors';
export type { EmbeddingErrorCode } from './embedding/errors';
export {
  createHashEmbeddingProvider,
  HASH_EMBEDDING_DIM,
  hashEmbedding,
  hashSimilarity,
} from './embedding/hash';
export type { HashEmbeddingOptions } from './embedding/hash';
export { createOpenAiCompatibleEmbeddingProvider } from './embedding/openai-compatible';
export {
  createHttpRerankProvider,
  parseRerankResponse,
  rerankEndpoint,
  RerankError,
} from './rerank/http';
export type { HttpRerankOptions, RerankCandidate, RerankInput, RerankProvider } from './rerank/http';
export type { OpenAiEmbeddingOptions } from './embedding/openai-compatible';
export type { EmbeddingProvider, EmbeddingResult } from './embedding/types';
export { embedQuery, embedRefChunks } from './embedding/embed-refs';
export type { EmbedRefsOptions, EmbedRefsResult } from './embedding/embed-refs';
export {
  isLocalChatBaseUrl,
  ollamaNativeBaseUrl,
  parkOllamaEmbedding,
  shouldParkEmbeddingForLocalWriter,
} from './embedding/ollama-residency';
export {
  embedCurrentVersions,
  listVersionsMissingVectors,
  EMBED_VERSIONS_PER_RUN,
} from './embedding/embed-versions';
export type { EmbedVersionsOptions, EmbedVersionsResult } from './embedding/embed-versions';

// ── 查资料适配器（FR-24；设计 §4，fetch seam 可替身、只取摘要） ──
export {
  createBaiduHtmlSearcher,
  createBingHtmlSearcher,
  createFakeResearchSearcher,
  createResearchSearcher,
  createTavilySearcher,
  isBaiduAdBlock,
  parseBaiduResults,
  parseBingResults,
  parseTavilyResults,
} from './research';
export type { FakeResearchSearcher, ResearchSearchHit, ResearchSearchOptions, ResearchSearcher } from './research';

// ── 检索 / 向量索引（S1-AI-03；ADR-05） ──
export {
  DEFAULT_ROUTE_LIMIT,
  deleteStaleRefVectors,
  dropVectorIndex,
  ensureVectorIndex,
  explainVectorPlan,
  HNSW_INDEX_DEFINITION,
  HNSW_INDEX_NAME,
  rebuildVectorIndex,
  upsertChunkVectors,
  vectorIndexInfo,
  vectorSearch,
} from './vector/chunk-vec';
export type {
  ChunkHit,
  ChunkVectorRow,
  IndexInfo,
  PlanReport,
  RebuildIndexResult,
  VectorSearchMode,
  VectorSearchOptions,
  VectorSearchResult,
} from './vector/chunk-vec';
export { assertVectorDim, readVectorDim, VECTOR_COLUMN_DIM, VECTOR_SQL_TYPE } from './vector/dim';
export type { VectorDimInfo } from './vector/dim';
export { RetrievalError } from './vector/errors';
export type { RetrievalErrorCode, RetrievalErrorDetail } from './vector/errors';
export { entitySearch } from './vector/entity';
export type { EntitySearchOptions, EntitySearchResult } from './vector/entity';
export { coarseChapterSearch } from './vector/coarse';
export type { CoarseChapterOptions } from './vector/coarse';
export { hybridSearch } from './vector/hybrid';
export {
  workRecallSearch,
  tailSnippet,
  RECALL_SNIPPET_CHARS,
} from './vector/work-recall';
export type {
  WorkRecallHit,
  WorkRecallOptions,
  WorkRecallResult,
  WorkRecallRoute,
} from './vector/work-recall';
export type {
  HybridHit,
  HybridSearchOptions,
  HybridSearchResult,
  HybridTimings,
  RetrievalRoute,
  RouteStat,
} from './vector/hybrid';
export { reciprocalRankFusion, RRF_K } from './vector/rrf';
export type { FusedItem, FusionOptions, RankedItem, RankedList } from './vector/rrf';
export {
  DEFAULT_EF_SEARCH,
  DEFAULT_ITERATIVE_SCAN,
  withVectorSession,
} from './vector/session';
export type {
  IterativeScanMode,
  VectorSessionInfo,
  VectorSessionOptions,
} from './vector/session';
export { trigramSearch } from './vector/trigram';
export type { TrigramSearchOptions } from './vector/trigram';
export { asSqlDb } from './sql/db';
export type { SqlDb, SqlSession } from './sql/db';
export { escapeLike, normalizeQuery } from './sql/like';
export { cosineSimilarity, l2Normalize, toVectorLiteral } from './sql/vector';

// ── 上下文组装（S1-AI-05；架构 §8.1） ──
export {
  buildContext,
  ContextAssembler,
  ContextAssemblerError,
  toSseWarningFrames,
} from './context/assembler';
export type { ContextAssemblerOptions, ContextOverflowDetail } from './context/assembler';
export {
  BUDGET_SPECS,
  REFERENCE_BASE_WINDOW,
  scaleBudget,
  SEGMENT_ORDER,
  TRIM_ORDER,
} from './context/budget';
export type { BudgetSpec, ScaledBudgetLine } from './context/budget';
export {
  calibrateTokenRatio,
  countChars,
  DEFAULT_TOKEN_RATIO,
  estimateTokens as estimateContextTokens,
  MAX_TOKEN_RATIO,
  MIN_TOKEN_RATIO,
} from './context/token-estimator';
export type {
  BudgetLine,
  ConstraintSource,
  ContextBuildResult,
  ContextBudgetReport,
  ContextItem,
  ContextManifest,
  ContextPart,
  ContextSegment,
  ContextSegmentKind,
  ContextSources,
  ContextWarning,
  ContextWarningCode,
  ContextWarningDetails,
  SseWarningFrame,
  TrimEvent,
  TrimReason,
} from './context/types';

// ── 文风检测（S1-AI-07；QA-04 ⑥ 黄金值对拍；2026-11-08 加门禁判级） ──
export {
  computeStyleMetrics,
  countCjk,
  evaluateStyleGates,
  findNegativeHits,
  META_NARRATIVE_PATTERNS,
  round4,
  splitSentences,
  StyleChecker,
} from './style/metrics';
export type {
  DensityHitDetail,
  DensityPhrase,
  NegativeHit,
  StyleCheckOptions,
  StyleGateLevel,
  StyleGateOptions,
  StyleGateResult,
  StyleMetrics,
  StyleReport,
} from './style/metrics';

// ── 审查项定位失效判定（S-08：正文改过之后旧 span 会指错句子） ──
export { checkFindingSpan, STALE_PREFIX_MATCH } from './style/finding-span';
export type { FindingSpanCheck, FindingSpanCheckInput } from './style/finding-span';

// ── 角色声音指纹（D4/C3）：抽取 → 注入 L4 → 检测区分度，三处共用一份 ──
export {
  CHARACTER_VOICE_VERSION,
  VOICE_MIN_SAMPLES,
  attributeDialogues,
  collectDialogueTexts,
  describeVoice,
  dialogueVoiceSeparation,
  extractCharacterVoices,
  renderVoiceCards,
} from './style/voice';
export type {
  CharacterVoice,
  VoiceCardLine,
  VoicePairDistance,
  VoiceSeparation,
} from './style/voice';

// ── 单章规则层（S1-AI-07；四维确定性规则） ──
export { checkChapterRules, RuleChecker } from './check/rule-checker';
export type {
  ChapterRuleContext,
  CharacterFactRule,
  ForeshadowRule,
  OutlineEvent,
  RuleDimension,
  RuleIssue,
  RuleIssueCode,
  RuleReport,
  TimelineConstraint,
} from './check/types';

// ── 单章生成链路（S1-AI-07） ──
export { ChapterGenerator, generateChapter } from './chapter/generate';
export type {
  ChapterGenerationInput,
  ChapterGenerationResult,
} from './chapter/generate';
// C1 两段式生成（精修档）：拍点规划
export {
  BEAT_MAX_COUNT,
  BEAT_MAX_TOKENS,
  BEAT_MIN_COUNT,
  BEAT_TEMPERATURE,
  parseBeatsOutput,
  planChapterBeats,
  renderBeatBlock,
} from './chapter/beats';
export type {
  ChapterBeat,
  PlanChapterBeatsInput,
  PlanChapterBeatsOutcome,
} from './chapter/beats';
export {
  detectManuscriptContradictions,
  type ManuscriptChapterInput,
  type ManuscriptDimension,
  type ManuscriptIssue,
  type ManuscriptIssueEvidence,
} from './import/consistency';
export {
  generateManuscriptFixture,
  type GenerateManuscriptOptions,
  type ManuscriptChapterFixture,
  type ManuscriptFixture,
  type PlantedContradiction,
} from './import/fixture';
export { hashBytes, importReferenceBook } from './refs/import-ref';
export type { ImportOutcome, ImportRefInput, ImportStorage } from './refs/import-ref';
export { decodePlainText, gbkAvailable } from './refs/formats/txt';
export { extractDocxText, parseDocx } from './refs/formats/docx';
export { extractXhtmlText, parseEpub } from './refs/formats/epub';

// ── 长任务引擎（S1-AI-08；ADR-07） ──
export { buildErrorSummary, createTaskRunner } from './task/runner';
export type { TaskRunner } from './task/runner';
export { createTaskRunnerStore } from './task/store';
export type {
  RetryBackoff,
  RunnerStep,
  RunnerTask,
  RunUnit,
  RunUnitContext,
  TaskErrorSummary,
  TaskRunnerLogger,
  TaskRunnerOptions,
  TaskRunnerStore,
  TaskRunResult,
} from './task/types';

// ── 计量（S1-AI-01） ──
// ── 多模型流水线（S2-AI-06；FR-22） ──
export {
  CONSTRAINT_BUNDLE_VERSION,
  ConstraintBundleError,
  canonicalJson,
  constraintBundleHash,
  constraintBundleSchema,
  constraintBundleSections,
  constraintBundleTokens,
  extractJsonObject,
  parseConstraintBundle,
  parseConstraintBundleText,
  renderConstraintBundle,
  trimConstraintBundle,
} from './pipeline/constraint-bundle';
export type { ConstraintBundle, ConstraintEvidence, ParseBundleOptions } from './pipeline/constraint-bundle';
// P1-5：任务提示词的版本库解析钩子（server 注入；未注入回落内置常量）。
export {
  hasTaskPromptResolver,
  resolveTaskPrompt,
  setTaskPromptResolver,
} from './prompts/task-prompt';
export type { ResolvedTaskPrompt, TaskPromptResolver, TaskPromptVersion } from './prompts/task-prompt';
// P1-3：全仓唯一的 JSON 抽取（围栏 / 括号配对 / 尾逗号 / 截断判定）。
export {
  JsonPayloadError,
  extractJsonSlice,
  parseJsonPayload,
  stripJsonFence,
  tryParseJsonObject,
  tryParseJsonPayload,
} from './util/json-payload';
export type {
  JsonExpect,
  JsonPayloadErrorCode,
  ParseJsonPayloadOptions,
} from './util/json-payload';
export { auditInterval, memoryInterval, shouldAudit, shouldCallMemory } from './pipeline/frequency';
export { capabilityEnabled, checkRoleCapabilities, pickCapableRoleModel, validatePipelineRoles } from './pipeline/roles';
export type { PipelineRolesInput, PipelineRolesValidation, RoleCapabilityInput } from './pipeline/roles';
export { estimateMemoryTokens, runMemoryStage } from './pipeline/memory';
export type {
  MemoryDegradeReason,
  MemoryFileAdapter,
  MemoryFileRef,
  MemoryStageInput,
  MemoryStageResult,
} from './pipeline/memory';
export {
  AUDIT_DETECTOR_VERSION,
  AUDIT_TIMEOUT_MAX_MS,
  AUDIT_TIMEOUT_MIN_MS,
  DEFAULT_AUDIT_TIMEOUT_MS,
  auditIssueSchema,
  auditResultSchema,
  resolveAuditTimeoutMs,
  runFullbookAudit,
} from './pipeline/audit';
export type { AuditIssue, FullbookAuditInput, FullbookAuditResult } from './pipeline/audit';
export {
  PIPELINE_ROLES,
  PIPELINE_ROLE_LABELS,
  REQUIRED_CAPABILITIES,
  defaultPipelineConfig,
  normalizePipelineConfig,
  pipelineConfigSchema,
} from './pipeline/types';
export type { MemoryMode, PipelineConfig, PipelineRole } from './pipeline/types';

// ── 故障切换（S2-AI-01；EX-04） ──
export {
  createFailoverGateway,
  DEFAULT_MAX_ATTEMPTS_PER_MODEL,
  DEFAULT_RETRY_DELAY_MS,
  isRetryableModelError,
} from './gateway/failover';
export type {
  FailoverAttempt,
  FailoverCandidate,
  FailoverGateway,
  FailoverGatewayOptions,
  FailoverSwitch,
} from './gateway/failover';

export { createChatMeter, estimateTokens, UsageRecordError } from './meter/usage';
export type { ChatCallContext, ChatMeter } from './meter/usage';

// ── 计价与预算（S2-API-02；FR-14） ──
export {
  computeCostMicro,
  estimateCostMicro,
  multiplierAt,
  priceRuleFromRow,
} from './meter/pricing';
export type { CostInput, PriceRule, PriceWindow } from './meter/pricing';
export {
  alertThresholds,
  BUDGET_WARN_RATIO,
  DEFAULT_MEMORY_COST_CAP_MICRO,
  evaluateBudget,
  memoryCostCapDecision,
} from './policies/budget';
export type { BudgetAction, BudgetLevel, BudgetSnapshot } from './policies/budget';

export type { DomainId, PromptLayer, RepoId };

// ── 档案抽取（S1-AI-04；FR-02） ──
export { archiveMaxTokensFor, archiveSampling, extractArchive, chaptersFromBodies, splitForCalls } from './archive/extract';
export { finalizeStyle, mergeExtraction } from './archive/merge';
// C6 增量抽取：判重与抽样规划
export {
  REEXTRACT_CHANGE_RATIO,
  STYLE_SAMPLE_STRIDE,
  STYLE_SAMPLE_STRIDE_MIN_CHAPTERS,
  changedRatio,
  chapterBodyHash,
  planIncrementalExtraction,
  styleSampleStrideFor,
} from './archive/incremental';
export type {
  IncrementalChapter,
  IncrementalVerdict,
  PreviousExtractionStep,
} from './archive/incremental';
export { parseArchiveJson } from './archive/parse';
export { ARCHIVE_SYSTEM_PROMPT, buildArchiveUserPrompt } from './archive/prompts';
// P2-3a：6 条任务提示词的内置兜底（与迁移 0070 的播种内容逐字一致，parity 测试会比对）
export { MEMORY_SYSTEM_PROMPT } from './pipeline/memory';
export { AUDIT_SYSTEM_PROMPT } from './pipeline/audit';
export { RETRIEVAL_PLAN_SYSTEM_PROMPT } from './chapter/retrieval-plan';
export { LLM_CHECK_SYSTEM_PROMPT } from './check/llm-checker';
export {
  buildQuickArchiveUserPrompt,
  QUICK_ARCHIVE_CONFIDENCE_CAP,
  QUICK_ARCHIVE_SYSTEM_PROMPT,
  sampledExtraction,
} from './archive/quick';
export { EMPTY_EXTRACTION } from './archive/types';
// ── 续写分析（批次 B/C：梗概 → 前情账本 + 未回收线索） ──
export {
  analyzeSequelThreads,
  buildSequelRecap,
  chunkChapters,
  dedupeThreads,
  EMPTY_RECAP,
  formatSummaryBlock,
  mergeRecap,
  parseSequelRecapOutput,
  parseSequelThreadsOutput,
  recapFromJson,
  renderRecap,
  SEQUEL_FACT_MAX_ITEMS,
  SEQUEL_RECAP_BATCH_CHAPTERS,
  SEQUEL_THREAD_MAX_ITEMS,
  SEQUEL_THREADS_BATCH_CHAPTERS,
  splitFactChapterNo,
} from './sequel/analyze';
export type {
  ChapterSummary,
  SequelCharacterState,
  SequelRecap,
  SequelStepReceipt,
  SequelThreadDraft,
} from './sequel/analyze';
export type {
  ArchiveExtraction,
  ExtractArchiveOptions,
  ExtractArchiveResult,
  ExtractionChapter,
  ExtractionStepReceipt,
  ExtractionStepStatus,
  ExtractionOutage,
  ExtractedCharacter,
  ExtractedRelation,
  ExtractedStyle,
  ExtractedWorld,
} from './archive/types';

export {
  DEFAULT_LLM_CHECK_TIMEOUT_MS,
  LLM_CHECK_DETECTOR_VERSION,
  llmCheckIssueSchema,
  llmCheckResultSchema,
  parseLlmCheckText,
  runLlmConsistencyCheck,
} from './check/llm-checker';
export type { LlmCheckInput, LlmCheckIssue, LlmCheckResult } from './check/llm-checker';

// ── 生成前检索规划（A+B 的 B 层）：模型自己决定「这一章翻参考书哪几处」 ──
export {
  buildRetrievalCatalogText,
  buildRetrievalUserPrompt,
  matchCatalogBook,
  parseRetrievalPlanText,
  planReferenceRetrieval,
  RETRIEVAL_CATALOG_MAX_CHAPTERS,
  RETRIEVAL_PLAN_MAX_QUERIES,
  RETRIEVAL_PLAN_QUERY_MAX_CHARS,
  RETRIEVAL_PLAN_TIMEOUT_MS,
} from './chapter/retrieval-plan';
export type {
  PlanRetrievalInput,
  RetrievalCatalogBook,
  RetrievalIntent,
  RetrievalPlanResult,
} from './chapter/retrieval-plan';

// ── 确定性校对（批次 6.1）：零 token ──
export {
  detectProofreadIssues,
  learnPetPhrases,
  TYPO_PAIRS,
} from './check/proofread';
export type { ProofreadIssue, ProofreadKind, ProofreadOptions } from './check/proofread';

// ── 本章兑现检查（C4）：防「空转章」，纯规则、不阻断 ──
export {
  buildCarryoverBlock,
  CARRYOVER_MAX_CHAPTERS,
  CARRYOVER_MIN_SCORE,
  checkChapterFulfillment,
  keyTerms,
} from './check/chapter-fulfillment';
export type {
  ChapterFulfillmentInput,
  ChapterFulfillmentResult,
  FulfillmentCarryoverFinding,
} from './check/chapter-fulfillment';

// ── 叙事多样性（D7/C5）：跨章/跨候选对照，只提示不阻断 ──
export {
  candidateSimilarity,
  classifyHook,
  classifyOpening,
  computeNarrativeDiversity,
  topImagery,
} from './style/diversity';
export type {
  CandidateSimilarity,
  CandidateTerms,
  DiversityChapterInput,
  HookKind,
  NarrativeDiversity,
  OpeningKind,
} from './style/diversity';

// ── 文风自动修订（S2-AI-04；FR-08） ──
export {
  checkPlotInvariant,
  extractPlotFacts,
  PLOT_INVARIANT_VERSION,
  planRevisionWindows,
  REVISION_WINDOW_CONTEXT,
  REVISION_WINDOW_FULL_FALLBACK,
  REVISION_WINDOW_MAX,
  REVISION_WINDOW_MAX_CHARS,
  runStyleRevision,
  runWindowedStyleRevision,
  summarizeRevisionDiff,
} from './style/revise';
export type {
  DiffLine,
  PlotFacts,
  PlotInvariantResult,
  RevisionDiff,
  RevisionEvidenceSpan,
  RevisionWindow,
  StyleRevisionInput,
  StyleRevisionOutcome,
} from './style/revise';

// ── D3：检测词典分离 + 个人词表回炼 ──
export {
  aggregateProposals,
  alignDeletionPairs,
  buildDetectorLexicon,
  collectDeletionEvidence,
  PERSONAL_EXEMPT_MIN_KEPT,
  PERSONAL_LEXICON_VERSION,
  PERSONAL_PROPOSE_MIN_DELETED,
  PERSONAL_PROPOSE_MIN_RATE,
  proposePersonalLexicon,
} from './style/lexicon';
export type {
  DeletionEvidence,
  DeletionPair,
  DetectorEntry,
  DetectorLexicon,
  DetectorLexiconInput,
  LexiconSource,
  PersonalProposal,
} from './style/lexicon';

// ── AI 文风风险诊断（S3-AI-01；FR-23） ──
export {
  AI_STYLE_BAND_VERSION,
  AI_STYLE_CALIBRATION_VERSION,
  AI_STYLE_F1_FEATURE_IDS,
  AI_STYLE_F1_METHOD,
  AI_STYLE_F1_MIN_GAIN,
  AI_STYLE_LEXICON,
  AI_STYLE_FEATURE_SPECS,
  AI_STYLE_VERSION,
  buildAiStyleBaseline,
  buildAiStyleCalibration,
  buildWorkBaseline,
  WORK_BASELINE_MIN_SAMPLES,
  PROVISIONAL_BASELINE_SAMPLE_COUNT,
  computeAiStyleRawFeatures,
  computeAiStyleReport,
  quickStyleSignals,
  f1FeatureVector,
  f1Index,
  rankAuc,
  rawRiskFromFeatures,
  scoreAiStyleSamples,
  scoreFromIndex,
  splitParagraphs,
  thresholdsFromIndices,
} from './style/ai-style';
export type {
  AiStyleBand,
  AiStyleBaseline,
  AiStyleCalibration,
  AiStyleComputeOptions,
  AiStyleCrossValidation,
  AiStyleEvidence,
  AiStyleF1Model,
  AiStyleFeatureValue,
  AiStyleLabel,
  AiStyleProfile,
  AiStyleRawFeatures,
  AiStyleWorkBaseline,
  QuickStyleSignals,
  AiStyleReport,
  AiStyleSample,
  AiStyleScoreThresholds,
  AiStyleScoredSample,
  AiStyleScoringMethod,
} from './style/ai-style';
