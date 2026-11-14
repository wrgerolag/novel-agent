/**
 * 创作域 PG 实现的「映射层」（P1-C C4）：Row 接口、行映射函数、列白名单与纯工具。
 *
 * 为什么单独成文件：pg-store.ts 原本 5077 行里约三分之一是与 SQL 执行无关的纯映射代码；
 * 本文件由 TS 编译器 API 按顶层语句逐字切分（tmp/c4-split-v5.ts，拼回校验 + 逐行清单比对），
 * SQL 执行层（含引用映射函数的 SQL 助手）留在 pg-store.ts。
 * 改映射函数与改 SQL 从此不挤同一个 review diff。
 */
'use strict';

import {
  StateConflictError,
} from '../repository/errors';
import type {
  ArchiveCharacterRecord,
  ArchiveRecord,
  ArchiveRelationRecord,
  ArchiveStyleRecord,
  ArchiveWorldRecord,
  BibleEntity,
  EntityProposalRecord,
  ExtractionRunRecord,
  ExtractionStepRecord,
  FusionPlanItem,
  FusionPlanRecord,
  LibraryRefRecord,
  MaterialRecord,
  OutlineCandidate,
  OutlineCandidateBatchRecord,
  OutlineChapterRecord,
  OutlineChangeChapter,
  OutlineChangeRecord,
  OutlineRecord,
  OutlineVolumeRange,
  RefListRecord,
  ResearchBatchRecord,
  ResearchItemRecord,
  ResearchProviderRecord,
  VerificationFindingRecord,
  VerificationItemRecord,
  VerificationRecord,
  SequelSourceRecord,
  QaRatingRecord,
  PersonalLexiconRecord,
  WorkDetailRecord,
  WorkListRecord,
  WorkSettingsRecord,
  WorkStyleBaselineRecord,
} from './types';
import type {
  ResearchBrief,
} from '@novel/shared-types';
import {
  VERIFY_DECISIONS,
  VERIFY_VERDICTS,
  type VerificationAssertion,
  type VerifyDecision,
  type VerifyVerdict,
} from '@novel/shared-types';
/**
 * 创作域 PG 实现（S1-API-01）。
 *
 * 设计约束：
 * - 所有 SQL 参数化；动态列只来自本文件的白名单（不拼用户输入）；
 * - 大纲/档案的「保存新版本」一律插入新行，旧行保留（FR-04/FR-09 的回退依赖）；
 * - 分页 keyset（时间 + id / idx），不 OFFSET（2000 章时 OFFSET 会线性变慢）。
 */
'use strict';

export function encodeCursor(parts: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): readonly string[] | null {
  if (cursor === undefined || cursor === '') return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed)) return null;
    return parsed.map((item: unknown) => String(item));
  } catch {
    return null;
  }
}

export function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * pgvector 文本字面量（`'[0.1,0.2,...]'`），与 ai-engine 的 `toVectorLiteral` 同一条纪律：
 * 非有限值立即失败、量化到 6 位小数（halfvec 只有约 3 位有效数字，更长只会膨胀 INSERT 文本）。
 * storage 不能反向依赖 ai-engine，这里落一份同口径实现。
 */
export function toPgVectorLiteral(values: readonly number[]): string {
  if (values.length === 0) throw new StateConflictError('ref_profiles', '向量维度为 0（嵌入提供者没有返回向量）');
  const parts: string[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value === undefined || !Number.isFinite(value)) {
      throw new StateConflictError('ref_profiles', `向量第 ${String(i)} 维不是有限数：${String(value)}`);
    }
    parts.push(String(Math.round(value * 1_000_000) / 1_000_000));
  }
  return `[${parts.join(',')}]`;
}

/**
 * 取 L1 卷纲 payload 里的章节归属区间。
 *
 * 模型写的 payload 缺字段、把区间写成字符串、chapterTo 比 chapterFrom 小都是常态，
 * 所以只保留三个数都能用的那条，其余静默丢掉：宁可全归第 1 卷，也不让建章整件事失败。
 */
export function parseOutlineVolumes(payload: unknown): readonly OutlineVolumeRange[] {
  const raw =
    typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).volumes
      : undefined;
  if (!Array.isArray(raw)) return [];
  const ranges: OutlineVolumeRange[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const volume = item as Record<string, unknown>;
    const no = numOrNull(volume.no);
    const chapterFrom = numOrNull(volume.chapterFrom);
    const chapterTo = numOrNull(volume.chapterTo);
    if (no === null || chapterFrom === null || chapterTo === null) continue;
    if (no < 1 || chapterFrom < 1 || chapterTo < chapterFrom) continue;
    ranges.push({
      no: Math.trunc(no),
      chapterFrom: Math.trunc(chapterFrom),
      chapterTo: Math.trunc(chapterTo),
    });
  }
  return ranges.sort((a, b) => a.no - b.no);
}

