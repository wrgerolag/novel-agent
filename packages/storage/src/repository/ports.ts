/**
 * 仓储层接口（ADR-21：业务代码只依赖接口，不 import 驱动）。
 *
 * 三个设计约束（都来自验收口径，不是风格偏好）：
 * 1. **所有写操作走 `UnitOfWork`**：仓储方法接收 `Executor`，不自己开事务、不自己拿连接；
 * 2. **可写实体用 `row_version` 乐观锁**：更新影响 0 行 → `RowVersionConflictError`（409）；
 * 3. **章边界事务 5 条语句**（§9.2/§9.3）：版本插入 / 章节更新 / step done / 任务游标 / 用量账本，
 *    必须同一 client 提交——这是「不重复扣费 + 不留半成品」的实现点。
 */
'use strict';

/** 存储能力自述（ADR-21：换实现时由实现方返回，业务层据此选检索策略）。 */
export interface StorageCapabilities {
  /** 向量索引类型（PG 实现 = 'hnsw'）。 */
  readonly vectorIndex: 'hnsw' | 'none';
  /** 是否支持 jsonb（含 jsonb 索引）。 */
  readonly jsonb: boolean;
  /** 是否支持 trigram（中文 2–3 字子集检索）。 */
  readonly trigram: boolean;
  /** 连接池上限（>20 视为泄漏，AR-11）。 */
  readonly maxConns: number;
}

/** 查询结果（只暴露仓储需要的最小面）。 */
export interface QueryResult<R> {
  readonly rows: R[];
  readonly rowCount: number | null;
}

