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
  type ChapterDetailView,
  type ChapterItem,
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
import { Button, Chip, Dialog, Drawer, Panel, Skeleton, Tabs, VirtualList } from '../components';
import { QuickSearchDrawer } from '../features/QuickSearchDrawer';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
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

function yuan(micro: string | undefined): string {
  if (micro === undefined) return '¥ 0.0000';
  return `¥ ${(Number(micro) / 1_000_000).toFixed(4)}`;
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

/** 章纲没给目标字数时的兜底（不做持久化，纯展示口径）。 */
const DEFAULT_CHAPTER_TARGET = 3000;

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

  const [generating, setGenerating] = useState(false);
  const [streamedText, setStreamedText] = useState('');
  const [genError, setGenError] = useState('');
  const [genDone, setGenDone] = useState<Record<string, unknown> | null>(null);
  const [genInfo, setGenInfo] = useState<{ generationId: string; taskId: string } | null>(null);
  const [issues, setIssues] = useState<readonly Record<string, unknown>[]>([]);
  const [cost, setCost] = useState<Record<string, unknown> | null>(null);
  /** S3-AI-02 ⑥：只读文风风险审查卡；风险分高低不参与采纳的可用性判断（FR-23 只提示不拦截）。 */
  const [aiStyle, setAiStyle] = useState<AiStyleResponse | null>(null);
  const [aiStyleBusy, setAiStyleBusy] = useState(false);
  const [aiStyleError, setAiStyleError] = useState('');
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

  const loadChapters = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    setLoading(true);
    setError('');
    try {
      const [workInfo, list] = await Promise.all([
        api.getWork(resolved.id),
        api.listAllChapters(resolved.id),
      ]);
      setWork(workInfo);
      setChapters(list);
      const preferred = chapterNo === undefined ? undefined : list.find((item) => String(item.chapterNo) === chapterNo);
      setSelectedId((current) => current !== '' ? current : (preferred?.id ?? list[0]?.id ?? ''));
      void api.listTasks(resolved.id).then((value) => setTasks(value.items)).catch(() => setTasks([]));
      void api.listRecoveryCandidates(resolved.id).then((value) => setRecovery(value.items)).catch(() => setRecovery([]));
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '工作台加载失败');
    } finally {
      setLoading(false);
    }
  }, [resolved.id, chapterNo]);

  useEffect(() => {
    void loadChapters();
  }, [loadChapters]);

  // 批次 2.3：取最近一次 L2 章纲，做成 章号 → {信息增量/章末钩/目标字数} 的索引。
  // 章纲缺失或未生成是常态，失败一律静默（不打断写作主流程）。
  useEffect(() => {
    if (resolved.id === '') return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await api.listOutlines(resolved.id, 'L2');
        const outline = list.items.find((item) => item.status === 'confirmed') ?? list.items[0];
        if (outline === undefined) return;
        const detail = await api.getOutline(outline.id);
        if (cancelled) return;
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
      } catch {
        // 静默：没有章纲也能写作
      }
    })();
    return () => { cancelled = true; };
  }, [resolved.id]);

  // 批次 2.1：⌘/Ctrl+Enter 进出专注，Esc 退出。IME 组合期间不响应。
  // 专注状态属于页面：切作品即退出，避免跨作品残留。
  useEffect(() => {
    setFocusMode(false);
  }, [resolved.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        if (focusMode) exitFocus();
        else setFocusMode(true);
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
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    if (flushTimer.current !== null) window.clearTimeout(flushTimer.current);
    abortStream.current?.abort();
  }, []);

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
      setDetail((current) => current === null ? current : {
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
    try {
      const context = editorValue.current.slice(Math.max(0, range.start - 600), range.start).trim();
      const view = await api.suggestSegment(detail.chapter.id, {
        mode,
        selection,
        ...(context === '' ? {} : { context }),
      });
      setSuggestItems(view.items);
    } catch (catchError) {
      setSuggestError(catchError instanceof ApiError ? catchError.message : '建议生成失败，请稍后重试');
    } finally {
      setSuggestBusy(false);
    }
  }, [detail]);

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
    try {
      const view = await api.continueScene(detail.chapter.id, {
        tail: contTail.trim(),
        ...(contSummary.trim() === '' ? {} : { summary: contSummary.trim() }),
        ...(contChange.trim() === '' ? {} : { sceneChange: contChange.trim() }),
        ...(contBeat.trim() === '' ? {} : { nextBeat: contBeat.trim() }),
        wordTarget: Number(contWords) || 800,
      });
      setContText(view.text);
    } catch (catchError) {
      setContError(catchError instanceof ApiError ? catchError.message : '续写失败，请稍后重试');
    } finally {
      setContBusy(false);
    }
  }, [detail, contTail, contSummary, contChange, contBeat, contWords]);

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
    const controller = new AbortController();
    abortStream.current = controller;
    const epoch = epochRef.current;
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
        if (epoch !== epochRef.current) return;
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
        setGenError(`${data.code}: ${data.message}`);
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
        setGenError(catchError instanceof ApiError ? catchError.message : '生成流中断');
      }
    } finally {
      if (generatingRef.current) {
        setGenerating(false);
        generatingRef.current = false;
      }
    }
  }, [selectedId, flushTokens, refreshPending]);

  const generate = useCallback(async (): Promise<void> => {
    if (detail === null || generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    setGenError('');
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
      setGenError(catchError instanceof ApiError ? catchError.message : '生成失败');
      setGenerating(false);
      generatingRef.current = false;
    }
  }, [detail, beginStream]);

  const regenerate = useCallback(async (): Promise<void> => {
    if (detail === null || generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    setGenError('');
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
      setGenError(catchError instanceof ApiError ? catchError.message : '重生成失败');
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
      const next = chapters.find((item) => item.chapterNo === chapter.chapterNo + 1);
      if (next !== undefined) setSelectedId(next.id);
      notify('本章已采纳', next === undefined ? '已是最后一章' : `已切换到第 ${String(next.chapterNo)} 章`);
    } catch (catchError) {
      notify('采纳失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  }, [detail, genDone, chapters, notify]);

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

  const treeRows = useMemo<readonly TreeRow[]>(() => {
    const rows: TreeRow[] = [];
    let index = 0;
    while (index < chapters.length) {
      const volumeNo = chapters[index]?.volumeNo ?? 1;
      const group: ChapterItem[] = [];
      while (index < chapters.length && (chapters[index]?.volumeNo ?? 1) === volumeNo) {
        const item = chapters[index];
        if (item !== undefined) group.push(item);
        index += 1;
      }
      rows.push({ kind: 'volume', volumeNo, done: group.filter((item) => item.status === 'adopted').length, total: group.length });
      for (const chapter of group) rows.push({ kind: 'chapter', chapter });
    }
    return rows;
  }, [chapters]);

  if (resolved.id === '') {
    return (
      <div className="page" data-testid="page-workspace">
        {resolved.loading ? <Panel title="工作台"><Skeleton lines={4} label="正在加载作品" /></Panel> : (
          <div className="empty-state"><p>还没有作品。先新建作品或导入旧稿。</p><Button onClick={() => { window.location.hash = '#/works'; }}>返回作品库</Button></div>
        )}
      </div>
    );
  }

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

  const chapterRoles = (cost?.byRole ?? {}) as Record<string, { readonly costMicro?: string; readonly tokensIn?: number } | undefined>;
  const chapterCache = (cost?.cache ?? {}) as { readonly hitTokens?: number; readonly missTokens?: number };

  const phase = phaseChip(detail?.chapter ?? null, pendingRevisions.length, genDone !== null);
  /** 专注模式红线：暂停/取消入口必须仍可达，所以从任务列表里挑一个在跑的直接给按钮。 */
  const runningTask = tasks.find((task) => task.status === 'running' || task.status === 'queued') ?? null;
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
  const styleReport = aiStyle?.status === 'completed' ? aiStyle.report ?? null : null;

  // 批次 2.1：专注模式的实时字数与目标（目标优先取章纲 word_target，缺省 3000）。
  const focusWords = countWords(editor);
  const focusTarget = (detail === null ? null : plan.get(detail.chapter.chapterNo)?.wordTarget ?? null) ?? DEFAULT_CHAPTER_TARGET;
  const focusPct = Math.min(100, Math.round((focusWords / Math.max(1, focusTarget)) * 100));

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
            <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/read`; }}>通读</Button>
            <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/outline`; }}>大纲</Button>
            <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/archive`; }}>档案</Button>
            <Button onClick={openExport}>导出</Button>
            <Button variant="ghost" onClick={() => setFocusMode(true)}>专注</Button>
            <Button variant="primary" onClick={() => void generate()} disabled={generating || detail === null}>
              {generating ? '生成中…' : '生成当前章'}
            </Button>
          </div>
        </header>
      )}

      {focusMode ? (
        <div className="focus-bar" data-testid="focus-bar">
          <strong>专注</strong>
          <span className="mono" data-testid="focus-progress">
            本章 {focusWords} / {focusTarget} 字
          </span>
          <span className="focus-bar__track" aria-hidden="true">
            <span className="focus-bar__fill" style={{ width: `${String(focusPct)}%` }} />
          </span>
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
      {loading ? <Panel title="工作台"><Skeleton lines={5} label="正在加载章节" /></Panel> : null}

      {!loading ? (
        <div className={focusMode ? 'workspace-grid workspace-grid--focus' : 'workspace-grid'}>
          {focusMode ? null : (
          <section className="workspace-col" aria-label="章节树">
            <Panel title="章节" actions={<span className="muted mono">{chapters.length}</span>}>
              <VirtualList
                items={treeRows}
                height={560}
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
                    <button
                      type="button"
                      onClick={() => setSelectedId(chapter.id)}
                      disabled={generating}
                      aria-current={selectedId === chapter.id ? 'true' : undefined}
                      style={{ flex: 1, textAlign: 'left', color: 'inherit', font: 'inherit', padding: 0 }}
                    >
                      <span className="spread" style={{ width: '100%' }}>
                        <span>
                          {chapter.staleAt == null ? null : <span className="stale-dot" role="img" aria-label="改纲后待复核" />}
                          第 {chapter.chapterNo} 章 · {chapter.title ?? '未命名'}
                        </span>
                        <span className="muted">{chapter.wordCount} 字 · {statusLabel(chapter.status)}</span>
                      </span>
                      {summary === '' ? null : (
                        <span className="chapter-row__summary" data-testid="chapter-summary">{summary}</span>
                      )}
                    </button>
                  );
                }}
              />
            </Panel>
          </section>
          )}

          <section className="workspace-col" aria-label="编辑器">
            <Panel
              title={detail === null ? '编辑器' : `第 ${String(detail.chapter.chapterNo)} 章 · ${detail.chapter.title ?? '未命名'}`}
              actions={focusMode ? (
                <span className="muted mono">{saveState === '' ? `${String(focusWords)} 字` : saveState}</span>
              ) : (
                <div className="row">
                  <Button size="sm" variant="ghost" onClick={openContinuation} disabled={detail === null || generating}>
                    续写
                  </Button>
                  <Button size="sm" variant="ghost" onClick={openSuggest} disabled={detail === null || generating}>
                    建议
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void runProofread()} disabled={detail === null || generating}>
                    校对
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => { setReplaceOpen(true); setReplaceError(''); }} disabled={detail === null || generating}>
                    替换
                  </Button>
                  <Button size="sm" variant="ghost" onClick={openSaveMaterial} disabled={detail === null || generating}>
                    存素材
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void openMaterials()} disabled={detail === null || generating}>
                    素材库
                  </Button>
                  <Button size="sm" variant="ghost" onClick={openQuickSearch} disabled={detail === null || generating}>
                    检索选中词
                  </Button>
                  <label className="muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <input
                      type="checkbox"
                      checked={typewriter}
                      onChange={(event) => toggleTypewriter(event.target.checked)}
                    />
                    打字机
                  </label>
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
              {generating ? (
                <div className="editor-sheet" aria-live="polite" data-testid="streaming-text">{streamedText}</div>
              ) : detailLoading ? <Skeleton lines={6} label="正在加载章节" /> : detail === null ? <p>请选择左侧章节。</p> : (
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
                  style={{ width: '100%', minHeight: 520, border: 0, background: 'transparent', fontFamily: 'var(--serif)', fontSize: 16, lineHeight: 2, resize: 'vertical' }}
                />
              )}
            </Panel>
          </section>

          {focusMode ? null : (
          <section className="workspace-col" aria-label="智能体面板">
            <Panel title="智能体" actions={<Chip selected tone={phase.tone}>{phase.label}</Chip>}>              <Tabs
                label="智能体面板"
                items={[
                  {
                    id: 'checkpoint',
                    label: '检查点',
                    content: (
                      <div className="stack">
                        {genError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{genError}</p> : null}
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
                                {['queued', 'running', 'paused'].includes(task.status) ? (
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
                          <p role="status" data-testid="style-risk-skipped" style={{ color: 'var(--amber)' }}>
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
                          <p role="status" data-testid="bundle-degraded" style={{ color: 'var(--amber)' }}>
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
                              <p style={{ color: 'var(--amber)' }} data-testid="bundle-stale">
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
                    content: <p className="muted">生成时显示 manifest、召回与预算；数据页清单与 manifest 同源。</p>,
                  },
                ]}
              />
            </Panel>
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
                <li key={op.key} data-testid="merge-hunk" style={{ display: 'block', borderTop: '1px solid var(--line)', paddingTop: 8 }}>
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
        title="续写"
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
          {contBusy ? <Skeleton lines={4} label="正在续写" /> : null}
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
          {suggestBusy ? <Skeleton lines={3} label="正在想建议" /> : null}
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
                  <Chip selected tone={item.kind === 'excerpt' ? 'amber' : 'green'}>{MATERIAL_KIND_LABEL[item.kind]}</Chip>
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