/** 章号落在哪一卷；区间重叠时取靠前的一卷，落在所有区间之外归第 1 卷。 */
export function resolveVolumeNo(
  chapterNo: number,
  volumes: readonly OutlineVolumeRange[],
): number {
  for (const volume of volumes) {
    if (chapterNo >= volume.chapterFrom && chapterNo <= volume.chapterTo) return volume.no;
  }
  return 1;
}

// ── 行映射 ────────────────────────────────────────────────────────────────

export interface WorkRow extends Record<string, unknown> {
  id: string;
  title: string;
  genre: string | null;
  status: string;
  pov: string | null;
  target_length: number | null;
  row_version: number;
  /** 由 LEFT JOIN LATERAL 现算的别名（works 上已无缓存列，见迁移 0050）。 */
  word_count: number;
  chapter_count: number;
  cover_json: unknown;
  origin_kind: string;
  sequel_source_json: unknown;
  sequel_analyzed_chapter_no: number;
  sequel_recap_json: unknown;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  /** 仅 listWorks 的 join 带出（作品库列表展示创作口径）；detail 路径为 undefined。 */
  style_preset?: string | null;
  beat_mode?: string | null;
}

/**
 * 作品字数/章数一律现算：`chapters.word_count` 在每次落稿时维护，章数就是 chapters 行数，
 * 聚合走 chapters_work_order_idx (work_id, order_index)。works 上原有过两个缓存列，
 * 但全仓没有写入方，作品库因此长期显示 0 字 0 章（迁移 0050 把列删了）。
 * 这两段 SQL 是唯一的取数口径，任何返回作品的查询都必须带上它们。
 */
export const WORK_STATS_COLUMNS =
  'coalesce(stats.chapter_count, 0)::int AS chapter_count, coalesce(stats.word_count, 0)::int AS word_count';
export const WORK_STATS_JOIN = `LEFT JOIN LATERAL (
    SELECT count(*)::int AS chapter_count, coalesce(sum(c.word_count), 0)::int AS word_count
      FROM chapters c
     WHERE c.work_id = w.id AND c.deleted_at IS NULL
   ) stats ON true`;
export const WORK_DETAIL_COLUMNS = `w.id, w.title, w.genre, w.status, w.pov, w.target_length, w.row_version,
           ${WORK_STATS_COLUMNS}, w.cover_json, w.origin_kind, w.sequel_source_json,
           w.sequel_analyzed_chapter_no, w.sequel_recap_json, w.created_at, w.updated_at, w.deleted_at`;

/**
 * JSONB 里的续写来源不能直接当可信对象用：手改过库、或旧版本写过别的形状时，
 * 界面拿到的就是 undefined。这里只认「kind 与两个 id 至少一个对得上」，其余给 null
 * ——null 的意思是「来源不可追溯」，比拿着半截数据算章号偏移安全。
 */
export function toSequelSource(value: unknown): SequelSourceRecord | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const refId = typeof raw['refId'] === 'string' ? raw['refId'] : null;
  const importId = typeof raw['importId'] === 'string' ? raw['importId'] : null;
  const kind = raw['kind'] === 'import' && importId !== null ? 'import' : raw['kind'] === 'ref' && refId !== null ? 'ref' : null;
  if (kind === null) return null;
  const num = (item: unknown): number => (Number.isFinite(Number(item)) ? Math.trunc(Number(item)) : 0);
  return {
    kind,
    refId,
    importId,
    sourceTitle: typeof raw['sourceTitle'] === 'string' ? raw['sourceTitle'] : '',
    chapterCount: num(raw['chapterCount']),
    maxChapterNo: num(raw['maxChapterNo']),
    totalWords: num(raw['totalWords']),
    materializedAt: typeof raw['materializedAt'] === 'string' ? raw['materializedAt'] : '',
  };
}

export const toWorkDetail = (row: WorkRow): WorkDetailRecord => ({
  id: row.id,
  title: row.title,
  genre: row.genre,
  status: row.status,
  pov: row.pov,
  targetLength: row.target_length,
  rowVersion: row.row_version,
  wordCount: row.word_count,
  chapterCount: row.chapter_count,
  cover: row.cover_json,
  originKind: row.origin_kind === 'sequel' ? 'sequel' : 'new',
  sequelSource: toSequelSource(row.sequel_source_json),
  sequelAnalyzedChapterNo: Number.isFinite(row.sequel_analyzed_chapter_no) ? row.sequel_analyzed_chapter_no : 0,
  sequelRecap:
    row.sequel_recap_json !== null && typeof row.sequel_recap_json === 'object' && !Array.isArray(row.sequel_recap_json)
      ? (row.sequel_recap_json as Record<string, unknown>)
      : null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  deletedAt: row.deleted_at,
});

