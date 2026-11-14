/**
 * 续写与仿写（作品级入口，可回访）。
 *
 * 这两个面板原先只挂在新建向导第 2 步：作者一旦离开向导（或刷新丢了向导状态），
 * 落地正文、续写分析的第二轮、换融合方案就再也回不去——功能只有「一次性入口」。
 * 面板本身按 `workId` 取数，这里只补页面外壳与参考书清单。
 */
'use strict';

import { useCallback, useEffect, useState, type ReactElement } from 'react';

import { api, ApiError, type RefItem, type WorkItem } from '../api/client';
import { Panel, Skeleton } from '../components';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { FusionPlansPanel } from '../features/FusionPlansPanel';
import { SequelPanel } from '../features/SequelPanel';
import { ImitationFlowIntro, SequelFlowIntro } from '../features/ExtendFlowIntro';

export function ExtendPage({ workId }: { readonly workId?: string } = {}): ReactElement {
  const resolved = useResolvedWorkId(workId);
  const [work, setWork] = useState<WorkItem | null>(null);
  const [refs, setRefs] = useState<readonly RefItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (): Promise<void> => {
    if (resolved.id === '') {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const [nextWork, nextRefs] = await Promise.all([api.getWork(resolved.id), api.listRefs(resolved.id)]);
      setWork(nextWork);
      setRefs(nextRefs.items);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '续写与仿写数据读取失败');
    } finally {
      setLoading(false);
    }
  }, [resolved.id]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="page" data-testid="page-extend">
      <header className="page-header">
        <div>
          <div className="kicker">SEQUEL & FUSION</div>
          <h1>续写与仿写</h1>
          <p>
            {work === null
              ? '两条不同的流程：续写＝把参考书正文落地成前文、接着原书写；仿写＝不落地正文，借文风/结构写自己的新故事。'
              : `《${work.title}》：续写落地前文 → 分析前情与线索 → 生成续写大纲；仿写不落地正文，先定融合方案再出大纲。`}
          </p>
        </div>
      </header>

      {error !== '' ? (
        <Panel title="读取失败">
          <p role="alert">{error}</p>
        </Panel>
      ) : null}

      {loading ? (
        <Panel title="加载中">
          <Skeleton lines={4} height={24} label="正在读取作品与参考书" />
        </Panel>
      ) : null}

      {!loading && resolved.id === '' ? (
        <Panel title="先选一部作品">
          <p className="muted">作品库点「续写与仿写」，或先打开一部作品再回来。</p>
        </Panel>
      ) : null}

      {!loading && resolved.id !== '' ? (
        <>
          <SequelFlowIntro />
          <SequelPanel workId={resolved.id} refs={refs} onChanged={() => void load()} />
          <ImitationFlowIntro />
          <FusionPlansPanel workId={resolved.id} />
        </>
      ) : null}
    </div>
  );
}
