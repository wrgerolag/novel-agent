/**
 * 任务中心抽屉（S2-UI-03 / FR-16）。
 *
 * - 任务卡：类型/状态、当前章、已完成字数、ETA（近 3 章平均耗时；样本不足或偏差 >50% 显示「计算中」）；
 * - 暂停/继续/取消三键按状态启用（执行中→可暂停/取消；已暂停/失败→可继续/取消）；
 * - 轮询刷新（有活跃任务时 2s），关闭浏览器重开后从服务端恢复状态（不依赖本地状态）。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { api, ApiError, type TaskView } from '../api/client';
import { Button, Drawer, Skeleton } from '../components';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { useToast } from '../context';

const STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  paused: '已暂停',
  failed: '失败',
  completed: '已完成',
  cancelled: '已取消',
};

function etaText(task: TaskView): string {
  if ((task.remainingUnits ?? 0) === 0) return '—';
  if (task.etaMs === null || task.etaMs === undefined) return '计算中';
  if (task.etaReliable !== true) return '计算中';
  const minutes = Math.round(task.etaMs / 60_000);
  if (minutes < 1) return '不足 1 分钟';
  return `约 ${String(minutes)} 分钟`;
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

  const load = useCallback(async (): Promise<void> => {
    if (resolved.id === '') {
      setTasks([]);
      return;
    }
    setError('');
    try {
      const result = await api.listTasks(resolved.id);
      setTasks(result.items);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '任务加载失败');
    } finally {
      setLoading(false);
    }
  }, [resolved.id]);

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
      await api.controlTask(task.id, action);
      await load();
      notify(
        action === 'pause' ? '已请求暂停' : action === 'resume' ? '已继续' : '已取消',
        action === 'pause' ? '当前章跑完后暂停（章边界语义）' : `${task.type} · ${task.id.slice(0, 8)}`,
      );
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '操作失败');
    } finally {
      setBusy('');
    }
  };

  const active = useMemo(
    () => tasks.filter((task) => ['queued', 'running', 'paused'].includes(task.status)),
    [tasks],
  );

  return (
    <Drawer open={open} title="任务中心" onClose={onClose}>
      <div className="stack">
        <p className="muted">
          关闭浏览器不会中断本地任务；重新打开后这里显示服务端状态（{active.length} 个活跃任务）。
        </p>
        {error === '' ? null : <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p>}
        {loading ? <Skeleton lines={4} label="正在加载任务" /> : null}
        {!loading && tasks.length === 0 ? (
          <p className="muted" data-testid="task-empty">本作品暂无任务。发起生成或巡检后会出现在这里。</p>
        ) : null}
        <ul className="list-plain" aria-label="任务列表">
          {tasks.map((task) => {
            const canPause = ['queued', 'running'].includes(task.status);
            const canResume = ['paused', 'failed'].includes(task.status);
            const canCancel = !['completed', 'cancelled'].includes(task.status);
            return (
              <li key={task.id} data-testid={`task-card-${task.id}`}>
                <div className="stack">
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <strong>{task.type}</strong>
                    <span className="mono" data-testid={`task-status-${task.id}`}>
                      {STATUS_LABEL[task.status] ?? task.status}
                    </span>
                  </div>
                  <div className="muted">
                    {task.currentChapterNo === null || task.currentChapterNo === undefined
                      ? '当前章：—'
                      : `当前章：第 ${String(task.currentChapterNo)} 章`}
                    {' · '}
                    已完成 {String(task.wordsDone ?? 0)} 字
                    {' · '}
                    进度 {String(task.doneUnits)}/{String(task.totalUnits)}
                  </div>
                  <div className="muted" data-testid={`task-eta-${task.id}`}>
                    预计剩余：{etaText(task)}
                  </div>
                  <div className="row">
                    <Button
                      size="sm"
                      onClick={() => void act(task, 'pause')}
                      disabled={!canPause || busy !== ''}
                    >
                      暂停
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => void act(task, 'resume')}
                      disabled={!canResume || busy !== ''}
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
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </Drawer>
  );
}
