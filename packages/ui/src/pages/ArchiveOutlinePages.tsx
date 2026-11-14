/**
 * 档案页 + 大纲页（S1-UI-03，接 API-01）。
 *
 * - 四类档案（剧情/人物/世界观/文风）编辑后保存为新版本，提示「仅对后续章节生效」；
 * - L0 十字段必填；改 L0 会让 L1/L2 失效；L2 未确认时禁止进入创作。
 */
'use strict';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { MAX_REFS_PER_WORK } from '@novel/shared-types';
import {
  api,
  ApiError,
  type ArchiveCharacter,
  type ArchiveStyle,
  type ArchiveSummary,
  type ArchiveView,
  type EntityProposalView,
  type ExtractionRunView,
  type LibraryRefItem,
  type OutlineDetailView,
  type MaterializeChaptersView,
  type OutlineView,
  type RefItem,
} from '../api/client';
import { Button, Chip, Panel, Skeleton, StatStrip, Tabs , Badge } from '../components';
import { OutlineCandidatesPanel } from '../features/OutlineCandidatesPanel';
import { OutlineChangePanel } from '../features/OutlineChangePanel';
import { OutlineRefinePanel } from '../features/OutlineRefinePanel';
import { FusionPlansPanel } from '../features/FusionPlansPanel';
import { SequelPanel } from '../features/SequelPanel';
import { ImitationFlowIntro, SequelFlowIntro } from '../features/ExtendFlowIntro';
import { usePageCommands, useToast } from '../context';
import {
  ARCHIVE_POLL_MS,
  ARCHIVE_WATCH_MS,
  archiveProgressText,
  isTaskCancelledStatus,
  watchArchiveTask,
} from '../lib/archive-progress';
import { formatOutlinePeople, formatOutlinePlainText } from '../lib/outline-field-text';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';

const L0_FIELDS = [
  ['genre', '题材'],
  ['theme', '主题'],
  ['centralConflict', '核心冲突'],
  ['ending', '结局方向'],
  ['pov', '叙事视角'],
  ['pacing', '节奏基调'],
  ['lengthTarget', '篇幅目标'],
  ['mainCharacters', '主要人物'],
  ['worldHook', '世界观钩子'],
  ['sellingPoint', '卖点'],
] as const;

function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function WorkMissing({ loading }: { readonly loading: boolean }): ReactElement {
  if (loading) return <Panel title="加载作品"><Skeleton lines={3} label="正在加载作品" /></Panel>;
  return (
    <div className="empty-state">
      <p>还没有作品。先新建作品或导入旧稿，再回到这里。</p>
      <div className="row" style={{ justifyContent: 'center', marginTop: 12 }}>
        <Button variant="primary" onClick={() => { window.location.hash = '#/works/new'; }}>新建作品</Button>
        <Button onClick={() => { window.location.hash = '#/works'; }}>返回作品库</Button>
      </div>
    </div>
  );
}

// ── 素材池挂载面板 ────────────────────────────────────────────────────────
/**
 * 库里的书是共享素材池：导入一次，任何作品都能挂上来（不重传、不重解析、不重嵌入）。
 * 挂载受 PRD「每作品 10 本」硬上限约束；是否参与融合仍由逐本开关 + 设置页「参考书数量」决定。
 */
