/**
 * 创作域查询/写入面（S1-API-01 的存储侧）。
 *
 * 与 `RepositorySet` 的分工：
 * - RepositorySet 只覆盖章边界事务与任务/计量等内核；
 * - 这里覆盖作品、设置、参考书、档案、圣经、大纲、素材与全局设置（接口组 1–24、48、52）。
 *
 * 所有方法仍是手写 SQL（迁移唯一事实源），分页统一 keyset，时间统一 Date（API 层转 ISO）。
 */
'use strict';

export interface WorkDetailRecord {
  readonly id: string;
  readonly title: string;
  readonly genre: string | null;
  readonly status: string;
  readonly pov: string | null;
  readonly targetLength: number | null;
  readonly rowVersion: number;
  readonly wordCountCached: number;
  readonly chapterCountCached: number;
  readonly cover: unknown;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly deletedAt: Date | null;
}

export interface WorkSettingsRecord {
  readonly workId: string;
  readonly refCount: number;
  readonly imitationStrength: 'light' | 'medium' | 'heavy';
  readonly autonomyMode: 'step' | 'auto_after_outline' | 'checkpoint';
  readonly autoRevise: boolean;
  readonly embeddingMode: 'local' | 'remote';
  readonly updatedAt: Date;
}

export interface ListWorksInput {
  readonly status?: string;
  readonly q?: string;
  readonly includeArchived?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface WorkListRecord {
  readonly id: string;
  readonly title: string;
  readonly genre: string | null;
  readonly status: string;
  readonly targetLength: number | null;
  readonly wordCountCached: number;
  readonly chapterCountCached: number;
  readonly rowVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface UpdateWorkPatch {
  readonly title?: string;
  readonly genre?: string | null;
  readonly targetLength?: number | null;
  readonly pov?: string | null;
  readonly status?: string;
}

export interface UpdateWorkSettingsPatch {
  readonly refCount?: number;
  readonly imitationStrength?: 'light' | 'medium' | 'heavy';
  readonly autonomyMode?: 'step' | 'auto_after_outline' | 'checkpoint';
  readonly autoRevise?: boolean;
  readonly embeddingMode?: 'local' | 'remote';
}

export interface RefListRecord {
  readonly id: string;
  readonly title: string;
  readonly format: string;
  readonly filePath: string;
  readonly sizeBytes: number;
  readonly wordCount: number;
  readonly chapterCount: number;
  /** 被标记为非正文（上架感言/书籍信息）而不参与召回的章数（见 0025 迁移）。 */
  readonly excludedChapters: number;
  readonly status: string;
  readonly errorCode: string | null;
  readonly createdAt: Date;
  /** 本书是否参与档案抽取与生成期召回（PRD FR-05「参考书数量」的执行位）。 */
  readonly participate: boolean;
}

/** 素材池（全库共享的书）里的一条：带「是否已挂在本作品上」与被几部作品引用。 */
export interface LibraryRefRecord extends RefListRecord {
  /** 是否已挂载到当前作品。 */
  readonly attached: boolean;
  /** 全库共有几部作品挂着这本书（摘除时用来判断是否连带删书）。 */
  readonly workCount: number;
}

/** 素材池的一本（不带作品上下文）：总览页在「一部作品都还没有」时也要能列全。 */
export interface PoolRefRecord extends RefListRecord {
  /** 全库共有几部作品挂着这本书。 */
  readonly workCount: number;
  /** 已生成的向量块数；`status='ready'` 的书这里应当 >0。 */
  readonly vectorChunks: number;
  /** 挂载着这本书的作品 id（用于总览页说明「挂在哪几部」）。 */
  readonly workIds: readonly string[];
}

/** 改名/搬家用的一条文件事实。 */
export interface RefFileRecord {
  readonly id: string;
  readonly title: string;
  readonly format: string;
  readonly filePath: string;
  readonly fileHash: string;
  readonly sizeBytes: number;
}

export interface RefChapterRecord {  readonly id: string;
  readonly idx: number;
  readonly title: string | null;
  readonly wordCount: number;
  /** `content` 参与召回；`notice`/`front_matter` 只存不召回（见 0025 迁移）。 */
  readonly role: 'content' | 'notice' | 'front_matter';
}

export interface ArchiveCharacterRecord {
  readonly id: string;
  readonly name: string;
  readonly aliases: unknown;
  readonly role: string | null;
  readonly identity: string | null;
  readonly traits: string | null;
  readonly speech: string | null;
  readonly firstChapterNo: number | null;
  readonly confidence: number | null;
  readonly evidence: unknown;
}

export interface ArchiveRelationRecord {
  readonly id: string;
  readonly fromName: string;
  readonly relation: string;
  readonly toName: string;
  readonly confidence: number | null;
  readonly evidence: unknown;
}

export interface ArchiveWorldRecord {
  readonly id: string;
  readonly name: string;
  readonly rule: string | null;
  readonly taboo: string | null;
  readonly evidence: unknown;
}

export interface ArchiveStyleRecord {
  readonly avgSentenceLen: number | null;
  readonly sentenceCv: number | null;
  readonly dialogueRatio: number | null;
  readonly metaphorDensity: number | null;
  readonly idiomDensity: number | null;
  readonly pov: string | null;
  readonly paragraphRhythm: string | null;
  readonly features: unknown;
  readonly samples: unknown;
}

export interface ArchiveRecord {
  readonly id: string;
  readonly workId: string;
  /** 归属的参考书；`null` = 合并档案（存量）或自有稿件档案。 */
  readonly refId: string | null;
  readonly version: number;
  readonly sourceKind: 'reference' | 'own_manuscript';
  readonly status: 'draft' | 'confirmed';
  readonly plotSummary: string | null;
  readonly rowVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly characters: readonly ArchiveCharacterRecord[];
  readonly relations: readonly ArchiveRelationRecord[];
  readonly world: readonly ArchiveWorldRecord[];
  readonly style: ArchiveStyleRecord | null;
}

export interface ArchiveInput {
  /** 档案归属的参考书（按书分档）；不给 = 跨本合并档案（存量口径）。 */
  readonly refId?: string | null;
  readonly sourceKind?: 'reference' | 'own_manuscript';
  readonly plotSummary?: string | null;
  readonly characters?: readonly Omit<ArchiveCharacterRecord, 'id'>[];
  readonly relations?: readonly Omit<ArchiveRelationRecord, 'id'>[];
  readonly world?: readonly Omit<ArchiveWorldRecord, 'id'>[];
  readonly style?: ArchiveStyleRecord | null;
}

/** 抽取运行（S1-AI-04）：一次运行对应一个任务，多参考书多章共用。 */
export interface ExtractionRunRecord {
  readonly id: string;
  readonly workId: string;
  readonly taskId: string | null;
  /** 抽取来源；旧数据为 NULL。 */
  readonly source: 'reference' | 'own' | null;
  readonly status: 'running' | 'completed' | 'failed';
  readonly totalChapters: number;
  readonly doneChapters: number;
  readonly skippedChapters: number;
  readonly errorCode: string | null;
  readonly createdAt: Date;
  readonly finishedAt: Date | null;
}

/** 逐章效果收据（A-10）。 */
export interface ExtractionStepRecord {
  readonly id: string;
  readonly runId: string;
  readonly refId: string | null;
  readonly chapterNo: number;
  readonly status: 'pending' | 'running' | 'done' | 'skipped' | 'failed';
  readonly attempt: number;
  readonly items: Record<string, unknown> | null;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly durationMs: number | null;
  readonly errorCode: string | null;
}

/** 实体提案（A-08 最小版）：审批后才写入设定圣经。 */
export interface EntityProposalRecord {
  readonly id: string;
  readonly workId: string;
  readonly runId: string | null;
  /** 来源参考书；`null` = 自有稿件抽取。 */
  readonly refId: string | null;
  readonly kind: 'character' | 'world';
  readonly name: string;
  readonly payload: Record<string, unknown>;
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly resolvedEntityId: string | null;
  readonly createdAt: Date;
  readonly decidedAt: Date | null;
}

export interface CreateExtractionRunInput {
  readonly workId: string;
  readonly taskId?: string | null;
  readonly source?: 'reference' | 'own' | null;
  readonly totalChapters: number;
}

export interface RecordExtractionStepInput {
  readonly runId: string;
  readonly refId: string | null;
  readonly chapterNo: number;
  readonly status: ExtractionStepRecord['status'];
  readonly attempt: number;
  readonly items?: Record<string, unknown> | null;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  readonly durationMs?: number | null;
  readonly errorCode?: string | null;
}

export interface CreateEntityProposalsInput {
  readonly workId: string;
  readonly runId?: string | null;
  /** 来源参考书；`null`/省略 = 自有稿件抽取。 */
  readonly refId?: string | null;
  readonly characters: readonly { readonly name: string; readonly payload: Record<string, unknown> }[];
  readonly world: readonly { readonly name: string; readonly payload: Record<string, unknown> }[];
}

export interface BibleCharacterRecord {
  readonly id: string;
  readonly name: string;
  readonly role: string | null;
  readonly appearance: string | null;
  readonly identity: string | null;
  readonly ability: string | null;
  readonly traits: string | null;
  readonly speech: string | null;
  readonly firstChapterNo: number | null;
  readonly status: 'active' | 'dead';
  readonly notes: string | null;
}

export interface BibleWorldRecord {
  readonly id: string;
  readonly name: string;
  readonly rule: string | null;
  readonly taboo: string | null;
}

export interface BibleTimelineRecord {
  readonly id: string;
  readonly label: string;
  readonly storyTime: string | null;
  readonly chapterNo: number | null;
  readonly event: string | null;
  readonly characters: unknown;
}

export interface BibleForeshadowRecord {
  readonly id: string;
  readonly label: string;
  readonly setChapterNo: number | null;
  readonly plannedPayoffChapterNo: number | null;
  readonly status: 'open' | 'settled' | 'abandoned';
  readonly notes: string | null;
}

export interface BibleRecord {
  readonly id: string;
  readonly workId: string;
  readonly version: number;
  readonly createdAt: Date;
  readonly characters: readonly BibleCharacterRecord[];
  readonly world: readonly BibleWorldRecord[];
  readonly timeline: readonly BibleTimelineRecord[];
  readonly foreshadows: readonly BibleForeshadowRecord[];
}

export type BibleEntity = 'characters' | 'world' | 'timeline' | 'foreshadows';

export interface OutlineChapterRecord {
  readonly id: string;
  readonly chapterNo: number;
  readonly title: string | null;
  readonly events: unknown;
  readonly characters: unknown;
  readonly infoGain: string | null;
  readonly hook: string | null;
  readonly wordTarget: number | null;
  /** 批次 3.2：章功能（开放文本）。 */
  readonly function: string | null;
  readonly status: string;
}

export interface OutlineRecord {
  readonly id: string;
  readonly workId: string;
  readonly level: 'L0' | 'L1' | 'L2';
  readonly version: number;
  readonly status: 'draft' | 'confirmed' | 'superseded' | 'invalidated';
  readonly parentId: string | null;
  readonly payload: Record<string, unknown> | null;
  readonly confirmedAt: Date | null;
  readonly invalidatedReason: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface OutlineDetailRecord extends OutlineRecord {
  readonly chapters: readonly OutlineChapterRecord[];
  readonly nextChapterCursor: string | null;
}

export interface OutlineChapterInput {
  readonly chapterNo: number;
  readonly title?: string | null;
  readonly events?: unknown;
  readonly characters?: unknown;
  readonly infoGain?: string | null;
  readonly hook?: string | null;
  readonly wordTarget?: number | null;
  /** 批次 3.2：章功能（开放文本，建议值见 UI）。 */
  readonly function?: string | null;
}

export interface CreateOutlineInput {
  readonly workId: string;
  readonly level: 'L0' | 'L1' | 'L2';
  readonly parentId?: string | null;
  readonly payload?: Record<string, unknown> | null;
  readonly chapters?: readonly OutlineChapterInput[];
  readonly status?: 'draft' | 'confirmed';
}

export interface UpdateOutlineInput {
  readonly payload?: Record<string, unknown>;
  readonly chapters?: readonly OutlineChapterInput[];
}

/** 一份候选大纲：ordinal 只在批次内唯一，angle 是生成策略标签。 */
export interface OutlineCandidate {
  readonly ordinal: number;
  readonly angle: string;
  readonly angleDirective: string;
  readonly payload: Record<string, unknown> | null;
  readonly chapters: readonly OutlineChapterInput[];
}

export interface OutlineCandidateBatchRecord {
  readonly id: string;
  readonly workId: string;
  readonly level: 'L0' | 'L1' | 'L2';
  readonly kind: 'generate' | 'refine' | 'expand';
  readonly parentOutlineId: string | null;
  /** 修订稿所基于的大纲版本；generate 批次为 NULL。 */
  readonly baseOutlineId: string | null;
  readonly prompt: string;
  readonly source: Record<string, unknown>;
  readonly candidates: readonly OutlineCandidate[];
  readonly status: 'proposed' | 'selected' | 'expired';
  readonly selectedOrdinal: number | null;
  readonly outlineId: string | null;
  /**
   * 生成本批的任务号（0038）。前端切页或刷新后靠它接回进度：
   * 没有它，「候选还是空」既可能是正在生成，也可能是从没点过。
   */
  readonly taskId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateOutlineCandidateBatchInput {
  readonly workId: string;
  readonly level: 'L0' | 'L1' | 'L2';
  readonly kind?: 'generate' | 'refine' | 'expand';
  readonly parentOutlineId?: string | null;
  readonly baseOutlineId?: string | null;
  readonly prompt: string;
  readonly source?: Record<string, unknown>;
}

export interface UpdateOutlineCandidateBatchInput {
  readonly candidates?: readonly OutlineCandidate[];
  readonly source?: Record<string, unknown>;
  /** 任务号在 `tasks.create` 之后回填（批次先建、任务后建，见 0038）。 */
  readonly taskId?: string | null;
}

/** 提案里的一份章纲快照；字段与 `outline_chapters` 对齐，不另造一套形状。 */
export type OutlineChangeChapter = OutlineChapterInput;

/**
 * 改纲提案（契约 §6.3 #44 / FR-06.4）。
 *
 * `original` 不只是给 UI 看 diff：它同时是**采纳基线**——`accept` 时当前章纲的受影响区间
 * 必须仍等于它，否则说明有人先改过纲，此时拒绝采纳而不是覆盖别人的编辑。
 */
export interface OutlineChangeRecord {
  readonly id: string;
  readonly workId: string;
  /** 提议发生时写到第几章（`proposed_at_chapter`）。 */
  readonly proposedAtChapter: number | null;
  readonly original: readonly OutlineChangeChapter[];
  /** 智能体建议的章纲。 */
  readonly proposed: readonly OutlineChangeChapter[];
  readonly affectedFromChapter: number;
  readonly affectedToChapter: number;
  readonly status: 'pending' | 'accepted' | 'rejected' | 'partial';
  /** 实际生效内容：`accept` 时等于 `proposed`，`partial` 时是作者改过的子集，`reject`/未裁决为 null。 */
  readonly applied: readonly OutlineChangeChapter[] | null;
  /** 采纳产出的新大纲版本；未采纳为 null。 */
  readonly outlineId: string | null;
  readonly createdAt: Date;
  readonly decidedAt: Date | null;
}

export interface CreateOutlineChangeInput {
  readonly workId: string;
  readonly proposedAtChapter?: number | null;
  readonly original: readonly OutlineChangeChapter[];
  readonly proposed: readonly OutlineChangeChapter[];
  readonly affectedFromChapter: number;
  readonly affectedToChapter: number;
}

export interface DecideOutlineChangeInput {
  readonly decision: 'accept' | 'partial' | 'reject';
  /** `partial` 必填：作者实际采纳的章纲子集；`accept` 省略即用 `proposed`。 */
  readonly applied?: readonly OutlineChangeChapter[];
}

export interface MaterialRecord {
  readonly id: string;
  readonly workId: string;
  readonly kind: 'snippet' | 'synopsis' | 'idea' | 'excerpt';
  readonly title: string | null;
  readonly content: string;
  readonly tags: readonly string[];
  readonly source: unknown;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ListMaterialsInput {
  readonly workId: string;
  readonly kind?: string;
  readonly tags?: readonly string[];
  readonly cursor?: string;
  readonly limit?: number;
}

export interface CreateMaterialInput {
  readonly workId: string;
  readonly kind: 'snippet' | 'synopsis' | 'idea' | 'excerpt';
  readonly title?: string | null;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly source?: unknown;
}

export interface UpdateMaterialInput {
  readonly kind?: 'snippet' | 'synopsis' | 'idea' | 'excerpt';
  readonly title?: string | null;
  readonly content?: string;
  readonly tags?: readonly string[];
  readonly source?: unknown;
}

export interface KnowledgeHit {
  readonly id: string;
  readonly kind: 'bible_character' | 'bible_world' | 'bible_timeline' | 'material';
  readonly title: string;
  readonly snippet: string;
  readonly updatedAt: Date;
}

/** 存储面（server 只依赖该接口）。 */
export interface AuthoringStore {
  listWorks(input?: ListWorksInput): Promise<Page<WorkListRecord>>;
  createWork(input: {
    title: string;
    genre?: string | null;
    targetLength?: number | null;
  }): Promise<{ work: WorkDetailRecord; settings: WorkSettingsRecord }>;
  getWork(id: string): Promise<WorkDetailRecord | null>;
  updateWork(id: string, expectedRowVersion: number, patch: UpdateWorkPatch): Promise<WorkDetailRecord>;
  setWorkArchived(id: string, archived: boolean): Promise<WorkDetailRecord>;
  /**
   * 软删作品。参考书是共享素材池：只删「仅挂在本作品」的书（含文件），
   * 被别的作品挂着的书保留。
   */
  softDeleteWork(id: string, expectedRowVersion: number): Promise<{ refFiles: readonly string[] }>;

  getWorkSettings(workId: string): Promise<WorkSettingsRecord | null>;
  /** 流水线配置（S2-AI-06）：原样存取 JSON，结构校验在 ai-engine。 */
  getPipeline(workId: string): Promise<Record<string, unknown> | null>;
  putPipeline(workId: string, config: Record<string, unknown> | null): Promise<void>;
  updateWorkSettings(workId: string, patch: UpdateWorkSettingsPatch): Promise<WorkSettingsRecord>;

  listRefs(workId: string): Promise<readonly RefListRecord[]>;
  countRefs(workId: string): Promise<number>;
  /** 素材池清单（按标题过滤 + 分页）；`total` 是过滤后的总数，不受分页影响。 */
  listLibraryRefs(
    workId: string,
    input?: { readonly q?: string; readonly limit?: number; readonly offset?: number },
  ): Promise<{ readonly items: readonly LibraryRefRecord[]; readonly total: number }>;
  /** 全库素材池清单（不需要作品上下文），形状同上但给 `workIds`/`vectorChunks`。 */
  listPoolRefs(
    input?: { readonly q?: string; readonly limit?: number; readonly offset?: number },
  ): Promise<{ readonly items: readonly PoolRefRecord[]; readonly total: number }>;
  /**
   * 改名/搬家用：库中每本书的文件事实（路径、内容哈希、字节数）。
   * 只给 `ops:refs-tidy` 这一类维护动作，不进任何对外接口——哈希与绝对路径不是给界面读的东西。
   */
  listRefFiles(): Promise<readonly RefFileRecord[]>;
  /** 写回 `refs.file_path`（磁盘上的文件必须先挪到位）。 */
  setRefFilePath(id: string, filePath: string): Promise<boolean>;
  /** 开关某本书是否参与融合（返回 false = 书不存在）。 */
  setRefParticipate(workId: string, refId: string, participate: boolean): Promise<boolean>;
  /** 参与融合且已解析成功的书 id；生成期召回与档案抽取都以此为准。 */
  listParticipatingRefIds(workId: string): Promise<readonly string[]>;
  getRef(id: string): Promise<RefListRecord | null>;
  setRefParsing(id: string): Promise<void>;
  listRefChapters(refId: string, input?: { cursor?: string; limit?: number }): Promise<Page<RefChapterRecord>>;
  deleteRef(id: string): Promise<string | null>;

  getLatestArchive(workId: string, refId?: string | null): Promise<ArchiveRecord | null>;
  /** 自有稿件档案的最新版本（`ref_id IS NULL` 且 `source_kind='own_manuscript'`）。 */
  getLatestOwnArchive(workId: string): Promise<ArchiveRecord | null>;
  /** 每本参考书的最新档案（`ref_id IS NULL` 的合并/自有档案各算一份），按最近更新排序。 */
  listLatestArchives(workId: string): Promise<readonly ArchiveRecord[]>;
  getArchive(id: string): Promise<ArchiveRecord | null>;
  createArchive(workId: string, input: ArchiveInput): Promise<ArchiveRecord>;
  saveArchiveVersion(
    archiveId: string,
    expectedRowVersion: number,
    input: ArchiveInput,
  ): Promise<ArchiveRecord>;

  /** 抽取运行与逐章收据（S1-AI-04）。 */
  createExtractionRun(input: CreateExtractionRunInput): Promise<ExtractionRunRecord>;
  recordExtractionStep(input: RecordExtractionStepInput): Promise<void>;
  finishExtractionRun(
    id: string,
    input: { status: 'completed' | 'failed'; doneChapters: number; skippedChapters: number; errorCode?: string | null },
  ): Promise<ExtractionRunRecord>;
  getExtractionRun(id: string): Promise<{ run: ExtractionRunRecord; steps: readonly ExtractionStepRecord[] } | null>;
  /** 作品最近一次抽取运行（含已完成/失败），用于「继续上次抽取」。 */
  getLatestExtractionRun(workId: string): Promise<ExtractionRunRecord | null>;
  /** 断点续跑：复用原 run，状态回到 running 并换绑新任务。 */
  resumeExtractionRun(
    id: string,
    input: { totalChapters: number; taskId: string },
  ): Promise<ExtractionRunRecord>;

  /** 实体提案（新实体待确认→审批→入设定圣经）。 */
  createEntityProposals(input: CreateEntityProposalsInput): Promise<readonly EntityProposalRecord[]>;
  listEntityProposals(workId: string, status?: EntityProposalRecord['status']): Promise<readonly EntityProposalRecord[]>;
  decideEntityProposal(
    id: string,
    decision: 'approve' | 'reject',
    patch?: Record<string, unknown>,
  ): Promise<{ proposal: EntityProposalRecord; bible: BibleRecord | null }>;

  /**
   * 批量裁决：批准多条只产出**一个**新圣经版本（单条路径每条克隆一版，168 条待确认
   * 就是 168 份全量克隆）。已被别处处理过的条目跳过并计入 `skipped`，不当失败。
   */
  decideEntityProposals(
    ids: readonly string[],
    decision: 'approve' | 'reject',
  ): Promise<{
    approved: number;
    rejected: number;
    skipped: number;
    bible: BibleRecord | null;
  }>;

  getLatestBible(workId: string): Promise<BibleRecord | null>;
  updateBibleEntity(
    workId: string,
    entity: BibleEntity,
    entityId: string,
    patch: Record<string, unknown>,
  ): Promise<{ bible: BibleRecord; entity: Record<string, unknown> }>;
  /** 新增圣经条目：同样复制出新版本，新条目只存在于新版本中。 */
  createBibleEntity(
    workId: string,
    entity: BibleEntity,
    input: Record<string, unknown>,
  ): Promise<{ bible: BibleRecord; entity: Record<string, unknown> }>;
  /** 删除圣经条目：复制出新版本时跳过该行。 */
  deleteBibleEntity(
    workId: string,
    entity: BibleEntity,
    entityId: string,
  ): Promise<BibleRecord>;

  listOutlines(workId: string, level?: 'L0' | 'L1' | 'L2'): Promise<readonly OutlineRecord[]>;
  getOutline(
    id: string,
    input?: { chapterCursor?: string; chapterLimit?: number },
  ): Promise<OutlineDetailRecord | null>;
  createOutline(input: CreateOutlineInput): Promise<OutlineRecord>;
  updateOutline(id: string, input: UpdateOutlineInput): Promise<OutlineRecord>;
  confirmOutline(id: string): Promise<OutlineRecord>;
  regenerateOutline(id: string): Promise<OutlineRecord>;
  getLatestConfirmedOutline(workId: string, level: 'L0' | 'L1' | 'L2'): Promise<OutlineRecord | null>;

  createOutlineCandidateBatch(
    input: CreateOutlineCandidateBatchInput,
  ): Promise<OutlineCandidateBatchRecord>;
  getOutlineCandidateBatch(id: string): Promise<OutlineCandidateBatchRecord | null>;
  getLatestOutlineCandidateBatch(
    workId: string,
    level: 'L0' | 'L1' | 'L2',
    kind?: 'generate' | 'refine',
  ): Promise<OutlineCandidateBatchRecord | null>;
  /** 某份大纲最近一次修订候选（kind='refine'）。 */
  getLatestOutlineRefinement(baseOutlineId: string): Promise<OutlineCandidateBatchRecord | null>;
  /** 某份大纲最近一次「展开到下一级」候选（kind='expand'）。 */
  getLatestOutlineExpansion(baseOutlineId: string): Promise<OutlineCandidateBatchRecord | null>;
  updateOutlineCandidateBatch(
    id: string,
    input: UpdateOutlineCandidateBatchInput,
  ): Promise<OutlineCandidateBatchRecord>;
  /** 把同作品同层的其它待选批次标记 expired；用于新批次成功后收口。 */
  expireOutlineCandidateBatches(
    workId: string,
    level: 'L0' | 'L1' | 'L2',
    exceptId: string,
  ): Promise<void>;
  /**
   * 采用候选：在同一个事务里创建 outlines 草稿、标记批次 selected、并把其它待选批次
   * 置 expired。重复采用同一批/已被采用/ordinal 不存在均抛 StateConflictError。
   */
  selectOutlineCandidate(
    batchId: string,
    ordinal: number,
  ): Promise<{ batch: OutlineCandidateBatchRecord; outline: OutlineRecord }>;
  /** 放弃候选/修订稿：proposed → expired；已采用/已过期抛 StateConflictError。 */
  discardOutlineCandidateBatch(id: string): Promise<OutlineCandidateBatchRecord>;

  /**
   * 改纲提案（契约 #44 / FR-06.4）：智能体提议 → 用户确认 → 更新后续章纲 → 继续。
   * 同一作品同时只允许一条 `pending`——两条待裁决的区间可能重叠，采纳哪条都不对。
   */
  createOutlineChange(input: CreateOutlineChangeInput): Promise<OutlineChangeRecord>;
  listOutlineChanges(
    workId: string,
    status?: OutlineChangeRecord['status'],
  ): Promise<readonly OutlineChangeRecord[]>;
  getOutlineChange(id: string): Promise<OutlineChangeRecord | null>;
  /**
   * 裁决。`accept`/`partial` 在**同一个事务里**产出新的 L2 章纲版本并回写提案状态，
   * 基线不符（有人先改过纲）时抛 `StateConflictError` 而不是覆盖别人的编辑；
   * 提案已被裁决过同样抛 `StateConflictError`（重复点按钮不该产出两个版本）。
   */
  decideOutlineChange(id: string, input: DecideOutlineChangeInput): Promise<OutlineChangeRecord>;

  listMaterials(input: ListMaterialsInput): Promise<Page<MaterialRecord>>;
  getMaterial(id: string): Promise<MaterialRecord | null>;
  createMaterial(input: CreateMaterialInput): Promise<MaterialRecord>;
  updateMaterial(id: string, patch: UpdateMaterialInput): Promise<MaterialRecord>;
  deleteMaterial(id: string): Promise<void>;

  getAppSettings(): Promise<Record<string, unknown>>;
  putAppSettings(patch: Record<string, unknown>): Promise<Record<string, unknown>>;

  searchKnowledge(workId: string, query: string, limit: number): Promise<readonly KnowledgeHit[]>;
}