/** SQL 执行器：事务内是 client，事务外是 pool（同一签名，故可移植）。 */
export interface Executor {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

/** 事务上下文（同 client + 磁盘闸门）。 */
export interface TxContext {
  readonly executor: Executor;
  /**
   * 磁盘闸门（EX-13）：正文落库前先确认卷可写。
   * 空间不足或写入探针失败 → `DiskFullError`，由调用方整章回滚。
   */
  ensureDiskCapacity(bytes: number): Promise<void>;
}

/** UnitOfWork：唯一的事务抽象（业务层禁止裸 BEGIN）。 */
export interface UnitOfWork {
  run<T>(fn: (tx: TxContext) => Promise<T>): Promise<T>;
}

// ─────────────────────────── 行类型（camelCase，与 SQL 列名解耦） ───────────────────────────

export interface WorkRecord {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly rowVersion: number;
  readonly wordCount: number;
  readonly chapterCount: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly deletedAt: Date | null;
}

export interface ChapterRecord {
  readonly id: string;
  readonly workId: string;
  readonly chapterNo: number;
  readonly status: string;
  readonly rowVersion: number;
  readonly currentVersionId: string | null;
  readonly wordCount: number;
  readonly deletedAt: Date | null;
}

export interface ChapterVersionRecord {
  readonly id: string;
  readonly chapterId: string;
  readonly versionNo: number;
  readonly wordCount: number;
  readonly origin: string;
  readonly createdAt: Date;
}

export interface TaskRecord {
  readonly id: string;
  readonly workId: string;
  readonly type: string;
  readonly status: string;
  readonly doneUnits: number;
  readonly totalUnits: number;
  readonly currentUnit: string | null;
  readonly rowVersion: number;
  /** 章边界暂停请求（ADR-07：Runner 消费后置 paused）。 */
  readonly pauseRequested: boolean;
  readonly autonomyMode: string | null;
  readonly payload: Record<string, unknown> | null;
  readonly resumeCursor: Record<string, unknown> | null;
  readonly errorCode: string | null;
  readonly errorMessageJson: Record<string, unknown> | null;
  readonly heartbeatAt: Date | null;
  readonly startedAt: Date | null;
  readonly pausedAt: Date | null;
  readonly finishedAt: Date | null;
  /** 当前持有执行体的进程标识（S-01）；null = 无人执行。 */
  readonly runnerId: string | null;
  /** 执行体租约到期时间；过期由对账退回 queued。 */
  readonly leaseUntil: Date | null;
  /** 已自动退回队列的次数（resume 一次 +1），用尽后不再自动重试。 */
  readonly requeueCount: number;
}

export interface TaskStepRecord {
  readonly id: string;
  readonly taskId: string;
  readonly unitKey: string;
  readonly status: string;
  readonly attempt: number;
  readonly resultVersionId: string | null;
  readonly checkpoint: Record<string, unknown> | null;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
}

export interface GenerationRecord {
  readonly id: string;
  readonly workId: string;
  readonly chapterId: string | null;
  readonly kind: string;
  readonly role: string | null;
  readonly status: string;
}

// ─────────────────────────── 仓储接口 ───────────────────────────

/**
 * 记忆文件登记（S2-AI-06；`works.memory_file_json`）。
 * 同一作品只允许 1 个 `active`；删除失败的文件进 `orphanFileIds` 等重试。
 */
export interface MemoryFileState {
  readonly fileId: string;
  readonly contentHash: string;
  /** ISO 时间串（JSON 内保存，避免时区歧义）。 */
  readonly uploadedAt: string;
  readonly sizeBytes?: number;
  readonly status: 'active' | 'stale';
  readonly lastError?: string | null;
  readonly orphanFileIds?: readonly string[];
  /**
   * 这个 file-id 属于哪个端点（登记上传它的模型配置）。
   * file-id 是厂商账号内的标识：检察官换到另一家时它无效，所以必须留痕才能做跨厂商守卫。
   */
  readonly provider?: string;
  readonly baseUrl?: string;
}

export interface WorksRepository {
  create(input: { title: string; genre?: string; status?: string }): Promise<WorkRecord>;
  getById(id: string): Promise<WorkRecord | null>;
  list(input?: { status?: string; limit?: number }): Promise<WorkRecord[]>;
  /** 乐观锁更新：影响 0 行 → RowVersionConflictError（409）。 */
  updateStatus(id: string, expectedRowVersion: number, status: string): Promise<WorkRecord>;
  softDelete(id: string, expectedRowVersion: number): Promise<void>;
  /** 记忆文件登记（null = 清空）。 */
  getMemoryFile(workId: string): Promise<MemoryFileState | null>;
  updateMemoryFile(workId: string, state: MemoryFileState | null): Promise<void>;
}

/** 章边界提交入参（对应 §9.3 的 5 条语句）。 */
export interface CommitChapterInput {
  readonly workId: string;
  readonly chapterId: string;
  readonly expectedChapterRowVersion: number;
  /** 正文（长度用于磁盘闸门估算）。 */
  readonly body: string;
  readonly origin: 'ai' | 'human' | 'mixed' | 'import';
  readonly generationId?: string | null;
  /** 父版本（修订稿合并时指向被合并的 pending 版本）。 */
  readonly parentVersionId?: string | null;
  /**
   * 只落版本、不推进章节指针（PRD FR-08/FR-09）：
   * 源稿已变化或修订稿待合并时置 true —— 版本落库但 current_version_id 不变。
   */
  readonly pending?: boolean;
  /** 字数口径版本（PRD FR-09），缺省 cjk-v1。 */
  readonly wordCountUnit?: string;
  /** 任务与检查点（章边界提交必须属于某个任务的某个 unit）。 */
  readonly taskId: string;
  readonly unitKey: string;
  readonly usage: {
    readonly modelId?: string | null;
    readonly mode?: 'byok' | 'platform' | null;
    readonly role?: 'memory' | 'writer' | 'auditor' | null;
    readonly tokensIn: number;
    readonly tokensOut: number;
    /** 缓存命中输入 token（S2-QA-07 ④：命中/未命中分列入账）。 */
    readonly cacheHitInputTokens?: number;
    readonly cacheMissInputTokens?: number;
    readonly costMicro: bigint;
  };
}

export interface CommitChapterResult {
  readonly versionId: string;
  readonly versionNo: number;
  readonly chapter: ChapterRecord;
  /** 本次是否只落 pending 版本（未推进章节指针）。 */
  readonly pending: boolean;
}

export interface ChaptersRepository {
  create(input: {
    workId: string;
    chapterNo: number;
    title?: string;
    status?: string;
    volumeNo?: number;
  }): Promise<ChapterRecord>;
  getById(id: string): Promise<ChapterRecord | null>;
  updateStatus(id: string, expectedRowVersion: number, status: string): Promise<ChapterRecord>;
  listVersions(chapterId: string): Promise<ChapterVersionRecord[]>;
  /** 章边界事务：必须由 `UnitOfWork.run` 提供 tx。 */
  commitChapter(tx: TxContext, input: CommitChapterInput): Promise<CommitChapterResult>;
}

export interface TasksRepository {
  create(input: {
    workId: string;
    type: string;
    totalUnits?: number;
    status?: string;
    autonomyMode?: string;
    payload?: Record<string, unknown> | null;
  }): Promise<TaskRecord>;
  getById(id: string): Promise<TaskRecord | null>;
  /** 某作品某类型最近一条任务（续写面板读「上一轮结果」用）。 */
  findLatest(workId: string, type: string): Promise<TaskRecord | null>;
  /** 按状态批量取任务（runner 启动兜底轮询 / reconcile 用）。 */
  listByStatus(statuses: string | readonly string[], limit?: number): Promise<TaskRecord[]>;
  /**
   * queued → running；已在 running 时幂等返回。
   *
   * `runnerId` / `leaseMs` 由执行器提供时同时写执行体租约（S-01）；不传则只改状态
   * （历史调用方与测试用，行为与迁移前一致）。
   */
  start(id: string, claim?: { readonly runnerId: string; readonly leaseMs?: number }): Promise<TaskRecord>;
  /**
   * 原子领取**已重新入队**的任务（S-01）：只有 status='queued' 才能领到，
   * 领到即写 runner_id + lease_until。领不到（别人已领/状态变了）返回 null。
   */
  claim(id: string, input: { readonly runnerId: string; readonly leaseMs?: number }): Promise<TaskRecord | null>;
  /** 待执行器接手的任务：queued 且 requeue_count > 0（即被 resume/对账退回过的）。 */
  listRequeued(limit?: number): Promise<TaskRecord[]>;
  /** 交还执行体租约（正常结束/失败后清理，避免残留 lease 被误判为在跑）。 */
  release(id: string): Promise<void>;
  /** 刷新 heartbeat_at（不 bump row_version）；任务已不在 running 时静默。 */
  heartbeat(id: string): Promise<void>;
  /** running → paused；errorMessageJson 由调用方构造（EX-12 四要素）。 */
  pause(
    id: string,
    input: { errorCode: string; errorMessageJson: Record<string, unknown> },
  ): Promise<TaskRecord>;
  /**
   * 请求暂停：running 只置 pause_requested（当前章提交后由 Runner 置 paused）；
   * queued 直接置 paused（没有在跑的章）。章边界语义见 ADR-07。
   */
  requestPause(id: string): Promise<TaskRecord>;
  /**
   * paused/failed → **queued**（S-01：resume 即重新入队，不再直接置 running）。
   * 清空 error_code/paused_at、requeue_count+1；由执行器在下一个 tick 领取。
   */
  resume(id: string): Promise<TaskRecord>;
  /** running → completed（已完成时幂等返回）。 */
  complete(id: string): Promise<TaskRecord>;
  /**
   * 任意未终结态 → cancelled（幂等）。
   * 用途：续跑时**作废旧任务**——`ux_active_task` 把 queued/running/paused 也算活跃，
   * 不先把它挪出去，同作品同类型的新任务插不进来。
   */
  cancel(id: string): Promise<TaskRecord>;
  addStep(input: { taskId: string; unitKey: string; status?: string }): Promise<TaskStepRecord>;
  getStep(taskId: string, unitKey: string): Promise<TaskStepRecord | null>;
  listSteps(taskId: string, statuses?: string | readonly string[]): Promise<TaskStepRecord[]>;
  /** step → running 且 attempt+1（pending/running/failed 可重试）。 */
  startStep(taskId: string, unitKey: string): Promise<TaskStepRecord>;
  /** step → failed 并写 checkpoint（attempt 已在 startStep 记过，不重复加）。 */
  failStep(
    taskId: string,
    unitKey: string,
    checkpoint: Record<string, unknown>,
  ): Promise<TaskStepRecord>;
  updateStatus(id: string, expectedRowVersion: number, status: string): Promise<TaskRecord>;
}

export interface GenerationsRepository {
  /** 建活跃生成：partial unique（ux_active_generation，仅 kind='chapter'）由 DB 兜底。 */
  create(input: {
    workId: string;
    chapterId?: string | null;
    kind?: string;
    role?: 'memory' | 'writer' | 'auditor' | null;
    taskId?: string | null;
    mode?: 'byok' | 'platform' | null;
  }): Promise<GenerationRecord>;
  getById(id: string): Promise<GenerationRecord | null>;
  finish(id: string, status: 'completed' | 'failed' | 'aborted'): Promise<GenerationRecord>;
}

/**
 * 参考书（refs）写入批次。
 *
 * 幂等的关键：`UNIQUE(ref_id, idx)` + `ON CONFLICT DO UPDATE`——**保留原有 uuid**。
 * 一旦换 uuid，`chunk_vec.chunk_id`（多态主键、无外键）就会指向不存在的行，
 * 向量与文本悄悄脱钩，而表面上「重跑后行数不变」依然成立（这种假绿最危险）。
 */
export interface RefChapterUpsertRow {
  readonly idx: number;
  readonly title: string | null;
  readonly charStart: number;
  readonly charEnd: number;
  readonly wordCount: number;
  /** 缺省 `content`；见 `0025_ref_chapter_roles.sql`。 */
  readonly role?: 'content' | 'notice' | 'front_matter';
}

export interface RefChunkUpsertRow {
  readonly idx: number;
  readonly chapterId: string;
  readonly body: string;
  readonly charLen: number;
  readonly tokenEst: number;
}

export interface RefRecord {
  readonly id: string;
  readonly title: string;
  readonly format: string;
  readonly filePath: string;
  readonly fileHash: string;
  readonly sizeBytes: number;
  readonly wordCount: number;
  readonly chapterCount: number;
  readonly status: string;
  readonly errorCode: string | null;
  readonly parseVersion: number;
}

export interface RefsRepository {
  /** 建库中书（不归属任何作品）；`file_hash` 全库唯一，重复导入幂等返回同一本。 */
  create(input: {
    title: string;
    format: 'txt' | 'docx' | 'epub';
    filePath: string;
    fileHash: string;
    sizeBytes: number;
  }): Promise<RefRecord>;
  getById(id: string): Promise<RefRecord | null>;
  /** 按内容哈希找库中书（`file_hash` 全库唯一）：重复导入时用来复用原文件、不产生第二份副本。 */
  findByHash(fileHash: string): Promise<RefRecord | null>;
  /** 把库中书挂到作品上（幂等）；`participate` 默认 true。 */
  attach(workId: string, refId: string, participate?: boolean): Promise<void>;
  /** 从作品上摘书，不删库中书；返回还剩几个作品在挂。 */
  detach(workId: string, refId: string): Promise<{ otherWorks: number }>;
  /**
   * 批量 upsert 章节（多值 INSERT，默认 500 行/批）。
   * 必须在事务内调用（`TxContext`）：封面 half-written 的中间态会让 trgm 索引
   * 里出现这本书的一半内容，而 `refs.status` 还停在 parsing（EX-01 隔离的前提是原子）。
   */
  upsertChapters(
    tx: TxContext,
    refId: string,
    rows: readonly RefChapterUpsertRow[],
    options?: { batchSize?: number },
  ): Promise<readonly { id: string; idx: number }[]>;
  /** 批量 upsert 分块（同上，500 行/批）。 */
  upsertChunks(
    tx: TxContext,
    refId: string,
    rows: readonly RefChunkUpsertRow[],
    options?: { batchSize?: number },
  ): Promise<number>;
  /** 删除 `idx >= fromIdx` 的旧章节（级联其分块）——换书重收稿或章节数变少时用。 */
  deleteChaptersFrom(tx: TxContext, refId: string, fromIdx: number): Promise<number>;
  markReady(
    tx: TxContext,
    id: string,
    patch: { wordCount: number; chapterCount: number },
  ): Promise<RefRecord>;
  markFailed(id: string, errorCode: string, message?: string): Promise<RefRecord>;
  /**
   * 只改 `refs.file_path`（改名/搬家用）；文件名按内容哈希排重，所以不动内容。
   * 调用方必须先把磁盘上的文件挪到位再写库，否则路径指向空文件。
   */
  setFilePath(id: string, filePath: string): Promise<RefRecord>;
}

/** 仓储集合（业务层只拿到这个对象，不关心 PG 细节）。 */
export interface RepositorySet {
  readonly works: WorksRepository;
  readonly chapters: ChaptersRepository;
  readonly tasks: TasksRepository;
  readonly generations: GenerationsRepository;
  /** 模型配置（S1-AI-01：BYOK 一档 chat 模型即可跑通网关）。
   *  名字用 `models` 而非 `modelConfigs`，与表名的常见简称一致（`model_configs`）。 */
  readonly models: ModelConfigsRepository;
  /** 9 类任务的主备路由（S2-API-02）。 */
  readonly modelRoutes: ModelRoutesRepository;
  /** 价目表（计价唯一数据源，FR-13.5）。 */
  readonly prices: PriceTableRepository;
  /** 作品预算与告警幂等标记（FR-14）。 */
  readonly budgets: BudgetsRepository;
  /** 生成尝试留痕（EX-04：主模型重试 + 切备用）。 */
  readonly generationAttempts: GenerationAttemptsRepository;
  /** 只追加事件（`model_switched` / `budget_alert` 等）。 */
  readonly events: EventsRepository;
  /** 用量账本（每次模型调用必须落一条，FR-14/18）。 */
  readonly usage: UsageLedgerRepository;
  /** 参考书及其章节/分块（S1-AI-02：批量 upsert 是幂等的唯一保证）。 */
  readonly refs: RefsRepository;
  readonly capabilities: StorageCapabilities;
  /** 事务抽象（唯一入口）。 */
  readonly uow: UnitOfWork;
}

/** 模型配置行（Key 只出密文与末四位，明文永不出库——ADR-13）。 */
/** 模型角色：`chat`/`embedding` 走任务路由（`model_task_routes`），`rerank` 只服务召回链路。 */
export type ModelKind = 'chat' | 'embedding' | 'rerank';

export interface ModelConfigRecord {
  readonly id: string;
  readonly mode: 'byok' | 'platform';
  readonly provider: string;
  readonly kind: ModelKind;
  readonly modelName: string;
  readonly baseUrl: string | null;
  readonly keyLast4: string | null;
  readonly capabilities: Record<string, unknown> | null;
  readonly status: 'unverified' | 'verified' | 'disabled';
  readonly priority: number;
}

export interface ModelConfigsRepository {
  create(input: {
    mode: 'byok' | 'platform';
    provider: string;
    kind: ModelKind;
    modelName: string;
    baseUrl?: string | null;
    keyCipher?: string | null;
    keyLast4?: string | null;
    capabilities?: Record<string, unknown> | null;
    status?: 'unverified' | 'verified' | 'disabled';
    priority?: number;
  }): Promise<ModelConfigRecord>;
  getById(id: string): Promise<ModelConfigRecord | null>;
  /** 按唯一键（mode/provider/model/kind）找已有配置，用于「保存即更新」。 */
  findByUnique(input: {
    mode: 'byok' | 'platform';
    provider: string;
    kind: ModelKind;
    modelName: string;
  }): Promise<ModelConfigRecord | null>;
  /** 管理页列表：全部配置（不返回 key_cipher）。 */
  listAll(): Promise<ModelConfigRecord[]>;
  /** 按类型列候选（status 缺省 = 不筛；'disabled' 永不参与路由）。 */
  listByKind(kind: ModelKind, status?: 'unverified' | 'verified' | 'disabled'): Promise<ModelConfigRecord[]>;
  update(
    id: string,
    patch: {
      modelName?: string;
      baseUrl?: string | null;
      keyCipher?: string | null;
      keyLast4?: string | null;
      capabilities?: Record<string, unknown> | null;
      status?: 'unverified' | 'verified' | 'disabled';
      priority?: number;
      lastTestedAt?: Date | null;
      testResult?: Record<string, unknown> | null;
    },
  ): Promise<ModelConfigRecord>;
  setStatus(id: string, status: 'unverified' | 'verified' | 'disabled'): Promise<ModelConfigRecord>;
  delete(id: string): Promise<void>;
}

/** 任务路由行（9 类任务各一条；S2-API-02）。 */
export interface ModelRouteRecord {
  readonly taskType: string;
  readonly primaryModelId: string | null;
  readonly fallbackModelIds: readonly string[];
  readonly params: Record<string, unknown> | null;
}

export interface ModelRoutesRepository {
  list(): Promise<ModelRouteRecord[]>;
  get(taskType: string): Promise<ModelRouteRecord | null>;
  upsert(input: {
    taskType: string;
    primaryModelId: string | null;
    fallbackModelIds?: readonly string[];
    params?: Record<string, unknown> | null;
  }): Promise<ModelRouteRecord>;
  remove(taskType: string): Promise<void>;
}

/** 价目表行（手工录入；同一模型可有多条生效时间，取 ≤ now 的最新一条）。 */
export interface PriceRecord {
  readonly modelName: string;
  readonly currency: string;
  readonly inputPer1mMicro: bigint;
  readonly outputPer1mMicro: bigint;
  readonly cacheHitInputPer1mMicro: bigint | null;
  readonly peakMultiplier: number | null;
  readonly windows: readonly {
    readonly days?: readonly number[];
    readonly start: string;
    readonly end: string;
    readonly multiplier: number;
  }[];
  readonly effectiveFrom: Date;
}

export interface PriceTableRepository {
  list(): Promise<PriceRecord[]>;
  /** 指定时点生效的价目（无 → null，成本按 0 记、只记 token）。 */
  resolve(modelName: string, at: Date): Promise<PriceRecord | null>;
  upsert(input: {
    modelName: string;
    inputPer1mMicro: bigint;
    outputPer1mMicro: bigint;
    cacheHitInputPer1mMicro?: bigint | null;
    peakMultiplier?: number | null;
    windows?: PriceRecord['windows'] | null;
    currency?: string;
    effectiveFrom?: Date;
  }): Promise<PriceRecord>;
}

/** 一次生成尝试（EX-04：重试与切模型留痕；`attempt_no` 从 1 递增）。 */
export interface GenerationAttemptRecord {
  readonly id: string;
  readonly generationId: string;
  readonly attemptNo: number;
  readonly modelId: string | null;
  readonly errorCode: string | null;
  readonly httpStatus: number | null;
  readonly startedAt: Date | null;
  readonly endedAt: Date | null;
}

export interface GenerationAttemptsRepository {
  record(input: {
    generationId: string;
    attemptNo: number;
    modelId?: string | null;
    errorCode?: string | null;
    httpStatus?: number | null;
    startedAt?: Date | null;
    endedAt?: Date | null;
  }): Promise<GenerationAttemptRecord>;
  listByGeneration(generationId: string): Promise<GenerationAttemptRecord[]>;
}

/** 只追加事件（埋点/审计；`events.name` 见 PRD 10.2 与架构 §6.4）。 */
export interface EventRecord {
  readonly id: string;
  readonly ts: Date;
  readonly name: string;
  readonly workId: string | null;
  readonly chapterId: string | null;
  readonly taskId: string | null;
  readonly props: Record<string, unknown> | null;
}

export interface EventsRepository {
  record(input: {
    name: string;
    workId?: string | null;
    chapterId?: string | null;
    taskId?: string | null;
    props?: Record<string, unknown> | null;
  }): Promise<{ id: string }>;
  listByName(
    name: string,
    input?: { workId?: string; limit?: number },
  ): Promise<readonly EventRecord[]>;
}

/** 预算行（PRD FR-14；告警幂等靠两个 sent 标记）。 */
export interface BudgetRecord {
  readonly workId: string;
  readonly limitMicro: bigint;
  readonly alert80Sent: boolean;
  readonly alert100Sent: boolean;
  readonly action: 'warn' | 'pause';
}

export interface BudgetsRepository {
  get(workId: string): Promise<BudgetRecord | null>;
  /** 写入/更新预算；limit 变动时重置两条告警标记（新额度要能再次告警）。 */
  upsert(input: { workId: string; limitMicro: bigint; action: 'warn' | 'pause' }): Promise<BudgetRecord>;
  /** 幂等置位：只有当标记还是 false 时才更新并返回 true（并发安全）。 */
  markAlert(workId: string, threshold: 80 | 100): Promise<boolean>;
}

/** 用量聚合（成本看板 / 预算判定共用；容差 0，禁止两套算法）。 */
export interface UsageAggregate {
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cacheHitTokens: number;
  readonly cacheMissTokens: number;
  readonly costMicro: bigint;
  readonly calls: number;
}

export interface UsageAggregateByRole extends UsageAggregate {
  readonly role: 'memory' | 'writer' | 'auditor' | 'embedding' | 'research';
}

export interface UsageAggregateByModel extends UsageAggregate {
  readonly modelId: string | null;
  readonly modelName: string | null;
}

/** 一次调用的计量记录（token 数必须非空——验收②的「每次调用写 usage_ledger」）。 */
export interface UsageRecordInput {
  readonly workId?: string | null;
  readonly chapterId?: string | null;
  readonly taskId?: string | null;
  readonly generationId?: string | null;
  readonly modelId?: string | null;
  readonly mode?: 'byok' | 'platform' | null;
  readonly role?: 'memory' | 'writer' | 'auditor' | 'embedding' | 'research' | null;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cacheHitInputTokens?: number;
  readonly cacheMissInputTokens?: number;
  /** 微元（1e-6 元）；无价目表时传 0n（PRD 13.2 只显示 token 数）。 */
  readonly costMicro: bigint;
}

export interface UsageLedgerRepository {
  record(input: UsageRecordInput): Promise<{ id: string }>;
  /** 作品累计成本（微元；bigint 语义，禁止在 SQL 里 SUM 后当 number 用）。 */
  sumCostMicro(workId: string): Promise<bigint>;
  countByGeneration(generationId: string): Promise<number>;
  /** 作品用量聚合（可选时间窗，左闭右开）。 */
  aggregate(workId: string, range?: { from?: Date; to?: Date }): Promise<UsageAggregate>;
  /** 按角色聚合（成本看板「按角色」与预算同源）。 */
  aggregateByRole(workId: string, range?: { from?: Date; to?: Date }): Promise<readonly UsageAggregateByRole[]>;
  /** 按模型聚合（成本看板「按模型」）。 */
  aggregateByModel(workId: string, range?: { from?: Date; to?: Date }): Promise<readonly UsageAggregateByModel[]>;
}