export const toWorkList = (row: WorkRow): WorkListRecord => ({
  id: row.id,
  title: row.title,
  genre: row.genre,
  status: row.status,
  targetLength: row.target_length,
  wordCount: row.word_count,
  chapterCount: row.chapter_count,
  rowVersion: row.row_version,
  // work_settings 行由 createWork 保证存在；join 不到（异常数据）时按默认口径回显
  stylePreset: typeof row.style_preset === 'string' ? row.style_preset : null,
  beatMode: row.beat_mode === 'refined' ? 'refined' : 'direct',
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export interface SettingsRow extends Record<string, unknown> {
  work_id: string;
  ref_count: number;
  imitation_strength: WorkSettingsRecord['imitationStrength'];
  autonomy_mode: WorkSettingsRecord['autonomyMode'];
  auto_revise: boolean;
  embedding_mode: WorkSettingsRecord['embeddingMode'];
  fusion_plan_id: string | null;
  research_enabled: boolean;
  style_preset: string | null;
  /** C1 两段式生成档位（0066）：direct | refined。 */
  beat_mode: WorkSettingsRecord['beatMode'];
  /** S-12；老库迁移后默认 `{}`，读出来当"全按默认"。 */
  experiments?: Record<string, string> | null;
  /** D2；派生缓存，未建过为 null。形状见 `WorkStyleBaselineRecord`。 */
  style_baseline?: unknown;
  updated_at: Date;
}

export interface QaRatingRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  pair_id: string;
  left_ref: string;
  right_ref: string;
  winner: string;
  confidence: string;
  rater_id: string;
  duration_ms: number;
  left_label: string | null;
  right_label: string | null;
  left_score: number | null;
  right_score: number | null;
  created_at: Date;
}

export const toQaRating = (row: QaRatingRow): QaRatingRecord => ({
  id: row.id,
  workId: row.work_id,
  pairId: row.pair_id,
  leftRef: row.left_ref,
  rightRef: row.right_ref,
  winner: row.winner === 'left' || row.winner === 'right' ? row.winner : 'tie',
  confidence:
    row.confidence === 'low' || row.confidence === 'high' ? row.confidence : 'medium',
  raterId: row.rater_id,
  durationMs: row.duration_ms,
  leftLabel: row.left_label,
  rightLabel: row.right_label,
  leftScore: row.left_score,
  rightScore: row.right_score,
  createdAt: row.created_at,
});

export interface PersonalLexiconRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  phrase: string;
  tier: string;
  status: string;
  deleted_count: number;
  kept_count: number;
  sample_json: unknown;
  created_at: Date;
  updated_at: Date;
}

export const LEXICON_TIERS = ['zero', 'density', 'exempt'] as const;
export const LEXICON_STATUSES = ['proposed', 'confirmed', 'dismissed'] as const;

