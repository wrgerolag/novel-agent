'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { api, ApiError, type WorkItem } from '../api/client';
import { Button, Chip, Panel, Progress, Skeleton, StatStrip , Badge } from '../components';
import { usePageCommands, useToast } from '../context';
import { putWizardMode } from '../lib/wizard-draft';
import { stylePresetLabel } from '../lib/style-presets';
import { formatWords, progressPercent } from '../lib/word-count';

/** PRD §9.2 的五个状态各有名字，不再把「规划中」和「创作中」糊成「连载中」。 */
function statusLabel(status: string): string {
  if (status === 'archived') return '已归档';
  if (status === 'completed') return '已完成';
  if (status === 'draft') return '草稿';
  if (status === 'planning') return '规划中';
  if (status === 'writing') return '创作中';
  return status;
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
  /** 备份健康度（S-11）：过期/从未备份时在首页顶部提示一行，非阻断。 */
  const [backupNotice, setBackupNotice] = useState('');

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

  /**
   * S-11：备份是「只有在需要时才想起」的东西，所以提示要出现在打开应用的第一屏。
   * 失败静默：首页不该因为读不到备份账本而报错（数据库不可用时另有提示）。
   */
  useEffect(() => {
    let cancelled = false;
    void api
      .getBackupHealth()
      .then((health) => {
        if (cancelled) return;
        if (health.lastBackupAt === null) {
          setBackupNotice('还没有任何备份。建议现在到「设置 → 数据」点一次「立即备份」，或先做一次恢复演练。');
          return;
        }
        if (health.due) {
          const days = Math.floor((health.ageHours ?? 0) / 24);
          setBackupNotice(`上次备份在 ${String(days)} 天前（${health.lastBackupAt.slice(0, 10)}），已超过 ${String(health.dueAfterDays)} 天。`);
          return;
        }
        if (health.lastDrill !== null && !health.lastDrill.ok) {
          setBackupNotice(`上次恢复演练失败（${health.lastDrill.at.slice(0, 10)}）：这份备份可能不可用，请到「设置 → 数据」查看报告。`);
          return;
        }
        setBackupNotice('');
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const commands = useMemo(
    () => [
      { id: 'library.new', label: '新建作品', hint: '打开 5 步新建向导', run: () => { window.location.hash = '#/works/new'; } },
      { id: 'library.import', label: '导入旧稿', hint: '半成品导入', run: () => { window.location.hash = '#/import'; } },
    ],
    [],
  );
  usePageCommands(commands);

  const stats = useMemo(() => {
    const words = works.reduce((sum, work) => sum + work.wordCount, 0);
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

  /** 标记完成 / 重新打开：作品状态机的两个用户动作（PRD §9.2），状态由服务端判定。 */
  const changeWorkStage = async (work: WorkItem, action: 'complete' | 'reopen'): Promise<void> => {
    setBusyId(work.id);
    try {
      const updated = action === 'complete' ? await api.completeWork(work.id) : await api.reopenWork(work.id);
      notify(
        action === 'complete' ? '已标记完成' : '已重新打开',
        `《${work.title}》现在处于「${statusLabel(updated.status)}」`,
      );
      await load();
    } catch (catchError) {
      notify('操作失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    } finally {
      setBusyId('');
    }
  };

  const removeWork = async (work: WorkItem): Promise<void> => {
    if (
      !window.confirm(
        `永久删除《${work.title}》？\n\n` +
          '作品及其全部章节、大纲、档案、任务记录将从数据库彻底删除，无法恢复。\n' +
          '已挂载的参考书仍留在素材池。\n\n' +
          '删除前请先导出或备份留底。',
      )
    ) {
      return;
    }
    setBusyId(work.id);
    try {
      await api.deleteWork(work.id, work.rowVersion);
      // 其他页面按 lastWorkId 解析当前作品，留着已删 id 会让它们报「作品不存在」。
      if (localStorage.getItem('novel:lastWorkId') === work.id) localStorage.removeItem('novel:lastWorkId');
      notify(
        '作品已永久删除',
        `《${work.title}》及其全部关联数据已从数据库清除、无法恢复；挂载的参考书保留在素材池`,
      );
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
          {/* 设计里写的「作品库『续写这本』」此前只有一句 tooltip：这里补上真入口 */}
          <Button
            variant="ghost"
            data-testid="library-sequel"
            onClick={() => {
              putWizardMode('sequel');
              window.location.hash = '#/works/new';
            }}
          >
            续写一本
          </Button>
          <Button variant="primary" onClick={() => { window.location.hash = '#/works/new'; }}>新建作品</Button>
        </div>
      </header>

      {backupNotice === '' ? null : (
        <div className="notice notice-warn" role="status" data-testid="library-backup-notice">
          <span>{backupNotice}</span>
          <Button variant="ghost" onClick={() => { window.location.hash = '#/settings?tab=data'; }}>
            去设置
          </Button>
        </div>
      )}

      <StatStrip
        items={[
          { label: '进行中', value: stats.writing, hint: '含草稿与规划中' },
          { label: '累计字数', value: formatWords(stats.words), hint: '全部筛选结果' },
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
            <Chip selected={status === 'completed'} tone="green" onClick={() => setStatus('completed')}>已完成</Chip>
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
            const percent = progressPercent(work.wordCount, work.targetLength) ?? 0;
            return (
              <article className="book-card" key={work.id}>
                <div className={`book-spine${work.status === 'completed' ? ' book-spine--green' : work.status === 'archived' ? ' book-spine--amber' : ''}`} />
                <div style={{ flex: 1 }}>
                  <div className="spread">
                    <h2 className="book-title">{work.title}</h2>
                    <Badge tone={work.status === 'completed' ? 'green' : work.status === 'archived' ? 'amber' : 'accent'}>
                      {statusLabel(work.status)}
                    </Badge>
                  </div>
                  <div className="book-meta">
                    {work.genre ?? '未设定类型'} · {formatWords(work.wordCount)}字 · {work.chapterCount} 章
                  </div>
                  {/* 创作口径一眼可见（每本书配没配文风预设/什么档位，不用逐个进设置页确认）；
                      「未配文风」给 amber 提示——这是上一轮实测翻车的根因（新作品默认无预设静默生效） */}
                  <div className="row" style={{ marginTop: 8, gap: 6 }}>
                    <Chip
                      {...(work.beatMode === 'refined' ? { tone: 'green' as const } : {})}
                      title="生成档位（设置 → 创作参数 可改）"
                    >
                      {work.beatMode === 'refined' ? '精修档' : '直出档'}
                    </Chip>
                    {work.stylePreset == null ? (
                      <Chip tone="amber" title="还没有选文风预设（设置 → 创作参数 → 风格预设）">未配文风</Chip>
                    ) : (
                      <Chip tone="accent" title="文风预设（设置 → 创作参数 可改）">{stylePresetLabel(work.stylePreset)}</Chip>
                    )}
                  </div>
                  <div style={{ marginTop: 8 }}>
                    <Progress
                      variant="line"
                      value={percent}
                      max={100}
                      label={`${work.title} 进度`}
                      valueText={`${String(percent)}%`}
                    />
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
                          {/* 两条流程两个入口：续写会落地正文，仿写不落地。合并成一个按钮时
                              作者点进去分不清自己进了哪条流程（2026-11-14 反馈）。 */}
                          <Button
                            size="sm"
                            variant="ghost"
                            data-testid={`work-sequel-${work.id}`}
                            title="续写＝把参考书正文落地成本书前文，再接着原书往下写（同人 / 续作 / 补完结局）"
                            onClick={() => { localStorage.setItem('novel:lastWorkId', work.id); window.location.hash = `#/works/${work.id}/extend`; }}
                          >
                            续写
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            data-testid={`work-imitation-${work.id}`}
                            title="仿写＝不落地原书正文，只借文风/结构/设定写自己的新故事"
                            onClick={() => { localStorage.setItem('novel:lastWorkId', work.id); window.location.hash = `#/works/${work.id}/extend/imitation`; }}
                          >
                            仿写
                          </Button>
                          {/* 标记完成 / 重新打开：状态机里这两个用户动作此前没有界面，作品永远停在创作中 */}
                          {work.status === 'writing' && (
                            <Button size="sm" variant="ghost" data-testid={`work-complete-${work.id}`} onClick={() => void changeWorkStage(work, 'complete')} disabled={busyId === work.id}>标记完成</Button>
                          )}
                          {work.status === 'completed' && (
                            <Button size="sm" variant="ghost" data-testid={`work-reopen-${work.id}`} onClick={() => void changeWorkStage(work, 'reopen')} disabled={busyId === work.id}>重新打开</Button>
                          )}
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
