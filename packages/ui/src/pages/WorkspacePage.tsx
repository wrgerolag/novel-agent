/**
 * 工作台（S1-UI-04，PRD v1.3 升级版）：
 * 章节树（虚拟滚动）/ 编辑器 / 智能体面板 + 检查点 + 导出。
 *
 * v1.3 新增（Pagekin 对标）：
 * - 源稿冻结：done 帧带 pending=true 时提示「结果存为待合并修订稿」，不覆盖当前正文；
 * - 修订稿待合并：拉取 pending 列表，逐段 diff 三选一（用原稿/用修订/手动），合并后推进指针；
 * - 审稿清单不可变快照：勾选/忽略/不修改 + 作者自有意见 + 总体指导，确认后落不可变快照；
 * - 恢复候选：失败/中断产物可「继续」载入编辑器或「丢弃」；
 * - 任务列表：运行中任务可取消；编辑器 Tab 插入两个全角缩进；
 * - 会话级守卫：切换章节后旧流的回调一律丢弃。
 */
'use strict';

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from 'react';
import {
  api,
  ApiError,
  streamGeneration,
  type AiStyleReportView,
  type AiStyleResponse,
  type ChapterContextView,
  type ChapterDetailView,
  type ChapterItem,
  type ChapterVersionItem,
  type ChapterVersionSummary,
  type ConsistencyIssueView,
  type ExportScopeView,
  type ExportView,
  type GenerationStreamHandlers,
  type GenerationView,
  type MaterialView,
  type MemoryFileView,
  type PendingRevisionView,
  type ProofreadItem,
  type RecoveryCandidateView,
  type ReplacementMatch,
  type ReviewSnapshotItemView,
  type ReviewSnapshotView,
  type SuggestView,
  type TaskView,
  type UsageView,
  type WorkItem,
  type WritingDailyView,
} from '../api/client';
import { BATCH_ADOPT_MAX, BATCH_CHAPTER_MAX, CHAPTER_WORD_TARGET_DEFAULT, isLiveTaskStatus } from '@novel/shared-types';
import { useTaskWatch } from '../features/use-task-watch';
import { taskFailureText } from '../lib/inflight-task';
import { staleReasonText } from '../lib/stale-reason';
import { Button, Chip, Dialog, Drawer, Panel, Progress, Skeleton, Tabs, VirtualList , Badge } from '../components';
import { QuickSearchDrawer } from '../features/QuickSearchDrawer';
import { ContextManifestPanel } from '../features/ContextManifestPanel';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { buildContextView } from '../lib/context-manifest';
import { yuan } from '../lib/money';
import { ROLE_LABELS } from '../lib/pipeline-capabilities';
import { alignParagraphs, anchorForRange, outlineEvents } from '../lib/outline-alignment';
import {
  composeMerged,
  diffParagraphs,
  splitParagraphs,
  type HunkChoice,
  type ParagraphOp,
} from '../lib/revision-diff';

type PhaseRole = 'memory' | 'writer' | 'auditor';
type BundleStatus = 'empty' | 'ok' | 'stale' | 'degraded';

/** 生成失败的结构化信息：服务端 409 前置门禁会把 actionUrl/nextAction 放在 detail 里。 */
interface GenerationFailure {
  readonly message: string;
  readonly code?: string;
  readonly actionUrl?: string;
  readonly nextAction?: string;
}

function failureFrom(error: unknown, fallback: string): GenerationFailure {
  if (!(error instanceof ApiError)) return { message: fallback };
  const detail = typeof error.detail === 'object' && error.detail !== null ? (error.detail as Record<string, unknown>) : {};
  return {
    message: error.message,
    code: error.code,
    ...(typeof detail.actionUrl === 'string' && detail.actionUrl !== '' ? { actionUrl: detail.actionUrl } : {}),
    ...(typeof detail.nextAction === 'string' && detail.nextAction !== '' ? { nextAction: detail.nextAction } : {}),
  };
}

function failureActionLabel(failure: GenerationFailure): string {
  if (failure.actionUrl !== undefined && failure.actionUrl.endsWith('/outline')) return '去大纲页确认章纲';
  if (failure.actionUrl === '/settings/data') return '去设置确认出域';
  if (failure.actionUrl === '/settings/params') return '去调整预算';
  if (failure.actionUrl === '/settings/models') return '去配置修订模型';
  return failure.nextAction ?? '去处理';
}

interface BundleSummary {
  readonly hash: string;
  readonly mustKeep: number;
  readonly mustNot: number;
  readonly chapterNo: number;
}

function phaseLabel(status: string): string {
  if (status === 'pending') return '等待';
  if (status === 'started' || status === 'running') return '进行中';
  if (status === 'completed') return '完成';
  if (status === 'degraded') return '降级（不阻断）';
  if (status === 'skipped') return '跳过';
  if (status === 'failed') return '失败';
  return '未运行';
}

/** 批量生成的幂等键：同一批意图重复提交要落回同一条任务（EX-15 重复点击拦截）。 */
function idempotencyKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `batch-${String(Date.now())}`;
}

/**
 * 断档检查：跳章时，中间每一章都必须已有正文（adopted/draft 都算）——
 * 已有正文的章跳过是安全的（下一章拿它当「上一章全文」），没正文的断档会被服务端拒绝，
 * 这里先把原因摆在按钮旁（与 batch-chapters.planBatchChapters 同一条规则）。
 */
function gapWithoutText(nos: readonly number[], textedNos: ReadonlySet<number>): readonly number[] {
  const sorted = [...nos].sort((a, b) => a - b);
  const missing: number[] = [];
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1] as number;
    const current = sorted[index] as number;
    for (let no = previous + 1; no < current; no += 1) {
      if (!textedNos.has(no)) missing.push(no);
    }
  }
  return missing;
}

function statusLabel(status: string): string {
  if (status === 'adopted') return '已定稿';
  if (status === 'draft') return '草稿';
  if (status === 'generating') return '生成中';
  if (status === 'review') return '待审';
  if (status === 'planned') return '待写';
  if (status === 'failed') return '失败';
  return status;
}

function phaseChip(chapter: ChapterItem | null, pendingCount: number, hasDone: boolean): { label: string; tone: 'accent' | 'amber' | 'green' } {
  if (chapter === null) return { label: '未选择', tone: 'accent' };
  if (chapter.status === 'generating') return { label: '生成中', tone: 'amber' };
  if (chapter.status === 'failed') return { label: '生成失败', tone: 'accent' };
  if (pendingCount > 0) return { label: '待合并', tone: 'amber' };
  if (hasDone) return { label: '待定稿', tone: 'amber' };
  if (chapter.status === 'adopted') return { label: '已定稿', tone: 'green' };
  if (chapter.status === 'review') return { label: '待审稿', tone: 'accent' };
  if (chapter.currentVersionId !== null) return { label: '待审稿', tone: 'accent' };
  return { label: '待写', tone: 'accent' };
}

function issueKey(issue: Record<string, unknown>, index: number): string {
  return typeof issue.id === 'string' && issue.id !== '' ? issue.id : `issue-${String(index)}`;
}

// FR-23：风险分是「相对作者人类基线」的诊断档位，文案不得写成概率或判定。
const AI_STYLE_BAND_LABELS: Record<AiStyleReportView['band'], string> = {
  low: '低',
  watch: '观察',
  high: '偏高',
  very_high: '很高',
};

const AI_STYLE_CONFIDENCE_LABELS: Record<AiStyleReportView['confidence'], string> = {
  low: '低',
  medium: '中',
  high: '高',
};

const AI_STYLE_METHOD_LABELS: Record<string, string> = {
  'ai-style-band-v1': 'F0 基线分档',
  'f1-logistic-v1': 'F1 校准模型',
};

const AI_STYLE_SKIP_REASONS: Record<string, string> = {
  calibration_missing: '缺少作者人类基线校准文件',
  compute_failed: '本次计算失败',
};

const AI_STYLE_WARNING_LABELS: Record<string, string> = {
  text_short: '正文偏短，结论仅供参考',
  baseline_small: '人类基线样本偏少',
  confidence_low: '置信度低',
};

/** 素材类型（与素材页口径一致；工作台只做存入/插回，不做类型管理）。 */
const MATERIAL_KINDS: readonly MaterialView['kind'][] = ['snippet', 'synopsis', 'idea', 'excerpt'];

const MATERIAL_KIND_LABEL: Record<MaterialView['kind'], string> = {
  snippet: '片段',
  synopsis: '梗概',
  idea: '点子',
  excerpt: '摘录',
};

interface MaterialDraft {
  readonly open: boolean;
  readonly kind: MaterialView['kind'];
  readonly title: string;
  readonly tags: string;
  readonly content: string;
}

const EMPTY_MATERIAL_DRAFT: MaterialDraft = { open: false, kind: 'snippet', title: '', tags: '', content: '' };

/** 批次 6.1：校对结果分类文案。 */
const PROOFREAD_KIND_LABEL: Record<string, string> = {
  typo: '错字',
  adjacent_repeat: '重复',
  punctuation_repeat: '标点',
  pet_phrase: '口头禅',
};

/** 批次 5：三种局部建议模式（UI 文案，key 与模板库一致）。 */
const SUGGEST_MODES: readonly { readonly id: SuggestView['mode']; readonly label: string; readonly hint: string }[] = [
  { id: 'next_beats', label: '下文走向', hint: '给 3 个不同的下一拍' },
  { id: 'rewrite_dialogue', label: '重写这句', hint: '保留信息，只改说法与节奏' },
  { id: 'add_action', label: '这句加动作', hint: '补一个具体动作，不改台词' },
];

function splitTags(raw: string): string[] {
  return [...new Set(raw.split(/[,，、]/u).map((tag) => tag.trim()).filter((tag) => tag !== ''))];
}

/** 章纲里章节树 / 目标条要用的三样东西（批次 2.3）。 */
interface PlanInfo {
  readonly infoGain: string | null;
  readonly hook: string | null;
  readonly wordTarget: number | null;
  /** 批次 6.3：章纲条目（无段号，只能按文本近似匹配）与章功能。 */
  readonly events: readonly string[];
  readonly chapterFunction: string | null;
}

/** 章节树摘要：优先信息增量，其次章末钩；截断到 20 字。 */
function planSummary(info: PlanInfo | undefined): string {
  const text = (info?.infoGain ?? info?.hook ?? '').trim();
  return text.length > 20 ? `${text.slice(0, 20)}…` : text;
}

/** 章纲没给目标字数时的兜底（不做持久化，纯展示口径），与后端同一常量。 */
const DEFAULT_CHAPTER_TARGET = CHAPTER_WORD_TARGET_DEFAULT;

/**
 * 章节树行高：虚拟滚动只能按固定行高定位，而这一行最多两行文字
 * （章名 + 章纲摘要），按最高的算，否则摘要会被下一行的背景盖住。
 */
const CHAPTER_ROW_HEIGHT = 52;

/** 服务端单次批量采纳上限的唯一口径（shared-types 的 BATCH_ADOPT_MAX），超过就分批。 */
const ADOPT_CHUNK_SIZE = BATCH_ADOPT_MAX;

/**
 * 版本来源的中文说法（ai=模型产出、human=作者手改、revised=修订稿合并）。
 * 库里的 origin 是英文枚举，界面直接摊给作者就是机器码当文案。
 */
const VERSION_ORIGIN_LABELS: Record<string, string> = {
  ai: '模型生成',
  human: '人工修改',
  revised: '修订合并',
  import: '导入落地',
};

function versionOriginLabel(origin: string): string {
  return VERSION_ORIGIN_LABELS[origin] ?? origin;
}

/**
 * 批量任务状态 → 一句人话。
 * 失败/中断把原因直接摊在面板上（原因文案与任务抽屉同一函数），
 * 作者不用再去开抽屉猜「它是停了还是在写」。
 */
function batchStageText(task: TaskView): string {
  if (task.status === 'paused') return '已暂停（续跑就再选剩下的章，已写完的不会重写）';
  if (task.status === 'completed') return '已全部完成';
  if (task.status === 'cancelled') return '已取消';
  if (task.status === 'failed') return `中断：${taskFailureText(task)}`;
  return '在写';
}

/** 正文字数：与后端 word_count 同口径（去空白后的字符数），用于专注模式实时进度。 */
function countWords(text: string): number {
  return text.replace(/\s+/gu, '').length;
}

