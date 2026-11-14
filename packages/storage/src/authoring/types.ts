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

import type { ResearchBrief, VerificationAssertion, VerificationFinding, VerifyDecision } from '@novel/shared-types';

import type { MemoryFileState } from '../repository/ports';

/**
 * 真删除作品前在同一事务里取出的快照。
 * `memoryFile` 登记了远端文件 id；`memoryModelId` 是流水线里记忆官的型号，
 * 删掉 work_settings 后仍要用它解析文件适配器，否则远端文件会漏删。
 */
export interface WorkDeleteSnapshot {
  readonly memoryFile: MemoryFileState | null;
  readonly memoryModelId: string | null;
}

export interface WorkDetailRecord {
  readonly id: string;
  readonly title: string;
  readonly genre: string | null;
  readonly status: string;
  readonly pov: string | null;
  readonly targetLength: number | null;
  readonly rowVersion: number;
  /** 现算自 chapters（存储层 LEFT JOIN LATERAL），不是缓存列——0050 已删列。 */
  readonly wordCount: number;
  readonly chapterCount: number;
  readonly cover: unknown;
  /** `'new'` = 从零创作；`'sequel'` = 正文来自别处（导入或参考书桥接），大纲要从末章之后起。 */
  readonly originKind: 'new' | 'sequel';
  /** 续写来源事实；`origin_kind='new'` 时为 null。 */
  readonly sequelSource: SequelSourceRecord | null;
  /** 续写分析已扫到第几章（梗概与账本的游标；0 = 还没开始）。 */
  readonly sequelAnalyzedChapterNo: number;
  /** 合并后的前情账本快照（形状由 ai-engine 的 `recapFromJson` 校验后使用）。 */
  readonly sequelRecap: Record<string, unknown> | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly deletedAt: Date | null;
}

/** 续写来源：源是库内参考书还是某次导入，落地了多少章、最后一章号是多少。 */
export interface SequelSourceRecord {
  /** 来源类型；两者互斥，各给一个 id。 */
  readonly kind: 'ref' | 'import';
  readonly refId: string | null;
  readonly importId: string | null;
  readonly sourceTitle: string;
  /** 落进本作品的章数（不等于源书总章数：非正文章与重复章会被排除）。 */
  readonly chapterCount: number;
  /** 已占用的最大章号——续写大纲的起点就是它 + 1。 */
  readonly maxChapterNo: number;
  readonly totalWords: number;
  /** ISO 字符串：JSONB 里存文本比存 Date 稳（跨驱动不再猜时区）。 */
  readonly materializedAt: string;
}

/** 作品自有正文的章号事实（续写偏移与幂等落地的唯一依据）。 */
export interface ManuscriptSummaryRecord {
  readonly chapterCount: number;
  /** 已占用的最大章号；无正文时为 0。 */
  readonly maxChapterNo: number;
  /** 有正文（当前版本非空）的最后一章号；全都没正文时 null。 */
  readonly lastBodyChapterNo: number | null;
  /** 已存在的章号集合（升序）：桥接与批量落地靠它跳过重复，不靠 DB 报错。 */
  readonly chapterNos: readonly number[];
  /** 其中来自外部稿件（`chapter_versions.origin='import'`）的章数。 */
  readonly importedCount: number;
}

/** 参考书一章的字节区间（桥接成作品正文时按此切片取原文）。 */
export interface RefChapterSpanRecord {
  readonly idx: number;
  readonly title: string | null;
  readonly charStart: number;
  readonly charEnd: number;
  readonly wordCount: number;
}

export interface WorkSettingsRecord {
  readonly workId: string;
  readonly refCount: number;
  readonly imitationStrength: 'light' | 'medium' | 'heavy';
  readonly autonomyMode: 'step' | 'auto_after_outline' | 'checkpoint';
  readonly autoRevise: boolean;
  readonly embeddingMode: 'local' | 'remote';
  /** 当前生效的融合方案（仿写）；没选过为 null。 */
  readonly fusionPlanId: string | null;
  /** 大纲查资料辅助开关（FR-24）；默认 false，一期不做全局默认。 */
  readonly researchEnabled: boolean;
  /** 风格预设 id（prompt-kit STYLE_PRESETS；fanqie/literary/suspense/gufeng/humor）；null = 不使用。 */
  readonly stylePreset: string | null;
  /**
   * C1 两段式生成档位：`direct` = 单次直出（默认）；`refined` = 先规划拍点再写正文
   * （+1 次轻量调用，规划失败自动降级直出）。
   */
  readonly beatMode: 'direct' | 'refined';
  /**
   * 实验开关（S-12）：键与取值都由服务端白名单固定（`authoring/experiments.ts`），
   * 只有登记过的开关能打开。空对象 = 全按默认。
   */
  readonly experiments: Readonly<Record<string, string>>;
  /**
   * 作品自身的人类文风分位（D2；派生缓存，可由 rebuild 接口重建）。
   * 没建过为 null——此时 voiceDrift 退化为全局口径。
   */
  readonly styleBaseline: WorkStyleBaselineRecord | null;
  readonly updatedAt: Date;
}

/**
 * 每作品文风基线（D2）。
 *
 * 这是 `work_settings.style_baseline` 的 JSON 形状，结构与
 * `@novel/ai-engine` 的 `AiStyleWorkBaseline` 一致；storage 不依赖 ai-engine，
 * 所以这里独立声明一份（字段拼错会在服务端那侧的赋值处被类型检查抓住）。
 */
