/**
 * 设定圣经（#17–#18）+ 线索板。
 *
 * 作家视角批次 1 / 1.2：设定圣经此前在界面上完全不可见（`getBible` 在前端零消费），
 * 而伏笔是长篇的**事前**管理——第 12 章埋的物件要在第 87 章回收，
 * 系统已有的 FR-07 一致性是事后检查，查不出「该回收的那章已经写过去了却没回收」。
 * 线索板把这盘账摆到作家眼前。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';

import { api, ApiError, type BibleView, type ChapterItem, type EntityImpactView } from '../api/client';
import { Button, Panel, Skeleton, StatStrip, Tabs } from '../components';
import { useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';

type Status = 'open' | 'settled' | 'abandoned';

const STATUS_LABEL: Readonly<Record<Status, string>> = {
  open: '未回收',
  settled: '已回收',
  abandoned: '已废弃',
};

interface ThreadRow {
  readonly id: string;
  readonly label: string;
  readonly setChapterNo: number | null;
  readonly plannedPayoffChapterNo: number | null;
  readonly status: Status;
  readonly notes: string | null;
}

const EMPTY_FORM = { label: '', set: '', payoff: '' };

export function BiblePage({ workId }: { readonly workId?: string } = {}): ReactElement {
  const resolved = useResolvedWorkId(workId);
  const { notify } = useToast();
  const [bible, setBible] = useState<BibleView | null>(null);
  const [chapters, setChapters] = useState<readonly ChapterItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState('threads');
  const [form, setForm] = useState(EMPTY_FORM);
  /** 批次 6.4：设定实体 → 章节依赖（按需加载，不在首屏发请求）。 */
  const [impact, setImpact] = useState<Readonly<Record<string, EntityImpactView['items'][number]>>>({});
  const [impactBusy, setImpactBusy] = useState(false);
  const [impactError, setImpactError] = useState('');

  const load = useCallback((id: string) => {
    setLoading(true);
    Promise.all([api.getBible(id), api.listAllChapters(id)])
      .then(([nextBible, nextChapters]) => {
        setBible(nextBible);
        setChapters(nextChapters);
        setError(null);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : '加载失败');
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (resolved.id !== '') load(resolved.id);
  }, [resolved.id, load]);

  /** 已经写到第几章（取最大章节号，有正文与否都算写了）。 */
  const latestChapterNo = useMemo(
    () => chapters.reduce((max, chapter) => Math.max(max, chapter.chapterNo), 0),
    [chapters],
  );

  const rows: readonly ThreadRow[] = useMemo(
    () =>
      (bible?.foreshadows ?? []).map((item) => ({
        id: item.id,
        label: item.label,
        setChapterNo: item.setChapterNo,
        plannedPayoffChapterNo: item.plannedPayoffChapterNo,
        status: item.status,
        notes: item.notes,
      })),
    [bible],
  );

  /** 逾期：还没回收，但计划回收的章节都写过去了。 */
  const overdueIds = useMemo(
    () =>
      new Set(
        rows
          .filter(
            (row) =>
              row.status === 'open' &&
              row.plannedPayoffChapterNo !== null &&
              row.plannedPayoffChapterNo <= latestChapterNo,
          )
          .map((row) => row.id),
      ),
    [rows, latestChapterNo],
  );

  // 每次保存都产出新的圣经版本，实体的旧 id 立即失效。所以一律用接口返回的
  // 整本新圣经覆盖本地状态，绝不拿缓存的旧 id 去改下一处（那样会吃到 409）。
  const run = useCallback(
    (action: () => Promise<BibleView>, okTitle: string) => {
      setBusy(true);
      action()
        .then((nextBible) => {
          setBible(nextBible);
          setError(null);
          notify(okTitle);
        })
        .catch((cause: unknown) => {
          const message = cause instanceof ApiError ? cause.message : String(cause);
          setError(message);
          notify('保存失败', message, 'error');
        })
        .finally(() => setBusy(false));
    },
    [notify],
  );

  const addRow = (): void => {
    const label = form.label.trim();
    if (label === '') {
      notify('还差个名字', '给这条线索起个名字再保存', 'error');
      return;
    }
    const set = form.set.trim() === '' ? null : Number(form.set);
    const payoff = form.payoff.trim() === '' ? null : Number(form.payoff);
    if (set !== null && !Number.isFinite(set)) {
      notify('章节号不对', '埋设章节必须是数字', 'error');
      return;
    }
    if (payoff !== null && !Number.isFinite(payoff)) {
      notify('章节号不对', '计划回收章节必须是数字', 'error');
      return;
    }
    run(
      () =>
        api
          .createBibleEntity(resolved.id, 'foreshadows', {
            label,
            ...(set === null ? {} : { setChapterNo: set }),
            ...(payoff === null ? {} : { plannedPayoffChapterNo: payoff }),
          })
          .then((result) => result.bible),
      `已埋设「${label}」`,
    );
    setForm(EMPTY_FORM);
  };

  const setStatus = (row: ThreadRow, status: Status): void => {
    run(
      () => api.updateBibleEntity(resolved.id, 'foreshadows', row.id, { status }).then((result) => result.bible),
      `「${row.label}」→ ${STATUS_LABEL[status]}`,
    );
  };

  const removeRow = (row: ThreadRow): void => {
    run(() => api.deleteBibleEntity(resolved.id, 'foreshadows', row.id), `已删除「${row.label}」`);
  };

  const gotoChapter = (chapterNo: number | null): string =>
    chapterNo === null ? '#' : `#/works/${resolved.id}/workspace/${String(chapterNo)}`;

  const loadImpact = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    const entities = [
      ...(bible?.characters ?? []).map((item) => ({ id: item.id, name: item.name })),
      ...(bible?.world ?? []).map((item) => ({ id: item.id, name: item.name })),
    ];
    if (entities.length === 0) {
      setImpact({});
      return;
    }
    setImpactBusy(true);
    setImpactError('');
    try {
      const view = await api.getEntityImpact(resolved.id, entities);
      setImpact(Object.fromEntries(view.items.map((item) => [item.id, item])));
    } catch (catchError) {
      setImpactError(catchError instanceof ApiError ? catchError.message : '依赖扫描失败');
    } finally {
      setImpactBusy(false);
    }
  }, [bible, resolved.id]);

  useEffect(() => {
    if (tab !== 'deps') return;
    void loadImpact();
  }, [tab, loadImpact]);

  const markImpactStale = async (): Promise<void> => {
    const entities = [...(bible?.characters ?? []), ...(bible?.world ?? [])].map((item) => ({
      id: item.id,
      name: item.name,
    }));
    if (entities.length === 0) return;
    try {
      const result = await api.markEntityImpactStale(resolved.id, entities);
      notify(
        `已标记 ${String(result.marked)} 章待复核`,
        '只加待复核标记，不改正文；工作台章节树会显示红点',
      );
    } catch (catchError) {
      notify('标记失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const characters = bible?.characters ?? [];
  const world = bible?.world ?? [];
  const timeline = bible?.timeline ?? [];

  if (resolved.loading) {
    return (
      <Panel title="设定圣经">
        <Skeleton lines={3} height={22} label="正在确定当前作品" />
      </Panel>
    );
  }

  if (resolved.id === '') {
    return (
      <div className="empty-state">
        <p>作品库里还没有作品，先新建一部再来登记设定。</p>
      </div>
    );
  }

  return (
    <>
      {loading ? (
        <Panel title="设定圣经">
          <Skeleton lines={5} height={22} label="正在加载设定圣经" />
        </Panel>
      ) : null}

      {!loading && bible === null ? (
        <div className="empty-state">
          <p>{error ?? '这部作品还没有设定圣经。可先从参考书抽取档案，或在新建向导中完成确认。'}</p>
        </div>
      ) : null}

      {!loading && bible !== null ? (
        <>
          <StatStrip
            items={[
              { label: '圣经版本', value: `v${String(bible.version)}`, hint: '每次保存 +1' },
              { label: '人物', value: characters.length },
              { label: '世界观', value: world.length },
              { label: '时间线', value: timeline.length },
              {
                label: '线索',
                value: rows.length,
                hint: overdueIds.size > 0 ? `${String(overdueIds.size)} 条逾期未回收` : '均已按期',
              },
            ]}
          />
          {error !== null ? (
            <p className="muted" role="status">
              {error}
            </p>
          ) : null}
          <Tabs
            label="设定分类"
            activeId={tab}
            onChange={setTab}
            items={[
              {
                id: 'threads',
                label: `线索${overdueIds.size > 0 ? `（${String(overdueIds.size)} 逾期）` : ''}`,
                content: (
                  <div className="stack">
                    {rows.length === 0 ? (
                      <p className="muted">还没有登记线索。写下第一个准备在后面回收的伏笔。</p>
                    ) : (
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <caption className="visually-hidden">线索（伏笔）列表</caption>
                        <thead>
                          <tr>
                            <th scope="col" style={{ textAlign: 'left' }}>线索</th>
                            <th scope="col" style={{ textAlign: 'left' }}>埋设</th>
                            <th scope="col" style={{ textAlign: 'left' }}>计划回收</th>
                            <th scope="col" style={{ textAlign: 'left' }}>状态</th>
                            <th scope="col" style={{ textAlign: 'left' }}>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((row) => {
                            const overdue = overdueIds.has(row.id);
                            return (
                              <tr key={row.id} style={overdue ? { background: 'var(--amber-weak)' } : undefined}>
                                <td>
                                  {row.label}
                                  {row.notes === null ? null : <div className="muted">{row.notes}</div>}
                                </td>
                                <td>
                                  <a href={gotoChapter(row.setChapterNo)}>第 {row.setChapterNo ?? '—'} 章</a>
                                </td>
                                <td>
                                  <a href={gotoChapter(row.plannedPayoffChapterNo)}>
                                    第 {row.plannedPayoffChapterNo ?? '—'} 章
                                  </a>
                                  {overdue ? (
                                    <div className="muted">已写到第 {String(latestChapterNo)} 章</div>
                                  ) : null}
                                </td>
                                <td>{STATUS_LABEL[row.status]}</td>
                                <td>
                                  <div className="stack" style={{ flexDirection: 'row' }}>
                                    {row.status === 'open' ? (
                                      <Button disabled={busy} onClick={() => setStatus(row, 'settled')}>
                                        标记回收
                                      </Button>
                                    ) : (
                                      <Button disabled={busy} onClick={() => setStatus(row, 'open')}>
                                        重新打开
                                      </Button>
                                    )}
                                    <Button disabled={busy} onClick={() => setStatus(row, 'abandoned')}>
                                      废弃
                                    </Button>
                                    <Button disabled={busy} onClick={() => removeRow(row)}>
                                      删除
                                    </Button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}

                    <Panel title="新埋一条线索">
                      <div className="form-grid">
                        <div className="field">
                          <label htmlFor="thread-label">线索名</label>
                          <input
                            id="thread-label"
                            value={form.label}
                            onChange={(event) => setForm((current) => ({ ...current, label: event.target.value }))}
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="thread-set">埋设章节</label>
                          <input
                            id="thread-set"
                            inputMode="numeric"
                            value={form.set}
                            onChange={(event) => setForm((current) => ({ ...current, set: event.target.value }))}
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="thread-payoff">计划回收章节</label>
                          <input
                            id="thread-payoff"
                            inputMode="numeric"
                            value={form.payoff}
                            onChange={(event) => setForm((current) => ({ ...current, payoff: event.target.value }))}
                          />
                        </div>
                      </div>
                      <Button variant="primary" disabled={busy} onClick={addRow}>
                        添加线索
                      </Button>
                    </Panel>
                  </div>
                ),
              },
              {
                id: 'characters',
                label: `人物（${String(characters.length)}）`,
                content: (
                  <div className="stack">
                    {characters.length === 0 ? (
                      <p className="muted">还没有人物条目。</p>
                    ) : (
                      characters.map((character) => (
                        <div className="person-card" key={character.id}>
                          <strong>{character.name}</strong>
                          {character.role === null ? null : <span className="muted"> · {character.role}</span>}
                          {character.identity === null ? null : <p>{character.identity}</p>}
                        </div>
                      ))
                    )}
                  </div>
                ),
              },
              {
                id: 'world',
                label: `世界观（${String(world.length)}）`,
                content: (
                  <div className="stack">
                    {world.length === 0 ? (
                      <p className="muted">还没有世界观条目。</p>
                    ) : (
                      world.map((item) => (
                        <div className="person-card" key={item.id}>
                          <strong>{item.name}</strong>
                          {item.rule === null ? null : <p>{item.rule}</p>}
                          {item.taboo === null ? null : <p className="muted">禁忌：{item.taboo}</p>}
                        </div>
                      ))
                    )}
                  </div>
                ),
              },
              {
                id: 'deps',
                label: '依赖',
                content: (
                  <div className="stack">
                    <p className="muted">
                      改这里的设定前，先看它会碰到哪几章：按实体名在当前正文与最新 L2 章纲里反查。
                      只读，不会自动重算章纲。
                    </p>
                    {impactError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{impactError}</p> : null}
                    {impactBusy ? <Skeleton lines={3} label="正在扫描依赖" /> : null}
                    {!impactBusy && characters.length + world.length === 0 ? (
                      <p className="muted">还没有人物或世界观条目，无从反查。</p>
                    ) : null}
                    {!impactBusy ? (
                      <div className="stack">
                        {[...characters, ...world].map((item) => {
                          const entry = impact[item.id];
                          return (
                            <div className="person-card" key={item.id}>
                              <strong>{item.name}</strong>
                              <p className="muted" data-testid="entity-impact">
                                {entry === undefined
                                  ? '尚未扫描'
                                  : entry.chapters.length === 0
                                    ? '正文与章纲里都还没出现这个名字'
                                    : `影响 ${String(entry.chapters.length)} 章`}
                              </p>
                              {entry === undefined || entry.chapters.length === 0 ? null : (
                                <p>
                                  {entry.chapters.map((chapter, index) => (
                                    <span key={chapter.chapterNo}>
                                      {index === 0 ? '' : '、'}
                                      <a href={gotoChapter(chapter.chapterNo)}>第 {chapter.chapterNo} 章</a>
                                      {chapter.sources.includes('outline') ? <span className="muted">（章纲）</span> : null}
                                    </span>
                                  ))}
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                    <Button disabled={impactBusy} onClick={() => void loadImpact()}>
                      {impactBusy ? '扫描中…' : '重新扫描'}
                    </Button>
                    <Button
                      disabled={impactBusy || characters.length + world.length === 0}
                      onClick={() => void markImpactStale()}
                    >
                      标记受影响章节待复核
                    </Button>
                    <p className="muted">只加「待复核」标记（工作台章节树红点），不会自动改正文或重算章纲。</p>
                  </div>
                ),
              },
              {
                id: 'timeline',
                label: `时间线（${String(timeline.length)}）`,
                content: (
                  <div className="stack">
                    {timeline.length === 0 ? (
                      <p className="muted">还没有时间线条目。</p>
                    ) : (
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <caption className="visually-hidden">时间线列表</caption>
                        <thead>
                          <tr>
                            <th scope="col" style={{ textAlign: 'left' }}>事件</th>
                            <th scope="col" style={{ textAlign: 'left' }}>故事时间</th>
                            <th scope="col" style={{ textAlign: 'left' }}>章节</th>
                          </tr>
                        </thead>
                        <tbody>
                          {timeline.map((item) => (
                            <tr key={item.id}>
                              <td>
                                {item.label}
                                {item.event === null ? null : <div className="muted">{item.event}</div>}
                              </td>
                              <td>{item.storyTime ?? '—'}</td>
                              <td>
                                <a href={gotoChapter(item.chapterNo)}>第 {item.chapterNo ?? '—'} 章</a>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                ),
              },
            ]}
          />
        </>
      ) : null}
    </>
  );
}
