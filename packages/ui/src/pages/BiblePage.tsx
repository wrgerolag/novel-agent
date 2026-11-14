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

import { api, ApiError, type BibleView, type ChapterItem, type EntityImpactView, type VoicePrintsView } from '../api/client';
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
  /** 续写分析抽出来的草稿（origin='sequel' 且 confirmed=false）要在这一页被逐条确认。 */
  readonly origin: 'manual' | 'sequel';
  readonly confirmed: boolean;
}

const EMPTY_FORM = { label: '', set: '', payoff: '' };

interface EntityField {
  readonly key: string;
  readonly label: string;
  readonly multiline?: boolean;
  readonly numeric?: boolean;
}

/** 人物/世界观/时间线的可编辑字段（与服务端 BIBLE_ENTITY_COLUMNS 白名单同一口径）。 */
const ENTITY_FIELDS: Readonly<Record<'characters' | 'world' | 'timeline', readonly EntityField[]>> = {
  characters: [
    { key: 'name', label: '姓名' },
    { key: 'role', label: '身份 / 定位' },
    { key: 'identity', label: '一句话识别', multiline: true },
    { key: 'appearance', label: '外貌', multiline: true },
    { key: 'speech', label: '语言习惯', multiline: true },
    { key: 'notes', label: '备注', multiline: true },
  ],
  world: [
    { key: 'name', label: '名称' },
    { key: 'rule', label: '规则', multiline: true },
    { key: 'taboo', label: '禁忌', multiline: true },
  ],
  timeline: [
    { key: 'label', label: '事件' },
    { key: 'storyTime', label: '故事时间' },
    { key: 'chapterNo', label: '章节号', numeric: true },
    { key: 'event', label: '描述', multiline: true },
  ],
};

/**
 * 声音卡是**派生**接口：老服务、代理兜底、测试桩都可能回一个形状不符的 200。
 * 只要 `characters` 不是数组，就当作"这一版还没有声音卡"整块不渲染——
 * 不能让一个可选的附加面板把整页设定圣经带崩。
 */