export const toPersonalLexicon = (row: PersonalLexiconRow): PersonalLexiconRecord => ({
  id: row.id,
  workId: row.work_id,
  phrase: row.phrase,
  tier: (LEXICON_TIERS as readonly string[]).includes(row.tier)
    ? (row.tier as PersonalLexiconRecord['tier'])
    : 'zero',
  status: (LEXICON_STATUSES as readonly string[]).includes(row.status)
    ? (row.status as PersonalLexiconRecord['status'])
    : 'proposed',
  deletedCount: row.deleted_count,
  keptCount: row.kept_count,
  samples: Array.isArray(row.sample_json)
    ? (row.sample_json as { chapterNo: number | null; excerpt: string }[])
    : [],
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const toSettings = (row: SettingsRow): WorkSettingsRecord => ({
  workId: row.work_id,
  refCount: row.ref_count,
  imitationStrength: row.imitation_strength,
  autonomyMode: row.autonomy_mode,
  autoRevise: row.auto_revise,
  embeddingMode: row.embedding_mode,
  fusionPlanId: row.fusion_plan_id ?? null,
  researchEnabled: row.research_enabled === true,
  stylePreset: row.style_preset ?? null,
  beatMode: row.beat_mode === 'refined' ? 'refined' : 'direct',
  experiments: row.experiments ?? {},
  styleBaseline: (row.style_baseline as WorkStyleBaselineRecord | null | undefined) ?? null,
  updatedAt: row.updated_at,
});

export interface RefRow extends Record<string, unknown> {
  id: string;
  title: string;
  excluded_chapters?: number;
  format: string;
  file_path: string;
  size_bytes: string;
  word_count: number;
  chapter_count: number;
  status: string;
  error_code: string | null;
  created_at: Date;
  participate: boolean;
}

/** 缺省参与上限（`work_settings` 行不存在时用）；与 PRD FR-05 的 1–10 同口径。 */
export const MAX_PARTICIPATING_REFS = 10;

export const toRef = (row: RefRow): RefListRecord => ({
  id: row.id,
  title: row.title,
  excludedChapters: Number(row.excluded_chapters ?? 0),
  format: row.format,
  filePath: row.file_path,
  sizeBytes: Number(row.size_bytes),
  wordCount: row.word_count,
  chapterCount: row.chapter_count,
  status: row.status,
  errorCode: row.error_code,
  createdAt: row.created_at,
  participate: row.participate,
});

/** 素材池行 = 书本体 + 挂载状态（`attached` / `work_count`）。 */
export const toLibraryRef = (row: RefRow & { attached: boolean; work_count: number }): LibraryRefRecord => ({
  ...toRef(row),
  attached: row.attached,
  workCount: Number(row.work_count),
});

export interface ArchiveRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  ref_id: string | null;
  version: number;
  source_kind: ArchiveRecord['sourceKind'];
  status: ArchiveRecord['status'];
  plot_summary: string | null;
  row_version: number;
  created_at: Date;
  updated_at: Date;
}

export interface ArchiveCharacterRow extends Record<string, unknown> {
  id: string;
  name: string;
  aliases_json: unknown;
  role: string | null;
  identity: string | null;
  traits: string | null;
  speech: string | null;
  first_chapter_no: number | null;
  confidence: string | null;
  evidence_json: unknown;
}
export interface ArchiveRelationRow extends Record<string, unknown> {
  id: string;
  from_name: string;
  relation: string;
  to_name: string;
  confidence: string | null;
  evidence_json: unknown;
}
export interface ArchiveWorldRow extends Record<string, unknown> {
  id: string;
  name: string;
  rule: string | null;
  taboo: string | null;
  evidence_json: unknown;
}
export interface ArchiveStyleRow extends Record<string, unknown> {
  avg_sentence_len: string | null;
  sentence_cv: string | null;
  dialogue_ratio: string | null;
  metaphor_density: string | null;
  idiom_density: string | null;
  pov: string | null;
  paragraph_rhythm: string | null;
  features_json: unknown;
  samples_json: unknown;
}

export const toArchiveCharacter = (row: ArchiveCharacterRow): ArchiveCharacterRecord => ({
  id: row.id,
  name: row.name,
  aliases: row.aliases_json,
  role: row.role,
  identity: row.identity,
  traits: row.traits,
  speech: row.speech,
  firstChapterNo: row.first_chapter_no,
  confidence: numOrNull(row.confidence),
  evidence: row.evidence_json,
});
export const toArchiveRelation = (row: ArchiveRelationRow): ArchiveRelationRecord => ({
  id: row.id,
  fromName: row.from_name,
  relation: row.relation,
  toName: row.to_name,
  confidence: numOrNull(row.confidence),
  evidence: row.evidence_json,
});
export const toArchiveWorld = (row: ArchiveWorldRow): ArchiveWorldRecord => ({
  id: row.id,
  name: row.name,
  rule: row.rule,
  taboo: row.taboo,
  evidence: row.evidence_json,
});
export const toArchiveStyle = (row: ArchiveStyleRow | undefined): ArchiveStyleRecord | null =>
  row === undefined
    ? null
    : {
        avgSentenceLen: numOrNull(row.avg_sentence_len),
        sentenceCv: numOrNull(row.sentence_cv),
        dialogueRatio: numOrNull(row.dialogue_ratio),
        metaphorDensity: numOrNull(row.metaphor_density),
        idiomDensity: numOrNull(row.idiom_density),
        pov: row.pov,
        paragraphRhythm: row.paragraph_rhythm,
        features: row.features_json,
        samples: row.samples_json,
      };

export function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export interface ExtractionRunRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  task_id: string | null;
  source: string | null;
  status: string;
  total_chapters: number;
  done_chapters: number;
  skipped_chapters: number;
  error_code: string | null;
  created_at: Date;
  finished_at: Date | null;
}

export const toExtractionRun = (row: ExtractionRunRow): ExtractionRunRecord => ({
  id: row.id,
  workId: row.work_id,
  taskId: row.task_id,
  source: row.source === 'own' || row.source === 'reference' ? row.source : null,
  status: row.status === 'completed' || row.status === 'failed' ? row.status : 'running',
  totalChapters: row.total_chapters,
  doneChapters: row.done_chapters,
  skippedChapters: row.skipped_chapters,
  errorCode: row.error_code,
  createdAt: row.created_at,
  finishedAt: row.finished_at,
});

export interface ExtractionStepRow extends Record<string, unknown> {
  id: string;
  run_id: string;
  ref_id: string | null;
  chapter_no: number;
  status: string;
  attempt: number;
  items_json: unknown;
  tokens_in: number;
  tokens_out: number;
  duration_ms: number | null;
  error_code: string | null;
  /** C6（0067）：本章抽取时的正文哈希与版本 id，增量判重用；旧收据为 null。 */
  content_hash: string | null;
  version_id: string | null;
}

export const toExtractionStep = (row: ExtractionStepRow): ExtractionStepRecord => ({
  id: row.id,
  runId: row.run_id,
  refId: row.ref_id,
  chapterNo: row.chapter_no,
  status:
    row.status === 'done' || row.status === 'skipped' || row.status === 'failed' || row.status === 'running'
      ? row.status
      : 'pending',
  attempt: row.attempt,
  items:
    typeof row.items_json === 'object' && row.items_json !== null
      ? (row.items_json as Record<string, unknown>)
      : null,
  tokensIn: row.tokens_in,
  tokensOut: row.tokens_out,
  durationMs: row.duration_ms,
  errorCode: row.error_code,
  contentHash: row.content_hash ?? null,
  versionId: row.version_id ?? null,
});