export interface WorkStyleBaselineRecord {
  readonly version: string;
  readonly method: string;
  readonly workId: string;
  readonly corpusHash: string;
  readonly sampleCount: number;
  readonly builtAt: string;
  readonly featureQuantiles: Readonly<Record<string, readonly number[]>>;
  /** 建基线时各来源章的分布（human/import/mixed），供界面说明「用了哪些章」。 */
  readonly sources?: Readonly<Record<string, number>>;
}

/**
 * 盲评单次判断（S-04，迁移 0062）。
 *
 * `leftLabel` / `rightLabel` 是样本侧的**事实**（ai / human），评分时不下发；
 * 报告阶段才把它们与 `winner` 对上，算「作者稿被认出来的比例」。
 * 存下来的理由是：同一条评分隔天重算时口径必须一致，不能靠当时的版本去猜。
 */
export interface QaRatingRecord {
  readonly id: string;
  readonly workId: string;
  readonly pairId: string;
  readonly leftRef: string;
  readonly rightRef: string;
  readonly winner: 'left' | 'right' | 'tie';
  readonly confidence: 'low' | 'medium' | 'high';
  readonly raterId: string;
  readonly durationMs: number;
  readonly leftLabel: string | null;
  readonly rightLabel: string | null;
  readonly leftScore: number | null;
  readonly rightScore: number | null;
  readonly createdAt: Date;
}

export interface SaveQaRatingInput {
  readonly workId: string;
  readonly pairId: string;
  readonly leftRef: string;
  readonly rightRef: string;
  readonly winner: 'left' | 'right' | 'tie';
  readonly confidence?: 'low' | 'medium' | 'high';
  readonly raterId?: string;
  readonly durationMs?: number;
  readonly leftLabel?: string | null;
  readonly rightLabel?: string | null;
  readonly leftScore?: number | null;
  readonly rightScore?: number | null;
}

/**
 * D3 个人词表条目：从「AI 稿 → 作者合并稿」diff 回炼的短语候选 + 作者裁决。
 * `proposed`（未确认）在检测侧只记 hint 不计 gate；`confirmed` 才参与门禁；
 * `dismissed` 保留在表里（回炼任务不会再把它重新提出来烦作者）。
 */