function asVoicePrints(value: unknown): VoicePrintsView | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Partial<VoicePrintsView>;
  if (!Array.isArray(candidate.characters)) return null;
  return value as VoicePrintsView;
}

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
  /** D4：角色声音卡（从正文统计出来，不复制圣经版本）。 */
  const [voices, setVoices] = useState<VoicePrintsView | null>(null);
  const [voiceBusy, setVoiceBusy] = useState(false);

  const load = useCallback((id: string) => {
    setLoading(true);
    Promise.all([
      api.getBible(id),
      api.listAllChapters(id),
      // 声音卡是派生数据，接口还没有时不该拖垮整页
      api.getVoicePrints(id).catch(() => null),
    ])
      .then(([nextBible, nextChapters, nextVoices]) => {
        setBible(nextBible);
        setChapters(nextChapters);
        setVoices(asVoicePrints(nextVoices));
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
        origin: item.origin ?? 'manual',
        confirmed: item.confirmed !== false,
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
  // okTitle 允许传函数：批量确认这类操作的文案依赖接口返回值（版本号/剩余条数）。
  const run = useCallback(
    (action: () => Promise<BibleView>, okTitle: string | ((next: BibleView) => string)) => {
      setBusy(true);
      action()
        .then((nextBible) => {
          setBible(nextBible);
          setError(null);
          notify(typeof okTitle === 'function' ? okTitle(nextBible) : okTitle);
        })
        .catch((cause: unknown) => {
          const message = cause instanceof ApiError ? cause.message : String(cause);
          setError(message);
          notify('保存失败', message, 'error');
          // S-07：409 = 手里那份 id 已失效（每次写都会复制整本圣经）。
          // 不刷新的话作者只能靠手动重进页面恢复，所以这里顺手拉一次最新版本。
          if (cause instanceof ApiError && cause.status === 409) {
            void api
              .getBible(resolved.id)
              .then((fresh) => {
                if (fresh !== null) setBible(fresh);
              })
              .catch(() => undefined);
          }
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

  /** 续写抽出来的未确认草稿（确认前不进大纲提示词，也不该当既定事实）。 */
  const pendingDrafts = useMemo(() => rows.filter((row) => !row.confirmed), [rows]);

  /**
   * 确认草稿：一个请求只产一个圣经版本。
   * 逐条走通用 PATCH 会每确认一条克隆一整本圣经，且克隆行的 id 会变——
   * 第二条起必然 409，所以这里必须走批量入口。
   */
  const confirmDrafts = (ids?: readonly string[]): void => {
    let confirmed: { confirmed: number; bibleVersion: number; remaining: number } | null = null;
    run(
      async () => {
        confirmed = await api.confirmSequelThreads(resolved.id, ids);
        const fresh = await api.getBible(resolved.id);
        if (fresh === null) throw new Error('确认后读不到设定圣经');
        return fresh;
      },
      // 批量确认要说出产出了哪个圣经版本、还剩几条：作者才知道确认真的落库了
      () => {
        const result = confirmed;
        return result === null
          ? ids === undefined ? '已确认全部待确认线索' : '已确认该条线索'
          : `线索已确认 · 圣经版本 v${String(result.bibleVersion)} · 剩余 ${String(result.remaining)} 条`;
      },
    );
  };

  // ── 人物 / 世界观 / 时间线 行内编辑 ─────────────────────────────────────
  // 每次保存才 +1 版本（显式点「保存」），编辑中途不落库；id 为空表示新增。
  const [editor, setEditor] = useState<{
    entity: 'characters' | 'world' | 'timeline';
    id: string | null;
    values: Record<string, string>;
  } | null>(null);

  const startEdit = (entity: 'characters' | 'world' | 'timeline', id: string, item: object): void => {
    const fields = ENTITY_FIELDS[entity];
    const source = item as Record<string, unknown>;
    setEditor({
      entity,
      id,
      values: Object.fromEntries(fields.map((field) => [field.key, String(source[field.key] ?? '')])),
    });
  };

  const startCreate = (entity: 'characters' | 'world' | 'timeline'): void => {
    const fields = ENTITY_FIELDS[entity];
    setEditor({ entity, id: null, values: Object.fromEntries(fields.map((field) => [field.key, ''])) });
  };

  const saveEntity = (): void => {
    if (editor === null) return;
    const fields = ENTITY_FIELDS[editor.entity];
    const patch: Record<string, unknown> = {};
    for (const field of fields) {
      const raw = (editor.values[field.key] ?? '').trim();
      if (raw === '') continue;
      patch[field.key] = field.numeric ? Number(raw) : raw;
    }
    const nameKey = editor.entity === 'timeline' ? 'label' : 'name';
    if (patch[nameKey] === undefined) {
      notify('还差个名字', editor.entity === 'timeline' ? '给这个事件起个名字再保存' : '给这条设定起个名字再保存', 'error');
      return;
    }
    const isCreate = editor.id === null;
    const saved = editor;
    setEditor(null);
    run(
      () =>
        (isCreate
          ? api.createBibleEntity(resolved.id, saved.entity, patch)
          : api.updateBibleEntity(resolved.id, saved.entity, saved.id ?? '', patch)
        ).then((result) => result.bible),
      isCreate ? '已新增条目' : '已保存（新圣经版本）',
    );
  };

  const removeEntity = (entity: 'characters' | 'world' | 'timeline', id: string, label: string): void => {
    run(() => api.deleteBibleEntity(resolved.id, entity, id), `已删除「${label}」`);
  };

  const editorPanel = editor === null ? null : (
    <Panel title={editor.id === null ? '新增条目' : '编辑条目'}>
      <div className="form-grid">
        {ENTITY_FIELDS[editor.entity].map((field) => (
          <div className="field" key={field.key}>
            <label htmlFor={`entity-${field.key}`}>{field.label}</label>
            {field.multiline === true ? (
              <textarea
                id={`entity-${field.key}`}
                aria-label={field.label}
                value={editor.values[field.key] ?? ''}
                onChange={(event) =>
                  setEditor((current) =>
                    current === null ? current : { ...current, values: { ...current.values, [field.key]: event.target.value } },
                  )
                }
              />
            ) : (
              <input
                id={`entity-${field.key}`}
                aria-label={field.label}
                inputMode={field.numeric === true ? 'numeric' : undefined}
                value={editor.values[field.key] ?? ''}
                onChange={(event) =>
                  setEditor((current) =>
                    current === null ? current : { ...current, values: { ...current.values, [field.key]: event.target.value } },
                  )
                }
              />
            )}
          </div>
        ))}
      </div>
      <div className="row">
        <Button variant="primary" disabled={busy} onClick={saveEntity} data-testid="entity-editor-save">
          保存（+1 版本，仅对后续章节生效）
        </Button>
        <Button variant="ghost" onClick={() => setEditor(null)}>取消</Button>
      </div>
    </Panel>
  );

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

  /**
   * 声音卡重建。它是派生缓存重建，不会产生新圣经版本——
   * 所以这里不需要像 `run()` 那样整本覆盖，只要把状态读回来。
   */
  const rebuildVoices = (): void => {
    if (resolved.id === '') return;
    setVoiceBusy(true);
    api
      .rebuildVoicePrints(resolved.id)
      .then(async (report) => {
        const next = asVoicePrints(await api.getVoicePrints(resolved.id).catch(() => null));
        if (next !== null) setVoices(next);
        notify(
          report.reason === 'ok'
            ? `已从 ${String(report.scannedChapters)} 章正文重建 ${String(report.characters.length)} 张声音卡`
            : report.reason === 'no_chapters'
              ? '还没有正文可统计：先写几章再回来重建'
              : '台词样本还不够：主要人物各自有 5 句以上对话后才有声音卡',
        );
      })
      .catch((cause: unknown) => {
        notify('重建失败', cause instanceof Error ? cause.message : String(cause), 'error');
      })
      .finally(() => setVoiceBusy(false));
  };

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
          <Button onClick={() => { window.location.hash = `#/works/${resolved.id}/archive`; }}>去档案页抽取</Button>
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
          {voices === null ? null : (
            <Panel
              title="角色声音卡"
              actions={
                <Button size="sm" disabled={voiceBusy || busy} onClick={rebuildVoices} data-testid="voice-rebuild">
                  {voiceBusy ? '重建中…' : '从正文重建'}
                </Button>
              }
            >
              <p className="muted" data-testid="voice-summary">
                {voices.characters.length === 0
                  ? '还没有人物可统计。'
                  : `${String(voices.ready)} / ${String(voices.characters.length)} 人已有声音卡（每人 ${String(voices.minSamples)} 句台词起建）。` +
                    '生成时会按卡上的说法写台词；重建只更新这张缓存，不会产生新的圣经版本。'}
              </p>
              {voices.characters.filter((item) => item.ready).length === 0 ? null : (
                <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                  {voices.characters
                    .filter((item) => item.ready)
                    .map((item) => (
                      <li key={item.characterId} data-testid="voice-row">
                        <strong>{item.name}</strong>
                        <span className="muted">
                          {` · ${String(item.sampleCount)} 句 · 平均 ${String(Math.round(item.avgSentenceLen ?? 0))} 字`}
                          {item.catchphrases.length > 0
                            ? ` · 口头禅${item.catchphrases.map((phrase) => `「${phrase}」`).join('')}`
                            : ''}
                        </span>
                      </li>
                    ))}
                </ul>
              )}
            </Panel>
          )}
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
                    {pendingDrafts.length > 0 ? (
                      <div className="row" data-testid="thread-draft-bar">
                        <span className="muted">
                          {`续写分析提出 ${String(pendingDrafts.length)} 条待确认线索；确认后才进入大纲提示词。`}
                        </span>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={busy}
                          onClick={() => confirmDrafts()}
                          data-testid="thread-confirm-all"
                        >
                          全部确认
                        </Button>
                      </div>
                    ) : null}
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
                                  {row.origin === 'sequel' && !row.confirmed ? (
                                    <span className="ui-badge ui-badge--amber" data-testid={`thread-draft-${row.id}`}>
                                      待确认
                                    </span>
                                  ) : null}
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
                                    {row.confirmed ? null : (
                                      <Button
                                        size="sm"
                                        variant="primary"
                                        disabled={busy}
                                        onClick={() => confirmDrafts([row.id])}
                                        data-testid={`thread-confirm-${row.id}`}
                                      >
                                        确认
                                      </Button>
                                    )}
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
                    <div className="row">
                      <Button size="sm" onClick={() => startCreate('characters')} disabled={busy} data-testid="bible-character-create">
                        新增人物
                      </Button>
                      <span className="muted">保存显式点「保存」，编辑中途不落库、不涨版本。</span>
                    </div>
                    {editor !== null && editor.entity === 'characters' ? editorPanel : null}
                    {characters.length === 0 ? (
                      <p className="muted">还没有人物条目。可以从档案页批准抽取提案，或在这里手填。</p>
                    ) : (
                      characters.map((character) => (
                        <div className="person-card" key={character.id}>
                          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
                            <span>
                              <strong>{character.name}</strong>
                              {character.role === null ? null : <span className="muted"> · {character.role}</span>}
                            </span>
                            <span className="row">
                              <Button size="sm" onClick={() => startEdit('characters', character.id, character)} disabled={busy}>编辑</Button>
                              <Button size="sm" variant="ghost" onClick={() => removeEntity('characters', character.id, character.name)} disabled={busy}>删除</Button>
                            </span>
                          </div>
                          {character.identity === null ? null : <p>{character.identity}</p>}
                          {character.appearance === null ? null : <p className="muted">{character.appearance}</p>}
                          {character.speech === null ? null : <p className="muted">语言：{character.speech}</p>}
                          {character.notes === null ? null : <p className="muted">备注：{character.notes}</p>}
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
                    <div className="row">
                      <Button size="sm" onClick={() => startCreate('world')} disabled={busy} data-testid="bible-world-create">
                        新增世界观
                      </Button>
                    </div>
                    {editor !== null && editor.entity === 'world' ? editorPanel : null}
                    {world.length === 0 ? (
                      <p className="muted">还没有世界观条目。</p>
                    ) : (
                      world.map((item) => (
                        <div className="person-card" key={item.id}>
                          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
                            <strong>{item.name}</strong>
                            <span className="row">
                              <Button size="sm" onClick={() => startEdit('world', item.id, item)} disabled={busy}>编辑</Button>
                              <Button size="sm" variant="ghost" onClick={() => removeEntity('world', item.id, item.name)} disabled={busy}>删除</Button>
                            </span>
                          </div>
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
                    <div className="row">
                      <Button size="sm" onClick={() => startCreate('timeline')} disabled={busy} data-testid="bible-timeline-create">
                        新增时间线
                      </Button>
                    </div>
                    {editor !== null && editor.entity === 'timeline' ? editorPanel : null}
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
                            <th scope="col" style={{ textAlign: 'left' }}>操作</th>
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
                              <td>
                                <div className="row">
                                  <Button size="sm" onClick={() => startEdit('timeline', item.id, item)} disabled={busy}>编辑</Button>
                                  <Button size="sm" variant="ghost" onClick={() => removeEntity('timeline', item.id, item.label)} disabled={busy}>删除</Button>
                                </div>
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