export interface EntityProposalRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  run_id: string | null;
  ref_id: string | null;
  kind: string;
  name: string;
  payload_json: Record<string, unknown>;
  status: string;
  resolved_entity_id: string | null;
  created_at: Date;
  decided_at: Date | null;
}

export const toEntityProposal = (row: EntityProposalRow): EntityProposalRecord => ({
  id: row.id,
  workId: row.work_id,
  runId: row.run_id,
  refId: row.ref_id,
  kind: row.kind === 'world' ? 'world' : 'character',
  name: row.name,
  payload: row.payload_json,
  status: row.status === 'approved' || row.status === 'rejected' ? row.status : 'pending',
  resolvedEntityId: row.resolved_entity_id,
  createdAt: row.created_at,
  decidedAt: row.decided_at,
});

export interface BibleRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  version: number;
  created_at: Date;
}

/** 子表行 → camelCase（含 BIBLE_CAMEL 里未登记的列名则原样保留）。 */
export function mapEntityRow(row: Record<string, unknown>): Record<string, unknown> {
  const mapped: Record<string, unknown> = {};
  for (const column of Object.keys(row)) {
    const camel = BIBLE_CAMEL[column] ?? column;
    mapped[camel] = row[column];
  }
  return mapped;
}

export interface OutlineRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  level: OutlineRecord['level'];
  version: number;
  status: OutlineRecord['status'];
  parent_id: string | null;
  payload_json: Record<string, unknown> | null;
  confirmed_at: Date | null;
  invalidated_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export const toOutline = (row: OutlineRow): OutlineRecord => ({
  id: row.id,
  workId: row.work_id,
  level: row.level,
  version: row.version,
  status: row.status,
  parentId: row.parent_id,
  payload: row.payload_json,
  confirmedAt: row.confirmed_at,
  invalidatedReason: row.invalidated_reason,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export interface OutlineChapterRow extends Record<string, unknown> {
  id: string;
  chapter_no: number;
  title: string | null;
  events_json: unknown;
  characters_json: unknown;
  info_gain: string | null;
  hook: string | null;
  word_target: number | null;
  function: string | null;
  status: string;
}

/** 章纲条目 + 该章号是否已有章节行（决定要不要补建）。 */
export interface OutlineChapterMirrorRow extends Record<string, unknown> {
  id: string;
  chapter_no: number;
  title: string | null;
  has_chapter: boolean;
}

export interface MaterializedChapterRow extends Record<string, unknown> {
  id: string;
  chapter_no: number;
  title: string | null;
  volume_no: number;
  order_index: number;
}

export const toOutlineChapter = (row: OutlineChapterRow): OutlineChapterRecord => ({
  id: row.id,
  chapterNo: row.chapter_no,
  title: row.title,
  events: row.events_json,
  characters: row.characters_json,
  infoGain: row.info_gain,
  hook: row.hook,
  wordTarget: row.word_target,
  function: row.function,
  status: row.status,
});

export interface OutlineCandidateBatchRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  level: OutlineCandidateBatchRecord['level'];
  kind: OutlineCandidateBatchRecord['kind'];
  parent_outline_id: string | null;
  base_outline_id: string | null;
  prompt_text: string;
  source_json: Record<string, unknown> | null;
  candidates_json: unknown;
  status: OutlineCandidateBatchRecord['status'];
  selected_ordinal: number | null;
  outline_id: string | null;
  task_id: string | null;
  created_at: Date;
  updated_at: Date;
}

/** 候选 JSON 来自模型输出，入库前已校验；读取时仍要挡住手工改脏的行。 */
export function toOutlineCandidates(value: unknown): OutlineCandidate[] {
  if (!Array.isArray(value)) return [];
  const out: OutlineCandidate[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as Record<string, unknown>;
    const ordinal = typeof raw.ordinal === 'number' ? raw.ordinal : Number(raw.ordinal);
    if (!Number.isInteger(ordinal) || ordinal <= 0) continue;
    const angle = typeof raw.angle === 'string' ? raw.angle.trim() : '';
    if (angle === '') continue;
    const payload =
      typeof raw.payload === 'object' && raw.payload !== null && !Array.isArray(raw.payload)
        ? (raw.payload as Record<string, unknown>)
        : null;
    out.push({
      ordinal,
      angle,
      angleDirective: typeof raw.angleDirective === 'string' ? raw.angleDirective : '',
      payload,
      chapters: toChapterSnapshot(raw.chapters),
    });
  }
  return out.sort((left, right) => left.ordinal - right.ordinal);
}

export const toOutlineCandidateBatch = (row: OutlineCandidateBatchRow): OutlineCandidateBatchRecord => ({
  id: row.id,
  workId: row.work_id,
  level: row.level,
  kind: row.kind,
  parentOutlineId: row.parent_outline_id,
  baseOutlineId: row.base_outline_id,
  prompt: row.prompt_text,
  source:
    typeof row.source_json === 'object' && row.source_json !== null && !Array.isArray(row.source_json)
      ? row.source_json
      : {},
  candidates: toOutlineCandidates(row.candidates_json),
  status: row.status,
  selectedOrdinal: row.selected_ordinal,
  outlineId: row.outline_id,
  taskId: row.task_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export interface FusionPlanRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  prompt_text: string;
  source_json: unknown;
  plans_json: unknown;
  status: 'proposed' | 'adopted' | 'expired';
  selected_ordinal: number | null;
  task_id: string | null;
  adopted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * jsonb → 方案清单。
 *
 * 这里**不判方案合不合法**（角色是否覆盖每本书、只能有一本 style 等）——那是
 * `authoring/fusion-plans.ts` 在写入前做的事。存储层只保证"脏数据不炸界面"：
 * 某行被手改坏时给空数组，而不是让整个作品页 500。
 */
export function toFusionPlans(value: unknown): FusionPlanItem[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is FusionPlanItem => typeof item === 'object' && item !== null);
}

export const toFusionPlan = (row: FusionPlanRow): FusionPlanRecord => ({
  id: row.id,
  workId: row.work_id,
  prompt: row.prompt_text,
  source:
    typeof row.source_json === 'object' && row.source_json !== null && !Array.isArray(row.source_json)
      ? (row.source_json as Record<string, unknown>)
      : {},
  plans: toFusionPlans(row.plans_json),
  status: row.status,
  selectedOrdinal: row.selected_ordinal,
  taskId: row.task_id,
  adoptedAt: row.adopted_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export interface ResearchBatchRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  task_id: string | null;
  provider: string;
  queries_json: unknown;
  brief_json: unknown;
  fingerprint: string | null;
  status: 'pending' | 'adopted' | 'expired';
  adopted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ResearchItemRow extends Record<string, unknown> {
  id: string;
  batch_id: string;
  idx: number;
  query: string;
  title: string;
  url: string;
  snippet: string;
  kept: boolean;
  created_at: Date;
}

export interface ResearchProviderRow extends Record<string, unknown> {
  provider: string;
  key_cipher: string | null;
  key_last4: string | null;
  config_json: unknown;
  created_at: Date;
  updated_at: Date;
}

/** jsonb → 查询串数组；脏数据给空数组而不是炸界面（与 toFusionPlans 同纪律）。 */
export function toResearchQueries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

/** jsonb → 简报；形状合法性由 authoring/research.ts 的 validateBrief 在写入前保证，这里只防脏行。 */
export function toResearchBrief(value: unknown): ResearchBrief | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  return Array.isArray(raw.topics) ? (value as ResearchBrief) : null;
}

export const toResearchBatch = (row: ResearchBatchRow): ResearchBatchRecord => ({
  id: row.id,
  workId: row.work_id,
  taskId: row.task_id,
  provider: row.provider,
  queries: toResearchQueries(row.queries_json),
  brief: toResearchBrief(row.brief_json),
  fingerprint: row.fingerprint,
  status: row.status,
  adoptedAt: row.adopted_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const toResearchItem = (row: ResearchItemRow): ResearchItemRecord => ({
  id: row.id,
  batchId: row.batch_id,
  idx: row.idx,
  query: row.query,
  title: row.title,
  url: row.url,
  snippet: row.snippet,
  kept: row.kept,
  createdAt: row.created_at,
});

// ── 大纲核实（FR-24.1；迁移 0054）─────────────────────────────────────

export interface VerificationRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  task_id: string | null;
  outline_id: string | null;
  provider: string;
  assertions_json: unknown;
  findings_json: unknown;
  status: 'running' | 'done';
  created_at: Date;
  updated_at: Date;
}

export interface VerificationItemRow extends Record<string, unknown> {
  id: string;
  verification_id: string;
  idx: number;
  query: string;
  title: string;
  url: string;
  snippet: string;
  created_at: Date;
}

/** jsonb → 断言数组；形状由写入前纯函数保证，这里只防脏行（缺 id/text 的条目剔除）。 */
export function toVerificationAssertions(value: unknown): VerificationAssertion[] {
  if (!Array.isArray(value)) return [];
  const out: VerificationAssertion[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) continue;
    const row = raw as Record<string, unknown>;
    const id = typeof row['id'] === 'string' ? row['id'] : '';
    const text = typeof row['text'] === 'string' ? row['text'] : '';
    if (id === '' || text === '') continue;
    out.push({
      id,
      text,
      ...(typeof row['chapterNo'] === 'number' ? { chapterNo: row['chapterNo'] } : {}),
    });
  }
  return out;
}

/** jsonb → 发现数组；verdict/decision 非法值的条目剔除（不炸界面）。 */
export function toVerificationFindings(value: unknown): VerificationFindingRecord[] | null {
  if (!Array.isArray(value)) return null;
  const out: VerificationFindingRecord[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) continue;
    const row = raw as Record<string, unknown>;
    const assertionId = typeof row['assertionId'] === 'string' ? row['assertionId'] : '';
    const verdict = row['verdict'];
    const evidence = typeof row['evidence'] === 'string' ? row['evidence'] : '';
    if (assertionId === '' || evidence === '') continue;
    if (typeof verdict !== 'string' || !(VERIFY_VERDICTS as readonly string[]).includes(verdict)) continue;
    const decision = row['decision'];
    out.push({
      assertionId,
      verdict: verdict as VerifyVerdict,
      evidence,
      sourceIdx: Array.isArray(row['sourceIdx'])
        ? row['sourceIdx'].filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0)
        : [],
      decision:
        typeof decision === 'string' && (VERIFY_DECISIONS as readonly string[]).includes(decision)
          ? (decision as VerifyDecision)
          : null,
    });
  }
  return out;
}

export const toVerification = (row: VerificationRow): VerificationRecord => ({
  id: row.id,
  workId: row.work_id,
  taskId: row.task_id,
  outlineId: row.outline_id,
  provider: row.provider,
  assertions: toVerificationAssertions(row.assertions_json),
  findings: toVerificationFindings(row.findings_json),
  status: row.status,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const toVerificationItem = (row: VerificationItemRow): VerificationItemRecord => ({
  id: row.id,
  verificationId: row.verification_id,
  idx: row.idx,
  query: row.query,
  title: row.title,
  url: row.url,
  snippet: row.snippet,
  createdAt: row.created_at,
});


/**
 * 安全视图：**绝不回 key_cipher**。hasKey 由 key_last4 推出——与 model_configs 同纪律：
 * 真正的密文存进 KeyVault（运行时按 `research:<provider>` 取），表里只留 last4 供展示。
 */
export const toResearchProvider = (row: ResearchProviderRow): ResearchProviderRecord => ({
  provider: row.provider,
  hasKey: row.key_last4 !== null && row.key_last4 !== '',
  keyLast4: row.key_last4,
  config:
    typeof row.config_json === 'object' && row.config_json !== null && !Array.isArray(row.config_json)
      ? (row.config_json as Record<string, unknown>)
      : {},
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/**
 * 章纲快照 → 提案用的输入形状。
 *
 * 库里存的是我们自己写进去的 jsonb，但仍要防御性解析：一条被手工改脏的行
 * 不该让整个审批列表 500。缺合法 `chapterNo` 的元素直接丢掉。
 */
export function toChapterSnapshot(value: unknown): OutlineChangeChapter[] {
  if (!Array.isArray(value)) return [];
  const out: OutlineChangeChapter[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as Record<string, unknown>;
    const chapterNo = typeof raw.chapterNo === 'number' ? raw.chapterNo : Number(raw.chapterNo);
    if (!Number.isInteger(chapterNo) || chapterNo <= 0) continue;
    out.push({
      chapterNo,
      title: typeof raw.title === 'string' ? raw.title : null,
      events: raw.events ?? null,
      characters: raw.characters ?? null,
      infoGain: typeof raw.infoGain === 'string' ? raw.infoGain : null,
      hook: typeof raw.hook === 'string' ? raw.hook : null,
      wordTarget: typeof raw.wordTarget === 'number' ? raw.wordTarget : null,
      function: typeof raw.function === 'string' ? raw.function : null,
    });
  }
  return out;
}

/** 章纲快照 → 落库用的 JSON（与 `toChapterSnapshot` 对偶，字段名保持一致）。 */
export function chapterSnapshotToJson(chapters: readonly OutlineChangeChapter[]): Record<string, unknown>[] {
  return chapters.map((chapter) => ({
    chapterNo: chapter.chapterNo,
    title: chapter.title ?? null,
    events: chapter.events ?? null,
    characters: chapter.characters ?? null,
    infoGain: chapter.infoGain ?? null,
    hook: chapter.hook ?? null,
    wordTarget: chapter.wordTarget ?? null,
    function: chapter.function ?? null,
  }));
}

/** 章纲快照的规范化指纹：两侧（库里的当前章纲 / 提案里的 original）走同一个序列化再比。 */
export function chapterKey(chapters: readonly OutlineChangeChapter[]): string {
  return JSON.stringify(chapterSnapshotToJson(chapters));
}

export const toChapterInput = (row: OutlineChapterRow): OutlineChangeChapter => ({
  chapterNo: row.chapter_no,
  title: row.title,
  events: row.events_json ?? null,
  characters: row.characters_json ?? null,
  infoGain: row.info_gain,
  hook: row.hook,
  wordTarget: row.word_target,
  function: row.function,
});

export interface OutlineChangeRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  proposed_at_chapter: number | null;
  original_json: unknown;
  proposed_json: unknown;
  affected_from_chapter: number | null;
  affected_to_chapter: number | null;
  status: string;
  applied_json: unknown;
  outline_id: string | null;
  decided_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export const toOutlineChange = (row: OutlineChangeRow): OutlineChangeRecord => ({
  id: row.id,
  workId: row.work_id,
  proposedAtChapter: row.proposed_at_chapter,
  original: toChapterSnapshot(row.original_json),
  proposed: toChapterSnapshot(row.proposed_json),
  // 两列都是 NOT NULL，但读回来仍判一次：类型说「有」而库里是 null 时，
  // 宁可退化成 0 让上层报错，也不要让列表整条 500。
  affectedFromChapter: row.affected_from_chapter ?? 0,
  affectedToChapter: row.affected_to_chapter ?? 0,
  status:
    row.status === 'accepted' || row.status === 'rejected' || row.status === 'partial'
      ? row.status
      : 'pending',
  applied: row.applied_json === null ? null : toChapterSnapshot(row.applied_json),
  outlineId: row.outline_id,
  createdAt: row.created_at,
  decidedAt: row.decided_at,
});

export interface MaterialRow extends Record<string, unknown> {
  id: string;
  work_id: string;
  kind: MaterialRecord['kind'];  title: string | null;
  content: string;
  tags_json: unknown;
  source_json: unknown;
  created_at: Date;
  updated_at: Date;
}

export function tagsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export const toMaterial = (row: MaterialRow): MaterialRecord => ({
  id: row.id,
  workId: row.work_id,
  kind: row.kind,
  title: row.title,
  content: row.content,
  tags: tagsOf(row.tags_json),
  source: row.source_json,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** 圣经四大实体 → 子表名 / 版本复制时的列清单（不含 id、bible_id、created_at、updated_at）。 */
export const BIBLE_ENTITY_ORDER: readonly BibleEntity[] = ['characters', 'world', 'timeline', 'foreshadows'];

export const BIBLE_ENTITY_TABLE: Readonly<Record<BibleEntity, string>> = {
  characters: 'bible_characters',
  world: 'bible_world_rules',
  timeline: 'bible_timeline',
  foreshadows: 'bible_foreshadows',
};

export const BIBLE_ENTITY_COPY_COLUMNS: Readonly<Record<BibleEntity, readonly string[]>> = {
  // voice_json 必须一起复制：它是派生缓存，不随作者 PATCH 改变，但复制圣经时丢它
  // 就等于每次改一个字都要把整本书的声音卡清空一次（D4）。
  characters: ['name', 'role', 'appearance', 'identity', 'ability', 'traits', 'speech', 'first_chapter_no', 'status', 'notes', 'voice_json'],
  world: ['name', 'rule', 'taboo'],
  timeline: ['label', 'story_time', 'chapter_no', 'event', 'characters_json'],
  foreshadows: ['label', 'set_chapter_no', 'planned_payoff_chapter_no', 'status', 'notes', 'origin', 'confirmed'],
};

export const BIBLE_ENTITY_COLUMNS: Readonly<Record<Exclude<BibleEntity, 'characters'>, readonly string[]>> = {
  world: ['rule', 'taboo', 'name'],
  timeline: ['story_time', 'chapter_no', 'event', 'label', 'characters_json'],
  foreshadows: [
    'planned_payoff_chapter_no',
    'set_chapter_no',
    'status',
    'label',
    'notes',
    // 线索板的「确认这条草稿」动作走 PATCH /bible/foreshadows/:id，
    // 不加这列就只能删了重建，作者勾一次要丢一次历史。
    'confirmed',
    'origin',
  ],
};

export const BIBLE_CHARACTER_COLUMNS = [
  'name',
  'role',
  'appearance',
  'identity',
  'ability',
  'traits',
  'speech',
  'first_chapter_no',
  'status',
  'notes',
] as const;

export const BIBLE_CAMEL: Readonly<Record<string, string>> = {
  name: 'name',
  role: 'role',
  appearance: 'appearance',
  identity: 'identity',
  ability: 'ability',
  traits: 'traits',
  speech: 'speech',
  first_chapter_no: 'firstChapterNo',
  firstChapterNo: 'firstChapterNo',
  status: 'status',
  notes: 'notes',
  rule: 'rule',
  taboo: 'taboo',
  story_time: 'storyTime',
  storyTime: 'storyTime',
  chapter_no: 'chapterNo',
  chapterNo: 'chapterNo',
  event: 'event',
  label: 'label',
  characters_json: 'characters',
  characters: 'characters',
  set_chapter_no: 'setChapterNo',
  setChapterNo: 'setChapterNo',
  planned_payoff_chapter_no: 'plannedPayoffChapterNo',
  plannedPayoffChapterNo: 'plannedPayoffChapterNo',
};

export function biblePatchPairs(
  entity: BibleEntity,
  patch: Record<string, unknown>,
): { columns: string[]; values: unknown[] } {
  const allowed = entity === 'characters' ? BIBLE_CHARACTER_COLUMNS : BIBLE_ENTITY_COLUMNS[entity];
  const columns: string[] = [];
  const values: unknown[] = [];
  for (const column of allowed) {
    const camel = BIBLE_CAMEL[column] ?? column;
    if (camel in patch) {
      columns.push(column);
      values.push(patch[camel]);
    }
  }
  return { columns, values };
}