export function WorkspacePage({
  workId,
  chapterNo,
}: {
  readonly workId?: string;
  readonly chapterNo?: string;
}): ReactElement {
  const toast = useToast();
  const resolved = useResolvedWorkId(workId);
  const [work, setWork] = useState<WorkItem | null>(null);
  const [chapters, setChapters] = useState<readonly ChapterItem[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<ChapterDetailView | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState('');
  const [saveState, setSaveState] = useState('');
  useEffect(() => {
    if (!loading && chapters.length > 0 && typeof performance !== 'undefined') {
      performance.mark('workspace-chapters-loaded');
    }
  }, [loading, chapters.length]);
  const editorValue = useRef(editor);
  editorValue.current = editor;
  const dirty = useRef(false);
  const saveTimer = useRef<number | null>(null);
  /** 待落库的保存动作：切章/离开页面时用它把 1.5s 防抖里没写完的正文冲出去，不然编辑会静默丢。 */
  const saveNowRef = useRef<() => Promise<void>>(async () => {});

  const [generating, setGenerating] = useState(false);
  /** 生成中的那一章：流预览只占它，切到别的章照样能写/查/续。 */
  const [generatingChapterId, setGeneratingChapterId] = useState('');
  /** 流是否仍挂在当前章（切章后流回调被 epoch 守卫丢弃，只留后台任务）。 */
  const [streamAttached, setStreamAttached] = useState(false);
  const [streamedText, setStreamedText] = useState('');
  const [genError, setGenError] = useState<GenerationFailure | null>(null);
  /** 档案页待确认实体数（抽取产物审批积压，工作台要有出口）。 */
  const [pendingProposals, setPendingProposals] = useState(0);
  const [genDone, setGenDone] = useState<Record<string, unknown> | null>(null);
  const [genInfo, setGenInfo] = useState<{ generationId: string; taskId: string } | null>(null);
  const [issues, setIssues] = useState<readonly Record<string, unknown>[]>([]);
  const [cost, setCost] = useState<Record<string, unknown> | null>(null);
  /** S3-AI-02 ⑥：只读文风风险审查卡；风险分高低不参与采纳的可用性判断（FR-23 只提示不拦截）。 */
  const [aiStyle, setAiStyle] = useState<AiStyleResponse | null>(null);
  const [aiStyleBusy, setAiStyleBusy] = useState(false);
  const [aiStyleError, setAiStyleError] = useState('');
  /** #68 上下文页：本章最近一次生成的发送清单。作者打开过这个页才发请求，切章跟着换。 */
  const [contextOpen, setContextOpen] = useState(false);
  /**
   * 历史版本与回退（FR-09）。后端三条路由一直齐全，界面此前连方法都没有，
   * 作者改坏正文只能靠可读导出里的 JSON 翻旧稿。
   */
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<readonly ChapterVersionSummary[]>([]);
  const [versionsBusy, setVersionsBusy] = useState(false);
  const [versionsError, setVersionsError] = useState('');
  const [versionNotice, setVersionNotice] = useState('');
  const [previewVersion, setPreviewVersion] = useState<ChapterVersionItem | null>(null);
  const [rollingBackId, setRollingBackId] = useState('');
  const versionsSeq = useRef(0);
  const [contextView, setContextView] = useState<ChapterContextView | null>(null);
  const [contextBusy, setContextBusy] = useState(false);
  const [contextError, setContextError] = useState('');
  const [contextNonce, setContextNonce] = useState(0);
  const contextSeq = useRef(0);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [quickSearchSeed, setQuickSearchSeed] = useState('');
  const [phases, setPhases] = useState<Record<PhaseRole, string>>({ memory: 'idle', writer: 'idle', auditor: 'idle' });
  const [pipelineMeta, setPipelineMeta] = useState<Record<string, unknown> | null>(null);
  const [bundle, setBundle] = useState<BundleSummary | null>(null);
  const [bundleStatus, setBundleStatus] = useState<BundleStatus>('empty');
  const [fullbookIssues, setFullbookIssues] = useState<readonly ConsistencyIssueView[]>([]);
  const [memoryFile, setMemoryFile] = useState<MemoryFileView | null>(null);
  const [memoryMsg, setMemoryMsg] = useState('');
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [usage, setUsage] = useState<UsageView | null>(null);
  const tokenBuffer = useRef('');
  const flushTimer = useRef<number | null>(null);
  const abortStream = useRef<AbortController | null>(null);
  const generatingRef = useRef(false);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  /** 会话级守卫：切章/切作品后，旧请求与旧流的回调一律丢弃（Pagekin I-11）。 */
  const epochRef = useRef(0);

  /** 批次 1.4：编辑器选区 → 素材库；素材库 → 光标处。 */
  const selectionRef = useRef({ start: 0, end: 0 });
  const [materialDraft, setMaterialDraft] = useState<MaterialDraft>(EMPTY_MATERIAL_DRAFT);
  const [materialSaving, setMaterialSaving] = useState(false);
  const [materialDrawerOpen, setMaterialDrawerOpen] = useState(false);
  const [materials, setMaterials] = useState<readonly MaterialView[]>([]);
  const [materialQuery, setMaterialQuery] = useState('');
  const [materialLoading, setMaterialLoading] = useState(false);
  /** 批次 5：局部建议（选区 → 候选 → 采纳才写正文）。 */
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestMode, setSuggestMode] = useState<SuggestView['mode']>('next_beats');
  const [suggestBusy, setSuggestBusy] = useState(false);
  const [suggestItems, setSuggestItems] = useState<readonly string[]>([]);
  const [suggestError, setSuggestError] = useState('');
  const [suggestRange, setSuggestRange] = useState({ start: 0, end: 0 });
  /** 3.3 消费端：续写面板（结果只预览，不自动写库）。 */
  const [contOpen, setContOpen] = useState(false);
  const [contBusy, setContBusy] = useState(false);
  const [contText, setContText] = useState('');
  const [contError, setContError] = useState('');
  const [contTail, setContTail] = useState('');
  const [contSummary, setContSummary] = useState('');
  const [contChange, setContChange] = useState('');
  const [contBeat, setContBeat] = useState('');
  const [contWords, setContWords] = useState('800');
  /** 批次 6：校对与全文替换。 */
  const [proofOpen, setProofOpen] = useState(false);
  const [proofBusy, setProofBusy] = useState(false);
  const [proofItems, setProofItems] = useState<readonly ProofreadItem[]>([]);
  const [proofPet, setProofPet] = useState<readonly string[]>([]);
  const [proofError, setProofError] = useState('');
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replaceQuery, setReplaceQuery] = useState('');
  const [replaceWith, setReplaceWith] = useState('');
  const [replaceMatches, setReplaceMatches] = useState<readonly ReplacementMatch[]>([]);
  const [replacePicked, setReplacePicked] = useState<Record<number, boolean>>({});
  const [replaceBusy, setReplaceBusy] = useState(false);
  const [replaceError, setReplaceError] = useState('');

  const [pendingRevisions, setPendingRevisions] = useState<readonly PendingRevisionView[]>([]);
  const [snapshots, setSnapshots] = useState<readonly ReviewSnapshotView[]>([]);
  const [recovery, setRecovery] = useState<readonly RecoveryCandidateView[]>([]);
  const [tasks, setTasks] = useState<readonly TaskView[]>([]);
  const [staleNotice, setStaleNotice] = useState('');
  const [warningNotice, setWarningNotice] = useState('');
  /** S2-AI-06：记忆官/巡检官阶段与巡检结果提示。 */
  const [pipelineNotice, setPipelineNotice] = useState('');

  const [issueDecisions, setIssueDecisions] = useState<Record<string, 'apply' | 'ignore' | 'waive'>>({});
  const [authorItems, setAuthorItems] = useState<readonly { id: string; text: string }[]>([]);
  const [authorDraft, setAuthorDraft] = useState('');
  const [guidance, setGuidance] = useState('');
  const [snapshotInfo, setSnapshotInfo] = useState<ReviewSnapshotView | null>(null);
  const [snapshotError, setSnapshotError] = useState('');

  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeSource, setMergeSource] = useState<PendingRevisionView | null>(null);
  const [mergeOps, setMergeOps] = useState<readonly ParagraphOp[]>([]);
  const [mergeChoices, setMergeChoices] = useState<Record<string, HunkChoice>>({});
  const [mergeManual, setMergeManual] = useState<Record<string, string>>({});
  /** 6.3 补漏：推断可能挂错段，允许作者手动改归属（'none' 或章纲条目下标）。 */
  const [mergeAnchorOverride, setMergeAnchorOverride] = useState<Record<string, number | 'none'>>({});
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState('');

  const [exportOpen, setExportOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<'epub' | 'docx' | 'txt' | 'print'>('epub');
  const [exportScope, setExportScope] = useState<'all' | 'volume' | 'range'>('all');
  const [exportVolume, setExportVolume] = useState('1');
  const [exportFrom, setExportFrom] = useState('1');
  const [exportTo, setExportTo] = useState('1');
  const [exporting, setExporting] = useState(false);
  const [exportRecord, setExportRecord] = useState<ExportView | null>(null);
  const [exportError, setExportError] = useState('');

  /** 批次 2.1：专注模式只存活在页面状态里（不落 localStorage，避免跨章/跨作品残留）。 */
  const [focusMode, setFocusMode] = useState(false);
  /** 批次 2.2：专注期间被收纳的非致命通知。 */
  const [quietCount, setQuietCount] = useState(0);
  const [quietLatest, setQuietLatest] = useState('');
  /** 批次 2.3：章纲（信息增量 / 章末钩 / 目标字数）按章号索引，供章节树与目标条复用。 */
  const [plan, setPlan] = useState<ReadonlyMap<number, PlanInfo>>(new Map());
  /** 章纲已确认但章节行还没建出来时，作者在工作台一键补齐。 */
  const [materializing, setMaterializing] = useState(false);
  /** 章纲补缺（LLM 按全书大纲补缺失章号）：任务发起后等它跑完再刷新。 */
  const [fillingGaps, setFillingGaps] = useState(false);
  /**
   * 补缺时是否允许微调相邻章纲（默认开，本机偏好）：只动缺口前后各 1 章、
   * 且必须还没有正文——有正文的章改章纲会让正文与章纲对不上。
   */
  const [adjustNeighbors, setAdjustNeighbors] = useState<boolean>(() => {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem('novel:fill-gaps-adjust-neighbors');
    return raw === null ? true : raw === '1';
  });
  const updateAdjustNeighbors = useCallback((value: boolean): void => {
    setAdjustNeighbors(value);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('novel:fill-gaps-adjust-neighbors', value ? '1' : '0');
    }
  }, []);
  /** 全书规划章数（L1 卷纲的最大 chapterTo；取不到时用章纲/章节的最大章号）。 */
  const [outlineEndNo, setOutlineEndNo] = useState(0);
  /** 批量模式：勾选连续若干章一次串行生成，写完留草稿；也可在这里一次性批量定稿。 */
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [draftOnly, setDraftOnly] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  /**
   * 批量期间的质量闸（本机偏好）：开启时批量每 5 章自动巡检一次，
   * 发现一致性问题自动出「待合并修订稿」（绝不自动覆盖正文，作者逐段确认）。
   */
  const [batchAutoAudit, setBatchAutoAudit] = useState<boolean>(() => {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem('novel:batch-auto-audit');
    return raw === null ? true : raw === '1';
  });
  const updateBatchAutoAudit = useCallback((value: boolean): void => {
    setBatchAutoAudit(value);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('novel:batch-auto-audit', value ? '1' : '0');
    }
  }, []);
  /** 批次 2.4：今日目标条。今日字数由 writing-daily 聚合；每日目标是本地偏好（localStorage）。 */
  const [daily, setDaily] = useState<WritingDailyView | null>(null);
  const [dailyTarget, setDailyTarget] = useState<number>(() => {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem('novel:daily-target');
    const value = Number(raw ?? '');
    return Number.isFinite(value) && value > 0 ? value : 2000;
  });
  /** 批次 2.5：打字机滚动（本机偏好）。 */
  const [typewriter, setTypewriter] = useState<boolean>(() => {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem('novel:typewriter');
    return raw === '1';
  });

  // 批次 2.2 打扰分级：专注模式下只有 error（生成失败/用户动作失败）允许打断，其余只涨角标。
  const notify = useCallback((title: string, message?: string, variant?: 'success' | 'error'): void => {
    if (focusMode && variant !== 'error') {
      setQuietCount((count) => count + 1);
      setQuietLatest(title);
      return;
    }
    toast.notify(title, message, variant);
  }, [focusMode, toast.notify]);

  /** 退出专注时把收纳的通知一次性交代清楚（不默认弹在专注中，退出后必须可见）。 */
  const exitFocus = useCallback((): void => {
    setFocusMode(false);
    if (quietCount > 0) {
      toast.notify(
        `专注期间 ${String(quietCount)} 条通知`,
        quietLatest === '' ? '已收起，可在对应面板里查看' : `最近一条：${quietLatest}`,
      );
      setQuietCount(0);
      setQuietLatest('');
    }
  }, [quietCount, quietLatest, toast.notify]);

  /**
   * 章纲索引（章号 → 章纲字段）+ 全书规划章数，**可重入**。
   *
   * 以前只在挂载时读一次：补章纲任务跑完只刷新了章节列表，章纲索引还是旧的，树头就一直挂着
   * 「补章纲 N 章」；作者再点一次，服务端只会回 409「章纲没有缺号」——现场表现就是
   * 「补缺未开始 + 明明不缺」。补完/物化/改纲之后都必须重读这份索引。
   */
  const [planLoaded, setPlanLoaded] = useState(false);
  const planSeqRef = useRef(0);
  const reloadOutlinePlan = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    planSeqRef.current += 1;
    const seq = planSeqRef.current;
    const alive = (): boolean => planSeqRef.current === seq;
    try {
      const list = await api.listOutlines(resolved.id, 'L2');
      if (!alive()) return;
      const outline = list.items.find((item) => item.status === 'confirmed') ?? list.items[0];
      if (outline === undefined) {
        setPlan(new Map());
        setOutlineEndNo(0);
        // 没有 L2 = 不是「缺号」：补缺入口不该出现（服务端也会拒）
        setPlanLoaded(true);
        return;
      }
      const detail = await api.getOutline(outline.id);
      if (!alive()) return;
      const next = new Map<number, PlanInfo>();
      for (const chapter of detail.chapters) {
        next.set(chapter.chapterNo, {
          infoGain: chapter.infoGain ?? null,
          hook: chapter.hook ?? null,
          wordTarget: chapter.wordTarget ?? null,
          events: Array.isArray(chapter.events)
            ? chapter.events.filter((item): item is string => typeof item === 'string')
            : [],
          chapterFunction: chapter.function ?? null,
        });
      }
      setPlan(next);
      setPlanLoaded(true);
      // 全书规划章数：L1 卷纲的最大 chapterTo。章纲补缺/一键生成要用它判断
      // 「1..N 里哪些章号没有章纲」——只看 L2 的现有章号会把「规划到 200 但只写了 30」误判为完整。
      try {
        const l1List = await api.listOutlines(resolved.id, 'L1');
        const l1 = l1List.items.find((item) => item.status === 'confirmed') ?? l1List.items[0];
        if (l1 === undefined) return;
        const l1Detail = await api.getOutline(l1.id);
        if (!alive()) return;
        const volumes = (l1Detail.payload as { volumes?: unknown } | null)?.volumes;
        let maxTo = 0;
        if (Array.isArray(volumes)) {
          for (const item of volumes) {
            const to = Number((item as { chapterTo?: unknown } | null)?.chapterTo);
            if (Number.isInteger(to)) maxTo = Math.max(maxTo, to);
          }
        }
        if (maxTo > 0) setOutlineEndNo(maxTo);
      } catch {
        // L1 读不到就退回「章纲/章节最大章号」口径（outlineEndNo 保持 0）
      }
    } catch {
      // 读失败保持上一次的索引：**绝不能**把「没读到」当成「1..N 全缺」（会误报几百章待补）
    }
  }, [resolved.id]);

  /** 重新拉章节列表；返回值给「补齐后重算待写章号」用（state 更新是异步的）。 */
  const loadChapters = useCallback(async (): Promise<readonly ChapterItem[]> => {
    if (resolved.id === '') return [];
    setLoading(true);
    setError('');
    try {
      const [workInfo, list] = await Promise.all([
        api.getWork(resolved.id),
        api.listAllChapters(resolved.id),
      ]);
      setWork(workInfo);
      setChapters(list);
      // 选章优先级：地址里的章号（从设定/大纲跳转带过来）→ 上次写到本机的章号 → 第 1 章。
      // 没有这层兜底，补一趟设定回来就会掉回第 1 章。
      const preferredNo =
        chapterNo ?? window.localStorage.getItem(`novel:lastChapter:${resolved.id}`);
      const preferred = preferredNo === null || preferredNo === undefined ? undefined : list.find((item) => String(item.chapterNo) === preferredNo);
      setSelectedId((current) => current !== '' ? current : (preferred?.id ?? list[0]?.id ?? ''));
      void api.listTasks(resolved.id).then((value) => setTasks(value.items)).catch(() => setTasks([]));
      void api.listRecoveryCandidates(resolved.id).then((value) => setRecovery(value.items)).catch(() => setRecovery([]));
      // 抽取出的实体在档案页等审批；工作台不提示就会无声积压。
      void api.listEntityProposals(resolved.id).then((value) => setPendingProposals(value.items.length)).catch(() => setPendingProposals(0));
      return list;
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '工作台加载失败');
      return [];
    } finally {
      setLoading(false);
    }
  }, [resolved.id, chapterNo]);

  /** 把防抖里还没落库的正文立刻写回去；先清计时器，同一章不会存两次。 */
  const flushPendingSave = useCallback((): void => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (!dirty.current) return;
    void saveNowRef.current();
  }, []);

  /** 选中即写进地址（静默，不触发重挂载）与 localStorage：跨页回来还落在这一章。 */
  const selectChapter = useCallback((id: string): void => {
    flushPendingSave();
    if (generatingRef.current && generatingChapterId !== '' && id !== generatingChapterId) {
      notify('本章仍在后台生成', '任务没停；跑完会有通知，切回该章即可查看结果');
    }
    setSelectedId(id);
    if (resolved.id === '') return;
    const chapter = chapters.find((item) => item.id === id);
    if (chapter === undefined) return;
    window.localStorage.setItem(`novel:lastChapter:${resolved.id}`, String(chapter.chapterNo));
    window.history.replaceState(null, '', `#/works/${resolved.id}/workspace/${String(chapter.chapterNo)}`);
  }, [chapters, resolved.id, generatingChapterId, notify, flushPendingSave]);

  useEffect(() => {
    void loadChapters();
  }, [loadChapters]);

  /** 章纲确认过了但章节行还没建出来（历史作品）：让服务端按章纲补齐，只补缺失章号。 */
  const materializeFromPlan = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    setMaterializing(true);
    try {
      const result = await api.materializeChapters(resolved.id);
      await loadChapters();
      notify(
        result.created.length > 0 ? `已建出 ${String(result.created.length)} 章待写` : '没有需要补的章节',
        `章纲共 ${String(result.outlineChapterCount)} 条，已有章节不会被改动`,
      );
    } catch (catchError) {
      notify('补齐失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    } finally {
      setMaterializing(false);
    }
  }, [resolved.id, loadChapters, notify]);

  const pickedChapters = useMemo(() => chapters.filter((item) => picked.has(item.id)), [chapters, picked]);
  const draftChapters = useMemo(
    () => chapters.filter((item) => item.status === 'draft' || item.status === 'review'),
    [chapters],
  );
  /** 同作品只允许一条活跃批量任务（`ux_active_task`），所以进度与停手入口都认准这一条。 */
  const batchTask =
    tasks.find(
      (task) => task.type === 'chapter_write_batch' && isLiveTaskStatus(task.status),
    ) ?? null;
  /**
   * 批量进度必须轮询那一条任务。
   *
   * 原来只有一次 `listTasks`（loadChapters 里顺手读一遍），于是服务端写到第 8 章时
   * 界面还停在「3/30 章 · 在写」，切页回来也一样——审查里那条「批量进度冻结」。
   * id 记在 watchedBatchId 上：任务落定后 listTasks 会把它从活跃集里滤掉，
   * 若直接拿 batchTask?.id 当轮询入参，面板会连同最终结果一起消失，作者看不到「跑完了/失败了」。
   */
  const [watchedBatchId, setWatchedBatchId] = useState<string | null>(null);
  useEffect(() => {
    if (batchTask !== null) setWatchedBatchId(batchTask.id);
  }, [batchTask]);
  const onBatchSettled = useCallback(
    (task: TaskView): void => {
      if (task.status === 'failed') notify('批量生成中断', taskFailureText(task), 'error');
      void loadChapters();
    },
    [loadChapters, notify],
  );
  const batchWatch = useTaskWatch(watchedBatchId, onBatchSettled);
  const batchLive = batchWatch ?? batchTask;
  const pickedNos = useMemo(
    () => pickedChapters.map((item) => item.chapterNo).sort((a, b) => a - b),
    [pickedChapters],
  );
  /**
   * 已有正文的章号集合：断档放行的判据。**判据必须与服务端 inspectBatchChapters.hasBody 同口径**
   * （current_version_id 非空），不能用 wordCount>0——历史数据里存在「已定稿但字数没回填」
   * 的章，按字数判会误报成「没有正文」把整批挡住。
   */
  const textedNos = useMemo(
    () => new Set(chapters.filter((item) => item.currentVersionId !== null).map((item) => item.chapterNo)),
    [chapters],
  );
  /** 章节行实际存在的章号：断档里的章不存在 → 报「先按章纲补齐」而不是「没有正文」。 */
  const existingNos = useMemo(
    () => new Set(chapters.map((item) => item.chapterNo)),
    [chapters],
  );
  /**
   * 章纲里还没落成章节行的章号：树有内容时也要能补齐（入口以前只在「树全空」时出现，
   * 中间缺章的书永远补不上，批量生成必然被断档检查挡住）。
   */
  const missingFromPlan = useMemo(() => {
    const missing: number[] = [];
    for (const no of plan.keys()) {
      if (!existingNos.has(no)) missing.push(no);
    }
    return missing.sort((a, b) => a - b);
  }, [plan, existingNos]);
  /** 一键全书：还没定稿的章（生成产物是新草稿，绝不覆盖已定稿正文）。 */
  const pendingChapters = useMemo(
    () => chapters.filter((item) => item.status !== 'adopted' && item.status !== 'generating'),
    [chapters],
  );
  const pendingNos = useMemo(
    () => pendingChapters.map((item) => item.chapterNo).sort((a, b) => a - b),
    [pendingChapters],
  );
  /**
   * 批量受限原因（勾选路径与一键全书路径共用同一条规则链）：
   * 空选 → 超上限 → 断档。断档分两种：章行还不存在（先按章纲补齐）、有章没正文
   * （等它写完或先写它）。文案与服务端 planBatchChapters 的拒绝理由对齐。
   * `ignoreGhost`：「一键生成全部」会先自动补齐缺失章，所以缺章不算它的阻塞。
   */
  const batchBlockReasonFor = (
    nos: readonly number[],
    emptyHint: string,
    options?: { readonly ignoreGhost?: boolean },
  ): string => {
    if (nos.length === 0) return emptyHint;
    if (nos.length > BATCH_CHAPTER_MAX) return `一次最多 ${String(BATCH_CHAPTER_MAX)} 章`;
    const missing = gapWithoutText(nos, textedNos);
    if (missing.length === 0) return '';
    const ghost = missing.filter((no) => !existingNos.has(no));
    if (ghost.length > 0 && options?.ignoreGhost !== true) {
      return `第 ${ghost.map(String).join('、')} 章还没建立（先按章纲补齐章节）`;
    }
    const blank = missing.filter((no) => existingNos.has(no));
    return blank.length === 0
      ? ''
      : `第 ${blank.map(String).join('、')} 章还没有正文，不能跳过它往下写`;
  };
  const batchBlockReason = batchBlockReasonFor(pickedNos, '先勾选要写的章');
  const batchAllBlockReason = batchBlockReasonFor(pendingNos, '没有待写的章', { ignoreGhost: true });
  /**
   * 章纲缺号（1..全书规划章数 中 plan 没有的章号）：L2 分批生成漏写/中途取消会留下这种洞。
   * 这类章号**既没有章纲也建不出章节行**——必须先补章纲（LLM 按全书大纲生成），
   * 只做 materialize 是补不出来的。
   */
  const outlineGapNos = useMemo(() => {
    // 索引没读到 / 这本书压根没有 L2：一律当「不缺号」。拿空索引去算 1..N 会把整本书
    // 误报成缺章纲，点下去服务端只会回 409「章纲没有缺号」。
    if (!planLoaded || plan.size === 0) return [] as readonly number[];
    let maxNo = outlineEndNo;
    for (const no of plan.keys()) maxNo = Math.max(maxNo, no);
    for (const item of chapters) maxNo = Math.max(maxNo, item.chapterNo);
    if (maxNo <= 0) return [] as readonly number[];
    const missing: number[] = [];
    for (let no = 1; no <= maxNo; no += 1) {
      if (!plan.has(no)) missing.push(no);
    }
    return missing;
  }, [plan, chapters, outlineEndNo, planLoaded]);
  const pickedDraftIds = pickedChapters
    .filter((item) => item.status === 'draft' || item.status === 'review')
    .map((item) => item.id);

  const togglePick = useCallback((id: string): void => {
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  /**
   * 章纲补缺任务的轮询：跑完自动刷新章节树（补缺会连带物化出新章）。
   * 工作台的章节列表只在 loadChapters 时刷新，不盯任务的话作者会以为没生效。
   * 定时器存 ref：切作品/卸载必须停，否则会在已卸载的组件上 setState。
   */
  const gapWatchRef = useRef<number | null>(null);
  /**
   * 「一键生成全部」先补章纲时置真：补完自动接着发这一批。
   * 以前补完就结束，作者点了「一键生成全部」却什么都没开始——等于把请求吞了。
   */
  const gapResumeRef = useRef(false);
  const startBatchRef = useRef<((nos: readonly number[]) => Promise<void>) | null>(null);
  const watchOutlineGapFill = useCallback((taskId: string): void => {
    if (gapWatchRef.current !== null) window.clearInterval(gapWatchRef.current);
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      void api.getTask(taskId).then(async (detail) => {
        if (isLiveTaskStatus(detail.task.status)) {
          if (attempts > 480) {
            window.clearInterval(timer);
            gapWatchRef.current = null;
          }
          return;
        }
        window.clearInterval(timer);
        gapWatchRef.current = null;
        const fresh = await loadChapters();
        // 章纲变了（补进去的章号），索引必须重读——否则树头会一直挂着过期的「补章纲 N 章」。
        void reloadOutlinePlan();
        const resume = gapResumeRef.current;
        gapResumeRef.current = false;
        const succeeded = detail.task.status === 'completed';
        notify(
          succeeded ? '章纲补齐完成' : '章纲补缺中断',
          succeeded
            ? resume
              ? '缺失章已落成章节，接着开始写正文'
              : '缺失章已经落成章节，可以再点「一键生成全部」继续写正文'
            : '任务没跑完（可在任务中心查看原因）；已补出来的章纲不会丢',
          succeeded ? 'success' : 'error',
        );
        if (succeeded && resume) {
          const nos = fresh
            .filter((item) => item.status !== 'adopted' && item.status !== 'generating')
            .map((item) => item.chapterNo)
            .sort((a, b) => a - b);
          if (nos.length > 0) void startBatchRef.current?.(nos);
        }
      }).catch(() => {
        window.clearInterval(timer);
        gapWatchRef.current = null;
      });
    }, 2500);
    gapWatchRef.current = timer;
  }, [loadChapters, notify, reloadOutlinePlan]);
  useEffect(() => () => {
    if (gapWatchRef.current !== null) {
      window.clearInterval(gapWatchRef.current);
      gapWatchRef.current = null;
    }
  }, []);

  /** 发起章纲补缺任务；返回是否成功发起（供「一键生成全部」分流）。 */
  const startOutlineGapFill = useCallback(async (): Promise<boolean> => {
    if (resolved.id === '') return false;
    setFillingGaps(true);
    try {
      const result = await api.fillOutlineGaps(resolved.id, adjustNeighbors);
      watchOutlineGapFill(result.taskId);
      const neighborNote =
        adjustNeighbors && result.neighborCandidates.length > 0
          ? `；同时会微调相邻第 ${result.neighborCandidates.join('、')} 章的章纲（只动还没正文的章）`
          : '';
      notify(
        `正在补齐 ${String(result.totalGapChapters)} 章章纲`,
        `按全书大纲分 ${String(result.ranges.length)} 段生成（衔接前后章、不偏离主题），完成后自动落成章节${neighborNote}`,
      );
      return true;
    } catch (catchError) {
      // 典型 409「章纲没有缺号，不需要补齐」= 界面索引过期（补完没重读）。
      // 重读一次让入口自己消失，别让作者反复点同一个报错。
      void reloadOutlinePlan();
      notify('章纲补缺未开始', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
      return false;
    } finally {
      setFillingGaps(false);
    }
  }, [resolved.id, adjustNeighbors, notify, watchOutlineGapFill, reloadOutlinePlan]);

  /**
   * 发起批量串行生成。`explicitNos` 给「一键生成全部」用——它绕过勾选集合，
   * 直接把全部未定稿章号发给服务端；`backfill` 时**先补齐再生成**：
   * 章纲有缺号就先发补章纲任务（补完由 watchOutlineGapFill 自动接着发这一批），
   * 否则只按章纲补章节行。
   */
  const startBatch = useCallback(async (
    explicitNos?: readonly number[],
    options?: { readonly backfill?: boolean },
  ): Promise<void> => {
    if (resolved.id === '') return;
    setBatchBusy(true);
    try {
      let chapterNos = [...(explicitNos ?? pickedNos)];
      if (options?.backfill === true) {
        // 章纲有缺号：只物化章节行是补不出来的（缺口章号在章纲里不存在），
        // 必须先按全书大纲生成章纲；补完自动续跑（gapResumeRef）。
        if (outlineGapNos.length > 0) {
          gapResumeRef.current = true;
          const started = await startOutlineGapFill();
          if (started) return;
          gapResumeRef.current = false;
          // 发起失败（典型：服务端判定「没有缺号」= 界面索引过期）→ 刷新章纲后照常往下走。
          // 绝不能在这里 return：作者点的是「生成」，请求不能因为一次补缺失败被吞掉。
          await reloadOutlinePlan();
        }
        // 服务端只补缺失章号（幂等）；失败也继续——本来就不缺章的书不受影响。
        await api.materializeChapters(resolved.id).catch(() => undefined);
        const fresh = await loadChapters();
        chapterNos = fresh
          .filter((item) => item.status !== 'adopted' && item.status !== 'generating')
          .map((item) => item.chapterNo)
          .sort((a, b) => a - b);
      }
      if (chapterNos.length === 0) return;
      const result = await api.startBatchGeneration(resolved.id, chapterNos, idempotencyKey(), {
        autoAudit: batchAutoAudit,
      });
      setPicked(new Set());
      await loadChapters();
      notify(
        `批量生成已开始（${String(result.queued.length)} 章）`,
        result.deduped
          ? '这一批还在跑，已带回原任务进度'
          : batchAutoAudit
            ? '写完的章留作草稿；每 5 章自动巡检一次，发现一致性问题会自动出「待合并修订稿」'
            : '写完的章留作草稿，之后可逐章审查或一次性定稿',
      );
    } catch (catchError) {
      notify('批量生成未开始', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    } finally {
      setBatchBusy(false);
    }
  }, [resolved.id, pickedNos, batchAutoAudit, outlineGapNos, startOutlineGapFill, loadChapters, notify, reloadOutlinePlan]);

  // 「一键生成全部」补完章纲后要能自己续跑；useCallback 里不能引用自身，用 ref 转一手。
  useEffect(() => {
    startBatchRef.current = (nos) => startBatch(nos);
  }, [startBatch]);

  const adoptBatch = useCallback(
    async (ids: readonly string[]): Promise<void> => {
      if (resolved.id === '' || ids.length === 0) return;
      setBatchBusy(true);
      let adoptedCount = 0;
      let skippedCount = 0;
      let stoppedAt = '';
      // 全选上千章时一次送会被服务端拒（单次上限 200 章），分批跑完再一并交代。
      for (let offset = 0; offset < ids.length; offset += ADOPT_CHUNK_SIZE) {
        try {
          const result = await api.adoptChapters(resolved.id, ids.slice(offset, offset + ADOPT_CHUNK_SIZE));
          adoptedCount += result.adoptedCount;
          skippedCount += result.skippedCount;
        } catch (catchError) {
          stoppedAt = catchError instanceof ApiError ? catchError.message : '请稍后重试';
          break;
        }
      }
      setPicked(new Set());
      await loadChapters();
      if (stoppedAt !== '') {
        notify('批量定稿未跑完', `已定稿 ${String(adoptedCount)} 章后中断：${stoppedAt}`, 'error');
      } else {
        notify(
          `${String(adoptedCount)} 章已定稿`,
          skippedCount > 0 ? `另有 ${String(skippedCount)} 章本来就是定稿状态` : '记忆与摘要按章继续累计',
        );
      }
      setBatchBusy(false);
    },
    [resolved.id, loadChapters, notify],
  );

  const stopBatch = useCallback(
    async (action: 'pause' | 'cancel'): Promise<void> => {
      if (batchTask === null) return;
      try {
        if (action === 'pause') await api.pauseTask(batchTask.id);
        else await api.cancelTask(batchTask.id);
        await loadChapters();
        notify(
          action === 'pause' ? '已请求暂停' : '已取消这一批',
          action === 'pause'
            ? '当前章写完后停下，已写完的章保留；续跑就再选剩下的章'
            : '未开始的章已退回原状态',
        );
      } catch (catchError) {
        notify('操作失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
      }
    },
    [batchTask, loadChapters, notify],
  );

  // 批次 2.3：取最近一次 L2 章纲，做成 章号 → {信息增量/章末钩/目标字数} 的索引。
  // 章纲缺失或未生成是常态，失败一律静默（不打断写作主流程）。
  // 逻辑已抽到 reloadOutlinePlan：补章纲/物化之后要能再读一遍。
  useEffect(() => {
    void reloadOutlinePlan();
  }, [reloadOutlinePlan]);

  // 批次 2.1：⌘/Ctrl+Enter 进出专注，Esc 退出。IME 组合期间不响应。
  // 专注状态属于页面：切作品即退出，避免跨作品残留。
  useEffect(() => {
    setFocusMode(false);
  }, [resolved.id]);

  // 章节树视口高度跟随容器（B0-2）：写死 560 会在矮窗口把正文挤出首屏。
  // 之前用 useRef + useEffect([]) 绑 ResizeObserver：首次挂载时 loading=true、树还没渲染，
  // effect 拿到 null 直接返回，之后树挂载也再没人观测——treeHeight 永远停在 560，
  // 批量栏被挤进面板滚动区外，「生成所选」按钮看起来凭空消失。
  // 改成 callback ref：元素真正挂上 DOM 的那一刻才建 observer，卸载时自动断开。
  const [treeBox, setTreeBox] = useState<HTMLDivElement | null>(null);
  const [treeHeight, setTreeHeight] = useState(560);
  useEffect(() => {
    if (treeBox === null || typeof ResizeObserver === 'undefined') return;
    const update = (): void => setTreeHeight(Math.max(160, treeBox.clientHeight));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(treeBox);
    return () => observer.disconnect();
  }, [treeBox]);

  // 智能体面板折叠（B0-2）：窄窗（<1280）默认收成一条状态栏，Ctrl+3 展开；
  // 内容始终在 DOM 里，测试与键盘路径不变。宽窗默认展开。
  const [agentOpen, setAgentOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth >= 1280 : true,
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        if (focusMode) exitFocus();
        else setFocusMode(true);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '3') {
        event.preventDefault();
        setAgentOpen(true);
        return;
      }
      // 专注模式一等入口（B2）：任何位置 Ctrl/⌘+Shift+F 直接进稿纸。
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setFocusMode(true);
        return;
      }
      if (event.key === 'Escape') exitFocus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => { window.removeEventListener('keydown', onKeyDown); };
  }, [focusMode, exitFocus]);

  const refreshPending = useCallback(async (chapterId: string): Promise<void> => {
    try {
      const value = await api.listPendingRevisions(chapterId);
      setPendingRevisions(value.items);
    } catch {
      setPendingRevisions([]);
    }
  }, []);

  const applyPipelineFromDetail = useCallback((value: ChapterDetailView): void => {
    const meta = value.meta ?? {};
    const raw = meta.constraint_bundle_json;
    const hash = typeof meta.constraint_bundle_hash === 'string' ? meta.constraint_bundle_hash : '';
    if (hash === '' || typeof raw !== 'object' || raw === null) {
      setBundle(null);
      setBundleStatus((current) => (current === 'degraded' ? current : 'empty'));
      return;
    }
    const payload = raw as Record<string, unknown>;
    const chapterNo = Number(payload.chapterNo ?? 0);
    setBundle({
      hash,
      mustKeep: Array.isArray(payload.mustKeep) ? payload.mustKeep.length : 0,
      mustNot: Array.isArray(payload.mustNot) ? payload.mustNot.length : 0,
      chapterNo,
    });
    setBundleStatus(chapterNo > 0 && chapterNo !== value.chapter.chapterNo ? 'stale' : 'ok');
  }, []);

  const loadFullbookIssues = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    try {
      const value = await api.listConsistencyIssues(resolved.id, { detector: 'fullbook_llm', limit: 50 });
      setFullbookIssues(value.items);
    } catch {
      setFullbookIssues([]);
    }
  }, [resolved.id]);

  const loadMemoryFile = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    try {
      setMemoryFile(await api.getMemoryFile(resolved.id));
    } catch {
      setMemoryFile(null);
    }
  }, [resolved.id]);

  const refreshMemory = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    setMemoryBusy(true);
    setMemoryMsg('正在提交刷新…');
    try {
      const result = await api.refreshMemoryFile(resolved.id);
      setMemoryMsg(
        result.deduped
          ? `30 秒内已有相同内容的刷新任务（${result.taskId.slice(0, 8)}），已复用`
          : `刷新任务 ${result.taskId.slice(0, 8)} 已提交`,
      );
      await api.waitForTask(result.taskId, { intervalMs: 500, timeoutMs: 90_000 }).catch(() => null);
      await loadMemoryFile();
    } catch (catchError) {
      setMemoryMsg(catchError instanceof ApiError ? catchError.message : '刷新失败');
    } finally {
      setMemoryBusy(false);
    }
  }, [resolved.id, loadMemoryFile]);

  const loadUsage = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    try {
      setUsage(await api.getUsage(resolved.id));
    } catch {
      setUsage(null);
    }
  }, [resolved.id]);

  const loadDetail = useCallback(async (chapterId: string): Promise<void> => {
    if (chapterId === '') return;
    const epoch = epochRef.current + 1;
    epochRef.current = epoch;
    // 切章即与旧流脱钩（epoch 守卫丢弃回调）；生成任务在服务端继续跑。
    setStreamAttached(false);
    setDetailLoading(true);
    try {
      const [value, revisions, snapshotList, styleResponse] = await Promise.all([
        api.getChapter(chapterId),
        api.listPendingRevisions(chapterId).catch(() => ({ items: [] as readonly PendingRevisionView[] })),
        api.listReviewSnapshots(chapterId).catch(() => ({ items: [] as readonly ReviewSnapshotView[] })),
        // 文风风险只是旁证，没算过/404 也不能影响章节详情加载。
        api.getChapterAiStyle(chapterId).catch(() => null),
      ]);
      if (epoch !== epochRef.current) return;
      setDetail(value);
      setEditor(value.currentVersion?.body ?? '');
      setStreamedText('');
      setGenDone(null);
      setIssues([]);
      setCost(null);
      setAiStyle(styleResponse);
      setAiStyleError('');
      setAiStyleBusy(false);
      setPendingRevisions(revisions.items);
      setSnapshots(snapshotList.items);
      setSnapshotInfo(null);
      setSnapshotError('');
      setIssueDecisions({});
      setAuthorItems([]);
      setAuthorDraft('');
      setGuidance('');
      setStaleNotice('');
      setPipelineNotice('');
      setPhases({ memory: 'idle', writer: 'idle', auditor: 'idle' });
      setPipelineMeta(null);
      setMemoryMsg('');
      if (value.meta?.constraint_bundle_hash === undefined) setBundleStatus('empty');
      applyPipelineFromDetail(value);
      void loadFullbookIssues();
      void loadMemoryFile();
      void loadUsage();
      dirty.current = false;
      setSaveState('');
    } catch (catchError) {
      if (epoch === epochRef.current) {
        setError(catchError instanceof ApiError ? catchError.message : '章节加载失败');
      }
    } finally {
      if (epoch === epochRef.current) setDetailLoading(false);
    }
  }, [applyPipelineFromDetail, loadFullbookIssues, loadMemoryFile, loadUsage]);

  useEffect(() => {
    if (selectedId !== '') void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  useEffect(() => () => {
    // 离开工作台时防抖里的正文必须先落库，否则最后 1.5 秒的打字内容会静默丢失。
    flushPendingSave();
    if (flushTimer.current !== null) window.clearTimeout(flushTimer.current);
    abortStream.current?.abort();
  }, [flushPendingSave]);

  const rerunAiStyle = useCallback(async (): Promise<void> => {
    if (selectedId === '') return;
    const epoch = epochRef.current;
    setAiStyleBusy(true);
    setAiStyleError('');
    try {
      const value = await api.runChapterAiStyle(selectedId);
      if (epoch !== epochRef.current) return;
      setAiStyle(value);
    } catch (catchError) {
      if (epoch === epochRef.current) {
        setAiStyleError(catchError instanceof ApiError ? catchError.message : '文风风险检测失败');
      }
    } finally {
      if (epoch === epochRef.current) setAiStyleBusy(false);
    }
  }, [selectedId]);

  const loadContext = useCallback(async (chapterId: string): Promise<void> => {
    if (chapterId === '') return;
    const seq = contextSeq.current + 1;
    contextSeq.current = seq;
    setContextBusy(true);
    setContextError('');
    // 先清掉上一章的清单：切章时不能让作者看见两秒别的章的发送内容。
    setContextView(null);
    try {
      const value = await api.getChapterContext(chapterId);
      if (seq === contextSeq.current) setContextView(value);
    } catch (catchError) {
      if (seq === contextSeq.current) {
        setContextView(null);
        setContextError(catchError instanceof ApiError ? catchError.message : '发送清单读取失败');
      }
    } finally {
      if (seq === contextSeq.current) setContextBusy(false);
    }
  }, []);

  // 上下文页是「按需读」：没打开过就不多打一次请求；打开着再切章，清单必须跟着换成新章的。
  useEffect(() => {
    if (!contextOpen) {
      setContextView(null);
      return;
    }
    void loadContext(selectedId);
  }, [contextOpen, contextNonce, selectedId, loadContext]);

  const loadVersions = useCallback(async (chapterId: string): Promise<void> => {
    if (chapterId === '') return;
    const seq = versionsSeq.current + 1;
    versionsSeq.current = seq;
    setVersionsBusy(true);
    setVersionsError('');
    // 切章先清上一章的版本表与预览，否则「回退到 v3」会指到别的章上
    setVersions([]);
    setPreviewVersion(null);
    try {
      const value = await api.listChapterVersions(chapterId);
      if (seq === versionsSeq.current) setVersions(value.items);
    } catch (catchError) {
      if (seq === versionsSeq.current) {
        setVersionsError(catchError instanceof ApiError ? catchError.message : '历史版本读取失败');
      }
    } finally {
      if (seq === versionsSeq.current) setVersionsBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!versionsOpen) return;
    void loadVersions(selectedId);
  }, [versionsOpen, selectedId, loadVersions]);

  const previewChapterVersion = async (versionId: string): Promise<void> => {
    setVersionsError('');
    try {
      setPreviewVersion(await api.getChapterVersion(versionId));
    } catch (catchError) {
      setVersionsError(catchError instanceof ApiError ? catchError.message : '版本正文读取失败');
    }
  };

  /**
   * 回退到指定版本。这里必须二次确认：回退不是「查看」，它会把这一章的当前正文换掉，
   * 并按服务端规则把后续有正文的章标成待复核（`staleCount` 就是这次动作的真实代价）。
   * 确认沿用本页与应用其余破坏性动作同一套 `window.confirm`，不另造一套弹层。
   */
  const rollbackToVersion = async (version: ChapterVersionSummary): Promise<void> => {
    if (detail === null) return;
    const label = `v${String(version.versionNo)}（${versionOriginLabel(version.origin)} · ${String(version.wordCount)} 字）`;
    if (
      !window.confirm(
        `确定回退到 ${label}？\n\n这一章的当前正文会被换成该版本；后续写过正文的章节会标为待复核。\n版本本身不会被删除，随时可以再回退回来。`,
      )
    ) {
      return;
    }
    setRollingBackId(version.id);
    setVersionsError('');
    setVersionNotice('');
    try {
      const result = await api.rollbackChapter(detail.chapter.id, version.id);
      setDetail((current) =>
        current === null || current.chapter.id !== result.chapter.id
          ? current
          : { ...current, chapter: result.chapter, currentVersion: result.version },
      );
      await Promise.all([loadDetail(result.chapter.id), loadVersions(result.chapter.id)]);
      setVersionNotice(
        result.staleCount === 0
          ? `已回退到 ${label}；后续没有需要复核的章节`
          : `已回退到 ${label}；后续 ${String(result.staleCount)} 章已标待复核`,
      );
      notify('已回退版本', `第 ${String(result.chapter.chapterNo)} 章回到 ${label}`);
    } catch (catchError) {
      setVersionsError(catchError instanceof ApiError ? catchError.message : '回退失败');
    } finally {
      setRollingBackId('');
    }
  };

  const loadDaily = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    try {
      setDaily(await api.getWritingDaily(resolved.id, 30));
    } catch {
      // 目标条是锦上添花：读不到就显示 0，不打扰写作
      setDaily(null);
    }
  }, [resolved.id]);

  useEffect(() => {
    void loadDaily();
  }, [loadDaily]);

  const updateDailyTarget = (raw: string): void => {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return;
    const next = Math.round(value);
    setDailyTarget(next);
    try {
      localStorage.setItem('novel:daily-target', String(next));
    } catch {
      // 隐私模式禁用存储：只影响本机记忆，不影响功能
    }
  };

  const saveNow = useCallback(async (): Promise<void> => {
    if (detail === null || !dirty.current) return;
    try {
      const saved = await api.saveChapterVersion(detail.chapter.id, editorValue.current);
      dirty.current = false;
      setSaveState(`已保存 ${new Date().toLocaleTimeString('zh-CN')}`);
      // 落库回来时作者可能已经切到别的章：只认当初那一章，别把它的字数/状态盖到当前视图上。
      setDetail((current) => current === null || current.chapter.id !== saved.chapter.id ? current : {
        ...current,
        chapter: { ...current.chapter, ...saved.chapter },
        currentVersion: { ...saved.version },
      });
      setChapters((current) => current.map((item) => item.id === saved.chapter.id ? { ...item, ...saved.chapter } : item));
      void loadDaily();
    } catch (catchError) {
      setSaveState(`保存失败：${catchError instanceof ApiError ? catchError.message : '未知错误'}`);
    }
  }, [detail, loadDaily]);
  saveNowRef.current = saveNow;

  const onEditorChange = (value: string): void => {
    setEditor(value);
    dirty.current = true;
    setSaveState('未保存');
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    // 自动保存：停止输入 1.5s 后落库（验收要求 ≤30s）
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      void saveNow();
    }, 1500);
  };

  const toggleTypewriter = (next: boolean): void => {
    setTypewriter(next);
    try {
      localStorage.setItem('novel:typewriter', next ? '1' : '0');
    } catch {
      // 隐私模式禁用存储：只影响本机记忆
    }
  };

  /** 打字机滚动：按光标在全文的比例近似居中（textarea 量不到真实行高，够用即可）。 */
  const onEditorInput = (target: HTMLTextAreaElement, value: string): void => {
    onEditorChange(value);
    if (!typewriter) return;
    const max = target.scrollHeight - target.clientHeight;
    if (max <= 0 || value.length === 0) return;
    const ratio = target.selectionStart / value.length;
    target.scrollTop = Math.max(0, Math.min(max, ratio * target.scrollHeight - target.clientHeight * 0.4));
  };

  const onEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Tab' || event.shiftKey) return;
    event.preventDefault();
    const target = event.currentTarget;
    const start = target.selectionStart;
    const end = target.selectionEnd;
    const next = `${editorValue.current.slice(0, start)}\u2003\u2003${editorValue.current.slice(end)}`;
    onEditorChange(next);
    window.requestAnimationFrame(() => {
      target.selectionStart = start + 2;
      target.selectionEnd = start + 2;
    });
  };

  // S3-UI-01：取编辑器选区作为检索词；没选中就开空抽屉让人自己输。
  const openQuickSearch = useCallback((): void => {
    const target = editorRef.current;
    if (target === null) {
      setQuickSearchSeed('');
      setQuickSearchOpen(true);
      return;
    }
    const selected = target.value.slice(target.selectionStart, target.selectionEnd).trim().slice(0, 40);
    setQuickSearchSeed(selected);
    setQuickSearchOpen(true);
  }, []);

  // 插入引用时保留来源标注：抄了要能回溯到哪本书哪一章。
  const insertAtCursor = useCallback((text: string): void => {
    const target = editorRef.current;
    const current = editorValue.current;
    const start = target === null ? current.length : target.selectionStart;
    const end = target === null ? current.length : target.selectionEnd;
    const next = `${current.slice(0, start)}${text}${current.slice(end)}`;
    onEditorChange(next);
    window.requestAnimationFrame(() => {
      if (target === null) return;
      target.focus();
      target.selectionStart = start + text.length;
      target.selectionEnd = start + text.length;
    });
  }, [onEditorChange]);

  /**
   * 取当前选区（批次 1.4）：
   * 优先用 textarea 的实时选区；点按钮会先让 textarea 失焦，部分环境里 selectionStart 会归零，
   * 所以同时保存 onSelect 抓到的最后一次非空选区作为兜底。
   */
  const captureSelection = useCallback((): { text: string; start: number; end: number } => {
    const target = editorRef.current;
    const live = target === null ? null : { start: target.selectionStart, end: target.selectionEnd };
    const range = live !== null && live.end > live.start ? live : selectionRef.current;
    return {
      text: editorValue.current.slice(range.start, range.end).trim(),
      start: range.start,
      end: range.end,
    };
  }, []);

  const openSaveMaterial = useCallback((): void => {
    const { text } = captureSelection();
    if (text === '') {
      notify('先选中一段正文', '选中想留着的那几句，再点「存素材」', 'error');
      return;
    }
    setMaterialDraft({ open: true, kind: 'snippet', title: '', tags: '', content: text });
  }, [captureSelection, notify]);

  const saveMaterial = async (): Promise<void> => {
    if (resolved.id === '' || detail === null || materialDraft.content.trim() === '') return;
    setMaterialSaving(true);
    try {
      const tags = splitTags(materialDraft.tags);
      await api.createMaterial(resolved.id, {
        kind: materialDraft.kind,
        content: materialDraft.content.trim(),
        ...(materialDraft.title.trim() === '' ? {} : { title: materialDraft.title.trim() }),
        ...(tags.length === 0 ? {} : { tags }),
        // 来源记到章：日后插回正文时知道这段是从哪一章拆出来的
        source: { from: `第 ${String(detail.chapter.chapterNo)} 章`, refId: detail.chapter.id },
      });
      setMaterialDraft(EMPTY_MATERIAL_DRAFT);
      notify('已存入素材', `来自第 ${String(detail.chapter.chapterNo)} 章，可从「素材库」抽屉插回正文`);
    } catch (catchError) {
      notify('存入素材失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    } finally {
      setMaterialSaving(false);
    }
  };

  const openMaterials = async (): Promise<void> => {
    setMaterialDrawerOpen(true);
    if (resolved.id === '') return;
    setMaterialLoading(true);
    try {
      const page = await api.listMaterials(resolved.id);
      setMaterials(page.items);
    } catch (catchError) {
      notify('素材读取失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    } finally {
      setMaterialLoading(false);
    }
  };

  const visibleMaterials = useMemo(() => {
    const keyword = materialQuery.trim();
    if (keyword === '') return materials;
    return materials.filter((item) => `${item.title ?? ''}${item.content}${item.tags.join('')}`.includes(keyword));
  }, [materials, materialQuery]);

  // ── 建议 / 续写的取消与等待读数 ────────────────────────────────────────
  // 本机模型一次续写可能要几分钟：等的时候必须有「取消」和已等待秒数，不能只给个骨架屏。
  const suggestAbort = useRef<AbortController | null>(null);
  const contAbort = useRef<AbortController | null>(null);
  const [suggestElapsed, setSuggestElapsed] = useState(0);
  const [contElapsed, setContElapsed] = useState(0);

  useEffect(() => {
    if (!suggestBusy) return undefined;
    setSuggestElapsed(0);
    const timer = setInterval(() => setSuggestElapsed((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [suggestBusy]);

  useEffect(() => {
    if (!contBusy) return undefined;
    setContElapsed(0);
    const timer = setInterval(() => setContElapsed((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [contBusy]);

  const runSuggest = useCallback(async (
    mode: SuggestView['mode'],
    range: { start: number; end: number },
  ): Promise<void> => {
    if (detail === null) return;
    const selection = editorValue.current.slice(range.start, range.end).trim();
    if (selection === '') {
      setSuggestError('选区是空的，重新选一段再试');
      return;
    }
    setSuggestBusy(true);
    setSuggestError('');
    setSuggestItems([]);
    const controller = new AbortController();
    suggestAbort.current?.abort();
    suggestAbort.current = controller;
    try {
      const context = editorValue.current.slice(Math.max(0, range.start - 600), range.start).trim();
      const view = await api.suggestSegment(detail.chapter.id, {
        mode,
        selection,
        ...(context === '' ? {} : { context }),
      }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setSuggestItems(view.items);
    } catch (catchError) {
      if ((catchError as { name?: string }).name === 'AbortError') return;
      setSuggestError(catchError instanceof ApiError ? catchError.message : '建议生成失败，请稍后重试');
    } finally {
      // 只有「还在等这一次」的请求才收 loading：连点换一批时，被丢弃的旧请求不能把新请求的等待态清零。
      if (suggestAbort.current === controller) {
        suggestAbort.current = null;
        setSuggestBusy(false);
      }
    }
  }, [detail]);

  const cancelSuggest = useCallback((): void => {
    suggestAbort.current?.abort();
    suggestAbort.current = null;
    setSuggestBusy(false);
    setSuggestError('');
    notify('已取消建议', '不再等待本次生成；结果回来也不会再上屏');
  }, [notify]);

  const openSuggest = useCallback((): void => {
    const { text, start, end } = captureSelection();
    if (text === '') {
      notify('先选中一段正文', '选中要改的那句或那一段，再点「建议」', 'error');
      return;
    }
    setSuggestRange({ start, end });
    setSuggestItems([]);
    setSuggestError('');
    setSuggestOpen(true);
    void runSuggest(suggestMode, { start, end });
  }, [captureSelection, notify, runSuggest, suggestMode]);

  /** 采纳：改写类替换选区，走向类追加到选区之后。全程只改编辑器，落库仍走自动保存。 */
  const applySuggestion = (text: string): void => {
    const value = editorValue.current;
    const next = suggestMode === 'next_beats'
      ? `${value.slice(0, suggestRange.end)}\n${text}\n${value.slice(suggestRange.end)}`
      : `${value.slice(0, suggestRange.start)}${text}${value.slice(suggestRange.end)}`;
    onEditorChange(next);
    setSuggestOpen(false);
    setSuggestItems([]);
    notify('已插入建议', '正文已改动，仍按自动保存节奏落库');
  };

  // 切章即清空建议：不把上一章的候选带到下一章
  useEffect(() => {
    setSuggestOpen(false);
    setSuggestItems([]);
    setSuggestError('');
  }, [detail?.chapter.id]);

  const openContinuation = useCallback((): void => {
    setContTail(editorValue.current.slice(-800));
    setContSummary('');
    setContChange('');
    setContBeat('');
    setContWords('800');
    setContText('');
    setContError('');
    setContOpen(true);
  }, []);

  const runContinuation = useCallback(async (): Promise<void> => {
    if (detail === null) return;
    setContBusy(true);
    setContError('');
    setContText('');
    const controller = new AbortController();
    contAbort.current?.abort();
    contAbort.current = controller;
    try {
      const view = await api.continueScene(detail.chapter.id, {
        tail: contTail.trim(),
        ...(contSummary.trim() === '' ? {} : { summary: contSummary.trim() }),
        ...(contChange.trim() === '' ? {} : { sceneChange: contChange.trim() }),
        ...(contBeat.trim() === '' ? {} : { nextBeat: contBeat.trim() }),
        wordTarget: Number(contWords) || 800,
      }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setContText(view.text);
    } catch (catchError) {
      if ((catchError as { name?: string }).name === 'AbortError') return;
      setContError(catchError instanceof ApiError ? catchError.message : '续写失败，请稍后重试');
    } finally {
      if (contAbort.current === controller) {
        contAbort.current = null;
        setContBusy(false);
      }
    }
  }, [detail, contTail, contSummary, contChange, contBeat, contWords]);

  const cancelContinuation = useCallback((): void => {
    contAbort.current?.abort();
    contAbort.current = null;
    setContBusy(false);
    setContError('');
    notify('已取消续写', '不再等待本次生成；结果回来也不会再上屏');
  }, [notify]);

  // ── 文风修订（FR-08 手动入口）────────────────────────────────────────────
  // 修订模型缺席时服务端 503 带 actionUrl；产物始终是「待合并修订稿」，不逐段确认不会替换正文。
  const styleReviseAbort = useRef<AbortController | null>(null);
  const [styleReviseBusy, setStyleReviseBusy] = useState(false);
  const [styleReviseElapsed, setStyleReviseElapsed] = useState(0);
  const [styleReviseError, setStyleReviseError] = useState<GenerationFailure | null>(null);

  useEffect(() => {
    if (!styleReviseBusy) return undefined;
    setStyleReviseElapsed(0);
    const timer = setInterval(() => setStyleReviseElapsed((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [styleReviseBusy]);

  const runStyleRevise = useCallback(async (): Promise<void> => {
    if (detail === null || styleReviseBusy) return;
    setStyleReviseBusy(true);
    setStyleReviseError(null);
    const controller = new AbortController();
    styleReviseAbort.current?.abort();
    styleReviseAbort.current = controller;
    try {
      const view = await api.reviseChapterStyle(detail.chapter.id, { mode: 'auto' }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      notify('修订稿已产出', `第 ${String(view.pendingVersionNo)} 版待逐段确认；不确认不会替换正文`);
      await refreshPending(detail.chapter.id);
    } catch (catchError) {
      if ((catchError as { name?: string }).name === 'AbortError') return;
      setStyleReviseError(failureFrom(catchError, '文风修订失败'));
    } finally {
      if (styleReviseAbort.current === controller) {
        styleReviseAbort.current = null;
        setStyleReviseBusy(false);
      }
    }
  }, [detail, notify, refreshPending, styleReviseBusy]);

  const cancelStyleRevise = useCallback((): void => {
    styleReviseAbort.current?.abort();
    styleReviseAbort.current = null;
    setStyleReviseBusy(false);
    notify('已取消文风修订', '未产出的话不会留下修订稿');
  }, [notify]);

  const insertContinuation = (): void => {
    if (contText.trim() === '') return;
    const next = `${editorValue.current.trimEnd()}\n\n${contText.trim()}\n`;
    onEditorChange(next);
    setContOpen(false);
    setContText('');
    notify('续写已插入正文', '尚未保存为新版本前，可继续修改；自动保存 1.5 秒后落库');
  };

  const runProofread = useCallback(async (): Promise<void> => {
    if (detail === null) return;
    setProofOpen(true);
    setProofBusy(true);
    setProofError('');
    try {
      const view = await api.proofreadChapter(detail.chapter.id);
      setProofItems(view.items);
      setProofPet(view.petPhrases);
    } catch (catchError) {
      setProofError(catchError instanceof ApiError ? catchError.message : '校对失败，请稍后重试');
    } finally {
      setProofBusy(false);
    }
  }, [detail]);

  const ignoreProofItem = useCallback(async (id: string): Promise<void> => {
    try {
      await api.ignoreStyleFinding(id, '作者忽略');
      setProofItems((current) => current.filter((item) => item.id !== id));
    } catch (catchError) {
      setProofError(catchError instanceof ApiError ? catchError.message : '忽略失败');
    }
  }, []);

  const previewReplace = useCallback(async (): Promise<void> => {
    if (detail === null) return;
    const query = replaceQuery.trim();
    if (query === '') {
      setReplaceError('先填要查找的词');
      return;
    }
    setReplaceBusy(true);
    setReplaceError('');
    try {
      const view = await api.previewReplacements(detail.chapter.id, query);
      setReplaceMatches(view.items);
      setReplacePicked(Object.fromEntries(view.items.map((_, index) => [index, true])));
      if (view.items.length === 0) setReplaceError('正文里没有找到这个词');
    } catch (catchError) {
      setReplaceError(catchError instanceof ApiError ? catchError.message : '预览失败');
    } finally {
      setReplaceBusy(false);
    }
  }, [detail, replaceQuery]);

  const applyReplace = useCallback(async (): Promise<void> => {
    if (detail === null) return;
    const spans = replaceMatches
      .filter((_, index) => replacePicked[index] !== false)
      .map((match) => ({ start: match.start, end: match.end }));
    if (spans.length === 0) {
      setReplaceError('至少勾选一处');
      return;
    }
    setReplaceBusy(true);
    setReplaceError('');
    try {
      const result = await api.applyReplacements(detail.chapter.id, {
        query: replaceQuery.trim(),
        replacement: replaceWith,
        spans,
      });
      setReplaceOpen(false);
      setReplaceMatches([]);
      setReplacePicked({});
      setSaveState(`已替换 ${String(result.replaced)} 处`);
      notify('替换完成', `产生新版本（${String(result.replaced)} 处），旧版本保留`);
      void loadDetail(detail.chapter.id);
      void loadChapters();
    } catch (catchError) {
      setReplaceError(catchError instanceof ApiError ? catchError.message : '替换失败');
    } finally {
      setReplaceBusy(false);
    }
  }, [detail, loadChapters, loadDetail, notify, replaceMatches, replacePicked, replaceQuery, replaceWith]);

  const flushTokens = useCallback((): void => {
    if (flushTimer.current !== null) {
      window.clearTimeout(flushTimer.current);
      flushTimer.current = null;
    }
    const pending = tokenBuffer.current;
    tokenBuffer.current = '';
    if (pending !== '') setStreamedText((current) => current + pending);
  }, []);

  const beginStream = useCallback(async (generationId: string, taskId: string): Promise<void> => {
    setGenInfo({ generationId, taskId });
    setGeneratingChapterId(selectedId);
    setStreamAttached(true);
    const controller = new AbortController();
    abortStream.current = controller;
    const epoch = epochRef.current;
    const generatingChapterNo = chapters.find((item) => item.id === selectedId)?.chapterNo ?? null;
    const handlers: GenerationStreamHandlers = {
      onToken: (text) => {
        if (epoch !== epochRef.current) return;
        tokenBuffer.current += text;
        if (flushTimer.current === null) {
          flushTimer.current = window.setTimeout(() => {
            flushTimer.current = null;
            const pending = tokenBuffer.current;
            tokenBuffer.current = '';
            if (pending !== '') setStreamedText((current) => current + pending);
          }, 30);
        }
      },
      onConsistency: (data) => {
        if (epoch !== epochRef.current) return;
        setIssues(data.issues);
        const defaults: Record<string, 'apply' | 'ignore' | 'waive'> = {};
        data.issues.forEach((issue, index) => {
          defaults[issueKey(issue, index)] = 'apply';
        });
        setIssueDecisions(defaults);
      },
      onMeta: (data) => {
        if (epoch !== epochRef.current) return;
        const pipeline = data.pipeline;
        if (typeof pipeline === 'object' && pipeline !== null) {
          setPipelineMeta(pipeline as Record<string, unknown>);
        }
      },
      onCost: (data) => {
        if (epoch === epochRef.current) setCost(data);
      },
      onWarning: (data) => {
        if (epoch !== epochRef.current) return;
        if (data.code === 'E_MODEL_SWITCHED') {
          setWarningNotice(String(data.message ?? '主模型失败，已切换备用模型，本章仍会继续。'));
        } else if (data.code === 'E_MEMORY_DEGRADED') {
          setWarningNotice(
            `记忆官降级（${String(data.reason ?? 'unknown')}）：本章改用本地上下文写作，不影响成稿。`,
          );
        }
      },
      onPhase: (data) => {
        if (epoch !== epochRef.current) return;
        const role = String(data.role ?? '');
        if (role !== 'memory' && role !== 'writer' && role !== 'auditor') return;
        const status = String(data.status ?? '');
        setPhases((current) => ({ ...current, [role]: status }));
        if (role === 'memory' && status === 'degraded') setBundleStatus('degraded');
        if (status === 'degraded' || status === 'skipped') return; // 降级另有 warning 帧
        const label = ROLE_LABELS[role];
        setPipelineNotice(`${label}：${status === 'completed' ? '完成' : status}`);
      },
      onAudit: (data) => {
        if (epoch !== epochRef.current) return;
        setPipelineNotice(
          `全书巡检（第 ${String(data.fromChapter ?? '?')}–${String(data.toChapter ?? '?')} 章）：${String(
            data.count ?? 0,
          )} 处跨章问题${data.summary === undefined || data.summary === null ? '' : ` — ${String(data.summary)}`}`,
        );
      },
      onBudget: (data) => {
        if (epoch !== epochRef.current) return;
        const alerts = Array.isArray(data.alerts) ? data.alerts : [];
        const thresholds = alerts
          .map((item) => (typeof item === 'object' && item !== null ? Number((item as { threshold?: unknown }).threshold) : NaN))
          .filter((value) => Number.isFinite(value));
        if (thresholds.length > 0) {
          setWarningNotice(
            `预算已用到 ${thresholds.includes(100) ? '100%' : '80%'}（${String(data.pct ?? '')}%）；${
              data.action === 'pause' ? '超限后将暂停发起新任务，已完成章节保留。' : '仅提醒，不会中断生成。'
            }`,
          );
        }
      },
      onDone: (data) => {
        if (epoch !== epochRef.current) {
          // 作者切去别的章写作了：任务照常完成，结果在服务端，切回该章可见。
          notify(
            '生成完成（后台）',
            generatingChapterNo === null
              ? '本章已生成完毕，切回该章即可查看'
              : `第 ${String(generatingChapterNo)} 章已生成完毕，切回该章即可查看`,
          );
          return;
        }
        flushTokens();
        setGenDone(data);
        setGenerating(false);
        generatingRef.current = false;
        // 架构 §1401：风险是 done 后的旁路，未算完时由前端补拉，不阻塞采纳。
        void api
          .getChapterAiStyle(selectedId)
          .then((value) => {
            if (epoch === epochRef.current) setAiStyle(value);
          })
          .catch(() => undefined);
        if (data.pending === true) {
          setStaleNotice('源稿在生成期间已变化：本次结果已存为「待合并修订稿」，未覆盖当前正文。');
          setSaveState('待合并');
          void refreshPending(selectedId);
          return;
        }
        setSaveState('生成完成');
        const versionId = typeof data.versionId === 'string' ? data.versionId : '';
        if (versionId !== '') {
          void api.getChapter(selectedId).then((value) => {
            if (epoch !== epochRef.current) return;
            setDetail(value);
            setEditor(value.currentVersion?.body ?? '');
            setChapters((current) => current.map((item) => item.id === value.chapter.id ? value.chapter : item));
            applyPipelineFromDetail(value);
            void loadFullbookIssues();
            void loadMemoryFile();
            void loadUsage();
          });
        }
        void refreshPending(selectedId);
      },
      onError: (data) => {
        if (epoch !== epochRef.current) return;
        flushTokens();
        setGenerating(false);
        generatingRef.current = false;
        setGenError({ message: data.message, code: data.code });
        void refreshPending(selectedId);
      },
      onResync: () => {
        void api.getGeneration(generationId).then((value: GenerationView) => {
          if (epoch !== epochRef.current) return;
          if (value.status === 'completed' && value.version !== null) {
            setGenDone({ versionId: value.version.id, versionNo: value.version.versionNo, words: value.version.wordCount });
          }
          setGenerating(false);
          generatingRef.current = false;
        }).catch(() => {
          setGenerating(false);
          generatingRef.current = false;
        });
      },
    };
    try {
      await streamGeneration(generationId, handlers, { signal: controller.signal });
    } catch (catchError) {
      if ((catchError as { name?: string }).name !== 'AbortError') {
        setGenError(failureFrom(catchError, '生成流中断'));
      }
    } finally {
      if (generatingRef.current) {
        setGenerating(false);
        generatingRef.current = false;
      }
      setGeneratingChapterId('');
      setStreamAttached(false);
    }
  }, [selectedId, chapters, flushTokens, refreshPending, notify]);

  const generate = useCallback(async (): Promise<void> => {
    if (detail === null || generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    setGenError(null);
    setGenDone(null);
    setStreamedText('');
    setIssues([]);
    setCost(null);
    setAiStyle(null);
    setAiStyleError('');
    setStaleNotice('');
    setPhases({ memory: 'idle', writer: 'idle', auditor: 'idle' });
    setPipelineMeta(null);
    setBundleStatus('empty');
    setBundle(null);
    tokenBuffer.current = '';
    try {
      const started = await api.startGeneration(detail.chapter.id, `ui-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`);
      await beginStream(started.generationId, started.taskId);
    } catch (catchError) {
      setGenError(failureFrom(catchError, '生成失败'));
      setGenerating(false);
      generatingRef.current = false;
    }
  }, [detail, beginStream]);

  const regenerate = useCallback(async (): Promise<void> => {
    if (detail === null || generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    setGenError(null);
    setGenDone(null);
    setStreamedText('');
    setIssues([]);
    setCost(null);
    setAiStyle(null);
    setAiStyleError('');
    setStaleNotice('');
    setPhases({ memory: 'idle', writer: 'idle', auditor: 'idle' });
    setPipelineMeta(null);
    setBundleStatus('empty');
    setBundle(null);
    tokenBuffer.current = '';
    try {
      const started = await api.regenerate(detail.chapter.id);
      await beginStream(started.generationId, started.taskId);
    } catch (catchError) {
      setGenError(failureFrom(catchError, '重生成失败'));
      setGenerating(false);
      generatingRef.current = false;
    }
  }, [detail, beginStream]);

  const adopt = useCallback(async (): Promise<void> => {
    if (detail === null) return;
    const versionId = typeof genDone?.versionId === 'string' ? genDone.versionId : detail.chapter.currentVersionId ?? undefined;
    try {
      const chapter = await api.adopt(detail.chapter.id, versionId);
      setDetail((current) => current === null ? current : { ...current, chapter });
      setChapters((current) => current.map((item) => item.id === chapter.id ? chapter : item));
      // 采纳完就是采纳完：留着 genDone 会让状态 Chip 卡在「待定稿」，最后一章还会让人再点一次。
      setGenDone(null);
      setGenInfo(null);
      const next = chapters.find((item) => item.chapterNo === chapter.chapterNo + 1);
      if (next !== undefined) selectChapter(next.id);
      notify('本章已采纳', next === undefined ? '已是最后一章' : `已切换到第 ${String(next.chapterNo)} 章`);
    } catch (catchError) {
      notify('采纳失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  }, [detail, genDone, chapters, notify, selectChapter]);

  const pause = useCallback(async (): Promise<void> => {
    abortStream.current?.abort();
    setGenerating(false);
    generatingRef.current = false;
    if (genInfo !== null) {
      await api.pauseTask(genInfo.taskId).catch(() => undefined);
      notify('已请求暂停', '当前章完成后暂停（≤5 秒不再发起新请求）');
    }
  }, [genInfo, notify]);

  // ── 修订稿合并（逐段 diff，Pagekin I-05） ──────────────────────────────
  const openMerge = useCallback((revision: PendingRevisionView): void => {
    const original = detail?.currentVersion?.body ?? '';
    const ops = diffParagraphs(original, revision.body);
    const choices: Record<string, HunkChoice> = {};
    for (const op of ops) if (op.kind === 'hunk') choices[op.key] = 'revised';
    setMergeSource(revision);
    setMergeOps(ops);
    setMergeChoices(choices);
    setMergeManual({});
    setMergeAnchorOverride({});
    setMergeError('');
    setMergeOpen(true);
  }, [detail]);

  const runMerge = async (): Promise<void> => {
    if (detail === null || mergeSource === null) return;
    const body = composeMerged(mergeOps, mergeChoices, mergeManual);
    if (body.trim() === '') {
      setMergeError('合并结果不能为空');
      return;
    }
    setMerging(true);
    setMergeError('');
    try {
      const merged = await api.mergeRevision(detail.chapter.id, mergeSource.id, body);
      setDetail((current) => current === null ? current : { ...current, chapter: merged.chapter, currentVersion: merged.version });
      setChapters((current) => current.map((item) => item.id === merged.chapter.id ? merged.chapter : item));
      setEditor(merged.version.body);
      dirty.current = false;
      setSaveState('已合并');
      setPendingRevisions((current) => current.filter((item) => item.id !== mergeSource.id));
      setMergeOpen(false);
      notify('合并完成', '当前正文已更新为新版本，旧版本仍在历史中');
    } catch (catchError) {
      setMergeError(catchError instanceof ApiError ? catchError.message : '合并失败');
    } finally {
      setMerging(false);
    }
  };

  const discardRevision = async (revision: PendingRevisionView): Promise<void> => {
    if (detail === null) return;
    try {
      await api.discardRevision(detail.chapter.id, revision.id);
      setPendingRevisions((current) => current.filter((item) => item.id !== revision.id));
      notify('已丢弃修订稿', '正文未变化');
    } catch (catchError) {
      notify('丢弃失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  // ── 审稿快照（Pagekin I-02） ───────────────────────────────────────────
  const confirmSnapshot = async (): Promise<void> => {
    if (detail === null) return;
    const versionId = detail.chapter.currentVersionId ?? (typeof genDone?.versionId === 'string' ? genDone.versionId : '');
    if (versionId === '') {
      setSnapshotError('本章还没有可绑定的版本，请先生成或保存');
      return;
    }
    const items: ReviewSnapshotItemView[] = [
      ...issues.map((issue, index) => ({
        ...(typeof issue.id === 'string' && issue.id !== '' ? { issueId: issue.id } : {}),
        ...(typeof issue.dimension === 'string' ? { dimension: issue.dimension } : {}),
        ...(typeof issue.severity === 'string' ? { severity: issue.severity } : {}),
        description: String(issue.quote ?? issue.message ?? issue.dimension ?? '校验问题'),
        decision: issueDecisions[issueKey(issue, index)] ?? 'apply',
        origin: 'ai' as const,
      })),
      ...authorItems
        .filter((item) => item.text.trim() !== '')
        .map((item) => ({ description: item.text.trim(), decision: 'apply' as const, origin: 'author' as const })),
    ];
    if (items.length === 0) {
      setSnapshotError('清单为空：至少保留一条意见或添加自己的意见');
      return;
    }
    setSnapshotError('');
    try {
      const snapshot = await api.createReviewSnapshot(detail.chapter.id, {
        versionId,
        sourceReviewIds: issues
          .map((issue) => (typeof issue.id === 'string' ? issue.id : ''))
          .filter((id) => id !== ''),
        items,
        ...(guidance.trim() === '' ? {} : { guidance: guidance.trim() }),
      });
      setSnapshotInfo(snapshot);
      setSnapshots((current) => [snapshot, ...current]);
      notify('清单已确认', '已生成不可变快照，原始校验记录不会被修改');
    } catch (catchError) {
      setSnapshotError(catchError instanceof ApiError ? catchError.message : '确认失败');
    }
  };

  const loadRecovery = async (candidate: RecoveryCandidateView): Promise<void> => {
    try {
      await api.resolveRecoveryCandidate(candidate.id, 'resume');
      setRecovery((current) => current.filter((item) => item.id !== candidate.id));
      onEditorChange(candidate.partialText);
      notify('已载入恢复候选', '确认后请保存为新版本；未保存前不会影响正文');
    } catch (catchError) {
      notify('载入失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const discardRecovery = async (candidate: RecoveryCandidateView): Promise<void> => {
    try {
      await api.resolveRecoveryCandidate(candidate.id, 'discard');
      setRecovery((current) => current.filter((item) => item.id !== candidate.id));
    } catch (catchError) {
      notify('丢弃失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const cancelTask = async (task: TaskView): Promise<void> => {
    try {
      await api.cancelTask(task.id);
      setTasks((current) => current.map((item) => item.id === task.id ? { ...item, status: 'cancelled' } : item));
      notify('已取消任务', '已完成章节会保留');
    } catch (catchError) {
      notify('取消失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const openExport = (): void => {
    setExportError('');
    setExportRecord(null);
    setExportFrom(String(detail?.chapter.chapterNo ?? 1));
    setExportTo(String(detail?.chapter.chapterNo ?? 1));
    setExportVolume(String(detail?.chapter.volumeNo ?? 1));
    setExportOpen(true);
  };

  const runExport = async (): Promise<void> => {
    if (work === null) return;
    setExporting(true);
    setExportError('');
    setExportRecord(null);
    const scope: ExportScopeView =
      exportScope === 'all'
        ? { scope: 'all' }
        : exportScope === 'volume'
          ? { scope: 'volume', volumeNo: Number(exportVolume) }
          : { scope: 'range', fromChapter: Number(exportFrom), toChapter: Number(exportTo) };
    try {
      const created = await api.createExport(work.id, { format: exportFormat, scope });
      let record = await api.getExport(created.exportId);
      const deadline = Date.now() + 60_000;
      while ((record.status === 'queued' || record.status === 'running') && Date.now() < deadline) {
        setExportRecord(record);
        await new Promise((resolve) => setTimeout(resolve, 400));
        record = await api.getExport(created.exportId);
      }
      setExportRecord(record);
      if (record.status !== 'completed') throw new Error(record.errorCode ?? `导出未完成（${record.status}）`);
      notify('导出完成', `${String(record.wordCount)} 字 · ${record.fileName ?? ''}`);
    } catch (catchError) {
      setExportError(catchError instanceof ApiError ? catchError.message : catchError instanceof Error ? catchError.message : '导出失败');
    } finally {
      setExporting(false);
    }
  };

  const expectedChapters = useMemo(() => {
    if (exportScope === 'all') return chapters.length;
    if (exportScope === 'volume') return chapters.filter((item) => item.volumeNo === Number(exportVolume)).length;
    return chapters.filter((item) => item.chapterNo >= Number(exportFrom) && item.chapterNo <= Number(exportTo)).length;
  }, [chapters, exportScope, exportVolume, exportFrom, exportTo]);

  const commands = useMemo(
    () => [
      { id: 'workspace.generate', label: '生成当前章', hint: '流式生成并落版本', run: () => void generate() },
      { id: 'workspace.adopt', label: '采纳当前章', hint: '采纳后切到下一章', run: () => void adopt() },
      { id: 'workspace.export', label: '导出作品', hint: '全部/卷/章区间', run: () => openExport() },
      { id: 'workspace.pause', label: '暂停生成', hint: '章边界暂停', run: () => void pause() },
    ],
    [generate, adopt, pause, openExport],
  );
  usePageCommands(commands);

  /** 批次 2.3：章节树按卷分组（卷头 + 该卷完成数），卷内仍按 chapterNo 顺序。 */
  type TreeRow =
    | { readonly kind: 'volume'; readonly volumeNo: number; readonly done: number; readonly total: number }
    | { readonly kind: 'chapter'; readonly chapter: ChapterItem };

  /** 「只看草稿」只影响树，不影响选章与编辑器：作者仍可跳去看任意一章。 */
  const treeChapters = useMemo(
    () => (draftOnly ? chapters.filter((item) => item.status === 'draft' || item.status === 'review') : chapters),
    [chapters, draftOnly],
  );

  const treeRows = useMemo<readonly TreeRow[]>(() => {
    const rows: TreeRow[] = [];
    let index = 0;
    while (index < treeChapters.length) {
      const volumeNo = treeChapters[index]?.volumeNo ?? 1;
      const group: ChapterItem[] = [];
      while (index < treeChapters.length && (treeChapters[index]?.volumeNo ?? 1) === volumeNo) {
        const item = treeChapters[index];
        if (item !== undefined) group.push(item);
        index += 1;
      }
      rows.push({ kind: 'volume', volumeNo, done: group.filter((item) => item.status === 'adopted').length, total: group.length });
      for (const chapter of group) rows.push({ kind: 'chapter', chapter });
    }
    return rows;
  }, [treeChapters]);

  /** 批次 6.3：当前章章纲（合并面板用它做「段落大概对应哪一条」的推断）。 */
  const mergePlan = detail === null ? undefined : plan.get(detail.chapter.chapterNo);
  const mergeOutline = useMemo(() => outlineEvents(mergePlan?.events ?? []), [mergePlan]);

  /**
   * 每个改动块落在哪条章纲事件上：按 mergeOps 顺序累计原稿段落下标，
   * 再交给单调分段对齐的结果查表；纯插入块（原稿侧为空）单独对齐它自己的修稿段落。
   */
  const mergeHunkAnchors = useMemo(() => {
    const map = new Map<string, { readonly kind: 'event' | 'span' | 'none'; readonly labels: readonly string[]; readonly confidence: string }>();
    if (!mergeOpen || detail === null) return map;
    const original = detail.currentVersion?.body ?? '';
    const anchors = alignParagraphs(splitParagraphs(original), mergeOutline);
    let cursor = 0;
    for (const op of mergeOps) {
      if (op.kind === 'same') {
        cursor += 1;
        continue;
      }
      const start = cursor;
      cursor += op.original.length;
      if (op.original.length > 0) {
        const anchor = anchorForRange(anchors, start, cursor);
        map.set(op.key, {
          kind: anchor.kind,
          labels: anchor.kind === 'none' ? [] : mergeOutline.slice(anchor.from, anchor.to + 1).map((event) => event.text),
          confidence: anchor.confidence,
        });
        continue;
      }
      // 纯插入：原稿侧没有段落可比，退回用修稿段落自身对一次
      const inserted = alignParagraphs(op.revised, mergeOutline).filter((anchor) => anchor.eventIndex !== null);
      const first = inserted[0];
      map.set(op.key, first === undefined
        ? { kind: 'none', labels: [], confidence: 'low' }
        : { kind: 'event', labels: [mergeOutline[first.eventIndex as number]?.text ?? ''], confidence: first.confidence });
    }
    return map;
  }, [mergeOpen, detail, mergeOps, mergeOutline]);

  /** 「全选」作用在当前可见行上：勾了「只看草稿」时不该把已定稿的章也卷进来。 */
  const visibleIds = useMemo(() => treeChapters.map((item) => item.id), [treeChapters]);
  const pickedVisibleCount = useMemo(
    () => visibleIds.reduce((count, id) => (picked.has(id) ? count + 1 : count), 0),
    [visibleIds, picked],
  );
  const allVisiblePicked = visibleIds.length > 0 && pickedVisibleCount === visibleIds.length;

  const togglePickAll = useCallback((): void => {
    setPicked((current) => {
      const clear = visibleIds.length > 0 && visibleIds.every((id) => current.has(id));
      // 取消全选就清空：留着被「只看草稿」滤掉的勾选，摘掉过滤后会出现没人勾却已选中的章。
      if (clear) return new Set();
      const next = new Set(current);
      for (const id of visibleIds) next.add(id);
      return next;
    });
  }, [visibleIds]);

  if (resolved.id === '') {
    return (
      <div className="page" data-testid="page-workspace">
        {resolved.loading ? <Panel title="工作台"><Skeleton lines={4} label="正在加载作品" /></Panel> : (
          <div className="empty-state"><p>还没有作品。先新建作品或导入旧稿。</p><Button onClick={() => { window.location.hash = '#/works'; }}>返回作品库</Button></div>
        )}
      </div>
    );
  }

  const chapterRoles = (cost?.byRole ?? {}) as Record<string, { readonly costMicro?: string; readonly tokensIn?: number } | undefined>;
  const chapterCache = (cost?.cache ?? {}) as { readonly hitTokens?: number; readonly missTokens?: number };

  const phase = phaseChip(detail?.chapter ?? null, pendingRevisions.length, genDone !== null);
  /** 专注模式红线：暂停/取消入口必须仍可达，所以从任务列表里挑一个在跑的直接给按钮。 */
  const runningTask = tasks.find((task) => task.status === 'running' || task.status === 'queued') ?? null;
  const styleReport = aiStyle?.status === 'completed' ? aiStyle.report ?? null : null;

  /** 生成期间只锁「正在生成的那一章」；别的章照常可写、可查、可续。 */
  const chapterLocked = generating && generatingChapterId === selectedId;

  // 批次 2.1：专注模式的实时字数与目标（目标优先取章纲 word_target，缺省 3000）。
  const focusWords = countWords(editor);
  const focusTarget = (detail === null ? null : plan.get(detail.chapter.chapterNo)?.wordTarget ?? null) ?? DEFAULT_CHAPTER_TARGET;
  // roving tabindex 的初始停靠点：未选中任何章时落在第一章。
  const firstChapterId = treeRows.find((row) => row.kind === 'chapter')?.chapter.id ?? '';

  return (
    <div className="page" data-testid="page-workspace">
      {focusMode ? null : (
        <header className="page-header">
          <div>
            <div className="kicker">WORKSPACE</div>
            <h1>{work?.title ?? '工作台'}</h1>
            <p>章节树 / 编辑器 / 智能体面板；生成在章边界暂停，成本常驻。</p>
          </div>
          <div className="row">
            <Button onClick={openExport}>导出</Button>
            <Button variant="ghost" onClick={() => setFocusMode(true)}>专注</Button>
            <Button variant="primary" onClick={() => void generate()} disabled={generating || detail === null} loading={generating}>
              {generating ? '生成中…' : '生成当前章'}
            </Button>
            <details className="more-menu">
              <summary className="ui-button ui-button--ghost" aria-label="更多页内入口">更多</summary>
              <div className="more-menu__panel">
                <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/read`; }}>通读</Button>
                <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/outline`; }}>大纲</Button>
                <Button variant="ghost" onClick={() => { window.location.hash = `#/bible/${resolved.id}`; }}>设定</Button>
                <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/archive`; }}>档案</Button>
              </div>
            </details>
          </div>
        </header>
      )}

      {focusMode ? (
        <div className="focus-bar" data-testid="focus-bar">
          <strong>专注</strong>
          <span className="mono" data-testid="focus-progress">
            本章 {focusWords} / {focusTarget} 字
          </span>
          {/* 顶栏细条只是「这一章写得怎么样了」的暗示，真信息在左边的 N / M 字里：
              包一层 aria-hidden，读屏不会把它当成第二个进度源。 */}
          {focusTarget > 0 ? (
            <span className="focus-bar__track" aria-hidden="true">
              <Progress variant="line" size="sm" value={focusWords} max={focusTarget} label="本章字数进度" />
            </span>
          ) : null}
          <span className="muted mono" data-testid="focus-daily">
            今日 {daily?.todayWords ?? 0} 字 · 连续 {daily?.streakDays ?? 0} 天
          </span>
          <label className="muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <input
              type="checkbox"
              aria-label="打字机滚动"
              checked={typewriter}
              onChange={(event) => toggleTypewriter(event.target.checked)}
            />
            打字机
          </label>
          {quietCount > 0 ? (
            <span className="focus-badge" data-testid="focus-quiet" title={`专注期间 ${String(quietCount)} 条通知：${quietLatest}`}>
              {quietCount}
            </span>
          ) : null}
          {generating ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => void pause()}>暂停生成</Button>
              {runningTask === null ? null : (
                <Button size="sm" variant="ghost" onClick={() => void cancelTask(runningTask)}>取消任务</Button>
              )}
            </>
          ) : null}
          <Button size="sm" variant="ghost" onClick={exitFocus}>退出（Esc）</Button>
        </div>
      ) : null}

      {focusMode ? null : (
        <div className="daily-bar" data-testid="daily-bar">
          <span>
            今日 <strong className="mono">{daily?.todayWords ?? 0}</strong> / {dailyTarget} 字
          </span>
          <span className="muted" data-testid="daily-streak">连续更新 {daily?.streakDays ?? 0} 天</span>
          <span className="row" style={{ gap: 6 }}>
            <label className="muted" htmlFor="daily-target">每日目标</label>
            <input
              id="daily-target"
              type="number"
              min={100}
              step={100}
              value={dailyTarget}
              onChange={(event) => updateDailyTarget(event.target.value)}
            />
          </span>
        </div>
      )}

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
      {pendingProposals > 0 ? (
        <div className="row" data-testid="pending-proposals-hint" style={{ alignItems: 'center' }}>
          <span className="muted">抽取出的 {String(pendingProposals)} 条实体还没确认，不会进设定圣经。</span>
          <Button size="sm" variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/archive`; }} data-testid="goto-proposals">
            去档案页确认
          </Button>
        </div>
      ) : null}
      {loading ? <Panel title="工作台"><Skeleton lines={5} label="正在加载章节" /></Panel> : null}

      {!loading ? (
        <div className={focusMode ? 'workspace-grid workspace-grid--focus' : 'workspace-grid'}>
          {focusMode ? null : (
          <section className="workspace-col workspace-col--tree" aria-label="章节树">
            <Panel
              title="章节"
              actions={
                <span className="row" style={{ gap: 10, alignItems: 'center' }}>
                  <label className="muted" style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      data-testid="pick-mode"
                      checked={picking}
                      onChange={(event) => {
                        setPicking(event.target.checked);
                        if (event.target.checked === false) setPicked(new Set());
                      }}
                    />
                    选择
                  </label>
                  <label className="muted" style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      data-testid="draft-only"
                      checked={draftOnly}
                      onChange={(event) => setDraftOnly(event.target.checked)}
                    />
                    只看草稿
                  </label>
                  <span className="muted mono">{chapters.length}</span>
                  {/* 章纲缺号（LLM 补章纲）优先于「只补章节行」：缺号章既没章纲也建不出章。
                      以前只有「树全空」才给补齐入口，缺一段的书永远补不上。 */}
                  {outlineGapNos.length > 0 ? (
                  <>
                  <label
                    className="muted"
                    style={{ display: 'flex', gap: 4, alignItems: 'center' }}
                    data-testid="adjust-neighbors-label"
                    title="补章纲时允许微调缺口前后各 1 章（只动还没有正文的章：hook/衔接事件的小幅调整，让前后文更咬合）"
                  >
                    <input
                      type="checkbox"
                      data-testid="adjust-neighbors"
                      checked={adjustNeighbors}
                      onChange={(event) => updateAdjustNeighbors(event.target.checked)}
                    />
                    微调邻章
                  </label>
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid="fill-outline-gaps"
                    disabled={fillingGaps}
                    onClick={() => void startOutlineGapFill()}
                    title={`第 ${outlineGapNos.slice(0, 6).map(String).join('、')}${outlineGapNos.length > 6 ? '…' : ''} 章在章纲里缺失；按全书大纲补齐（衔接前后章、不偏离主题），完成后自动落成章节`}
                  >
                    {fillingGaps ? '补章纲中…' : `补章纲 ${String(outlineGapNos.length)} 章`}
                  </Button>
                  </>
                  ) : missingFromPlan.length > 0 ? (
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid="materialize-missing"
                    disabled={materializing}
                    onClick={() => void materializeFromPlan()}
                    title={`章纲里有 ${String(missingFromPlan.length)} 章还没落成章节行；补齐后它们会进入「一键生成全部」的范围`}
                  >
                    {materializing ? '补齐中…' : `补齐 ${String(missingFromPlan.length)} 章`}
                  </Button>
                  ) : null}
                </span>
              }
            >
              {chapters.length === 0 && !loading ? (
              <div className="stack" data-testid="chapter-tree-empty">
                <p className="muted" style={{ margin: 0 }}>
                  {plan.size > 0
                    ? `有 ${String(plan.size)} 条章纲，但还没落成章节；补齐后才能逐章写。`
                    : '还没有章节，也没有已确认的 L2 章纲。'}
                </p>
                {plan.size > 0 ? (
                <Button
                  size="sm"
                  variant="primary"
                  data-testid="materialize-chapters"
                  disabled={materializing}
                  onClick={() => void materializeFromPlan()}
                >
                  {materializing ? '补齐中…' : `按章纲补齐 ${String(plan.size)} 章`}
                </Button>
                ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => { window.location.hash = `#/works/${resolved.id}/outline`; }}
                >
                  去生成章纲
                </Button>
                )}
              </div>
              ) : (
              <div ref={setTreeBox} className="tree-box">
              <VirtualList
                items={treeRows}
                height={treeHeight}
                itemHeight={CHAPTER_ROW_HEIGHT}
                showIndex={false}
                label="章节树"
                renderItem={(row) => {
                  if (row.kind === 'volume') {
                    return (
                      <div className="volume-row" data-testid="volume-row">
                        <span>第 {row.volumeNo} 卷</span>
                        <span className="mono">完成 {row.done}/{row.total}</span>
                      </div>
                    );
                  }
                  const chapter = row.chapter;
                  const summary = planSummary(plan.get(chapter.chapterNo));
                  return (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
                      {picking ? (
                        <input
                          type="checkbox"
                          aria-label={`选择第 ${String(chapter.chapterNo)} 章`}
                          data-testid={`pick-chapter-${String(chapter.chapterNo)}`}
                          checked={picked.has(chapter.id)}
                          onChange={() => togglePick(chapter.id)}
                        />
                      ) : null}
                    <button
                      type="button"
                      className="chapter-row__link"
                      onClick={() => selectChapter(chapter.id)}
                      aria-current={selectedId === chapter.id ? 'true' : undefined}
                      data-chapter-id={chapter.id}
                      /* roving tabindex（B1-7）：168 章只留 1 个 Tab 停靠点，↑↓ 在树内换章 */
                      tabIndex={chapter.id === (selectedId === '' ? firstChapterId : selectedId) ? 0 : -1}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                        event.preventDefault();
                        const chapterIdxs = treeRows
                          .map((row, index) => (row.kind === 'chapter' ? index : -1))
                          .filter((index) => index >= 0);
                        const current = chapterIdxs.findIndex((index) => treeRows[index]?.kind === 'chapter' && treeRows[index]?.chapter.id === chapter.id);
                        if (current === -1) return;
                        const nextIdx = event.key === 'ArrowDown' ? current + 1 : current - 1;
                        const nextIndex = chapterIdxs[nextIdx];
                        const nextRow = nextIndex === undefined ? undefined : treeRows[nextIndex];
                        if (nextRow === undefined || nextRow.kind !== 'chapter') return;
                        selectChapter(nextRow.chapter.id);
                        requestAnimationFrame(() => {
                          document.querySelector<HTMLButtonElement>(`[data-chapter-id="${nextRow.chapter.id}"]`)?.focus();
                        });
                      }}
                    >
                      <span className="spread" style={{ width: '100%' }}>
                        <span>
                          {chapter.staleAt == null ? null : (
                            <span
                              className="stale-dot"
                              role="img"
                              data-testid={`stale-dot-${String(chapter.chapterNo)}`}
                              title={staleReasonText(chapter.staleReason)}
                              aria-label={staleReasonText(chapter.staleReason)}
                            />
                          )}
                          第 {chapter.chapterNo} 章 · {chapter.title ?? '未命名'}
                          {generatingChapterId === chapter.id ? (
                            <span className="muted" data-testid="generating-chapter-mark"> · 生成中</span>
                          ) : null}
                        </span>
                        <span className="muted">{chapter.wordCount} 字 · {statusLabel(chapter.status)}</span>
                      </span>
                      {summary === '' ? null : (
                        <span className="chapter-row__summary" data-testid="chapter-summary">{summary}</span>
                      )}
                    </button>
                    </div>
                  );
                }}
              />
              </div>
              )}
            </Panel>
          </section>
          )}

          {picking && chapters.length > 0 ? (
          <div className="workspace-batch-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }} data-testid="batch-bar">
            <label
              className="muted"
              style={{ display: 'flex', gap: 4, alignItems: 'center' }}
              data-testid="pick-all-label"
            >
              <input
                type="checkbox"
                data-testid="pick-all"
                aria-label={allVisiblePicked ? '取消全选' : `全选可见 ${String(visibleIds.length)} 章`}
                ref={(node) => {
                  if (node !== null) node.indeterminate = pickedVisibleCount > 0 && !allVisiblePicked;
                }}
                checked={allVisiblePicked}
                onChange={() => togglePickAll()}
              />
              {allVisiblePicked ? '取消全选' : `全选 ${String(visibleIds.length)} 章`}
            </label>
            <span className="muted mono" data-testid="batch-picked">
              {pickedNos.length === 0
                ? '未选章'
                : `已选 ${String(pickedNos.length)} 章 · 第 ${String(pickedNos[0])}–第 ${String(pickedNos[pickedNos.length - 1])} 章`}
            </span>
            <Button
              size="sm"
              variant="primary"
              data-testid="batch-generate"
              disabled={batchBusy || batchBlockReason !== ''}
              onClick={() => void startBatch()}
            >
              {batchBusy ? '发起中…' : `生成所选 ${String(pickedChapters.length)} 章`}
            </Button>
            {pendingNos.length > 0 ? (
            <Button
              size="sm"
              variant="primary"
              data-testid="batch-generate-all"
              disabled={batchBusy || batchAllBlockReason !== ''}
              title="把全部未定稿的章按章号一次串行生成（缺的章会先按章纲补齐）；已定稿的章不会被重写"
              onClick={() => void startBatch(pendingNos, { backfill: true })}
            >
              {batchBusy ? '发起中…' : `一键生成全部 ${String(pendingNos.length)} 章`}
            </Button>
            ) : null}
            <label
              className="muted"
              style={{ display: 'flex', gap: 4, alignItems: 'center' }}
              data-testid="batch-auto-audit-label"
              title="开启时批量每 5 章自动巡检一次，发现一致性问题自动出待合并修订稿（不覆盖正文，逐段确认后合并）"
            >
              <input
                type="checkbox"
                data-testid="batch-auto-audit"
                checked={batchAutoAudit}
                onChange={(event) => updateBatchAutoAudit(event.target.checked)}
              />
              巡检+修订
            </label>
            <Button
              size="sm"
              variant="ghost"
              data-testid="batch-adopt-picked"
              disabled={batchBusy || pickedDraftIds.length === 0}
              onClick={() => void adoptBatch(pickedDraftIds)}
            >
              {`定稿所选 ${String(pickedDraftIds.length)} 章草稿`}
            </Button>
            {draftChapters.length > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              data-testid="batch-adopt-all"
              disabled={batchBusy}
              onClick={() => void adoptBatch(draftChapters.map((item) => item.id))}
            >
              {`一次定稿全部 ${String(draftChapters.length)} 章草稿`}
            </Button>
            ) : null}
            <span className="muted" data-testid="batch-hint">
              {batchBlockReason === ''
                ? batchAutoAudit
                  ? '写完留草稿；每 5 章自动巡检一次，发现一致性问题自动出「待合并修订稿」（逐段确认后才生效）'
                  : '写完留草稿，可之后逐章审查；记忆官与巡检官按间隔自动跟上'
                : `批量生成受限：${batchBlockReason}`}
            </span>
          </div>
          ) : null}
          {batchLive !== null ? (
          <div className="workspace-batch-row" data-testid="batch-progress">
            <div className="row" style={{ gap: 8, alignItems: 'center' }}>
              <span className="muted mono" data-testid="batch-progress-text">
                {`批量 ${String(batchLive.doneUnits)}/${String(batchLive.totalUnits)} 章 · ${batchStageText(batchLive)}`}
              </span>
              {isLiveTaskStatus(batchLive.status) && batchLive.status !== 'paused' ? (
                <>
                  <Button size="sm" variant="ghost" data-testid="batch-pause" onClick={() => void stopBatch('pause')}>
                    暂停
                  </Button>
                  <Button size="sm" variant="ghost" data-testid="batch-cancel" onClick={() => void stopBatch('cancel')}>
                    取消
                  </Button>
                </>
              ) : null}
            </div>
            {/* 现在横跨整行（~1000px 宽）：章格放得下，不再只放细条。 */}
            <Progress
              variant="auto"
              size="md"
              tone={batchLive.status === 'paused' ? 'amber' : 'accent'}
              value={batchLive.doneUnits}
              max={batchLive.totalUnits}
              label="批量生成进度"
              valueText={`${String(batchLive.doneUnits)}/${String(batchLive.totalUnits)} 章`}
            />
          </div>
          ) : null}

          <section className="workspace-col workspace-col--editor" aria-label="编辑器">
            <Panel
              title={detail === null ? '编辑器' : `第 ${String(detail.chapter.chapterNo)} 章 · ${detail.chapter.title ?? '未命名'}`}
              actions={focusMode ? (
                <span className="muted mono">{saveState === '' ? `${String(focusWords)} 字` : saveState}</span>
              ) : (
                <div className="row">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={openContinuation}
                    disabled={detail === null || chapterLocked}
                    title="接着写本章正文（段落级）；整本书的续写在作品库的「续写/仿写」里做"
                  >
                    接着写
                  </Button>
                  <Button size="sm" variant="ghost" onClick={openSuggest} disabled={detail === null || chapterLocked}>
                    建议
                  </Button>
                  <details className="more-menu more-menu--sm">
                    <summary className="ui-button ui-button--ghost ui-button--sm" aria-label="更多编辑工具">更多</summary>
                    <div className="more-menu__panel">
                      <Button size="sm" variant="ghost" onClick={() => void runProofread()} disabled={detail === null || chapterLocked}>
                        校对
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => { setReplaceOpen(true); setReplaceError(''); }} disabled={detail === null || chapterLocked}>
                        替换
                      </Button>
                      <Button size="sm" variant="ghost" onClick={openSaveMaterial} disabled={detail === null || chapterLocked}>
                        存素材
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => void openMaterials()} disabled={detail === null || chapterLocked}>
                        素材库
                      </Button>
                      <Button size="sm" variant="ghost" onClick={openQuickSearch} disabled={detail === null || chapterLocked}>
                        检索选中词
                      </Button>
                      <label className="muted more-menu__option" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <input
                          type="checkbox"
                          checked={typewriter}
                          onChange={(event) => toggleTypewriter(event.target.checked)}
                        />
                        打字机
                      </label>
                    </div>
                  </details>
                  <span className="muted mono">{saveState === '' ? `${String(detail?.chapter.wordCount ?? 0)} 字` : saveState}</span>
                </div>
              )}
            >
              {staleNotice !== '' ? (
                <p role="status" data-testid="stale-notice" style={{ color: 'var(--accent-ink)' }}>{staleNotice}</p>
              ) : null}
              {warningNotice !== '' ? (
                <p role="status" data-testid="warning-notice" className="muted">{warningNotice}</p>
              ) : null}
              {pipelineNotice !== '' ? (
                <p role="status" data-testid="pipeline-notice" className="muted">{pipelineNotice}</p>
              ) : null}
              {chapterLocked && streamAttached ? (
                <div className="editor-sheet" aria-live="polite" data-testid="streaming-text">{streamedText}</div>
              ) : detailLoading ? <Skeleton lines={6} label="正在加载章节" /> : detail === null ? <p>请选择左侧章节。</p> : (
                <div className="stack">
                  {chapterLocked ? (
                    <p role="status" data-testid="background-generation-notice" className="muted">
                      本章仍在后台生成：可以先改这里或去写别的章，跑完有通知；改动不会被覆盖（会存为待合并修订稿），任务中心可暂停/取消。
                    </p>
                  ) : null}
                  <textarea
                    ref={editorRef}
                    aria-label="章节正文"
                    value={editor}
                    onChange={(event) => onEditorInput(event.target, event.target.value)}
                    onKeyDown={onEditorKeyDown}
                    onSelect={(event) => {
                      selectionRef.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd };
                    }}
                    onDoubleClick={openQuickSearch}
                    data-testid="editor"
                    className="editor-input"
                  />
                </div>
              )}
            </Panel>
          </section>

          {focusMode ? null : (
          <section className="workspace-col workspace-col--agent" aria-label="智能体面板">
            <details
              className="agent-fold"
              open={agentOpen}
              onToggle={(event) => setAgentOpen((event.target as HTMLDetailsElement).open)}
            >
              <summary className="agent-fold__bar" title="智能体面板（Ctrl+3 展开）">
                <span className="agent-fold__title">智能体</span>
                <Badge tone={phase.tone}>{phase.label}</Badge>
                <span className="kbd agent-fold__hint" aria-hidden="true">Ctrl 3</span>
              </summary>
              <div className="agent-fold__body">              <Tabs
                label="智能体面板"
                onChange={(id) => {
                  setContextOpen(id === 'context');
                  setVersionsOpen(id === 'versions');
                }}
                items={[
                  {
                    id: 'checkpoint',
                    label: '检查点',
                    content: (
                      <div className="stack">
                        {genError !== null ? (
                          <div role="alert" className="stack" data-testid="generation-error">
                            <p style={{ color: 'var(--accent-ink)', margin: 0 }}>{genError.message}</p>
                            {genError.code !== undefined && genError.code !== '' ? (
                              <span className="mono muted" style={{ fontSize: 'var(--fs-xs, 12px)' }}>{genError.code}</span>
                            ) : null}
                            {genError.actionUrl !== undefined ? (
                              <div className="row">
                                <Button
                                  size="sm"
                                  data-testid="generation-error-action"
                                  onClick={() => {
                                    window.location.hash = `#${genError.actionUrl}`;
                                  }}
                                >
                                  {failureActionLabel(genError)}
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {genDone === null ? <p className="muted">生成完成后在这里采纳、重生成或暂停。</p> : (
                          <p className="muted" data-testid="generation-done">
                            第 {String(genDone.versionNo ?? '')} 版 · {String(genDone.words ?? '')} 字
                            {genDone.pending === true ? ' · 待合并（未覆盖正文）' : ''}
                          </p>
                        )}
                        <div className="row">
                          <Button variant="primary" onClick={() => void adopt()} disabled={detail === null || generating || genDone?.pending === true}>采纳并继续</Button>
                          <Button onClick={() => void regenerate()} disabled={detail === null || generating}>重生成</Button>
                          <Button variant="ghost" onClick={() => void pause()} disabled={!generating}>暂停</Button>
                        </div>

                        <div className="row" style={{ alignItems: 'center' }}>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void runStyleRevise()}
                            disabled={styleReviseBusy || detail === null || chapterLocked}
                            data-testid="style-revise-run"
                          >
                            {styleReviseBusy ? `修订中…已等待 ${String(styleReviseElapsed)} 秒` : '文风修订（只改语言不改剧情）'}
                          </Button>
                          {styleReviseBusy ? (
                            <Button size="sm" variant="ghost" onClick={cancelStyleRevise} data-testid="style-revise-cancel">取消</Button>
                          ) : null}
                        </div>
                        {styleReviseError !== null ? (
                          <div role="alert" className="stack" data-testid="style-revise-error">
                            <p style={{ color: 'var(--accent-ink)', margin: 0 }}>{styleReviseError.message}</p>
                            {styleReviseError.actionUrl !== undefined ? (
                              <div className="row">
                                <Button
                                  size="sm"
                                  onClick={() => { window.location.hash = `#${styleReviseError.actionUrl}`; }}
                                  data-testid="style-revise-error-action"
                                >
                                  {failureActionLabel(styleReviseError)}
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        <p className="muted">文风修订产出一版「待合并修订稿」，逐段确认后才替换正文；剧情不变式不通过时该稿直接作废。</p>

                        <h3>待合并修订稿</h3>
                        {pendingRevisions.length === 0 ? <p className="muted">没有待合并的修订稿。</p> : (
                          <ul className="list-plain">
                            {pendingRevisions.map((revision) => (
                              <li key={revision.id} data-testid="pending-revision">
                                <span>v{revision.versionNo} · {revision.wordCount} 字</span>
                                <span className="row">
                                  <Button size="sm" onClick={() => openMerge(revision)}>逐段确认</Button>
                                  <Button size="sm" variant="ghost" onClick={() => void discardRevision(revision)}>丢弃</Button>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}

                        <h3>恢复候选</h3>
                        {recovery.length === 0 ? <p className="muted">没有未处理的恢复候选。</p> : (
                          <ul className="list-plain">
                            {recovery.map((candidate) => (
                              <li key={candidate.id} data-testid="recovery-candidate">
                                <span>{candidate.partialText.length} 字（{candidate.kind === 'batch' ? '批量' : '单章'}）</span>
                                <span className="row">
                                  <Button size="sm" onClick={() => void loadRecovery(candidate)}>继续</Button>
                                  <Button size="sm" variant="ghost" onClick={() => void discardRecovery(candidate)}>丢弃</Button>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}

                        <h3>任务</h3>
                        {tasks.length === 0 ? <p className="muted">本作品暂无任务。</p> : (
                          <ul className="list-plain">
                            {tasks.slice(0, 5).map((task) => (
                              <li key={task.id}>
                                <span className="mono">{task.type} · {task.status} · {task.doneUnits}/{task.totalUnits}</span>
                                {isLiveTaskStatus(task.status) ? (
                                  <Button size="sm" variant="ghost" onClick={() => void cancelTask(task)}>取消</Button>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ),
                  },
                  {
                    id: 'issues',
                    label: '校验',
                    content: (
                      <div className="stack">
                        <p className="muted">勾选纳入修稿；「不修改」把决定写进快照。只提示不阻断。</p>
                        {issues.length === 0 ? <p>本章暂无校验问题。</p> : (
                          <ul className="list-plain">
                            {issues.map((issue, index) => {
                              const key = issueKey(issue, index);
                              const decision = issueDecisions[key] ?? 'apply';
                              return (
                                <li key={key} data-testid="issue-item">
                                  <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                                    <input
                                      type="checkbox"
                                      aria-label={`纳入 ${key}`}
                                      checked={decision === 'apply'}
                                      onChange={(event) => setIssueDecisions((current) => ({ ...current, [key]: event.target.checked ? 'apply' : 'ignore' }))}
                                    />
                                    <span>{String(issue.dimension ?? '')} · {String(issue.quote ?? '')}</span>
                                  </label>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => setIssueDecisions((current) => ({ ...current, [key]: 'waive' }))}
                                  >
                                    {decision === 'waive' ? '已选不修改' : '不修改'}
                                  </Button>
                                </li>
                              );
                            })}
                          </ul>
                        )}

                        <div className="row">
                          <input
                            aria-label="添加我的意见"
                            placeholder="添加我的意见（作者）"
                            value={authorDraft}
                            onChange={(event) => setAuthorDraft(event.target.value)}
                            style={{ flex: 1 }}
                          />
                          <Button
                            size="sm"
                            onClick={() => {
                              if (authorDraft.trim() === '') return;
                              setAuthorItems((current) => [...current, { id: `author-${String(Date.now())}`, text: authorDraft.trim() }]);
                              setAuthorDraft('');
                            }}
                          >
                            添加
                          </Button>
                        </div>
                        {authorItems.length > 0 ? (
                          <ul className="list-plain">
                            {authorItems.map((item) => (
                              <li key={item.id}>
                                <span>{item.text}</span>
                                <Button size="sm" variant="ghost" onClick={() => setAuthorItems((current) => current.filter((row) => row.id !== item.id))}>移除</Button>
                              </li>
                            ))}
                          </ul>
                        ) : null}

                        <div className="field">
                          <label htmlFor="revision-guidance">总体修稿指导</label>
                          <textarea id="revision-guidance" value={guidance} onChange={(event) => setGuidance(event.target.value)} rows={2} />
                        </div>
                        {snapshotError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{snapshotError}</p> : null}
                        <Button variant="primary" onClick={() => void confirmSnapshot()} disabled={snapshotInfo !== null || issues.length + authorItems.length === 0}>
                          {snapshotInfo === null ? '确认清单（生成快照）' : '已确认'}
                        </Button>
                        {snapshotInfo !== null ? (
                          <p className="muted" data-testid="snapshot-confirmed">
                            快照 {snapshotInfo.id.slice(0, 8)} 已生成 · {snapshotInfo.items.length} 项 · 原始校验记录未被修改
                          </p>
                        ) : null}
                        {snapshots.length > 0 ? <p className="muted">本章历史快照 {snapshots.length} 份（不可修改，只能新增）。</p> : null}
                      </div>
                    ),
                  },
                  {
                    id: 'style-risk',
                    label: '文风风险',
                    content: (
                      <div className="stack" data-testid="style-risk-card">
                        {/* 只读卡片：风险分只提示不拦截，任何档位都不改变采纳可用性（FR-23）。 */}
                        <p data-testid="style-risk-note" style={{ color: 'var(--accent-ink)' }}>
                          AI 文风风险分只提示不拦截，不是 AI 概率，也不作为验收门槛。
                        </p>
                        <div className="row">
                          <Button size="sm" onClick={() => void rerunAiStyle()} disabled={aiStyleBusy || generating || detail === null}>
                            {aiStyleBusy ? '检测中…' : '重新检测'}
                          </Button>
                          {aiStyleError === '' ? null : (
                            <span role="alert" data-testid="style-risk-error" style={{ color: 'var(--accent-ink)' }}>{aiStyleError}</span>
                          )}
                        </div>
                        {aiStyle === null || aiStyle.status === 'not_computed' ? (
                          <p className="muted" data-testid="style-risk-empty">本章还没有文风风险诊断，可点「重新检测」。</p>
                        ) : null}
                        {aiStyle?.status === 'skipped' ? (
                          <p role="status" data-testid="style-risk-skipped" style={{ color: 'var(--amber-ink)' }}>
                            文风风险已跳过：{AI_STYLE_SKIP_REASONS[aiStyle.reason ?? ''] ?? aiStyle.reason ?? '未知原因'}；不影响本章采纳。
                          </p>
                        ) : null}
                        {styleReport === null ? null : (
                          <div data-testid="style-risk-report">
                            <p>
                              风险分{' '}
                              <span className="mono" data-testid="style-risk-score">{String(styleReport.score)}</span>
                              <span className="muted">/100 · 分档 </span>
                              {AI_STYLE_BAND_LABELS[styleReport.band]}
                              <span className="muted"> · 置信度 </span>
                              {AI_STYLE_CONFIDENCE_LABELS[styleReport.confidence]}
                            </p>
                            <p className="muted">
                              校准方式：
                              {styleReport.calibration === undefined
                                ? '—'
                                : (AI_STYLE_METHOD_LABELS[styleReport.calibration.method] ?? styleReport.calibration.method)}
                              {styleReport.calibration === undefined ? '' : ` · 人类基线 ${String(styleReport.calibration.sampleCount)} 段`}
                            </p>
                            {styleReport.warnings.length === 0 ? null : (
                              <ul className="list-plain" aria-label="文风风险口径提示">
                                {styleReport.warnings.map((warning) => (
                                  <li key={warning} className="muted" data-testid="style-risk-warning">
                                    {AI_STYLE_WARNING_LABELS[warning] ?? warning}
                                  </li>
                                ))}
                              </ul>
                            )}
                            <h3>证据与建议</h3>
                            {styleReport.evidence.length === 0 ? (
                              <p className="muted">没有可指出的具体证据段落。</p>
                            ) : (
                              <ul className="list-plain" aria-label="文风风险证据">
                                {styleReport.evidence.slice(0, 3).map((item, index) => (
                                  <li key={`${item.kind}-${String(index)}`} data-testid="style-risk-evidence" style={{ display: 'block' }}>
                                    <span>{item.label}</span>
                                    <span className="muted">「{item.quote}」</span>
                                    <span className="muted mono"> 人类基线分位 {String(Math.round(item.metric.percentile * 100))}%</span>
                                    <div>建议：{item.suggestion}</div>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                        <p className="muted">本卡只读：不改正文、不拦截采纳与定稿。</p>
                      </div>
                    ),
                  },
                  {
                    id: 'pipeline',
                    label: '流水线',
                    content: (
                      <div className="stack">
                        <p className="muted">记忆官失败只降级、不阻断采纳；巡检只报不改。</p>
                        <h3>本章阶段</h3>
                        <ul className="list-plain" aria-label="本章阶段">
                          {(['memory', 'writer', 'auditor'] as const).map((role) => (
                            <li key={role} data-testid={`phase-${role}`}>
                              <span>{ROLE_LABELS[role]}</span>
                              <span className="mono">{phaseLabel(phases[role])}</span>
                            </li>
                          ))}
                        </ul>
                        {pipelineMeta === null ? null : (
                          <p className="muted" data-testid="pipeline-meta">
                            记忆 {String(pipelineMeta.memoryModel ?? '—')} · 主笔 {String(pipelineMeta.writerModel ?? '—')} · 巡检{' '}
                            {String(pipelineMeta.auditorModel ?? '—')}
                          </p>
                        )}

                        <h3>约束包</h3>
                        {bundleStatus === 'empty' ? (
                          <p className="muted" data-testid="bundle-empty">
                            本章还没有约束包：记忆官未绑定、未到频率，或本章尚未生成。主笔会使用本地上下文写作。
                          </p>
                        ) : null}
                        {bundleStatus === 'degraded' ? (
                          <p role="status" data-testid="bundle-degraded" style={{ color: 'var(--amber-ink)' }}>
                            记忆官已降级：本章用本地上下文写作，没有生成约束包；不影响成稿与采纳。
                          </p>
                        ) : null}
                        {bundle !== null && (bundleStatus === 'ok' || bundleStatus === 'stale') ? (
                          <div data-testid="bundle-summary">
                            <p className="mono">
                              hash {bundle.hash.slice(0, 8)}{' '}
                              {bundleStatus === 'stale' ? <span className="ui-badge ui-badge--off">已过期</span> : null}
                            </p>
                            <p className="muted">
                              mustKeep {bundle.mustKeep} 条 · mustNot {bundle.mustNot} 条 · 来自第 {bundle.chapterNo} 章
                            </p>
                            {bundleStatus === 'stale' ? (
                              <p style={{ color: 'var(--amber-ink)' }} data-testid="bundle-stale">
                                约束包来自第 {bundle.chapterNo} 章，当前是第 {String(detail?.chapter.chapterNo ?? '?')} 章 —— 已过期，建议在下方刷新记忆。
                              </p>
                            ) : null}
                          </div>
                        ) : null}

                        <h3>记忆文件</h3>
                        {memoryFile === null ? (
                          <p className="muted" data-testid="memory-empty">
                            还没有记忆文件：首次生成或手动刷新后出现（未绑定记忆官时不会上传）。
                          </p>
                        ) : (
                          <ul className="list-plain" aria-label="记忆文件">
                            <li><span>file-id</span><span className="mono">{memoryFile.fileId ?? '—'}</span></li>
                            <li>
                              <span>状态</span>
                              <span>
                                {memoryFile.stale ? '已过期 / 待重传' : '有效'}
                                {memoryFile.orphanFileIds.length > 0
                                  ? ` · 待清理 ${String(memoryFile.orphanFileIds.length)} 个`
                                  : ''}
                              </span>
                            </li>
                            {memoryFile.lastError === null ? null : (
                              <li><span>最近错误</span><span className="muted">{memoryFile.lastError}</span></li>
                            )}
                          </ul>
                        )}
                        <div className="row">
                          <Button size="sm" onClick={() => void refreshMemory()} disabled={memoryBusy}>
                            {memoryBusy ? '刷新中…' : '刷新记忆文件'}
                          </Button>
                          {memoryMsg === '' ? null : <span className="muted" data-testid="memory-msg">{memoryMsg}</span>}
                        </div>

                        <h3>巡检问题（跨章）</h3>
                        {fullbookIssues.length === 0 ? (
                          <p className="muted" data-testid="audit-empty">
                            暂无巡检问题：巡检默认每 N 章一次，可在设置里开启「采纳后自动巡检」或手动触发。
                          </p>
                        ) : (
                          <ul className="list-plain" aria-label="巡检问题">
                            {fullbookIssues.map((issue) => {
                              const chapter = chapters.find((item) => item.id === issue.chapterId);
                              const left = typeof issue.evidence.left === 'string' ? issue.evidence.left : '';
                              const right = typeof issue.evidence.right === 'string' ? issue.evidence.right : '';
                              return (
                                <li key={issue.id} data-testid="audit-issue">
                                  <span>
                                    {chapter === undefined ? '跨章' : `第 ${String(chapter.chapterNo)} 章`} · {issue.dimension} ·{' '}
                                    {issue.severity}
                                  </span>
                                  {issue.quote === null ? null : <span className="muted">「{issue.quote}」</span>}
                                  <span className="muted mono">依据：{left} ↔ {right}</span>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                        <p className="muted">巡检问题只提示，不阻断采纳与定稿。</p>
                      </div>
                    ),
                  },
                  {
                    id: 'cost',
                    label: '成本',
                    content: (
                      <div className="stack">
                        <h3>本章</h3>
                        <ul className="list-plain" aria-label="本章成本">
                          <li><span>合计</span><span className="mono">{yuan(typeof cost?.costMicro === 'string' ? cost.costMicro : undefined)}</span></li>
                          <li><span>输入 / 输出 tokens</span><span className="mono">{String(cost?.tokensIn ?? 0)} / {String(cost?.tokensOut ?? 0)}</span></li>
                          <li>
                            <span>缓存命中</span>
                            <span className="mono">{String(chapterCache.hitTokens ?? 0)} hit / {String(chapterCache.missTokens ?? 0)} miss</span>
                          </li>
                          {(['memory', 'writer', 'auditor'] as const).map((role) => (
                            <li key={role} data-testid={`chapter-cost-${role}`}>
                              <span>{ROLE_LABELS[role]}</span>
                              <span className="mono">{yuan(chapterRoles[role]?.costMicro)}</span>
                            </li>
                          ))}
                        </ul>
                        <h3>作品累计（usage_ledger）</h3>
                        {usage === null ? (
                          <p className="muted">暂无累计用量。</p>
                        ) : (
                          <ul className="list-plain" aria-label="作品累计成本">
                            <li><span>总成本</span><span className="mono">{yuan(usage.totals.costMicro)}</span></li>
                            {usage.byRole.map((row) => (
                              <li key={row.role}>
                                <span>{row.role === 'embedding' ? '嵌入' : ROLE_LABELS[row.role]}</span>
                                <span className="mono">{yuan(row.costMicro)} · {String(row.calls)} 次</span>
                              </li>
                            ))}
                            <li><span>缓存命中节省</span><span className="mono">{yuan(usage.cacheSavingsMicro)}</span></li>
                          </ul>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => { window.location.hash = '#/stats'; }}>打开统计看板</Button>
                      </div>
                    ),
                  },
                  {
                    id: 'context',
                    label: '上下文',
                    content: (
                      <div className="stack" data-testid="context-panel">
                        <p className="muted">
                          这一章最近一次主笔生成实际发出去了什么：段清单、进入条数、预算占比与裁剪记录；
                          段名白名单与设置页「会发送哪些内容」同源。
                        </p>
                        <div className="row" style={{ alignItems: 'center' }}>
                          <Button
                            size="sm"
                            variant="ghost"
                            data-testid="context-reload"
                            disabled={contextBusy}
                            onClick={() => setContextNonce((value) => value + 1)}
                          >
                            {contextBusy ? '读取中…' : '重新读取'}
                          </Button>
                          {contextError === '' ? null : (
                            <span role="alert" data-testid="context-error" style={{ color: 'var(--accent-ink)' }}>
                              {contextError}
                            </span>
                          )}
                        </div>
                        {contextBusy ? <Skeleton lines={4} label="正在读取发送清单" /> : null}
                        {!contextBusy && contextView === null && contextError === '' ? (
                          <p className="muted" data-testid="context-idle">还没有读取这一章的发送清单，点「重新读取」。</p>
                        ) : null}
                        {!contextBusy && contextView !== null && contextView.generation === null ? (
                          <p className="muted" data-testid="context-none">
                            这一章还没有主笔生成记录：发送清单是生成时写进生成记录的，生成一次之后这里就有内容了。
                          </p>
                        ) : null}
                        {!contextBusy && contextView?.generation != null ? (
                          <ContextManifestPanel
                            generation={contextView.generation}
                            view={buildContextView(contextView.manifest)}
                          />
                        ) : null}
                      </div>
                    ),
                  },
                  {
                    id: 'versions',
                    label: '历史版本',
                    content: (
                      <div className="stack" data-testid="version-panel">
                        <p className="muted">
                          这一章的每一次落盘都在版本链上（模型生成、人工修改、修订合并）。
                          回退只换「当前正文」的指针，不删任何版本；后续写过正文的章会被标待复核。
                        </p>
                        {versionsBusy ? <Skeleton lines={4} label="正在读取历史版本" /> : null}
                        {!versionsBusy && versions.length === 0 && versionsError === '' ? (
                          <p className="muted" data-testid="version-empty">还没有历史版本：本章生成或保存过一次正文之后就有内容了。</p>
                        ) : null}
                        {versionsError === '' ? null : (
                          <p role="alert" data-testid="version-error" style={{ color: 'var(--accent-ink)' }}>{versionsError}</p>
                        )}
                        {versionNotice === '' ? null : (
                          <p role="status" data-testid="version-notice" style={{ color: 'var(--accent-ink)' }}>{versionNotice}</p>
                        )}
                        {versions.length === 0 ? null : (
                          <ul className="list-plain" aria-label="历史版本">
                            {versions.map((version) => (
                              <li key={version.id} data-testid={`version-row-${String(version.versionNo)}`}>
                                <span>
                                  v{String(version.versionNo)} · {versionOriginLabel(version.origin)} · {String(version.wordCount)} 字
                                  {version.isCurrent ? <Badge tone="green">当前</Badge> : null}
                                  {version.isAdopted ? <Badge tone="accent">已定稿</Badge> : null}
                                </span>
                                <span className="row">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    data-testid={`version-preview-${String(version.versionNo)}`}
                                    onClick={() => void previewChapterVersion(version.id)}
                                  >
                                    查看
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    data-testid={`version-rollback-${String(version.versionNo)}`}
                                    disabled={version.isCurrent || rollingBackId !== ''}
                                    title={version.isCurrent ? '这一版就是当前正文' : '把当前正文换成这一版'}
                                    onClick={() => void rollbackToVersion(version)}
                                  >
                                    {rollingBackId === version.id ? '回退中…' : '回退到此版'}
                                  </Button>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {previewVersion === null ? null : (
                          <div className="stack" data-testid="version-preview">
                            <div className="row">
                              <strong>{`v${String(previewVersion.versionNo)} 正文预览`}</strong>
                              <Button size="sm" variant="ghost" data-testid="version-preview-close" onClick={() => setPreviewVersion(null)}>
                                收起
                              </Button>
                            </div>
                            <pre className="mono" style={{ whiteSpace: 'pre-wrap', maxHeight: '18rem', overflow: 'auto' }}>
                              {previewVersion.body}
                            </pre>
                          </div>
                        )}
                      </div>
                    ),
                  },
                ]}
              />
              </div>
            </details>
          </section>
          )}
        </div>
      ) : null}

      <footer className="toolbar" aria-label="成本常驻">
        <span>本章 {yuan(typeof cost?.costMicro === 'string' ? cost.costMicro : undefined)}</span>
        <span className="muted">累计 {yuan(typeof cost?.cumulativeMicro === 'string' ? cost.cumulativeMicro : undefined)}</span>
        <span className="muted">预算 {String(cost?.budgetPct ?? 0)}%</span>
        <span className="muted">自动保存：停止输入 1.5s</span>
      </footer>

      <Dialog
        open={mergeOpen}
        title="逐段确认修稿"
        onClose={() => setMergeOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setMergeOpen(false)}>稍后</Button>
            <Button variant="primary" onClick={() => void runMerge()} disabled={merging}>
              {merging ? '合并中…' : '完成合并'}
            </Button>
          </>
        }
      >
        <div className="stack">
          <p className="muted">
            {mergeOps.filter((op) => op.kind === 'hunk').length} 处改动；未改段落已折叠。选择后点「完成合并」，正文会生成新版本，原稿仍可在历史中查看。
          </p>
          {mergePlan === undefined ? null : (
            <p className="muted" data-testid="merge-plan">
              本章章纲：{mergePlan.infoGain ?? mergePlan.hook ?? '（未登记信息增量）'}
              {mergePlan.chapterFunction === null ? null : ` · 章功能 ${mergePlan.chapterFunction}`}
            </p>
          )}
          {mergeError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{mergeError}</p> : null}
          <ul className="list-plain">
            {mergeOps.map((op, index) => {
              if (op.kind === 'same') return null;
              const choice = mergeChoices[op.key] ?? 'revised';
              const autoAnchor = mergeHunkAnchors.get(op.key);
              const override = mergeAnchorOverride[op.key];
              const outlineAnchor = override === undefined
                ? autoAnchor
                : override === 'none'
                  ? { kind: 'none' as const, labels: [], confidence: 'manual' }
                  : {
                      kind: 'event' as const,
                      labels: [mergeOutline[override]?.text ?? ''],
                      confidence: 'manual',
                    };
              return (
                <li key={op.key} data-testid="merge-hunk" style={{ display: 'block', borderTop: '1px solid var(--rule)', paddingTop: 8 }}>
                  <div className="row">
                    <span className="mono">改动 {index + 1}</span>
                    <select
                      aria-label={`改动 ${String(index + 1)} 的选择`}
                      value={choice}
                      onChange={(event) => setMergeChoices((current) => ({ ...current, [op.key]: event.target.value as HunkChoice }))}
                    >
                      <option value="original">用原稿</option>
                      <option value="revised">用修稿</option>
                      <option value="manual">手动编辑</option>
                    </select>
                  </div>
                  <div className="form-grid" style={{ marginTop: 6 }}>
                    <div>
                      <p className="muted">原稿</p>
                      <p style={{ whiteSpace: 'pre-wrap' }}>{op.original.join('\n\n') || '（无）'}</p>
                    </div>
                    <div>
                      <p className="muted">修稿</p>
                      <p style={{ whiteSpace: 'pre-wrap' }}>{op.revised.join('\n\n') || '（无）'}</p>
                    </div>
                  </div>
                  {choice === 'manual' ? (
                    <textarea
                      aria-label={`改动 ${String(index + 1)} 的手动文本`}
                      rows={4}
                      value={mergeManual[op.key] ?? op.revised.join('\n\n')}
                      onChange={(event) => setMergeManual((current) => ({ ...current, [op.key]: event.target.value }))}
                    />
                  ) : null}
                  <p className="muted" data-testid="merge-outline">
                    {outlineAnchor === undefined || outlineAnchor.kind === 'none'
                      ? '章纲未对应（可能是在补过渡段）'
                      : `章纲${outlineAnchor.confidence === 'high' || outlineAnchor.confidence === 'manual' ? '' : '（推断）'}：${outlineAnchor.labels.join(' → ')}`}
                    {mergePlan?.chapterFunction === null || mergePlan?.chapterFunction === undefined
                      ? ''
                      : ` · 章功能 ${mergePlan.chapterFunction}`}
                  </p>
                  {mergeOutline.length === 0 ? null : (
                    <label className="muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      章纲归属
                      <select
                        aria-label={`改动 ${String(index + 1)} 的章纲归属`}
                        value={override === undefined ? 'auto' : String(override)}
                        onChange={(event) => {
                          const value = event.target.value;
                          setMergeAnchorOverride((current) => {
                            const next = { ...current };
                            if (value === 'auto') delete next[op.key];
                            else next[op.key] = value === 'none' ? 'none' : Number(value);
                            return next;
                          });
                        }}
                      >
                        <option value="auto">自动{autoAnchor === undefined || autoAnchor.kind === 'none' ? '（未对上）' : `（${autoAnchor.labels.join(' → ')}）`}</option>
                        <option value="none">不挂章纲</option>
                        {mergeOutline.map((event) => (
                          <option key={event.index} value={event.index}>{event.text}</option>
                        ))}
                      </select>
                    </label>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </Dialog>

      <Dialog
        open={exportOpen}
        title="导出作品"
        onClose={() => setExportOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setExportOpen(false)}>关闭</Button>
            {exportRecord?.status === 'completed' ? (
              <a className="ui-button ui-button--primary" href={api.exportDownloadUrl(exportRecord.id)} download>
                下载 {exportRecord.fileName ?? ''}
              </a>
            ) : (
              <Button variant="primary" onClick={() => void runExport()} disabled={exporting}>
                {exporting ? '导出中…' : '开始导出'}
              </Button>
            )}
          </>
        }
      >
        <div className="stack">
          <div className="form-grid">
            <div className="field">
              <label htmlFor="export-scope">范围</label>
              <select id="export-scope" value={exportScope} onChange={(event) => setExportScope(event.target.value as typeof exportScope)}>
                <option value="all">全部章节（{chapters.length} 章）</option>
                <option value="volume">按卷</option>
                <option value="range">章区间</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="export-format">格式</label>
              <select id="export-format" value={exportFormat} onChange={(event) => setExportFormat(event.target.value as typeof exportFormat)}>
                <option value="epub">EPUB</option>
                <option value="print">打印稿（A4 · DOCX）</option>
                <option value="docx">DOCX</option>
                <option value="txt">TXT</option>
              </select>
            </div>
            {exportScope === 'volume' ? (
              <div className="field">
                <label htmlFor="export-volume">卷</label>
                <input id="export-volume" type="number" min={1} value={exportVolume} onChange={(event) => setExportVolume(event.target.value)} />
              </div>
            ) : null}
            {exportScope === 'range' ? (
              <>
                <div className="field">
                  <label htmlFor="export-from">起始章</label>
                  <input id="export-from" type="number" min={1} value={exportFrom} onChange={(event) => setExportFrom(event.target.value)} />
                </div>
                <div className="field">
                  <label htmlFor="export-to">结束章</label>
                  <input id="export-to" type="number" min={1} value={exportTo} onChange={(event) => setExportTo(event.target.value)} />
                </div>
              </>
            ) : null}
          </div>
          <p className="muted">本次将导出 {expectedChapters} 章；文件附带「AI 辅助创作」说明，不含内部 ID。</p>
          <p className="muted">
            换工具或长期存档时用
            {' '}
            <a href={api.readableExportUrl(resolved.id)} download>可读备份（JSON + Markdown）</a>
            {' '}（默认只含里程碑版本；
            <a href={api.readableExportUrl(resolved.id, { allVersions: true })} download>含全部历史版本</a>
            ）——不加密、任何编辑器都能打开，但不能用来恢复数据库。
          </p>
          {exportRecord !== null ? (
            <p role="status" className="mono">
              {exportRecord.status} · {exportRecord.progress}% · {exportRecord.wordCount} 字
            </p>
          ) : null}
          {exportError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{exportError}</p> : null}
        </div>
      </Dialog>

      <Dialog
        open={contOpen}
        title="接着写本章（段落级续写）"
        onClose={() => setContOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setContOpen(false)}>关闭</Button>
            <Button
              variant={contText === '' ? 'primary' : 'ghost'}
              onClick={() => void runContinuation()}
              disabled={contBusy || contTail.trim().length < 20}
            >
              {contBusy ? '生成中…' : contText === '' ? '生成续写' : '重新生成'}
            </Button>
            {contBusy ? (
              <Button variant="ghost" onClick={cancelContinuation} data-testid="continuation-cancel">取消</Button>
            ) : null}
            <Button variant="primary" onClick={insertContinuation} disabled={contText.trim() === ''}>
              插入到末尾
            </Button>
          </>
        }
      >
        <div className="stack">
          <div className="form-grid">
            <div className="field">
              <label htmlFor="cont-words">目标字数</label>
              <input
                id="cont-words"
                type="number"
                min={100}
                max={3000}
                step={100}
                value={contWords}
                onChange={(event) => setContWords(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="cont-change">这场戏要改变什么</label>
              <input
                id="cont-change"
                value={contChange}
                onChange={(event) => setContChange(event.target.value)}
                placeholder="例：林晚决定不再等周沉"
              />
            </div>
            <div className="field">
              <label htmlFor="cont-next">下一拍要求</label>
              <input
                id="cont-next"
                value={contBeat}
                onChange={(event) => setContBeat(event.target.value)}
                placeholder="例：让钥匙第一次出现"
              />
            </div>
          </div>
          <div className="field">
            <label htmlFor="cont-summary">前情摘要（可选）</label>
            <input
              id="cont-summary"
              value={contSummary}
              onChange={(event) => setContSummary(event.target.value)}
              placeholder="一两句交代读者已知的信息"
            />
          </div>
          <div className="field">
            <label htmlFor="cont-tail">从这段之后续写（默认取正文结尾）</label>
            <textarea
              id="cont-tail"
              rows={4}
              value={contTail}
              onChange={(event) => setContTail(event.target.value)}
            />
          </div>
          {contError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{contError}</p> : null}
          {contTail.trim().length < 20 ? <p className="muted">结尾片段至少 20 字才能续写。</p> : null}
          {contBusy ? (
            <div className="stack">
              <Skeleton lines={4} label="正在续写" />
              <p role="status" data-testid="continuation-waiting">
                {`已等待 ${String(contElapsed)} 秒；本机模型可能要几分钟，不想等就点「取消」。`}
              </p>
            </div>
          ) : null}
          {!contBusy && contText !== '' ? (
            <div className="editor-sheet" data-testid="continuation-text" style={{ whiteSpace: 'pre-wrap' }}>{contText}</div>
          ) : null}
          <p className="muted">续写结果不会自动入库；点「插入到末尾」后走正常自动保存。本次调用暂不计费。</p>
        </div>
      </Dialog>

      <Dialog
        open={proofOpen}
        title="校对结果"
        onClose={() => setProofOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setProofOpen(false)}>关闭</Button>
            <Button variant="primary" onClick={() => void runProofread()} disabled={proofBusy}>
              {proofBusy ? '校对中…' : '重新校对'}
            </Button>
          </>
        }
      >
        <div className="stack">
          {proofBusy ? <Skeleton lines={3} label="正在校对" /> : null}
          {proofError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{proofError}</p> : null}
          {!proofBusy && proofItems.length === 0 && proofError === '' ? (
            <p className="muted">没有发现确定性问题（错字 / 重复 / 标点 / 口头禅）。</p>
          ) : null}
          <ul className="list-plain" aria-label="校对结果">
            {proofItems.map((item) => (
              <li key={item.id} data-testid="proof-item" style={{ display: 'block' }}>
                <p>
                  <span className="muted">[{PROOFREAD_KIND_LABEL[item.kind] ?? item.kind}]</span>{' '}
                  <span className="mono">{item.quote}</span>
                  {item.suggestion === null ? null : <span className="muted"> → {item.suggestion}</span>}
                </p>
                <Button size="sm" variant="ghost" onClick={() => void ignoreProofItem(item.id)}>忽略</Button>
              </li>
            ))}
          </ul>
          <p className="muted">
            口头禅来自你自己的历史稿件：{proofPet.length === 0 ? '样本不足，暂未学习' : proofPet.join('、')}
          </p>
          <p className="muted">忽略后重算不再提示；校对零 token、不改正文。</p>
        </div>
      </Dialog>

      <Dialog
        open={replaceOpen}
        title="全文替换"
        onClose={() => setReplaceOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setReplaceOpen(false)}>关闭</Button>
            <Button
              variant="primary"
              onClick={() => void applyReplace()}
              disabled={replaceBusy || replaceMatches.length === 0}
            >
              {replaceBusy ? '处理中…' : '应用选中'}
            </Button>
          </>
        }
      >
        <div className="stack">
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <div className="field">
              <label htmlFor="replace-query">查找</label>
              <input
                id="replace-query"
                aria-label="查找"
                value={replaceQuery}
                onChange={(event) => setReplaceQuery(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="replace-with">替换为</label>
              <input
                id="replace-with"
                aria-label="替换为"
                value={replaceWith}
                onChange={(event) => setReplaceWith(event.target.value)}
              />
            </div>
            <Button variant="ghost" onClick={() => void previewReplace()} disabled={replaceBusy}>
              预览
            </Button>
          </div>
          {replaceError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{replaceError}</p> : null}
          {replaceMatches.length > 0 ? (
            <p className="muted">共 {replaceMatches.length} 处，勾选要替换的：</p>
          ) : null}
          <ul className="list-plain" aria-label="替换预览">
            {replaceMatches.map((match, index) => (
              <li key={`${String(match.start)}-${String(index)}`} data-testid="replace-match">
                <label style={{ display: 'block' }}>
                  <input
                    type="checkbox"
                    checked={replacePicked[index] !== false}
                    onChange={(event) => setReplacePicked((current) => ({ ...current, [index]: event.target.checked }))}
                  />{' '}
                  {match.context}
                </label>
              </li>
            ))}
          </ul>
          <p className="muted">应用会产生新版本，旧版本保留；正文被别的入口改过会拒绝执行，避免按旧坐标改错。</p>
        </div>
      </Dialog>

      <Dialog
        open={suggestOpen}
        title="局部建议"
        onClose={() => setSuggestOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSuggestOpen(false)}>关闭</Button>
            <Button
              variant="primary"
              onClick={() => void runSuggest(suggestMode, suggestRange)}
              disabled={suggestBusy || detail === null}
            >
              {suggestBusy ? '生成中…' : '换一批'}
            </Button>
            {suggestBusy ? (
              <Button variant="ghost" onClick={cancelSuggest} data-testid="suggest-cancel">取消</Button>
            ) : null}
          </>
        }
      >
        <div className="stack">
          <div className="row" style={{ flexWrap: 'wrap' }}>
            {SUGGEST_MODES.map((item) => (
              <Chip
                key={item.id}
                selected={suggestMode === item.id}
                aria-label={`${item.label}：${item.hint}`}
                onClick={() => {
                  setSuggestMode(item.id);
                  void runSuggest(item.id, suggestRange);
                }}
              >
                {item.label}
              </Chip>
            ))}
          </div>
          <p className="muted" data-testid="suggest-selection">
            选中范围：{editorValue.current.slice(suggestRange.start, suggestRange.end).slice(0, 40) || '（空）'}
          </p>
          {suggestError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{suggestError}</p> : null}
          {suggestBusy ? (
            <div className="stack">
              <Skeleton lines={3} label="正在想建议" />
              <p role="status" data-testid="suggest-waiting">
                {`已等待 ${String(suggestElapsed)} 秒；本机模型可能要几分钟，可以先写别的，想放弃就点「取消」。`}
              </p>
            </div>
          ) : null}
          {!suggestBusy && suggestItems.length === 0 && suggestError === '' ? (
            <p className="muted">还没有候选。</p>
          ) : null}
          <ul className="list-plain" aria-label="建议候选">
            {suggestItems.map((item, index) => (
              <li key={`${String(index)}-${item.slice(0, 8)}`} data-testid="suggest-item" style={{ display: 'block' }}>
                <p>{item}</p>
                <Button size="sm" variant="ghost" onClick={() => applySuggestion(item)}>插入</Button>
              </li>
            ))}
          </ul>
          <p className="muted">候选不写进版本历史；插入后仍按自动保存节奏落库。</p>
        </div>
      </Dialog>

      <Dialog
        open={materialDraft.open}
        title="存入素材库"
        onClose={() => setMaterialDraft(EMPTY_MATERIAL_DRAFT)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setMaterialDraft(EMPTY_MATERIAL_DRAFT)}>取消</Button>
            <Button
              variant="primary"
              onClick={() => void saveMaterial()}
              disabled={materialSaving || materialDraft.content.trim() === ''}
            >
              {materialSaving ? '保存中…' : '保存素材'}
            </Button>
          </>
        }
      >
        <div className="stack">
          <div className="form-grid">
            <div className="field">
              <label htmlFor="material-draft-kind">类型</label>
              <select
                id="material-draft-kind"
                value={materialDraft.kind}
                onChange={(event) => setMaterialDraft((current) => ({ ...current, kind: event.target.value as MaterialView['kind'] }))}
              >
                {MATERIAL_KINDS.map((kind) => <option key={kind} value={kind}>{MATERIAL_KIND_LABEL[kind]}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="material-draft-title">标题（可选）</label>
              <input
                id="material-draft-title"
                value={materialDraft.title}
                onChange={(event) => setMaterialDraft((current) => ({ ...current, title: event.target.value }))}
              />
            </div>
          </div>
          <div className="field">
            <label htmlFor="material-draft-content">内容</label>
            <textarea
              id="material-draft-content"
              rows={5}
              value={materialDraft.content}
              onChange={(event) => setMaterialDraft((current) => ({ ...current, content: event.target.value }))}
            />
          </div>
          <div className="field">
            <label htmlFor="material-draft-tags">标签（逗号分隔）</label>
            <input
              id="material-draft-tags"
              value={materialDraft.tags}
              placeholder="道具、开场"
              onChange={(event) => setMaterialDraft((current) => ({ ...current, tags: event.target.value }))}
            />
          </div>
          <p className="muted">来源会自动记下当前章，日后插回正文时能回溯；正文本身不受影响。</p>
        </div>
      </Dialog>

      <Drawer open={materialDrawerOpen} title="素材库 · 插入到光标处" onClose={() => setMaterialDrawerOpen(false)}>
        <div className="stack">
          <input
            aria-label="筛选素材"
            value={materialQuery}
            placeholder="按标题、正文或标签筛选"
            onChange={(event) => setMaterialQuery(event.target.value)}
          />
          {materialLoading ? <Skeleton lines={3} label="正在加载素材" /> : null}
          {!materialLoading && visibleMaterials.length === 0 ? (
            <p className="muted">
              {materials.length === 0
                ? '这部作品还没有素材。在正文里选中一段，点「存素材」就能存进来。'
                : '没有匹配的素材。'}
            </p>
          ) : null}
          <ul className="list-plain" aria-label="可插入素材">
            {materialLoading ? null : visibleMaterials.map((item) => (
              <li key={item.id} data-testid="material-pick" style={{ display: 'block' }}>
                <div className="row">
                  <Badge tone={item.kind === 'excerpt' ? 'amber' : 'green'}>{MATERIAL_KIND_LABEL[item.kind]}</Badge>
                  <strong>{item.title ?? item.content.slice(0, 16)}</strong>
                </div>
                <p>{item.content}</p>
                <div className="row">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      insertAtCursor(item.content);
                      notify('已插入到光标处', item.source?.from === undefined ? '来自素材库' : `来源：${item.source.from}`);
                    }}
                  >
                    插入
                  </Button>
                  {item.source?.from === undefined ? null : <span className="muted">{item.source.from}</span>}
                </div>
              </li>
            ))}
          </ul>
          <p className="muted">插入只改当前正文，保存仍按编辑器的自动保存节奏走。</p>
        </div>
      </Drawer>

      <QuickSearchDrawer
        open={quickSearchOpen}
        seedQuery={quickSearchSeed}
        workId={resolved.id}
        onClose={() => { setQuickSearchOpen(false); }}
        onInsert={insertAtCursor}
      />
    </div>
  );
}
