/**
 * 任务中心抽屉（S2-UI-03 / FR-16）。
 *
 * - 任务卡：作品名/类型/状态、当前章、已完成字数、ETA（近 3 章平均耗时；样本不足或偏差 >50% 显示「计算中」）；
 * - 暂停/继续/取消三键按状态启用（执行中→可暂停/取消；已暂停/失败→可继续/取消）；
 * - 轮询刷新（有活跃任务时 2s），关闭浏览器重开后从服务端恢复状态（不依赖本地状态）；
 * - **默认列全部作品**：此前只查「当前作品」，在作品库/首页打开抽屉（解析不到作品）
 *   或 lastWorkId 指向别的书时，会显示「本作品暂无任务」，而别的书正跑着任务。
 */
'use strict';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { api, ApiError, type TaskView } from '../api/client';
import { Button, Drawer, Progress, Skeleton, type ProgressTone } from '../components';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { isLiveTaskStatus, taskCapability } from '@novel/shared-types';
import { taskTypeLabel } from '../lib/task-type-label';
import { advanceSamples, formatRate, splitTasks, wordsPerMinute, type RateSample } from '../lib/task-board';
import { useToast } from '../context';

const STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  paused: '已暂停',
  failed: '失败',
  completed: '已完成',
  cancelled: '已取消',
};

/** 状态色语义：朱红=在跑，琥珀=停着，绿=写完，灰=还没轮到。 */
const STATUS_TONE: Record<string, ProgressTone> = {
  queued: 'neutral',
  running: 'accent',
  paused: 'amber',
  failed: 'accent',
  completed: 'green',
  cancelled: 'neutral',
};

function etaText(task: TaskView): string {
  if ((task.remainingUnits ?? 0) === 0) return '—';
  if (task.etaMs === null || task.etaMs === undefined) return '计算中';
  if (task.etaReliable !== true) return '计算中';
  const minutes = Math.round(task.etaMs / 60_000);
  if (minutes < 1) return '不足 1 分钟';
  return `约 ${String(minutes)} 分钟`;
}

/**
 * 已用时长：ETA 算不出来时，这里是唯一能证明「它真的在动」的数。
 * 只对「在跑」和「停着」两类算：已完成/已取消拿不到收尾时刻，
 * 用 Date.now() 会得到一个永远在涨的假时长，那比不显示更糟。
 */
function elapsedText(task: TaskView): string | null {
  if (task.startedAt === undefined || task.startedAt === null || task.startedAt === '') return null;
  const start = Date.parse(task.startedAt);
  if (Number.isNaN(start)) return null;
  const end =
    task.pausedAt === undefined || task.pausedAt === null
      ? task.status === 'running'
        ? Date.now()
        : null
      : Date.parse(task.pausedAt);
  if (end === null || Number.isNaN(end) || end <= start) return null;
  const minutes = Math.floor((end - start) / 60_000);
  if (minutes < 1) return '已用不足 1 分钟';
  if (minutes < 60) return `已用 ${String(minutes)} 分钟`;
  return `已用 ${String(Math.floor(minutes / 60))} 小时 ${String(minutes % 60)} 分`;
}