export interface PersonalLexiconRecord {
  readonly id: string;
  readonly workId: string;
  readonly phrase: string;
  readonly tier: 'zero' | 'density' | 'exempt';
  readonly status: 'proposed' | 'confirmed' | 'dismissed';
  readonly deletedCount: number;
  readonly keptCount: number;
  readonly samples: readonly { readonly chapterNo: number | null; readonly excerpt: string }[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface UpsertPersonalLexiconInput {
  readonly workId: string;
  readonly phrase: string;
  readonly tier: 'zero' | 'density' | 'exempt';
  readonly deletedCount: number;
  readonly keptCount: number;
  readonly samples?: readonly { readonly chapterNo: number | null; readonly excerpt: string }[];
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
  readonly wordCount: number;
  readonly chapterCount: number;
  readonly rowVersion: number;
  /** 作品库列表直接可见的创作口径（FR：作者不用逐个进设置页确认每本书的文风/档位）。 */
  readonly stylePreset: string | null;
  readonly beatMode: 'direct' | 'refined';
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
  /** 传 `null` 是"清掉当前方案"，不传才是"不动"（与上面几列的 COALESCE 口径不同，见存储层 CASE）。 */
  readonly fusionPlanId?: string | null;
  /** 大纲查资料开关（FR-24）；不传不动。 */
  readonly researchEnabled?: boolean;
  /**
   * 风格预设 id；传 `null` 清掉，不传不动（与 fusionPlanId 同款守卫口径）。
   * id 必须在 prompt-kit `STYLE_PRESETS` 内，校验在 authoring 层。
   */
  readonly stylePreset?: string | null;
  /** C1 两段式生成档位；不传不动。 */
  readonly beatMode?: 'direct' | 'refined';
  /**
   * 实验开关（S-12）：只接受白名单内的键与取值；**整体替换**而非合并，
   * 免得关一个开关要先读一遍再回写（那正是「开关漂移」的来源）。
   */
  readonly experiments?: Readonly<Record<string, string>>;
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

/** 文风样本候选（`ref_chunks` 的一块原文 + 它属于哪本书）。 */
export interface RefStyleChunkRecord {
  readonly refId: string;
  readonly chunkId: string;
  readonly body: string;
}

// ── 参考书书籍画像（0052_ref_profiles.sql）────────────────────────────────
// 画像 = 书名 + 章节标题抽样 + 正文节选 的嵌入，新建向导参考书推荐用。
// 常量是「存储取样 SQL」与「画像文本拼装」的共享口径，两边各抄一份迟早漂移。

/** 章节标题抽样槽位数（按位置均匀，不只取前几章）。 */
export const REF_PROFILE_TITLE_SLOTS = 40;
/** 正文节选段数（开头 / 1/4 / 中 / 3/4 / 结尾）。 */
export const REF_PROFILE_EXCERPT_SLOTS = 5;
/** 每段节选的最大字符数。 */
export const REF_PROFILE_EXCERPT_CHARS = 400;
/** 节选取样的最小块长（`char_len`，单位「字」；更短的块多是碎片，不进画像）。 */
export const REF_PROFILE_MIN_CHUNK_CHARS = 120;
/** 画像文本总长上限（约数；嵌入一条 3000 字文本是秒级，不需要更长）。 */
export const REF_PROFILE_MAX_CHARS = 3000;

/** 画像的取样材料（`getRefProfileSource` 的返回）。 */
export interface RefProfileSourceRecord {
  readonly refId: string;
  readonly title: string;
  /** 按位置均匀抽到的正文章节标题（≤REF_PROFILE_TITLE_SLOTS 条）。 */
  readonly chapterTitles: readonly string[];
  /** 按位置均匀抽到的正文节选（≤REF_PROFILE_EXCERPT_SLOTS 段）。 */
  readonly excerpts: readonly string[];
}

/** 一条已建画像（不带向量本体：2560 维浮点数组只该在写入与检索两处出现）。 */
export interface RefProfileRecord {
  readonly refId: string;
  readonly profileText: string;
  readonly dim: number;
  /** 生成画像的 model_configs.id；null = 哈希/未登记模型（与 chunk_vec.model_id 同口径）。 */
  readonly modelId: string | null;
  /** 画像文本的 sha256：重跑时文本没变就跳过重嵌。 */
  readonly sourceHash: string;
  readonly embeddedAt: Date;
  readonly updatedAt: Date;
}

/** 画像推荐的一条命中（分数是余弦相似度，只用于排序与分档，不原样上屏）。 */
export interface RefProfileHitRecord {
  readonly refId: string;
  readonly title: string;
  readonly format: string;
  readonly wordCount: number;
  readonly chapterCount: number;
  /** 全库共有几部作品挂着这本书。 */
  readonly workCount: number;
  readonly score: number;
}

/** 画像建设进度（`GET /refs/profile-status` 与推荐响应共用的口径）。 */
export interface RefProfileCountsRecord {
  /** 库中书总数（任何状态）。 */
  readonly totalRefs: number;
  /** status='ready' 的书数。 */
  readonly readyRefs: number;
  /** 已有当前模型画像的书数。 */
  readonly profiledRefs: number;
  /** ready 但还没有当前模型画像的书数（存量待补）。 */
  readonly missingRefs: number;
  /** 还在解析中（pending/parsing）的书数。 */
  readonly parsingRefs: number;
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

/** 作品状态机守卫事实（server 侧 `authoring/work-state.ts` 消费，别在领域层加 IO）。 */
export interface WorkStateFactsRecord {
  /** 本作品是否已有被用户确认过的档案版本。 */
  readonly archiveConfirmed: boolean;
  /** 是否已有确认的 L2 章纲（`outlines.level='L2' AND status='confirmed'`）。 */
  readonly l2Confirmed: boolean;
  /** 活跃任务数：queued / running / paused。归档守卫用它挡「跑到一半就归档」。 */
  readonly activeTaskCount: number;
}

/** 改纲级联的落账结果（三个计数就是「这次改纲到底影响了什么」的全部真相）。 */
export interface OutlineCascadeResult {
  /** 被标脏、需要重写或复核的已有正文章数（原因码 outline_changed）。 */
  readonly markedStale: number;
  /** 绑定被清空的章数（新章纲里已经没有这一章）。 */
  readonly unbound: number;
  /** 改绑到新 L2 章纲条目的章数（内容没变，只是换了版本指针）。 */
  readonly rebound: number;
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
  /**
   * C6 增量抽取：本章抽取时的正文哈希与版本 id（0067；旧收据为 null）。
   * 增量轮次用它判「这一章和上次抽过的一样」——哈希相同就复用旧档案，不再调模型。
   */
  readonly contentHash: string | null;
  readonly versionId: string | null;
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
  /** C6：本章正文哈希（增量判重用）；不传为 null。 */
  readonly contentHash?: string | null;
  /** C6：本章抽取时对应的版本 id；不传为 null。 */
  readonly versionId?: string | null;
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
  /**
   * 角色声音指纹（D4，迁移 0058）：由正文台词统计出来的派生数据。
   * 结构见 `ai-engine/style/voice.ts` 的 `CharacterVoice`；台词样本不足时为空。
   * 存储层不校验内容（加字段不该要迁移），只保证「与人物一起被复制、不被 PATCH 覆盖」。
   */
  readonly voice: Readonly<Record<string, unknown>> | null;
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
  /** `'manual'` = 作者自己记的；`'sequel'` = 从原文推断出来的待确认草稿。 */
  readonly origin: 'manual' | 'sequel';
  /** 未确认的续写草稿不参与注入与提醒，避免把模型的猜测当既定事实。 */
  readonly confirmed: boolean;
}

/** 一条待确认的线索草稿（续写分析产出）。 */
export interface ForeshadowDraftInput {
  readonly label: string;
  readonly setChapterNo?: number | null;
  readonly plannedPayoffChapterNo?: number | null;
  readonly notes?: string | null;
  /** 省略即 `'sequel'`：这个入口存在的意义就是落地机器抽出来的草稿。 */
  readonly origin?: 'manual' | 'sequel';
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

/**
 * 圣经版本复制后的「旧 id → 新 id」映射（S-07）。
 *
 * 为什么需要：`story_bible` 的写操作不是原地更新，而是复制出一整本新版本——
 * 四张子表每一行都拿到新 uuid。界面手里那份 id 在 PATCH 的一瞬间全部过期，
 * 连续改两个字段就会 409。以前只能回一句「请重新加载」，现在调用方拿这张表原地换掉即可。
 *
 * 四个键恒存在（没有该实体时为空对象），便于前端无条件遍历。
 */
export type BibleIdMap = Readonly<Record<BibleEntity, Readonly<Record<string, string>>>>;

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

/** L1 卷纲 `payload.volumes` 里的一条章节归属区间。 */
export interface OutlineVolumeRange {
  readonly no: number;
  readonly chapterFrom: number;
  readonly chapterTo: number;
}

export interface MaterializedChapterRecord {
  readonly id: string;
  readonly chapterNo: number;
  readonly title: string | null;
  readonly volumeNo: number;
  readonly orderIndex: number;
}

export interface MaterializeChaptersResult {
  readonly workId: string;
  readonly outlineId: string;
  /**
   * 章纲总条数与新建数是两个数，作者要的是「30 条章纲里新补了 12 章」；
   * 只给 created 就无法说明其余的章为什么没建（已存在）。
   */
  readonly outlineChapterCount: number;
  readonly created: readonly MaterializedChapterRecord[];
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

// ── 仿写：融合方案（批次 D）────────────────────────────────────────────
/** 一本书在一份方案里承担的角色。`avoid` = 明确要避开的标志物。 */
export type FusionRole = 'style' | 'structure' | 'world' | 'character' | 'tone' | 'avoid';

export interface FusionPlanRole {
  readonly refId: string;
  readonly refTitle: string;
  readonly role: FusionRole;
  /** 0–100 的整数权重；一份方案里只能有一本 style，且它应是最高的那本。 */
  readonly weight: number;
}

export interface FusionPlanItem {
  readonly ordinal: number;
  readonly orientation: 'style' | 'structure' | 'world';
  readonly name: string;
  readonly oneLiner: string;
  readonly roles: readonly FusionPlanRole[];
  /** 借鉴的**维度**（如「三卷式递进揭露」），不是情节。 */
  readonly keep: readonly string[];
  /** 必须避开的原书标志（专名、标志性桥段、口头禅句式）。 */
  readonly avoid: readonly string[];
  readonly transplant: {
    readonly genre: string | null;
    readonly worldRules: readonly string[];
    readonly characterFunctions: readonly string[];
  };
  readonly readerPromise: string;
  readonly differentiators: readonly string[];
  readonly recommendedStrength: 'light' | 'medium' | 'heavy';
  readonly riskNotes: readonly string[];
}

export interface FusionPlanRecord {
  readonly id: string;
  readonly workId: string;
  readonly prompt: string;
  readonly source: Record<string, unknown>;
  readonly plans: readonly FusionPlanItem[];
  readonly status: 'proposed' | 'adopted' | 'expired';
  readonly selectedOrdinal: number | null;
  readonly taskId: string | null;
  readonly adoptedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateFusionPlanInput {
  readonly workId: string;
  readonly prompt: string;
  readonly source?: Record<string, unknown>;
}

export interface UpdateFusionPlanInput {
  readonly plans?: readonly FusionPlanItem[];
  readonly source?: Record<string, unknown>;
  readonly taskId?: string | null;
}

/** 一份被截掉/未参与的书：仿写的"选了 5 本实际融合 3 本"必须让作者看得见。 */
export interface FusionRefExclusion {
  readonly refId: string;
  readonly title: string;
  readonly reason: 'not_ready' | 'not_participating' | 'over_ref_count';
  readonly hint: string;
}

// ── 大纲查资料（FR-24 / ADR-25；迁移 0053）─────────────────────────────
export type ResearchBatchStatus = 'pending' | 'adopted' | 'expired';

/** 一条搜索结果（只取摘要，不抓正文页）；idx 是批内 0 基序号，供简报 fact 引用。 */
export interface ResearchItemRecord {
  readonly id: string;
  readonly batchId: string;
  readonly idx: number;
  readonly query: string;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  /** 作者裁决保留与否（默认 true）；采纳时只留仍有 kept 来源的 fact。 */
  readonly kept: boolean;
  readonly createdAt: Date;
}

/** 写入一条搜索结果（批量插入时用；id/createdAt 由库生成）。 */
export interface ResearchItemInput {
  readonly idx: number;
  readonly query: string;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface ResearchBatchRecord {
  readonly id: string;
  readonly workId: string;
  readonly taskId: string | null;
  readonly provider: string;
  /** 合并去重后的查询串（模型推导 + 作者手写）。 */
  readonly queries: readonly string[];
  /** 蒸馏后的简报；未蒸馏为 null。 */
  readonly brief: ResearchBrief | null;
  /** 复用指纹；未计算为 null。 */
  readonly fingerprint: string | null;
  readonly status: ResearchBatchStatus;
  readonly adoptedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateResearchBatchInput {
  readonly workId: string;
  readonly provider: string;
  readonly queries: readonly string[];
  readonly fingerprint?: string | null;
  readonly taskId?: string | null;
}

export interface UpdateResearchBatchInput {
  readonly brief?: ResearchBrief | null;
  readonly queries?: readonly string[];
  readonly fingerprint?: string | null;
  readonly taskId?: string | null;
}

/**
 * 搜索提供方配置的安全视图：**永不回 key_cipher 明文**（ADR-13，与模型 Key 同纪律），
 * 只回 hasKey + last4 供界面展示「已配置 ****1234」。
 */
export interface ResearchProviderRecord {
  readonly provider: string;
  readonly hasKey: boolean;
  readonly keyLast4: string | null;
  readonly config: Record<string, unknown>;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

// ── 大纲核实模式（FR-24.1 二期；迁移 0054）─────────────────────────────
export type VerificationStatus = 'running' | 'done';

/** 一条核实取证来源；idx 是批内 0 基序号，供 finding.sourceIdx 引用。 */
export interface VerificationItemRecord {
  readonly id: string;
  readonly verificationId: string;
  readonly idx: number;
  readonly query: string;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly createdAt: Date;
}

/** 写入一条核实取证（批量插入时用）。 */
export interface VerificationItemInput {
  readonly idx: number;
  readonly query: string;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

/** 一条核实发现：模型判定 + 作者裁决（decision 纯标记，不自动改纲）。 */
export interface VerificationFindingRecord extends VerificationFinding {
  readonly decision: VerifyDecision | null;
}export interface VerificationRecord {
  readonly id: string;
  readonly workId: string;
  readonly taskId: string | null;
  readonly outlineId: string | null;
  readonly provider: string;
  readonly assertions: readonly VerificationAssertion[];
  /** 核实发现；模型未跑完为 null。 */
  readonly findings: readonly VerificationFindingRecord[] | null;
  readonly status: VerificationStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateVerificationInput {
  readonly workId: string;
  readonly provider: string;
  readonly outlineId?: string | null;
  readonly taskId?: string | null;
}

export interface UpdateVerificationInput {
  readonly assertions?: readonly VerificationAssertion[];
  readonly findings?: readonly VerificationFindingRecord[] | null;
  readonly status?: VerificationStatus;
  readonly taskId?: string | null;
}

/** 逐条裁决输入：assertionId 必须存在于 findings，decision 必须合法。 */
export interface VerificationDecisionInput {
  readonly assertionId: string;
  readonly decision: VerifyDecision;
}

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
  /**
   * 标记作品为续写并记下来源（`origin_kind='sequel'`）。
   *
   * 不看 row_version：这是「刚落地完正文」的后续动作，中间没有任何人工编辑窗口，
   * 拿乐观锁卡自己没意义，反而会让桥接成功后因为版本号变化而丢掉来源标记。
   */
  setWorkSequelSource(workId: string, source: SequelSourceRecord): Promise<WorkDetailRecord | null>;
  /** 作品自有正文的章号事实（续写章号偏移与幂等落地的依据）。 */
  getManuscriptSummary(workId: string): Promise<ManuscriptSummaryRecord>;
  /**
   * 最后一章有正文的结尾片段（续写的文风基准）。
   *
   * 取 `current_version_id` 那一版而不是 `adopted_version_id`：作者刚改完的口吻
   * 就是要接的那一句，定稿版可能已经落后一次回退。
   */
  getManuscriptTail(workId: string, maxChars: number): Promise<string | null>;
  /**
   * 写逐章梗概（`chapter_summaries`，level='chapter'）。
   *
   * 这张表在 v1 就有、生成期的 `summary` 段一直在读它（`getRecentSummaries`），
   * 但**全仓此前没有任何写入方**——所以那一段对所有作品都是空的。
   * 续写必须先有梗概（判坑与账本的输入），顺手把这个空段位的口子补上。
   * 同一章重复写 = 覆盖（`chapter_id` 是主键），续跑因此安全。
   */
  saveChapterSummaries(
    workId: string,
    items: readonly {
      readonly chapterNo: number;
      readonly summary: string;
      readonly wordCount?: number | null;
      readonly keyEvents?: unknown;
    }[],
  ): Promise<{
    readonly written: number;
    /** 本作品没有这些章号（外键会炸，必须让调用方看见）。 */
    readonly missingChapterNos: readonly number[];
    /** 梗概为空/全空白的条数：模型给了一章空摘要不等于这章不存在。 */
    readonly blankSkipped: number;
  }>;
  /**
   * 续写分析的章级输入：还没有梗概、且有正文的章（按章号升序）。
   *
   * 只看「没有梗概」而不看「有没有分析过」：删掉一条梗概就该重抽那一章，
   * 用游标判断会让作者的手工修正永远不被覆盖。
   */
  listChaptersWithoutSummaries(
    workId: string,
    limit: number,
  ): Promise<readonly { chapterNo: number; title: string | null; body: string }[]>;
  /** 记续写分析的游标与账本快照（游标只前进，不回退）。 */
  setSequelProgress(
    workId: string,
    progress: { readonly analyzedChapterNo: number; readonly recap?: Record<string, unknown> | null },
  ): Promise<WorkDetailRecord | null>;
  /** 按章号区间取梗概（续写分析分批喂模型用）。 */
  listChapterSummaries(
    workId: string,
    input: { readonly fromChapterNo?: number; readonly limit?: number },
  ): Promise<readonly { chapterNo: number; summary: string }[]>;
  /**
   * 已有梗概的章数。
   *
   * 不能拿 `listChapterSummaries` 的长度代替：那条查询有 200 条上限，
   * 400 章的书会永远显示「已扫 200/400」，与「待补」那一行自相矛盾。
   */
  countChapterSummaries(workId: string): Promise<number>;
  /** 还差梗概的章数（>0 就还能再跑一轮）。同上，必须由 COUNT 给出。 */
  countChaptersWithoutSummaries(workId: string): Promise<number>;
  /**
   * 批量写入时间线事实：只产**一个**圣经版本，按 (chapter_no, event) 去重。
   *
   * 续写的前情账本就是「不可推翻的既成事实 + 出处章号」，
   * `bible_timeline` 的列形状（label / chapter_no / event / characters_json）与它一一对应，
   * 不该为它再造一张表。
   */
  createBibleTimelineFacts(
    workId: string,
    facts: readonly { readonly chapterNo: number | null; readonly event: string }[],
  ): Promise<{ bible: BibleRecord; created: number; skipped: number }>;
  setWorkArchived(id: string, archived: boolean): Promise<WorkDetailRecord>;
  /**
   * 真删除作品：物理删 works 行，关联数据由外键 ON DELETE CASCADE 级联清除（不可恢复）。
   * 参考书是库级共享资产（refs 不带 work_id），只有 work_refs 挂载关系随之删除，
   * 书 / 向量 / 文件一律保留——删书走 DELETE /refs/:id。
   * events / usage_ledger 的 work_id 由 SET NULL 保留审计与用量痕迹。
   * 返回的快照让调用方在作品行消失后仍能清理远端记忆文件。
   */
  deleteWork(id: string, expectedRowVersion: number): Promise<WorkDeleteSnapshot>;

  getWorkSettings(workId: string): Promise<WorkSettingsRecord | null>;
  /** 流水线配置（S2-AI-06）：原样存取 JSON，结构校验在 ai-engine。 */
  getPipeline(workId: string): Promise<Record<string, unknown> | null>;
  putPipeline(workId: string, config: Record<string, unknown> | null): Promise<void>;
  updateWorkSettings(workId: string, patch: UpdateWorkSettingsPatch): Promise<WorkSettingsRecord>;
  /**
   * 写入/清空作品文风基线（D2）。
   *
   * 单独一个口子而不是并进 `updateWorkSettings`：这是**派生缓存**，
   * 只能由 rebuild 流程按章重算，不能让界面 PATCH 进来（否则等于让作者手填分位数）。
   */
  putWorkStyleBaseline(workId: string, baseline: WorkStyleBaselineRecord | null): Promise<void>;
  /** 盲评（S-04）：一次判断落一行；同一 pair 允许多次评分（重测 κ 需要）。 */
  saveQaRating(input: SaveQaRatingInput): Promise<QaRatingRecord>;
  listQaRatings(workId: string, input?: { readonly limit?: number }): Promise<readonly QaRatingRecord[]>;

  /** D3 个人词表：回炼任务批量落候选（同 (work_id, phrase) 累计证据、不改 status）。 */
  upsertPersonalLexiconProposals(
    workId: string,
    items: readonly UpsertPersonalLexiconInput[],
  ): Promise<{ inserted: number; updated: number }>;
  listPersonalLexicon(
    workId: string,
    input?: { readonly status?: 'proposed' | 'confirmed' | 'dismissed' },
  ): Promise<readonly PersonalLexiconRecord[]>;
  /** 作者一键裁决：确认（参与门禁）或驳回（不再提示）。短语不存在时静默跳过。 */
  setPersonalLexiconStatus(
    workId: string,
    phrases: readonly string[],
    status: 'confirmed' | 'dismissed',
  ): Promise<{ updated: number }>;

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
  /**
   * 参考书各章的字符区间（`role='content'`，按 idx 升序，一次取全）。
   *
   * 续写桥接要按区间切原文落进作品，而 `listRefChapters` 是分页的标题清单——
   * 落地一本 500 章的书不能翻 500 次页。
   */
  listRefChapterSpans(refId: string): Promise<readonly RefChapterSpanRecord[]>;
  /**
   * 无档案时的 L3 文风样本候选：从参与的书里**按位置均匀**取原文块（只取 `role='content'` 的章）。
   *
   * 为什么不复用生成期召回：召回是按本章剧情挑的「情节材料」，而 L3 是声线锚点——
   * 两段用同一批块只会让同一段正文在上下文里出现两次，白占预算。均匀取样还带来一个好处：
   * 每章的样本稳定不变，前缀缓存不用每章重建。
   */
  listRefStyleChunks(
    refIds: readonly string[],
    input?: { readonly perRef?: number; readonly minChars?: number },
  ): Promise<readonly RefStyleChunkRecord[]>;

  // ── 参考书书籍画像（0052）─────────────────────────────────────────────
  /**
   * 画像取样材料：书名 + 均匀抽样的章节标题 + 位置均匀的 5 段正文节选。
   * 书不存在返回 null；正文极少（没有 ≥120 字的块）时 excerpts 可为空数组。
   */
  getRefProfileSource(refId: string): Promise<RefProfileSourceRecord | null>;
  /** 读取一条画像（不带向量本体）；没有画像返回 null。 */
  getRefProfile(refId: string): Promise<RefProfileRecord | null>;
  /** 写入/覆盖一条画像（upsert；`embedded_at` 一并刷新）。 */
  upsertRefProfile(
    refId: string,
    input: {
      readonly profileText: string;
      readonly embedding: readonly number[];
      readonly dim: number;
      readonly modelId: string | null;
      readonly sourceHash: string;
    },
  ): Promise<void>;
  /** ready 但还没有当前模型画像的书（存量补齐的待办清单，按导入序）。 */
  listRefsNeedingProfile(
    modelId: string | null,
    limit: number,
  ): Promise<readonly { readonly id: string; readonly title: string }[]>;
  /**
   * 书籍画像推荐扫描：精确余弦（无索引，毫秒级），只取 ready、未挂载到
   * `excludeWorkId`（传 null 不做挂载过滤）、且不在 `excludeRefIds`（续写源书等）里的书，
   * 且画像必须属于当前嵌入模型（`modelId` 传 null = 只匹配哈希/未登记模型的画像）。
   */
  searchRefProfiles(input: {
    readonly embedding: readonly number[];
    readonly modelId: string | null;
    readonly excludeWorkId: string | null;
    readonly excludeRefIds: readonly string[];
    readonly limit: number;
  }): Promise<readonly RefProfileHitRecord[]>;
  /** 画像建设进度计数（对当前模型口径）。 */
  getRefProfileCounts(modelId: string | null): Promise<RefProfileCountsRecord>;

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

  /**
   * 确认/撤回某一版档案（PRD §9.2「档案生成完成 → 用户校正」里那个"校正完"的动作）。
   * `confirmed` 这个值在表上存在很久了，但此前全仓没有写入方，
   * 所以作品状态机的 draft→planning 永远进不去。
   */
  setArchiveStatus(archiveId: string, status: 'draft' | 'confirmed'): Promise<ArchiveRecord | null>;

  /** 作品状态机守卫要的事实；一条查询取回，避免运行时逐张表试。 */
  getWorkStateFacts(workId: string): Promise<WorkStateFactsRecord>;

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
  /**
   * 写入角色声音指纹（D4）：**原地更新派生缓存，不复制圣经版本**。
   *
   * 声音是从正文统计出来的派生数据，不是作者写的内容。走 `updateBibleEntity`
   * 会让每次重建都克隆一整本圣经、把界面手里的 id 全部作废，而重建是可以在
   * 后台反复发生的事。因此单开一条通道，只动 `voice_json`。
   *
   * 传 `voice: null` 表示清空（台词样本掉到阈值以下时该人物的卡应当消失，
   * 留着一张旧卡会继续按过时的腔调注入提示词）。
   */
  putCharacterVoices(
    workId: string,
    voices: readonly { readonly characterId: string; readonly voice: Readonly<Record<string, unknown>> | null }[],
  ): Promise<{ updated: number }>;
  /**
   * 改一条圣经条目。**每次编辑都会复制出一整本新圣经**，所以四张子表所有行的 id 都会变；
   * 返回值里的 `idMap` 就是「旧 id → 新 id」，让界面能继续用手里那份 id（S-07）。
   * 传旧版本的 id 会 409（提示用 idMap 换新）。
   */
  updateBibleEntity(
    workId: string,
    entity: BibleEntity,
    entityId: string,
    patch: Record<string, unknown>,
  ): Promise<{ bible: BibleRecord; entity: Record<string, unknown>; idMap: BibleIdMap }>;
  /** 新增圣经条目：同样复制出新版本，新条目只存在于新版本中（其余行 id 也全变，见 `idMap`）。 */
  createBibleEntity(
    workId: string,
    entity: BibleEntity,
    input: Record<string, unknown>,
  ): Promise<{ bible: BibleRecord; entity: Record<string, unknown>; idMap: BibleIdMap }>;
  /**
   * 批量写入线索草稿：**只产一个圣经版本**（逐条 `createBibleEntity` 会一条克隆一版）。
   *
   * 按 label 去重是幂等的关键：续写分析可以重跑，同一句「灯笼上刻的字没解释」
   * 第二次扫到不能再多出一条，否则线索板会被同一条刷屏。
   */
  createBibleForeshadowDrafts(
    workId: string,
    items: readonly ForeshadowDraftInput[],
  ): Promise<{ bible: BibleRecord; created: number; skipped: number }>;
  /**
   * 批量确认线索草稿：**只产一个圣经版本**。
   *
   * 逐条走 `updateBibleEntity` 会每确认一条就克隆一整本圣经，而且克隆出来的行是新 id——
   * 第二条确认拿到的 id 已经不在最新版本里，必然 409（与实体提案「批量批准只产一版」同一教训）。
   * 不传 `ids` = 确认当前版本里全部未确认的草稿。
   */
  confirmBibleForeshadows(
    workId: string,
    input?: { readonly ids?: readonly string[] | null },
  ): Promise<{ bible: BibleRecord; confirmed: number }>;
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
  /**
   * 把已确认 L2 章纲落成 planned 章节。
   *
   * 幂等：只补缺失章号，已有章节（含正文与软删）一律不动，所以重复点、改纲后重跑都安全。
   * 卷号取已确认 L1 的 volumes 区间，落在所有区间之外时归第 1 卷。
   */
  materializeChaptersFromOutline(outlineId: string): Promise<MaterializeChaptersResult>;
  /**
   * 往已确认的 L2 章纲**补插缺失章号**（章纲补缺，2026-11-08）。
   *
   * 幂等：`ON CONFLICT (outline_id, chapter_no) DO NOTHING`——已存在的章纲一律不动，
   * 所以并发补缺/重复执行都安全。只改 outline_chapters，不动 outlines 记录本身
   * （不产生新版本、不影响已写章节的绑定）。
   * @returns 实际插入的章数（0 = 全都有了，调用方据此判定无需物化）。
   */
  appendOutlineChapters(outlineId: string, chapters: readonly OutlineChapterInput[]): Promise<number>;
  /**
   * 确认 L2 之后的级联同步（改纲的真后果，PRD §9.1 第 7 步「更新后续章纲 → 继续」）。
   *
   * 做三件事，顺序不能换（先比内容再改绑，否则旧的对照物就没了）：
   * ① 已有正文的章，若它当初绑的那条章纲在新 L2 里**内容不同或已不存在** → 标脏，
   *    原因码 `outline_changed`；② 绑到失效章纲的章把绑定清空，界面据此显示「无生效章纲」；
   *    ③ 其余章按章号改绑到新 L2 的章纲条目（不改状态、不重写正文）。
   * 幂等：同一份已确认 L2 再跑一次，①②③ 都是 0 行。
   */
  syncChaptersWithConfirmedOutline(workId: string): Promise<OutlineCascadeResult>;
  /**
   * 新一轮档案抽取开始时，把上一轮还没裁决的实体提案作废（`expired`）。
   * `entity_proposals` 有 UNIQUE (work_id, kind, name)，抽取是 UPSERT：
   * 同名实体会被新一轮覆盖，但**这一轮没再抽出的旧实体**会永远挂在 pending，
   * 作者照着已经不再成立的证据点「批准」，就把脏设定写进圣经了。
   */
  expirePendingEntityProposals(workId: string): Promise<{ expired: number }>;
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

  /** 仿写：新建一批融合方案（三取向各一份，由上层逐份生成后整体写回）。 */
  createFusionPlan(input: CreateFusionPlanInput): Promise<FusionPlanRecord>;
  getFusionPlan(id: string): Promise<FusionPlanRecord | null>;
  /** 本作品最近一批方案（无论状态），界面上「已经选过哪案」靠它。 */
  getLatestFusionPlan(workId: string): Promise<FusionPlanRecord | null>;
  /** 当前生效的方案（`work_settings.fusion_plan_id` 指向的那一批）；没选过为 null。 */
  getAdoptedFusionPlan(workId: string): Promise<FusionPlanRecord | null>;
  updateFusionPlan(id: string, input: UpdateFusionPlanInput): Promise<FusionPlanRecord>;
  /** 把同作品其它待选方案置 expired（除 exceptId）。 */
  expireFusionPlans(workId: string, exceptId: string): Promise<number>;
  /**
   * 采用一份方案：同一事务里 `fusion_plans.status='adopted'` +
   * `work_settings.fusion_plan_id` 指过去 + 建议强度落 `imitation_strength`。
   *
   * 返回 `previousPlanId`：换方案是**作品级**变更，界面要能说清"原来生效的是哪一批已被替换"。
   * 已采用/已过期/ordinal 不存在一律 `StateConflictError`（重复点按钮不该产出两次生效）。
   */
  adoptFusionPlan(
    id: string,
    ordinal: number,
    patch: { readonly imitationStrength?: 'light' | 'medium' | 'heavy' | null },
  ): Promise<{ plan: FusionPlanRecord; previousPlanId: string | null; settings: WorkSettingsRecord }>;
  /** 放弃这批方案（待选 → expired）；已生效的不能放弃，只能换一批。 */
  discardFusionPlan(id: string): Promise<FusionPlanRecord>;

  /** 大纲查资料（FR-24）：新建一批（pending），同作品旧未采纳批由上层置 expired。 */
  createResearchBatch(input: CreateResearchBatchInput): Promise<ResearchBatchRecord>;
  getResearchBatch(id: string): Promise<ResearchBatchRecord | null>;
  /** 本作品最近一批（无论状态），界面回显正在跑/刚跑完的那一批。 */
  getLatestResearchBatch(workId: string): Promise<ResearchBatchRecord | null>;
  /** 当前生效的简报批（最新 adopted）；注入大纲只认它，没采纳过为 null。 */
  getAdoptedResearchBatch(workId: string): Promise<ResearchBatchRecord | null>;
  /** 复用判定：同作品、同指纹、已采纳的那一批；没有为 null。 */
  getAdoptedResearchBatchByFingerprint(
    workId: string,
    fingerprint: string,
  ): Promise<ResearchBatchRecord | null>;
  updateResearchBatch(id: string, input: UpdateResearchBatchInput): Promise<ResearchBatchRecord>;
  /** 把同作品其它未采纳批置 expired（除 exceptId）；新批触发时收口。 */
  expireResearchBatches(workId: string, exceptId: string): Promise<number>;
  /** 批量插入搜索结果（idx 批内唯一）；返回落库后的完整 items。 */
  addResearchItems(batchId: string, items: readonly ResearchItemInput[]): Promise<readonly ResearchItemRecord[]>;
  listResearchItems(batchId: string): Promise<readonly ResearchItemRecord[]>;
  /** 批量裁决 keep/discard（按 idx 定位）；全有或全无，任一 idx 不存在抛 StateConflictError。 */
  decideResearchItems(
    batchId: string,
    decisions: readonly { readonly idx: number; readonly kept: boolean }[],
  ): Promise<readonly ResearchItemRecord[]>;
  /**
   * 采纳：pending → adopted + adopted_at，同作品其它 pending 置 expired。
   * 重复采纳/已过期抛 StateConflictError。简报内容由上层 buildBrief 重建后先 update 再 adopt。
   */
  adoptResearchBatch(id: string): Promise<ResearchBatchRecord>;

  /** 搜索提供方配置（KeyVault 加密）；接口只回安全视图，不回明文。 */
  getResearchProvider(provider: string): Promise<ResearchProviderRecord | null>;
  listResearchProviders(): Promise<readonly ResearchProviderRecord[]>;
  upsertResearchProvider(input: {
    readonly provider: string;
    readonly keyCipher?: string | null;
    readonly keyLast4?: string | null;
    readonly config?: Record<string, unknown>;
  }): Promise<ResearchProviderRecord>;

  // ── 大纲核实（FR-24.1；迁移 0054）─────────────────────────────────
  createVerification(input: CreateVerificationInput): Promise<VerificationRecord>;
  getVerification(id: string): Promise<VerificationRecord | null>;
  /** 同作品最新一次核实（UI 面板展示用）；没有为 null。 */
  getLatestVerification(workId: string): Promise<VerificationRecord | null>;
  updateVerification(id: string, input: UpdateVerificationInput): Promise<VerificationRecord>;
  /** 批量插入取证来源（事务里校验核实批存在，错则整批拒绝）。 */
  addVerificationItems(verificationId: string, items: readonly VerificationItemInput[]): Promise<readonly VerificationItemRecord[]>;
  listVerificationItems(verificationId: string): Promise<readonly VerificationItemRecord[]>;
  /**
   * 逐条裁决（apply/ignore/waive）：事务 + FOR UPDATE，任一 assertionId 不在
   * findings 里 → 整批 409 零副作用（与 decideResearchItems 同口径）。
   */
  decideVerificationFindings(
    verificationId: string,
    decisions: readonly VerificationDecisionInput[],
  ): Promise<readonly VerificationFindingRecord[]>;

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
