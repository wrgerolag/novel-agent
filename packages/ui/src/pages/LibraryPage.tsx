'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { api, ApiError, type WorkItem } from '../api/client';
import { Button, Chip, Panel, Skeleton, StatStrip } from '../components';
import { usePageCommands, useToast } from '../context';

function formatWan(value: number): string {
  return `${(value / 10000).toFixed(1)} 万`;
}

function statusLabel(status: string): string {
  if (status === 'archived') return '已归档';
  if (status === 'completed') return '已完结';
  if (status === 'draft') return '草稿';
  return '连载中';
}

export function LibraryPage(): ReactElement {
  const { notify } = useToast();
  const [works, setWorks] = useState<readonly WorkItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [status, setStatus] = useState('');
  const [busyId, setBusyId] = useState('');

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError('');
    try {
      const result = await api.listWorks({
        ...(debouncedQuery === '' ? {} : { q: debouncedQuery }),
        ...(status === '' ? {} : { status }),
        includeArchived,
      });
      setWorks(result.items);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '作品列表加载失败');
    } finally {
      setLoading(false);
    }
  }, [debouncedQuery, includeArchived, status]);

  useEffect(() => {
    void load();
  }, [load]);

  const commands = useMemo(
    () => [
      { id: 'library.new', label: '新建作品', hint: '打开 4 步新建向导', run: () => { window.location.hash = '#/works/new'; } },
      { id: 'library.import', label: '导入旧稿', hint: '半成品导入', run: () => { window.location.hash = '#/import'; } },
    ],
    [],
  );
  usePageCommands(commands);

  const stats = useMemo(() => {
    const words = works.reduce((sum, work) => sum + work.wordCountCached, 0);
    const writing = works.filter((work) => work.status === 'writing' || work.status === 'draft' || work.status === 'planning').length;
    const archived = works.filter((work) => work.status === 'archived').length;
    return { words, writing, archived };
  }, [works]);

  const setArchived = async (work: WorkItem, archived: boolean): Promise<void> => {
    setBusyId(work.id);
    try {
      await api.setArchived(work.id, archived);
      notify(archived ? '作品已归档' : '作品已恢复', `《${work.title}》${archived ? '已从列表隐藏' : '已回到作品库'}`);
      await load();
    } catch (catchError) {
      notify('操作失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    } finally {
      setBusyId('');
    }
  };

  const removeWork = async (work: WorkItem): Promise<void> => {
    if (!window.confirm(`确定删除《${work.title}》？删除前会自动备份整库，删除后作品库不再显示。`)) return;
    setBusyId(work.id);
    try {
      await api.deleteWork(work.id, work.rowVersion);
      // 其他页面按 lastWorkId 解析当前作品，留着已删 id 会让它们报「作品不存在」。
      if (localStorage.getItem('novel:lastWorkId') === work.id) localStorage.removeItem('novel:lastWorkId');
      notify('作品已删除', `《${work.title}》已从作品库移除；删除前备份已保留`);
      await load();
    } catch (catchError) {
      notify('删除失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    } finally {
      setBusyId('');
    }
  };

  return (
    <div className="page" data-testid="page-library">
      <header className="page-header">
        <div>
          <div className="kicker">LIBRARY</div>
          <h1>作品库</h1>
          <p>所有作品、进度与最近活动。归档作品默认隐藏，可搜索后恢复。</p>
        </div>
        <div className="row">
          <Button variant="ghost" onClick={() => { window.location.hash = '#/import'; }}>导入旧稿</Button>
          <Button variant="primary" onClick={() => { window.location.hash = '#/works/new'; }}>新建作品</Button>
        </div>
      </header>

      <StatStrip
        items={[
          { label: '进行中', value: stats.writing, hint: '含草稿与规划中' },
          { label: '累计字数', value: formatWan(stats.words), hint: '全部筛选结果' },
          { label: '已归档', value: stats.archived, hint: includeArchived ? '当前可见' : '默认隐藏' },
        ]}
      />

      <Panel
        title="筛选"
        actions={
          <Chip selected={includeArchived} tone="amber" onClick={() => setIncludeArchived((value) => !value)}>
            显示归档
          </Chip>
        }
      >
        <div className="row">
          <div className="field" style={{ flex: '1 1 260px' }}>
            <label htmlFor="work-search">搜索标题</label>
            <input
              id="work-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="输入作品标题…"
            />
          </div>
          <div className="row" role="group" aria-label="状态筛选" style={{ alignSelf: 'flex-end' }}>
            <Chip selected={status === ''} onClick={() => setStatus('')}>全部状态</Chip>
            <Chip selected={status === 'writing'} onClick={() => setStatus('writing')}>连载中</Chip>
            <Chip selected={status === 'completed'} tone="green" onClick={() => setStatus('completed')}>已完结</Chip>
            <Chip selected={status === 'archived'} tone="amber" onClick={() => setStatus('archived')}>已归档</Chip>
          </div>
        </div>
      </Panel>

      {error !== '' ? (
        <Panel title="加载失败" actions={<Button size="sm" onClick={() => void load()}>重试</Button>}>
          <p role="alert">{error}</p>
        </Panel>
      ) : loading ? (
        <Panel title="作品"><Skeleton lines={3} height={26} label="正在加载作品" /></Panel>
      ) : works.length === 0 ? (
        <div className="empty-state">
          <p>还没有作品。创建第一部作品，或导入旧稿继续写。</p>
          <div className="row" style={{ justifyContent: 'center', marginTop: 12 }}>
            <Button variant="primary" onClick={() => { window.location.hash = '#/works/new'; }}>新建作品</Button>
            <Button onClick={() => { window.location.hash = '#/import'; }}>导入旧稿</Button>
          </div>
        </div>
      ) : (
        <div className="library-grid">
          {works.map((work) => {
            const percent =
              work.targetLength === null || work.targetLength <= 0
                ? 0
                : Math.min(100, Math.round((work.wordCountCached / work.targetLength) * 100));
            return (
              <article className="book-card" key={work.id}>
                <div className={`book-spine${work.status === 'completed' ? ' book-spine--green' : work.status === 'archived' ? ' book-spine--amber' : ''}`} />
                <div style={{ flex: 1 }}>
                  <div className="spread">
                    <h2 className="book-title">{work.title}</h2>
                    <Chip selected tone={work.status === 'completed' ? 'green' : work.status === 'archived' ? 'amber' : 'accent'}>
                      {statusLabel(work.status)}
                    </Chip>
                  </div>
                  <div className="book-meta">
                    {work.genre ?? '未设定类型'} · {formatWan(work.wordCountCached)}字 · {work.chapterCountCached} 章
                  </div>
                  <div className="progress" aria-label={`进度 ${String(percent)}%`}>
                    <div className="progress__bar" style={{ width: `${String(percent)}%` }} />
                  </div>
                  <div className="spread" style={{ marginTop: 8 }}>
                    <span className="book-meta">{percent}% · 更新于 {new Date(work.updatedAt).toLocaleDateString('zh-CN')}</span>
                    <div className="row">
                      {work.status === 'archived' ? (
                        <>
                          <Button size="sm" onClick={() => void setArchived(work, false)} disabled={busyId === work.id}>恢复</Button>
                          <Button size="sm" variant="danger" onClick={() => void removeWork(work)} disabled={busyId === work.id}>删除</Button>
                        </>
                      ) : (
                        <>
                          <Button size="sm" variant="ghost" onClick={() => { localStorage.setItem('novel:lastWorkId', work.id); window.location.hash = `#/works/${work.id}/archive`; }}>档案</Button>
                          <Button size="sm" variant="ghost" onClick={() => { localStorage.setItem('novel:lastWorkId', work.id); window.location.hash = `#/works/${work.id}/outline`; }}>大纲</Button>
                          <Button size="sm" variant="ghost" onClick={() => { localStorage.setItem('novel:lastWorkId', work.id); window.location.hash = `#/works/${work.id}/workspace`; }}>打开</Button>
                          <Button size="sm" variant="ghost" onClick={() => void setArchived(work, true)} disabled={busyId === work.id}>归档</Button>
                          <Button size="sm" variant="danger" onClick={() => void removeWork(work)} disabled={busyId === work.id}>删除</Button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