export function TaskCenterDrawer({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}): ReactElement | null {
  const resolved = useResolvedWorkId();
  const { notify } = useToast();
  const [tasks, setTasks] = useState<readonly TaskView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  /** 默认全库：作者要的是「现在有什么在跑」，而不是「这本书有没有在跑」。 */
  const [onlyThisWork, setOnlyThisWork] = useState(false);
  /** 过滤只在真的定位到作品时生效：定位不到就退回全库，不能拿空 id 去查成空列表。 */
  const scopeWorkId = onlyThisWork && resolved.id !== '' ? resolved.id : undefined;

  /**
   * 速率样本：只活在这个组件里，不进服务端——它是「现在快不快」的观感，
   * 不是需要留档的事实。抽屉关过就按 RATE_GAP_MS 重开窗口，不摊空档。
   */
  const samplesRef = useRef<Record<string, readonly RateSample[]>>({});

  const load = useCallback(async (): Promise<void> => {
    setError('');
    try {
      const result = await api.listTasks(scopeWorkId);
      samplesRef.current = advanceSamples(
        samplesRef.current,
        result.items.map((task) => ({ id: task.id, status: task.status, words: task.wordsDone ?? 0 })),
        Date.now(),
      );
      setTasks(result.items);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '任务加载失败');
    } finally {
      setLoading(false);
    }
  }, [scopeWorkId]);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    void load();
    // 固定 2s 轮询（依赖里不能放 tasks，否则每次 setTasks 都会重启 effect → 死循环）。
    const timer = window.setInterval(() => void load(), 2000);
    return () => window.clearInterval(timer);
  }, [open, load]);

  const act = async (task: TaskView, action: 'pause' | 'resume' | 'cancel'): Promise<void> => {
    setBusy(`${task.id}:${action}`);
    try {
      const result = await api.controlTask(task.id, action);
      await load();
      // 批量任务的「继续」= 重新发起剩余章（服务端作废旧任务、返回新任务号）。
      // 不提示的话旧任务立刻变「已取消」，作者会以为点了没反应。
      const resumedNos = Array.isArray((result as { resumedChapterNos?: unknown }).resumedChapterNos)
        ? ((result as { resumedChapterNos: readonly number[] }).resumedChapterNos)
        : null;
      if (action === 'resume' && resumedNos !== null && resumedNos.length > 0) {
        notify(
          `已继续：接着写第 ${String(resumedNos[0])}–第 ${String(resumedNos[resumedNos.length - 1])} 章（共 ${String(resumedNos.length)} 章）`,
          '旧任务已收口，新任务接着跑；已写完的章不会重写',
        );
        return;
      }
      notify(
        action === 'pause' ? '已请求暂停' : action === 'resume' ? '已继续' : '已取消',
        action === 'pause' ? '当前章跑完后暂停（章边界语义）' : `${taskTypeLabel(task.type)} · ${task.id.slice(0, 8)}`,
      );
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '操作失败');
    } finally {
      setBusy('');
    }
  };

  const sections = useMemo(() => splitTasks(tasks), [tasks]);
  const liveCount = useMemo(() => tasks.filter((task) => isLiveTaskStatus(task.status)).length, [tasks]);
  /** 只列「点了会真的停」的：大纲/解析类任务不看 pause_requested，混进批量暂停等于骗人。 */
  const pausable = useMemo(
    () => sections.active.filter((task) => taskCapability(task.type).pause && ['queued', 'running'].includes(task.status)),
    [sections.active],
  );
  const settledCounts = useMemo(() => {
    const completed = sections.settled.filter((task) => task.status === 'completed').length;
    return { completed, cancelled: sections.settled.length - completed };
  }, [sections.settled]);

  const pauseAll = async (): Promise<void> => {
    if (pausable.length === 0) return;
    setBusy('*');
    const failed: string[] = [];
    try {
      // 串行发：本地执行体是单写者，一次性并发只会让服务端排队，还会打乱「谁先停」的顺序
      for (const task of pausable) {
        try {
          await api.controlTask(task.id, 'pause');
        } catch {
          failed.push(taskTypeLabel(task.type));
        }
      }
      await load();
    } finally {
      setBusy('');
    }
    if (failed.length === 0) {
      notify(`已请求暂停 ${String(pausable.length)} 个任务`, '每个任务都在单元边界停下：正在写的那一段会写完再停');
    } else {
      notify(`有 ${String(failed.length)} 个任务没能暂停`, `${failed.join('、')}；其余已停下`, 'error');
    }
  };

  const renderCard = (task: TaskView): ReactElement => {
    // 能做什么由「执行体真的实现了什么」决定（shared-types 的能力表），
    // 不是由状态猜：大纲/解析类任务不看 pause_requested，给按钮等于骗人。
    const caps = taskCapability(task.type);
    const canPause = caps.pause && ['queued', 'running'].includes(task.status);
    const canResume = caps.resume && ['paused', 'failed'].includes(task.status);
    const canCancel = caps.cancel && !['completed', 'cancelled'].includes(task.status);
    const tone = STATUS_TONE[task.status] ?? 'neutral';
    const total = Number.isFinite(task.totalUnits) ? Math.max(task.totalUnits, 0) : 0;
    const done = Number.isFinite(task.doneUnits) ? Math.max(task.doneUnits, 0) : 0;
    const percent = total > 0 ? Math.round((done / total) * 100) : null;
    const remaining = task.remainingUnits ?? Math.max(total - done, 0);
    const elapsed = elapsedText(task);
    const rateText = formatRate(wordsPerMinute(samplesRef.current[task.id] ?? []));
    const rate =
      rateText === null
        ? null
        : task.status === 'running'
          ? rateText
          : task.status === 'paused'
            ? `暂停前 ${rateText}`
            : null;
    return (
      <li key={task.id} data-testid={`task-card-${task.id}`} className={`task-card task-card--${tone}`}>
        <div style={{ minWidth: 0 }}>
          <div className="task-card__head">
            <strong className="task-card__type">{taskTypeLabel(task.type)}</strong>
            <span className={`task-pill task-pill--${tone}`} data-testid={`task-status-${task.id}`}>
              {/* 圆点只表态「在动」，文字才是状态：读屏不会多念一个符号 */}
              <i
                className={`task-pill__dot${task.status === 'running' ? ' task-pill__dot--live' : ''}`}
                aria-hidden="true"
              />
              {STATUS_LABEL[task.status] ?? task.status}
            </span>
          </div>
          {task.workTitle === undefined || task.workTitle === null || task.workTitle === '' ? null : (
            <div className="task-card__work" data-testid={`task-work-${task.id}`} title={task.workTitle}>
              《{task.workTitle}》
            </div>
          )}
        </div>
        <div className="task-card__num">
          <span className="task-card__pct">
            {percent === null ? '—' : String(percent)}
            <span className="task-card__pct-unit">{percent === null ? '' : '%'}</span>
          </span>
          <span className="task-card__note">
            {total === 0 ? '总量待定' : remaining === 0 ? '已写完' : `剩 ${String(remaining)}`}
          </span>
        </div>
        <div className="task-card__bar">
          <Progress
            tone={tone}
            value={done}
            max={total}
            active={task.status === 'running'}
            label={`${taskTypeLabel(task.type)}进度`}
            valueText={total === 0 ? '总量待定' : `进度 ${String(done)}/${String(total)}`}
          />
        </div>
        <div className="task-card__meta">
          <span>
            {task.currentChapterNo === null || task.currentChapterNo === undefined
              ? '当前章：—'
              : `当前章：第 ${String(task.currentChapterNo)} 章`}
            {' · '}
            已完成 {String(task.wordsDone ?? 0)} 字
            {' · '}
            进度 {String(task.doneUnits)}/{String(task.totalUnits)}
          </span>
          <span data-testid={`task-eta-${task.id}`}>
            预计剩余：{etaText(task)}
            {elapsed === null ? '' : ` · ${elapsed}`}
          </span>
          {/* 没有速率就不占位：宁可少一行，也不给「0 字/分」这种假信号 */}
          {rate === null ? null : <span data-testid={`task-rate-${task.id}`}>{rate}</span>}
        </div>
        <div className="task-card__actions">
          <Button
            size="sm"
            onClick={() => void act(task, 'pause')}
            disabled={!canPause || busy !== ''}
            title={caps.pause ? '当前单元跑完后暂停' : `${taskTypeLabel(task.type)}不支持暂停（执行体不检查暂停请求）`}
          >
            暂停
          </Button>
          <Button
            size="sm"
            onClick={() => void act(task, 'resume')}
            disabled={!canResume || busy !== ''}
            title={caps.resume ? '从检查点继续' : `${taskTypeLabel(task.type)}不支持续跑`}
          >
            继续
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void act(task, 'cancel')}
            disabled={!canCancel || busy !== ''}
          >
            取消
          </Button>
        </div>
      </li>
    );
  };

  return (
    <Drawer open={open} title="任务中心" onClose={onClose}>
      <div className="stack">
        <p className="muted">
          关闭浏览器不会中断本地任务；重新打开后这里显示服务端状态（{liveCount} 个活跃任务）。
        </p>
        <label className="row" style={{ gap: 6, alignItems: 'center' }} data-testid="task-scope-toggle">
          <input
            type="checkbox"
            checked={onlyThisWork && resolved.id !== ''}
            disabled={resolved.id === ''}
            onChange={(event) => {
              setOnlyThisWork(event.target.checked);
              setLoading(true);
            }}
          />
          <span className="muted">
            {resolved.id === ''
              ? '当前未定位到作品，已列出全部作品的任务'
              : '只看当前作品'}
          </span>
        </label>
        {error === '' ? null : <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p>}
        {loading ? <Skeleton lines={4} label="正在加载任务" /> : null}
        {!loading && tasks.length === 0 ? (
          <p className="muted" data-testid="task-empty">
            {scopeWorkId === undefined ? '暂无任务。' : '本作品暂无任务。'}
            发起生成、档案抽取或巡检后会出现在这里。
          </p>
        ) : null}
        {sections.active.length > 0 ? (
          <section className="task-section" aria-label="进行中的任务">
            <div className="task-section__head">
              <span>进行中</span>
              <span className="task-section__count">{sections.active.length}</span>
              {/* 只有一个可暂停任务时卡片上就有按钮，再给个「全部暂停」是废话。
                  用带边框的常规小按钮而不是 ghost：整区操作要有控件的样子，
                  否则它看起来像分区标题的一部分。 */}
              {pausable.length < 2 ? null : (
                <Button
                  size="sm"
                  className="task-section__action"
                  data-testid="task-pause-all"
                  disabled={busy !== ''}
                  title="每个任务都在单元边界停下：正在写的那一段会写完再停"
                  onClick={() => void pauseAll()}
                >
                  全部暂停 {pausable.length}
                </Button>
              )}
            </div>
            <ul className="task-list" aria-label="进行中的任务列表">
              {sections.active.map(renderCard)}
            </ul>
          </section>
        ) : null}
        {sections.settled.length > 0 ? (
          // 原生 details：键盘可用、无新依赖；收起时内容仍在 DOM 里，
          // 轮询重渲染不会把展开状态冲掉（受控 open 才需要额外记账）。
          <details className="task-section task-section--settled">
            <summary className="task-section__head">
              <span>已结束</span>
              <span className="task-section__count">{sections.settled.length}</span>
              {/* 全部完成时不用拆；有取消的要让人一眼看出「这些不是我点的完成」 */}
              {settledCounts.cancelled === 0 ? null : (
                <span className="task-section__hint">
                  完成 {settledCounts.completed} · 取消 {settledCounts.cancelled}
                </span>
              )}
            </summary>
            <ul className="task-list" aria-label="已结束的任务列表">
              {sections.settled.map(renderCard)}
            </ul>
          </details>
        ) : null}
      </div>
    </Drawer>
  );
}
