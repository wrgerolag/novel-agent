/**
 * 续写 / 仿写（作品级入口，可回访）。
 *
 * 这两条流程底层语义不同：续写把参考书**正文落地成本书前文章节**（同人/续作），
 * 仿写**不落地正文**、只借文风/结构写新故事。此前两段面板上下堆在同一页，作者点进来
 * 看到两套表单却分不清自己走的是哪条流程（2026-11-14 反馈「仿写和续写还是同一个页面」）。
 *
 * 现在按路由分屏，一个地址只挂一条流程：
 *   `#/works/:id/extend`            → 续写
 *   `#/works/:id/extend/imitation`  → 仿写
 * 顶部切换器改的是地址，不是同页折叠；直接回访地址也会落在对应的那条流程上。
 */
'use strict';

import { useCallback, useEffect, useState, type ReactElement } from 'react';

import { api, ApiError, type RefItem, type WorkItem } from '../api/client';
import { Chip, Panel, Skeleton } from '../components';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { FusionPlansPanel } from '../features/FusionPlansPanel';
import { SequelPanel } from '../features/SequelPanel';
import { ImitationFlowIntro, SequelFlowIntro } from '../features/ExtendFlowIntro';

export type ExtendMode = 'sequel' | 'imitation';

const MODE_COPY: Readonly<
  Record<ExtendMode, { readonly kicker: string; readonly title: string; readonly intro: string }>
> = {
  sequel: {
    kicker: 'SEQUEL',
    title: '续写',
    intro: '把参考书正文落地成本书的前文章节，再从后续章号接着写；适合续集、同人、补完结局。',
  },
  imitation: {
    kicker: 'IMITATION',
    title: '仿写',
    intro: '不落地原书正文，只借文风、结构、设定等某一维，写人物与情节都不同的新故事；先定融合方案，再生成大纲。',
  },
};

function modeHref(workId: string, mode: ExtendMode): string {
  return mode === 'sequel' ? `#/works/${workId}/extend` : `#/works/${workId}/extend/imitation`;
}

export function ExtendPage({
  workId,
  mode = 'sequel',
}: {
  readonly workId?: string;
  readonly mode?: ExtendMode;
} = {}): ReactElement {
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
      setError(catchError instanceof ApiError ? catchError.message : '续写 / 仿写数据读取失败');
    } finally {
      setLoading(false);
    }
  }, [resolved.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const copy = MODE_COPY[mode];

  return (
    <div className="page" data-testid="page-extend" data-extend-mode={mode}>
      <header className="page-header">
        <div>
          <div className="kicker">{copy.kicker}</div>
          <h1>{copy.title}</h1>
          <p>{work === null ? copy.intro : `《${work.title}》：${copy.intro}`}</p>
        </div>
      </header>

      {resolved.id === '' ? null : (
        <div className="row" role="group" aria-label="切换续写或仿写">
          <Chip
            selected={mode === 'sequel'}
            data-testid="extend-mode-sequel"
            onClick={() => {
              window.location.hash = modeHref(resolved.id, 'sequel');
            }}
          >
            续写 · 落地正文
          </Chip>
          <Chip
            selected={mode === 'imitation'}
            data-testid="extend-mode-imitation"
            onClick={() => {
              window.location.hash = modeHref(resolved.id, 'imitation');
            }}
          >
            仿写 · 写新故事
          </Chip>
        </div>
      )}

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
          <p className="muted">作品库点「续写」或「仿写」，或先打开一部作品再回来。</p>
        </Panel>
      ) : null}

      {!loading && resolved.id !== '' ? (
        mode === 'sequel' ? (
          <div className="stack" data-testid="extend-panel-sequel">
            <SequelFlowIntro />
            <SequelPanel workId={resolved.id} refs={refs} onChanged={() => void load()} />
          </div>
        ) : (
          <div className="stack" data-testid="extend-panel-imitation">
            <ImitationFlowIntro />
            <FusionPlansPanel workId={resolved.id} />
          </div>
        )
      ) : null}
    </div>
  );
}