function RefLibraryPanel({
  workId,
  attachedCount,
  limit,
  onChanged,
}: {
  readonly workId: string;
  readonly attachedCount: number;
  readonly limit: number;
  readonly onChanged: () => Promise<void>;
}): ReactElement {
  const { notify } = useToast();
  const [items, setItems] = useState<readonly LibraryRefItem[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [opened, setOpened] = useState(false);

  const run = useCallback(
    async (keyword: string): Promise<void> => {
      if (workId === '') return;
      setLoading(true);
      setError('');
      try {
        const result = await api.listRefLibrary(workId, { q: keyword, limit: 30 });
        setItems(result.items);
        setTotal(result.total);
      } catch (catchError) {
        setError(errorText(catchError, '素材池加载失败'));
      } finally {
        setLoading(false);
      }
    },
    [workId],
  );

  const full = attachedCount >= limit;

  const attach = async (item: LibraryRefItem): Promise<void> => {
    setBusy(item.id);
    setError('');
    try {
      const result = await api.attachRef(workId, item.id);
      await onChanged();
      await run(query);
      notify(
        result.alreadyAttached ? '已经在参考书里' : '已挂载到本作品',
        result.participate
          ? `《${item.title}》已加入融合`
          : `《${item.title}》已挂载，但未参与融合${result.reason === undefined ? '' : `：${result.reason}`}`,
      );
    } catch (catchError) {
      setError(errorText(catchError, '挂载失败'));
    } finally {
      setBusy('');
    }
  };

  if (!opened) {
    return (
      <div className="row">
        <Button size="sm" onClick={() => { setOpened(true); void run(''); }}>
          从素材池挂载
        </Button>
        <span className="muted">
          库里已有 {String(total)} 本；本作品已挂 {String(attachedCount)}/{String(limit)} 本
        </span>
      </div>
    );
  }

  return (
    <div className="stack" data-testid="ref-library">
      <div className="row">
        <input
          aria-label="素材池搜索"
          value={query}
          placeholder="按书名过滤"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void run(query);
          }}
          style={{ flex: 1 }}
        />
        <Button size="sm" onClick={() => void run(query)} disabled={loading}>
          查找
        </Button>
      </div>
      {full ? (
        <p className="muted" data-testid="ref-library-full">
          本作品已挂满 {String(limit)} 本（PRD 上限）：先在下表「摘除」一本，再挂载新的。
        </p>
      ) : null}
      {error !== '' ? <p role="alert" className="muted">{error}</p> : null}
      {loading ? <Skeleton lines={3} label="正在读取素材池" /> : null}
      {!loading && items.length === 0 ? <p className="muted">素材池里还没有书，或没有匹配的书名。</p> : null}
      {!loading ? (
        <ul className="list-plain" aria-label="素材池清单">
          {items.map((item) => (
            <li key={item.id} data-testid="ref-library-item">
              <span>{item.title}</span>
              <span className="muted">
                {item.wordCount.toLocaleString('zh-CN')} 字 · {item.chapterCount} 章 ·{' '}
                {item.status === 'ready'
                  ? '已解析'
                  : item.status === 'failed'
                    ? '解析失败'
                    : '解析中'}
                {item.attached ? ' · 本作品已挂' : item.workCount > 0 ? ` · 已被 ${String(item.workCount)} 部作品使用` : ''}
              </span>
              <Button
                size="sm"
                variant={item.attached ? 'ghost' : 'primary'}
                aria-label={`挂载 ${item.title} 到本作品`}
                disabled={item.attached || full || busy !== ''}
                onClick={() => void attach(item)}
              >
                {item.attached ? '已挂载' : busy === item.id ? '挂载中…' : '挂载'}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ── 档案页 ────────────────────────────────────────────────────────────────
export function ArchivePage({ workId }: { readonly workId?: string }): ReactElement {
  const { notify } = useToast();
  const resolved = useResolvedWorkId(workId);
  const [archive, setArchive] = useState<ArchiveView | null>(null);
  /** 每本的最新档案清单；多于一条时才给按书切换。 */
  const [archiveSummaries, setArchiveSummaries] = useState<readonly ArchiveSummary[]>([]);
  /** 当前查看的参考书；`null` = 全局最新一份（`selectedOwn` 时为自有稿件最新版）。 */
  const [selectedRefId, setSelectedRefId] = useState<string | null>(null);
  /** 是否查看自有稿件档案（它与 ref_id=NULL 的全局最新是两回事）。 */
  const [selectedOwn, setSelectedOwn] = useState(false);
  const [refs, setRefs] = useState<readonly RefItem[]>([]);
  /** 参与中的本数、「参考书数量」上限与每作品 10 本硬上限。 */
  const [refStats, setRefStats] = useState({ participating: 0, refCount: 3, limit: MAX_REFS_PER_WORK });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const [plot, setPlot] = useState('');
  const [characters, setCharacters] = useState<readonly ArchiveCharacter[]>([]);
  const [world, setWorld] = useState<readonly ArchiveView['world'][number][]>([]);
  const [proposals, setProposals] = useState<readonly EntityProposalView[]>([]);
  const [runSummary, setRunSummary] = useState<ExtractionRunView | null>(null);
  /** 最近一次抽取的来源（续跑要沿用它，不能靠当前页面猜）。 */
  const [latestSource, setLatestSource] = useState<'reference' | 'own' | null>(null);
  /** 服务端算的剩余章数（失败章计入剩余，旧数据也正确）。 */
  const [latestRemaining, setLatestRemaining] = useState(0);
  const [deciding, setDeciding] = useState('');
  const [selectedProposalIds, setSelectedProposalIds] = useState<readonly string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  /** 批量批准后给「去设定页核对」入口：批准只是写入，作者要能一眼看到写进圣经的成果。 */
  const [approvedCount, setApprovedCount] = useState(0);
  /** 抽取四态（与向导同一口径）：watch 窗口内「正在抽」；交还后「后台还在跑」。 */
  const [extractProgress, setExtractProgress] = useState('');
  const [extractPending, setExtractPending] = useState(false);
  /** 本轮是抽样建档还是逐章精抽：只影响文案与收尾（抽样没有逐章运行摘要）。 */
  const [extractVariant, setExtractVariant] = useState<'quick' | 'full'>('full');
  const [extractCanceled, setExtractCanceled] = useState(false);
  const archiveTaskId = useRef('');
  const [style, setStyle] = useState({
    pov: '',
    paragraphRhythm: '',
    avgSentenceLen: '',
    dialogueRatio: '',
  });

  const perBookArchives = useMemo(
    () => archiveSummaries.filter((item) => item.refId !== null),
    [archiveSummaries],
  );
  const ownArchive = useMemo(
    () =>
      archiveSummaries.find(
        (item) => item.refId === null && item.sourceKind === 'own_manuscript',
      ),
    [archiveSummaries],
  );

  const resumeRemaining = latestRemaining;
  const canResume =
    runSummary !== null &&
    latestSource !== null &&
    resumeRemaining > 0 &&
    runSummary.status !== 'running';

  const applyArchive = useCallback((value: ArchiveView | null): void => {
    setArchive(value);
    setPlot(value?.plotSummary ?? '');
    setCharacters(value?.characters.map((item) => ({ ...item })) ?? []);
    setWorld(value?.world.map((item) => ({ ...item })) ?? []);
    setStyle({
      pov: value?.style?.pov ?? '',
      paragraphRhythm: value?.style?.paragraphRhythm ?? '',
      avgSentenceLen: value?.style?.avgSentenceLen === null || value?.style?.avgSentenceLen === undefined ? '' : String(value.style.avgSentenceLen),
      dialogueRatio: value?.style?.dialogueRatio === null || value?.style?.dialogueRatio === undefined ? '' : String(value.style.dialogueRatio),
    });
  }, []);

  const load = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    setLoading(true);
    setError('');
    try {
      const latestPromise = selectedOwn
        ? api.getLatestOwnArchive(resolved.id)
        : api.getLatestArchive(resolved.id, selectedRefId ?? undefined);
      const [latest, refsResult, proposalResult, summaries, latestExtraction] = await Promise.all([
        latestPromise,
        api.listRefs(resolved.id),
        api.listEntityProposals(resolved.id).catch(() => ({ items: [] as readonly EntityProposalView[] })),
        api.listArchives(resolved.id).catch(() => ({ items: [] as readonly ArchiveSummary[] })),
        api.getLatestArchiveExtraction(resolved.id).catch(() => null),
      ]);
      applyArchive(latest);
      setArchiveSummaries(summaries.items);
      setRefs(refsResult.items);
      setRefStats({
        participating: refsResult.participating,
        refCount: refsResult.refCount,
        limit: refsResult.limit,
      });
      setProposals(proposalResult.items);
      setRunSummary(latestExtraction?.run ?? null);
      setLatestSource(latestExtraction?.source ?? null);
      setLatestRemaining(latestExtraction?.remainingChapters ?? 0);
    } catch (catchError) {
      setError(errorText(catchError, '档案加载失败'));
    } finally {
      setLoading(false);
    }
  }, [resolved.id, selectedRefId, selectedOwn, applyArchive]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 逐本开关是否参与融合；超出「参考书数量」上限时后端返回明确原因，这里原样显示。 */
  const toggleRef = async (ref: RefItem): Promise<void> => {
    if (resolved.id === '') return;
    setError('');
    try {
      await api.setRefParticipate(resolved.id, ref.id, !ref.participate);
      const result = await api.listRefs(resolved.id);
      setRefs(result.items);
      setRefStats({
        participating: result.participating,
        refCount: result.refCount,
        limit: result.limit,
      });
      notify('参与状态已更新', `《${ref.title}》已${ref.participate ? '退出' : '加入'}融合`);
    } catch (catchError) {
      setError(errorText(catchError, '参与状态更新失败'));
    }
  };

  /** 只解除挂载：库中书、章节与向量都保留，以后或别的作品还能挂回来。 */
  const detach = async (ref: RefItem): Promise<void> => {
    if (resolved.id === '') return;
    setError('');
    try {
      await api.detachRef(resolved.id, ref.id);
      await load();
      notify('已从本作品摘除', `《${ref.title}》仍留在素材池，可随时挂回来`);
    } catch (catchError) {
      setError(errorText(catchError, '摘除失败'));
    }
  };

  /** 抽取结束后的收尾：拉运行摘要、切到对应来源、把结果摆出来。 */
  const finishExtract = async (source: 'reference' | 'own', runId: string, resumed: boolean): Promise<void> => {
    const detail = await api.getExtractionRun(resolved.id, runId).catch(() => null);
    setRunSummary(detail?.run ?? null);
    setLatestSource(source);
    // 抽完切到对应来源：自有→自有最新；参考书→全局最新，否则会停在旧选择上看不到结果
    if (source === 'own') {
      if (!selectedOwn || selectedRefId !== null) {
        setSelectedOwn(true);
        setSelectedRefId(null);
      } else {
        await load();
      }
    } else if (selectedOwn || selectedRefId !== null) {
      setSelectedOwn(false);
      setSelectedRefId(null);
    } else {
      await load();
    }
    notify(
      resumed ? '已继续抽取' : '档案已抽取',
      detail === null
        ? '可继续编辑人物、世界观与文风'
        : `完成 ${String(detail.run.doneChapters)} 章，跳过 ${String(detail.run.skippedChapters)} 章；新实体待确认`,
    );
  };

  /**
   * 抽取是分钟级到小时级的后台任务：先盯 90 秒（进度逐轮上屏），
   * 还没跑完就把控制权交还给作者——本页转后台轮询，跑完自动更新，绝不谎报「失败」。
   */
  const extract = async (
    source: 'reference' | 'own' = 'reference',
    resumeRunId?: string,
    mode: 'quick' | 'full' = 'full',
    incremental?: boolean,
  ): Promise<void> => {
    if (resolved.id === '') return;
    setSaving(true);
    setExtractVariant(mode);
    setError('');
    setExtractCanceled(false);
    setExtractPending(false);
    setExtractProgress('排队中…');
    try {
      const started = await api.startArchive(
        resolved.id,
        source,
        resumeRunId,
        mode,
        incremental,
      );
      archiveTaskId.current = started.taskId;
      const result = await watchArchiveTask({
        deadlineAt: Date.now() + ARCHIVE_WATCH_MS,
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        poll: async () => (await api.getTask(started.taskId)).task,
        onProgress: setExtractProgress,
      });
      setExtractProgress(result.progress);
      if (result.kind === 'completed') {
        archiveTaskId.current = '';
        if (mode === 'quick') {
          // 抽样没有逐章运行摘要（不建 run）；拉最新档案 + 提案即可
          await load();
          setRunSummary(null);
          setLatestSource('reference');
          if (selectedOwn) {
            setSelectedOwn(false);
            setSelectedRefId(null);
          }
          notify(
            '抽样建档完成',
            started.skippedBooks !== undefined && started.skippedBooks > 0
              ? `已建 ${String(started.books ?? 0)} 本（每次最多 3 本），还有 ${String(started.skippedBooks)} 本没建：再点一次会接着建`
              : '已生成档案草案（无逐章证据）；待确认实体可逐条审批，要更完整再点「逐章精抽」',
          );
          return;
        }
        await finishExtract(source, started.runId ?? '', started.resumed === true);
        return;
      }
      if (result.kind === 'running') {
        setExtractPending(true);
        notify(
          mode === 'quick' ? '抽样建档在后台继续' : '抽取在后台继续',
          `${result.progress}；这一页会盯着进度，跑完自动更新`,
        );
        return;
      }
      if (result.kind === 'canceled') {
        archiveTaskId.current = '';
        setExtractCanceled(true);
        return;
      }
      archiveTaskId.current = '';
      setError(result.reason);
    } catch (catchError) {
      setError(errorText(catchError, '档案抽取失败'));
    } finally {
      setSaving(false);
    }
  };

  /** 取消后台抽取：不再继续花模型调用费；想补档案随时能重做或续跑。 */
  const cancelExtract = async (): Promise<void> => {
    const taskId = archiveTaskId.current;
    if (taskId === '') return;
    try {
      await api.cancelTask(taskId);
      archiveTaskId.current = '';
      setExtractPending(false);
      setExtractCanceled(true);
      notify('已取消抽取', '不会再产生模型调用费；想补档案随时可以重做');
    } catch (catchError) {
      setError(errorText(catchError, '取消抽取失败'));
    }
  };

  /** 交还控制权后本页继续盯：跑完/取消/真失败都自动收口，作者不用守着。 */
  useEffect(() => {
    if (!extractPending) return undefined;
    const timer = setInterval(() => {
      const taskId = archiveTaskId.current;
      if (taskId === '') return;
      void api.getTask(taskId).then(async (detail) => {
        const task = detail.task;
        setExtractProgress(archiveProgressText(task));
        if (task.status === 'completed') {
          archiveTaskId.current = '';
          setExtractPending(false);
          const latestExtraction = await api.getLatestArchiveExtraction(resolved.id).catch(() => null);
          setRunSummary(latestExtraction?.run ?? null);
          setLatestSource(latestExtraction?.source ?? null);
          setLatestRemaining(latestExtraction?.remainingChapters ?? 0);
          await load();
          notify(
            '档案抽取完成',
            latestExtraction?.run == null
              ? '新实体待确认'
              : `完成 ${String(latestExtraction.run.doneChapters)} 章，跳过 ${String(latestExtraction.run.skippedChapters)} 章；新实体待确认`,
          );
          return;
        }
        if (isTaskCancelledStatus(task.status)) {
          archiveTaskId.current = '';
          setExtractPending(false);
          setExtractCanceled(true);
          return;
        }
        if (task.status === 'failed') {
          archiveTaskId.current = '';
          setExtractPending(false);
          setError(task.errorCode ?? '档案抽取失败');
        }
      }).catch(() => undefined);
    }, ARCHIVE_POLL_MS);
    return () => clearInterval(timer);
  }, [extractPending, resolved.id, load, notify]);

  const save = useCallback(async (): Promise<void> => {
    if (archive === null) {
      notify('无法保存', '当前作品尚无档案', 'error');
      return;
    }
    const styleValue: ArchiveStyle = {
      avgSentenceLen: style.avgSentenceLen === '' ? null : Number(style.avgSentenceLen),
      sentenceCv: archive.style?.sentenceCv ?? null,
      dialogueRatio: style.dialogueRatio === '' ? null : Number(style.dialogueRatio),
      pov: style.pov.trim() === '' ? null : style.pov.trim(),
      paragraphRhythm: style.paragraphRhythm.trim() === '' ? null : style.paragraphRhythm.trim(),
    };
    setSaving(true);
    setError('');
    try {
      const saved = await api.saveArchive(resolved.id, archive.id, archive.rowVersion, {
        plot,
        characters,
        world,
        style: styleValue,
      });
      applyArchive(saved);
      notify('档案已保存', `版本 v${String(saved.version)} 已生效，仅对后续章节生效`);
    } catch (catchError) {
      setError(errorText(catchError, '档案保存失败'));
    } finally {
      setSaving(false);
    }
  }, [archive, resolved.id, plot, characters, world, style, applyArchive, notify]);

  const commands = useMemo(
    () => [{ id: 'archive.save', label: '保存档案新版本', hint: '仅对后续章节生效', run: () => void save() }],
    [save],
  );
  usePageCommands(commands);

  /**
   * 确认档案（PRD §9.2「档案生成完成 → 用户校正」那一步的落点）。
   * archives.status 的 confirmed 值建表就有，但此前全仓没有写入方，
   * 作品状态机 draft→planning 因此永远进不去；这个按钮就是那个扳机。
   */
  const markArchiveConfirmed = async (confirmed: boolean): Promise<void> => {
    if (archive === null) {
      notify('无法确认', '当前作品尚无档案', 'error');
      return;
    }
    setConfirming(true);
    setError('');
    try {
      const result = await api.confirmArchive(archive.id, confirmed);
      applyArchive({ ...archive, status: result.archive.status });
      notify(
        confirmed ? '档案已确认' : '档案已撤回确认',
        confirmed
          ? result.workStatusTransitioned
            ? '作品已进入「规划中」，可以提需求出大纲了'
            : '本版档案标记为已确认'
          : '下一版档案确认前，设定仍按草稿对待',
      );
    } catch (catchError) {
      setError(errorText(catchError, '档案确认失败'));
    } finally {
      setConfirming(false);
    }
  };

  const decide = async (proposal: EntityProposalView, decision: 'approve' | 'reject'): Promise<void> => {
    setDeciding(proposal.id);
    setError('');
    try {
      await api.decideEntityProposal(proposal.id, decision);
      setProposals((current) => current.filter((item) => item.id !== proposal.id));
      setSelectedProposalIds((current) => current.filter((id) => id !== proposal.id));
      notify(
        decision === 'approve' ? '已写入设定圣经' : '已驳回',
        decision === 'approve' ? `${proposal.name} 已进入最新圣经版本` : `${proposal.name} 不会进入圣经`,
      );
    } catch (catchError) {
      setError(errorText(catchError, '审批失败'));
    } finally {
      setDeciding('');
    }
  };

  /**
   * 批量裁决：批准 N 条只产一个圣经版本。逐条批准会把整份圣经克隆 N 遍
   * （实测 168 条待确认 = 168 版全量副本），作者回退要翻上百版，历史也没法读。
   */
  const decideBatch = async (
    target: readonly EntityProposalView[],
    decision: 'approve' | 'reject',
  ): Promise<void> => {
    if (target.length === 0 || batchBusy) return;
    setBatchBusy(true);
    setError('');
    try {
      const result = await api.decideEntityProposals(
        target.map((proposal) => proposal.id),
        decision,
      );
      const decidedIds = new Set(target.map((proposal) => proposal.id));
      setProposals((current) => current.filter((item) => !decidedIds.has(item.id)));
      setSelectedProposalIds([]);
      if (decision === 'approve' && result.approved > 0) setApprovedCount(result.approved);
      notify(
        decision === 'approve' ? `已批准 ${String(result.approved)} 条` : `已驳回 ${String(result.rejected)} 条`,
        decision === 'approve'
          ? `${String(result.approved)} 条实体写进同一个圣经版本` +
            (result.skipped > 0 ? `；${String(result.skipped)} 条已被处理过，跳过` : '')
          : '这些实体不会进入圣经',
      );
    } catch (catchError) {
      setError(errorText(catchError, '批量审批失败'));
    } finally {
      setBatchBusy(false);
    }
  };

  const selectedProposals = proposals.filter((proposal) => selectedProposalIds.includes(proposal.id));
  const toggleProposal = (id: string): void => {
    setSelectedProposalIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  if (resolved.id === '') return <WorkMissing loading={resolved.loading} />;

  const updateCharacter = (index: number, field: keyof ArchiveCharacter, value: string): void => {
    setCharacters((current) =>
      current.map((item, itemIndex) => (itemIndex === index ? { ...item, [field]: value } : item)),
    );
  };
  const updateWorld = (index: number, field: 'name' | 'rule' | 'taboo', value: string): void => {
    setWorld((current) =>
      current.map((item, itemIndex) => (itemIndex === index ? { ...item, [field]: value } : item)),
    );
  };

  return (
    <div className="page" data-testid="page-archive">
      <header className="page-header">
        <div>
          <div className="kicker">ARCHIVE</div>
          <h1>档案</h1>
          <p>四类档案编辑后保存为新版本，仅对后续章节生效；参考书档案与自有稿件分开。</p>
        </div>
        <div className="row">
          {archive !== null ? (
            <Button variant="primary" onClick={() => void save()} disabled={saving}>{saving ? '保存中…' : '保存新版本'}</Button>
          ) : null}
          {canResume ? (
            <Button
              variant="ghost"
              onClick={() => void extract(latestSource, runSummary?.id)}
              disabled={saving || extractPending}
            >
              继续抽取剩余 {String(resumeRemaining)} 章
            </Button>
          ) : null}
          <Button variant={archive === null ? 'primary' : 'ghost'} onClick={() => void extract('reference')} disabled={saving || extractPending}>
            从参考书抽取
          </Button>
          <Button
            variant="ghost"
            data-testid="archive-quick"
            onClick={() => void extract('reference', undefined, 'quick')}
            disabled={saving || extractPending}
            title="只读书名、章节标题与几段节选，每本书一次调用，分钟级出草案（无逐章证据）"
          >
            抽样快速建档
          </Button>
          <Button variant="ghost" onClick={() => void extract('own')} disabled={saving || extractPending}>
            从本书章节抽取
          </Button>
          <Button
            variant="ghost"
            data-testid="archive-incremental"
            onClick={() => void extract('own', undefined, 'full', true)}
            disabled={saving || extractPending}
            title="只抽新增章和改动超过 20% 的章；没变过的章复用上一轮档案，不再花模型调用费"
          >
            增量抽取（C6）
          </Button>
          {extractPending ? (
            <Button variant="ghost" onClick={() => void cancelExtract()} data-testid="archive-extract-cancel">
              取消抽取
            </Button>
          ) : null}
        </div>
      </header>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}

      {saving && extractProgress !== '' ? (
        <p role="status" data-testid="archive-extract-progress">
          {extractVariant === 'quick'
            ? `正在抽样建档 · ${extractProgress}；每本书一次调用，几分钟内出草案。`
            : `正在抽取档案 · ${extractProgress}；不想等可以先去写别的，这一页会盯着。`}
        </p>
      ) : null}
      {extractPending ? (
        <p role="status" data-testid="archive-extract-pending">
          {`档案还在后台抽取（${extractProgress}）。跑完这一页自动更新，不用守着；也可以取消。`}
        </p>
      ) : null}
      {extractCanceled ? (
        <p role="status" data-testid="archive-extract-canceled">
          已取消抽取：不会再产生模型调用费。想补档案，点「继续抽取剩余」或重新抽取即可。
        </p>
      ) : null}

      {approvedCount > 0 && proposals.length === 0 ? (
        <div className="row" data-testid="proposal-approved-hint" style={{ alignItems: 'center' }}>
          <span>
            已有 {String(approvedCount)} 条实体写进设定圣经（同一个版本）。
          </span>
          <Button size="sm" onClick={() => { window.location.hash = `#/bible/${resolved.id}`; }} data-testid="goto-bible-check">
            去设定页核对
          </Button>
        </div>
      ) : null}

      {proposals.length > 0 ? (
        <Panel
          title={`待确认实体 ${String(proposals.length)}`}
          actions={<span className="muted">审批后才写入设定圣经</span>}
        >
          <p className="muted">
            抽取发现的新实体不会直接生效；批准后会写入最新圣经版本（可回退），驳回则丢弃。
            勾选多条一起批准，它们进**同一个**圣经版本——逐条批准会一条条克隆整份圣经。
          </p>
          <div className="row">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setSelectedProposalIds(
                selectedProposalIds.length === proposals.length ? [] : proposals.map((item) => item.id),
              )}
              disabled={batchBusy}
              data-testid="entity-proposal-pick-all"
            >
              {selectedProposalIds.length === proposals.length ? '取消全选' : `全选 ${String(proposals.length)} 条`}
            </Button>
            <Button
              size="sm"
              onClick={() => void decideBatch(selectedProposals, 'approve')}
              disabled={batchBusy || selectedProposals.length === 0}
              data-testid="entity-proposal-approve-selected"
            >
              批准所选 {String(selectedProposals.length)} 条
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void decideBatch(selectedProposals, 'reject')}
              disabled={batchBusy || selectedProposals.length === 0}
              data-testid="entity-proposal-reject-selected"
            >
              驳回所选
            </Button>
            <span className="muted">已选 {String(selectedProposals.length)} / {String(proposals.length)}</span>
          </div>
          <ul className="list-plain" aria-label="待确认实体">
            {proposals.map((proposal) => (
              <li key={proposal.id} data-testid="entity-proposal">
                <span>
                  <input
                    type="checkbox"
                    aria-label={`选择 ${proposal.name}`}
                    checked={selectedProposalIds.includes(proposal.id)}
                    onChange={() => toggleProposal(proposal.id)}
                    disabled={batchBusy}
                    data-testid={`entity-proposal-pick-${proposal.id}`}
                  />
                  {proposal.kind === 'character' ? '人物' : '世界观'} · {proposal.name}
                  {typeof proposal.payload.role === 'string' ? ` · ${proposal.payload.role}` : ''}
                  {' · '}
                  {proposal.refId === null
                    ? '本书章节'
                    : (refs.find((ref) => ref.id === proposal.refId)?.title ?? '参考书')}
                </span>
                <span className="row">
                  <Button size="sm" onClick={() => void decide(proposal, 'approve')} disabled={deciding === proposal.id || batchBusy}>批准</Button>
                  <Button size="sm" variant="ghost" onClick={() => void decide(proposal, 'reject')} disabled={deciding === proposal.id || batchBusy}>驳回</Button>
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {runSummary !== null ? (
        <p className="muted" data-testid="extraction-summary">
          上次抽取：完成 {runSummary.doneChapters} 章 · 跳过 {runSummary.skippedChapters} 章
          {resumeRemaining > 0 ? ` · 剩余 ${String(resumeRemaining)} 章` : ''}
          {runSummary.errorCode === null ? '' : ` · ${runSummary.errorCode}`}
        </p>
      ) : null}

      {loading ? <Panel title="档案"><Skeleton lines={4} height={22} label="正在加载档案" /></Panel> : null}

      {!loading && archive === null ? (
        <div className="empty-state">
          <p>
            当前作品还没有档案。可以挂一本参考书后从书里抽，也可以直接用本书已写的章节反推
            （不需要参考书）；入口在右上角。
          </p>
        </div>
      ) : null}

      {!loading && archive !== null ? (
        <>
          <StatStrip
            items={[
              { label: '档案版本', value: `v${String(archive.version)}`, hint: archive.sourceKind === 'own_manuscript' ? '自有稿件' : '参考书' },
              { label: '人物', value: archive.characters.length, hint: '主要人物优先' },
              { label: '世界观', value: archive.world.length, hint: '规则与禁忌' },
              { label: '参考书', value: refs.length, hint: '当前作品' },
            ]}
          />
          <Panel
            title="档案编辑"
            actions={
              <div className="row">
                {/* Badge 不透传 data-testid，锚点放在外层 span 上 */}
                <span data-testid="archive-status">
                  <Badge tone={archive?.status === 'confirmed' ? 'green' : 'amber'}>
                    {archive?.status === 'confirmed' ? '已确认' : '待校正'}
                  </Badge>
                </span>
                <Button
                  size="sm"
                  variant={archive?.status === 'confirmed' ? 'ghost' : 'primary'}
                  data-testid="archive-confirm"
                  disabled={confirming || archive === null}
                  onClick={() => void markArchiveConfirmed(archive?.status !== 'confirmed')}
                >
                  {archive?.status === 'confirmed' ? '撤回确认' : '确认档案'}
                </Button>
              </div>
            }
          >
            {archiveSummaries.length < 2 ? null : (
              <div className="chip-row" role="group" aria-label="按书切换档案">
                <Chip
                  selected={!selectedOwn && selectedRefId === null}
                  onClick={() => {
                    setSelectedOwn(false);
                    setSelectedRefId(null);
                  }}
                >
                  最新一份
                </Chip>
                {ownArchive === undefined ? null : (
                  <Chip
                    selected={selectedOwn}
                    onClick={() => {
                      setSelectedOwn(true);
                      setSelectedRefId(null);
                    }}
                  >
                    自有稿件 v{String(ownArchive.version)} · {String(ownArchive.characters)} 人物 /{' '}
                    {String(ownArchive.samples)} 样本
                  </Chip>
                )}
                {perBookArchives.map((item) => (
                  <Chip
                    key={item.id}
                    selected={!selectedOwn && item.refId === selectedRefId}
                    onClick={() => {
                      setSelectedOwn(false);
                      setSelectedRefId(item.refId);
                    }}
                  >
                    {item.refTitle} v{String(item.version)} · {String(item.characters)} 人物 /{' '}
                    {String(item.samples)} 样本
                  </Chip>
                ))}
              </div>
            )}
            <Tabs
              label="档案分类"
              items={[
                {
                  id: 'plot',
                  label: '剧情',
                  content: (
                    <div className="field">
                      <label htmlFor="archive-plot">剧情梗概</label>
                      <textarea id="archive-plot" rows={6} value={plot} onChange={(event) => setPlot(event.target.value)} />
                    </div>
                  ),
                },
                {
                  id: 'characters',
                  label: '人物',
                  content: (
                    <div className="stack">
                      {characters.map((character, index) => (
                        <div className="person-card" key={`${character.id ?? 'new'}-${String(index)}`}>
                          <div className="form-grid">
                            <div className="field">
                              <label htmlFor={`char-name-${String(index)}`}>姓名</label>
                              <input id={`char-name-${String(index)}`} value={character.name} onChange={(event) => updateCharacter(index, 'name', event.target.value)} />
                            </div>
                            <div className="field">
                              <label htmlFor={`char-role-${String(index)}`}>角色</label>
                              <input id={`char-role-${String(index)}`} value={character.role ?? ''} onChange={(event) => updateCharacter(index, 'role', event.target.value)} />
                            </div>
                            <div className="field">
                              <label htmlFor={`char-identity-${String(index)}`}>身份</label>
                              <input id={`char-identity-${String(index)}`} value={character.identity ?? ''} onChange={(event) => updateCharacter(index, 'identity', event.target.value)} />
                            </div>
                            <div className="field">
                              <label htmlFor={`char-traits-${String(index)}`}>特征</label>
                              <input id={`char-traits-${String(index)}`} value={character.traits ?? ''} onChange={(event) => updateCharacter(index, 'traits', event.target.value)} />
                            </div>
                          </div>
                          <div className="row" style={{ marginTop: 8 }}>
                            <Button size="sm" variant="ghost" onClick={() => setCharacters((current) => current.filter((_, itemIndex) => itemIndex !== index))}>移除</Button>
                          </div>
                        </div>
                      ))}
                      <Button onClick={() => setCharacters((current) => [...current, { name: '', role: null, identity: null, traits: null }])}>添加人物</Button>
                    </div>
                  ),
                },
                {
                  id: 'world',
                  label: '世界观',
                  content: (
                    <div className="stack">
                      {world.map((item, index) => (
                        <div className="person-card" key={`${item.id ?? 'new'}-${String(index)}`}>
                          <div className="form-grid">
                            <div className="field">
                              <label htmlFor={`world-name-${String(index)}`}>名称</label>
                              <input id={`world-name-${String(index)}`} value={item.name} onChange={(event) => updateWorld(index, 'name', event.target.value)} />
                            </div>
                            <div className="field">
                              <label htmlFor={`world-rule-${String(index)}`}>规则</label>
                              <input id={`world-rule-${String(index)}`} value={item.rule ?? ''} onChange={(event) => updateWorld(index, 'rule', event.target.value)} />
                            </div>
                            <div className="field">
                              <label htmlFor={`world-taboo-${String(index)}`}>禁忌</label>
                              <input id={`world-taboo-${String(index)}`} value={item.taboo ?? ''} onChange={(event) => updateWorld(index, 'taboo', event.target.value)} />
                            </div>
                          </div>
                          <Button size="sm" variant="ghost" style={{ marginTop: 8 }} onClick={() => setWorld((current) => current.filter((_, itemIndex) => itemIndex !== index))}>移除</Button>
                        </div>
                      ))}
                      <Button onClick={() => setWorld((current) => [...current, { name: '', rule: null, taboo: null }])}>添加世界观规则</Button>
                    </div>
                  ),
                },
                {
                  id: 'style',
                  label: '文风',
                  content: (
                    <div className="form-grid">
                      <div className="field">
                        <label htmlFor="style-pov">叙事视角</label>
                        <input id="style-pov" value={style.pov} onChange={(event) => setStyle((current) => ({ ...current, pov: event.target.value }))} />
                      </div>
                      <div className="field">
                        <label htmlFor="style-rhythm">段落节奏</label>
                        <input id="style-rhythm" value={style.paragraphRhythm} onChange={(event) => setStyle((current) => ({ ...current, paragraphRhythm: event.target.value }))} />
                      </div>
                      <div className="field">
                        <label htmlFor="style-sentence">平均句长</label>
                        <input id="style-sentence" inputMode="decimal" value={style.avgSentenceLen} onChange={(event) => setStyle((current) => ({ ...current, avgSentenceLen: event.target.value }))} />
                      </div>
                      <div className="field">
                        <label htmlFor="style-dialogue">对话占比</label>
                        <input id="style-dialogue" inputMode="decimal" value={style.dialogueRatio} onChange={(event) => setStyle((current) => ({ ...current, dialogueRatio: event.target.value }))} />
                      </div>
                    </div>
                  ),
                },
                {
                  id: 'refs',
                  label: '参考书',
                  content: (
                    <>
                      {refs.length === 0 ? (
                        <p>当前作品没有参考书。可以从素材池挂载，或直接上传新书。</p>
                      ) : (
                        <>
                          <p className="muted">
                            参与融合 {String(refStats.participating)}/{String(refStats.refCount)} 本；上限来自设置页「参考书数量」，只有参与中的书才进档案抽取与生成召回
                          </p>
                          <ul className="list-plain">
                            {refs.map((ref) => (
                              <li key={ref.id}>
                                <span>{ref.title}</span>
                                <span className="muted">
                                  {ref.status === 'ready' ? '已解析' : ref.status} · {ref.chapterCount} 章
                                  {ref.excludedChapters > 0
                                    ? `（${String(ref.excludedChapters)} 章非正文，不进召回）`
                                    : ''}
                                </span>
                                <Button
                                  size="sm"
                                  variant={ref.participate ? 'primary' : 'ghost'}
                                  disabled={ref.status !== 'ready'}
                                  onClick={() => void toggleRef(ref)}
                                >
                                  {ref.participate ? '参与中' : '未参与'}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  aria-label={`从本作品摘除 ${ref.title}`}
                                  onClick={() => void detach(ref)}
                                >
                                  摘除
                                </Button>
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                      <div style={{ marginTop: 12 }}>
                        <RefLibraryPanel
                          workId={resolved.id}
                          attachedCount={refs.length}
                          limit={refStats.limit}
                          onChanged={load}
                        />
                      </div>
                    </>
                  ),
                },
                {
                  id: 'sequel',
                  label: '续写',
                  content: (
                    <div className="stack">
                      <SequelFlowIntro />
                      {/* full 变体：档案页正文来源早已定死——隐藏落地按钮、来源只读，只盯进度与账本 */}
                      <SequelPanel workId={resolved.id} refs={refs} variant="full" onChanged={() => void load()} />
                    </div>
                  ),
                },
                {
                  // 仿写不落地正文，跟续写不是同一条流程：分成两个标签，各自只挂自己的面板。
                  id: 'imitation',
                  label: '仿写',
                  content: (
                    <div className="stack">
                      <ImitationFlowIntro />
                      <FusionPlansPanel workId={resolved.id} />
                    </div>
                  ),
                },
              ]}
            />
            <p className="muted" style={{ marginTop: 12 }}>保存后生成新档案版本，后续生成使用新档案；已完成章节不会自动改写。</p>
          </Panel>
        </>
      ) : null}
    </div>
  );
}

// ── 大纲页 ────────────────────────────────────────────────────────────────
function latestOf(items: readonly OutlineView[], level: 'L0' | 'L1' | 'L2'): OutlineView | null {
  return items.filter((item) => item.level === level).sort((a, b) => b.version - a.version)[0] ?? null;
}

/** 确认后要说清章节到哪一步了：新建了几章，还是那些章本来就在工作台。 */
/**
 * 确认 L2 之后到底发生了什么，一次说清：建了几章待写 + 改纲让几章要重看。
 * 原来只报「建出 N 章」，作者改完纲看不到哪些既有章节受影响，等于级联白做。
 */
function confirmL2Hint(
  materialized: MaterializeChaptersView | undefined,
  cascade?: { markedStale: number; unbound: number; rebound: number },
): string {
  const stalePart =
    cascade === undefined || cascade.markedStale === 0
      ? ''
      : `；${String(cascade.markedStale)} 章与新章纲对不上，已标待复核`;
  if (materialized === undefined) return `现在可以进入工作台创作${stalePart}`;
  if (materialized.created.length > 0) {
    return `已按章纲建出 ${String(materialized.created.length)} 章待写，可进入工作台${stalePart}`;
  }
  return `${String(materialized.outlineChapterCount)} 章已在工作台，可进入创作${stalePart}`;
}

export function OutlinePage({ workId }: { readonly workId?: string }): ReactElement {
  const { notify } = useToast();
  const resolved = useResolvedWorkId(workId);
  const [outlines, setOutlines] = useState<readonly OutlineView[]>([]);
  const [l2Detail, setL2Detail] = useState<OutlineDetailView | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  /** L2 表默认只摆前 8 章防长书刷屏；点「展开全部」才全量。 */
  const [l2Expanded, setL2Expanded] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    setLoading(true);
    setError('');
    try {
      const result = await api.listOutlines(resolved.id);
      setOutlines(result.items);
      const l0 = latestOf(result.items, 'L0');
      if (l0 !== null) {
        const payload = l0.payload ?? {};
        // 人物只回填名字，与保存时的 `split(/[、,，]/)` 对称；其余字段统一走可读文本，
        // 免得结构化返回值在输入框里变成 `[object Object]`（2026-11-03）。
        setForm(
          Object.fromEntries(
            L0_FIELDS.map(([key]) => [
              key,
              key === 'mainCharacters'
                ? formatOutlinePeople(payload[key])
                : formatOutlinePlainText(payload[key]),
            ]),
          ),
        );
      }
      const l2 = latestOf(result.items, 'L2');
      setL2Detail(l2 === null ? null : await api.getOutline(l2.id));
    } catch (catchError) {
      setError(errorText(catchError, '大纲加载失败'));
    } finally {
      setLoading(false);
    }
  }, [resolved.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const l0 = latestOf(outlines, 'L0');
  const l1 = latestOf(outlines, 'L1');
  const l2 = latestOf(outlines, 'L2');
  const canCreate = l2?.status === 'confirmed';
  const descendantsInvalidated = l1?.status === 'invalidated' || l2?.status === 'invalidated';

  const saveL0 = useCallback(async (): Promise<void> => {
    if (l0 === null) {
      notify('无法保存', '当前作品还没有 L0 总纲', 'error');
      return;
    }
    const missing = L0_FIELDS.filter(([key]) => form[key]?.trim() === '');
    if (missing.length > 0) {
      setError(`L0 十字段不完整：缺少 ${missing.map(([, label]) => label).join('、')}`);
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload: Record<string, unknown> = { ...form };
      const originalPeople = l0.payload?.['mainCharacters'];
      const peopleText = form.mainCharacters ?? '';
      // 没动过「主要人物」就保留原结构（对象数组带 role/description），
      // 否则一次保存会把结构化人物降级成纯名字数组；改过才按顿号重新切分。
      payload.mainCharacters =
        originalPeople !== undefined && peopleText === formatOutlinePeople(originalPeople)
          ? originalPeople
          : peopleText
              .split(/[、,，]/u)
              .map((item) => item.trim())
              .filter((item) => item !== '');
      await api.updateOutline(l0.id, payload);
      await load();
      setNotice('上级大纲已更新：L1/L2 已失效，需重新生成并确认 L2 后才能进入创作。');
      notify('L0 已保存', '下级 L1/L2 已失效，需重新确认');
    } catch (catchError) {
      setError(errorText(catchError, '大纲保存失败'));
    } finally {
      setSaving(false);
    }
  }, [l0, form, load, notify]);

  const confirmL2 = async (): Promise<void> => {
    if (l2 === null) return;
    setSaving(true);
    setError('');
    try {
      const confirmed = await api.confirmOutline(l2.id);
      await load();
      setNotice('');
      notify('L2 已确认', confirmL2Hint(confirmed.materialized, confirmed.cascade));
    } catch (catchError) {
      setError(errorText(catchError, 'L2 确认失败（请先确认上级大纲）'));
    } finally {
      setSaving(false);
    }
  };

  const confirmLevel = async (outline: OutlineView | null, label: 'L0' | 'L1'): Promise<void> => {
    if (outline === null) return;
    setSaving(true);
    setError('');
    try {
      await api.confirmOutline(outline.id);
      await load();
      setNotice('');
      notify(`${label} 已确认`, label === 'L0' ? '可以继续生成 L1 卷纲' : '可以继续生成 L2 章纲');
    } catch (catchError) {
      setError(errorText(catchError, `${label} 确认失败`));
    } finally {
      setSaving(false);
    }
  };

  const commands = useMemo(
    () => [
      { id: 'outline.save-l0', label: '保存 L0 总纲', hint: '十字段必填', run: () => void saveL0() },
      { id: 'outline.confirm-l2', label: '确认 L2 章纲', hint: canCreate ? '已确认' : '需先修复失效链', run: () => void confirmL2() },
    ],
    [saveL0, l2, canCreate],
  );
  usePageCommands(commands);

  if (resolved.id === '') return <WorkMissing loading={resolved.loading} />;

  return (
    <div className="page" data-testid="page-outline">
      <header className="page-header">
        <div>
          <div className="kicker">OUTLINE</div>
          <h1>大纲</h1>
          <p>L0 十字段 → L1 卷纲 → L2 章纲；改上级使下级失效，L2 确认前不能进入创作。</p>
        </div>
        <div className="row">
          <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/archive`; }}>查看档案</Button>
          <Button variant="primary" onClick={() => void saveL0()} disabled={saving || l0 === null}>{saving ? '保存中…' : '保存 L0'}</Button>
        </div>
      </header>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
      {notice !== '' ? <p role="status" style={{ color: 'var(--amber-ink)' }}>{notice}</p> : null}
      {loading ? <Panel title="大纲"><Skeleton lines={4} height={22} label="正在加载大纲" /></Panel> : null}

      {!loading ? (() => {
        // 「采→确认→进台」一条链：随时把当前卡点（下一个该点的按钮）摆到最上面，不用满页找。
        let step: { label: string; run: (() => void) | null } | null = null;
        if (l0 === null) step = null;
        else if (l0.status !== 'confirmed') step = { label: '确认 L0 总纲', run: () => void confirmLevel(l0, 'L0') };
        else if (l1 === null || l1.status === 'invalidated') step = { label: '在上方「大纲候选」生成 L1 卷纲', run: null };
        else if (l1.status !== 'confirmed') step = { label: '确认 L1 卷纲', run: () => void confirmLevel(l1, 'L1') };
        else if (l2 === null || l2.status === 'invalidated') step = { label: '在上方「大纲候选」生成 L2 章纲', run: null };
        else if (l2.status !== 'confirmed') step = { label: '确认 L2 章纲', run: () => void confirmL2() };
        else step = { label: '进入工作台写作', run: () => { window.location.hash = `#/works/${resolved.id}/workspace`; } };
        return step === null ? null : (
          <div className="row" data-testid="outline-next-step" style={{ alignItems: 'center', marginBottom: 12 }}>
            <strong>下一步</strong>
            {step.run === null ? (
              <span className="muted">{step.label}</span>
            ) : (
              <Button variant="primary" size="sm" onClick={step.run} disabled={saving}>{step.label}</Button>
            )}
          </div>
        );
      })() : null}

      {!loading ? (
        <OutlineCandidatesPanel
          workId={resolved.id}
          outlines={outlines}
          onAdopted={() => void load()}
        />
      ) : null}

      {!loading ? (
        <OutlineRefinePanel
          workId={resolved.id}
          outlines={outlines}
          onAdopted={() => void load()}
        />
      ) : null}

      {!loading && l0 === null ? (
        <div className="empty-state">
          <p>当前作品还没有 L0 总纲。可在上方生成候选大纲；先生成并确认 L0，再逐级生成 L1/L2。</p>
          <Button onClick={() => { window.location.hash = '#/works'; }}>返回作品库</Button>
        </div>
      ) : null}

      {!loading && l0 !== null ? (
        <>
          <StatStrip
            items={[
              { label: 'L0 版本', value: `v${String(l0.version)}`, hint: l0.status === 'confirmed' ? '已确认' : '草稿' },
              { label: 'L1 卷纲', value: l1 === null ? '—' : `v${String(l1.version)}`, hint: l1 === null ? '未生成' : l1.status },
              { label: 'L2 章纲', value: l2 === null ? '—' : `v${String(l2.version)}`, hint: l2 === null ? '未生成' : l2.status },
              { label: '进入创作', value: canCreate ? '可进入' : '已锁定', hint: canCreate ? 'L2 已确认' : 'L2 未确认' },
            ]}
          />

          <Panel
            title="L0 总纲 · 十字段"
            actions={
              <div className="row">
                <Badge tone={l0.status === 'confirmed' ? 'green' : 'amber'}>
                  {l0.status === 'confirmed' ? '已确认' : '草稿'}
                </Badge>
                {l0.status !== 'confirmed' ? (
                  <Button size="sm" onClick={() => void confirmLevel(l0, 'L0')} disabled={saving}>
                    确认 L0
                  </Button>
                ) : null}
              </div>
            }
          >
            <div className="form-grid">
              {L0_FIELDS.map(([key, label]) => (
                <div className="field" key={key}>
                  <label htmlFor={`l0-${key}`}>{label}</label>
                  <input
                    id={`l0-${key}`}
                    value={form[key] ?? ''}
                    onChange={(event) => setForm((current) => ({ ...current, [key]: event.target.value }))}
                  />
                </div>
              ))}
            </div>
          </Panel>

          {descendantsInvalidated ? (
            <p role="alert" style={{ color: 'var(--amber-ink)' }}>
              上级大纲已更新，L1/L2 已被标记为失效；需重新生成并确认 L1/L2 后才能进入创作。
            </p>
          ) : null}

          <div className="grid grid--2">
            <Panel
              title="L1 卷纲"
              actions={
                <div className="row">
                  <Badge tone={l1?.status === 'confirmed' ? 'green' : 'amber'}>{l1?.status ?? '未生成'}</Badge>
                  {l1 !== null && l1.status !== 'confirmed' ? (
                    <Button
                      size="sm"
                      onClick={() => void confirmLevel(l1, 'L1')}
                      disabled={saving || l0.status !== 'confirmed'}
                    >
                      确认 L1
                    </Button>
                  ) : null}
                </div>
              }
            >
              <p>版本 {l1?.version ?? '—'}；L1 由 AI 生成或后续任务补全。</p>
            </Panel>
            <Panel
              title="L2 章纲"
              actions={<Badge tone={l2?.status === 'confirmed' ? 'green' : 'amber'}>{l2?.status ?? '未生成'}</Badge>}
            >
              {l2Detail === null ? <p>尚未生成 L2。</p> : (
                <div className="stack">
                  <table style={{ width: '100%', borderCollapse: 'collapse' }} data-testid="l2-chapter-table">
                    <caption className="visually-hidden">L2 章纲列表</caption>
                    <thead><tr><th scope="col" style={{ textAlign: 'left' }}>章</th><th scope="col" style={{ textAlign: 'left' }}>标题</th><th scope="col" style={{ textAlign: 'left' }}>钩子</th></tr></thead>
                    <tbody>
                      {(l2Expanded ? l2Detail.chapters : l2Detail.chapters.slice(0, 8)).map((chapter) => (
                        <tr
                          key={chapter.id}
                          data-testid="l2-chapter-row"
                          style={{ cursor: canCreate ? 'pointer' : 'default' }}
                          onClick={() => {
                            if (canCreate) {
                              window.location.hash = `#/works/${resolved.id}/workspace/${String(chapter.chapterNo)}`;
                            }
                          }}
                          title={canCreate ? `去工作台写第 ${String(chapter.chapterNo)} 章` : '确认 L2 后可点行进入工作台'}
                        >
                          <td>{chapter.chapterNo}</td>
                          <td>{chapter.title ?? '—'}</td>
                          <td>{chapter.hook ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {l2Detail.chapters.length > 8 ? (
                    <Button size="sm" variant="ghost" onClick={() => setL2Expanded((value) => !value)} data-testid="l2-expand">
                      {l2Expanded ? '收起' : `展开全部 ${String(l2Detail.chapters.length)} 章`}
                    </Button>
                  ) : null}
                </div>
              )}
            </Panel>
            {/* 采纳改纲会产出一版新的 L2（草稿态），所以裁决完要重拉一次大纲视图。 */}
            <OutlineChangePanel workId={resolved.id} onDecided={() => void load()} />
          </div>

          <Panel title="创作门禁">
            <div className="row">
              <Button
                variant="primary"
                onClick={confirmL2}
                disabled={saving || l2 === null || canCreate || l1?.status !== 'confirmed'}
              >
                {canCreate ? 'L2 已确认' : '确认 L2'}
              </Button>
              <Button
                onClick={() => { window.location.hash = `#/works/${resolved.id}/workspace`; }}
                disabled={!canCreate}
              >
                进入工作台
              </Button>
              <span className="muted">{canCreate ? '门禁已解除' : 'L2 确认前不可进入创作'}</span>
            </div>
          </Panel>
        </>
      ) : null}
    </div>
  );
}
