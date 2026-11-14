/**
 * 统计与成本看板（S2-UI-01 / FR-18）。
 *
 * 数据唯一来源：`GET /works/:id/stats`（内容/耗时/文风）＋ `usage`（成本，与 getUsage 同一算法）。
 * 7 项指标：总字数、章节数、AI 生成字数、人工修改字符与比例、单章平均耗时、总成本、套话密度趋势。
 * 筛选：按卷 / 时间范围（近 7 天 / 近 30 天 / 全部）。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { api, ApiError, type NarrativeDiversityView, type PersonalLexiconItemView, type ProcessMetricsView, type StatsView } from '../api/client';
import { Button, Panel, Skeleton, StatStrip } from '../components';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { daysBetween, etaOf, heatOf, rangeToDays } from '../lib/process-metrics';
import { yuan } from '../lib/money';
import { formatWords } from '../lib/word-count';

function seconds(ms: number | null): string {
  if (ms === null) return '—';
  return `${(ms / 1000).toFixed(1)}s`;
}

function rangeTo(option: 'all' | '7d' | '30d'): string | undefined {
  if (option === 'all') return undefined;
  const days = option === '7d' ? 7 : 30;
  return new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
}

const ROLE_LABEL: Record<string, string> = {
  memory: '记忆官',
  writer: '主笔',
  auditor: '巡检官',
  embedding: '嵌入',
};

export function StatsPage(): ReactElement {
  const { notify } = useToast();
  const resolved = useResolvedWorkId();
  const [stats, setStats] = useState<StatsView | null>(null);
  const [process, setProcess] = useState<ProcessMetricsView | null>(null);
  const [diversity, setDiversity] = useState<NarrativeDiversityView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [volumeNo, setVolumeNo] = useState('');
  const [rangeOption, setRangeOption] = useState<'all' | '7d' | '30d'>('all');

  const load = useCallback(async (): Promise<void> => {
    if (resolved.id === '') {
      setStats(null);
      setProcess(null);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const from = rangeTo(rangeOption);
      const [view, proc] = await Promise.all([
        api.getStats(resolved.id, {
          ...(volumeNo === '' ? {} : { volumeNo: Number(volumeNo) }),
          ...(from === undefined ? {} : { from }),
        }),
        // 过程仪表是锦上添花：失败不拖垮主统计
        api.getProcessMetrics(resolved.id, {
          days: rangeToDays(rangeOption),
          ...(volumeNo === '' ? {} : { volumeNo: Number(volumeNo) }),
        }).catch(() => null),
      ]);
      // 叙事多样性同理：跨章统计，旧后端没有这个接口时整块不显示
      const diversityView = await api.getNarrativeDiversity(resolved.id).catch(() => null);
      // `chapters` 不是数字就别往下走：`undefined < 2` 是 false，会直接冲进 `.toFixed`
      setDiversity(
        diversityView !== null && Number.isFinite(diversityView.chapters) ? diversityView : null,
      );
      setStats(view);
      // 形状不对（例如旧后端/代理兜底）时按「没有过程数据」处理，别让统计页整页崩掉
      setProcess(
        proc !== null && Array.isArray(proc.daily) && Array.isArray(proc.chapters) && Array.isArray(proc.hours)
          ? proc
          : null,
      );
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '统计加载失败');
    } finally {
      setLoading(false);
    }
  }, [resolved.id, volumeNo, rangeOption]);

  useEffect(() => {
    void load();
  }, [load]);

  const commands = useMemo(
    () => [
      {
        id: 'stats.refresh',
        label: '刷新统计',
        hint: '重新聚合内容、用量与文风指标',
        run: () => {
          void load().then(() => notify('统计已刷新', '数据来自 usage_ledger / chapter_versions / style_reports'));
        },
      },
    ],
    [load, notify],
  );
  usePageCommands(commands);

  const trend = stats?.style.trend ?? [];
  const maxDensity = Math.max(0.0001, ...trend.map((point) => point.clicheDensity));

  // 过程仪表派生值
  const daily = process?.daily ?? [];
  const maxDaily = Math.max(1, ...daily.map((point) => point.words));
  const hourPoints = process?.hours ?? [];
  const maxHour = Math.max(1, ...hourPoints.map((point) => point.words));
  const heatChapters = process?.chapters ?? [];
  const ratioSeries = process?.editRatio ?? [];
  const ratioHint = (() => {
    if (ratioSeries.length < 4) return '样本不足，至少 4 个带 diff 统计的版本才能看趋势。';
    const half = Math.floor(ratioSeries.length / 2);
    const head = ratioSeries.slice(0, half);
    const tail = ratioSeries.slice(half);
    const mean = (items: typeof ratioSeries): number =>
      items.reduce((sum, point) => sum + point.ratio, 0) / Math.max(1, items.length);
    const delta = mean(tail) - mean(head);
    if (delta < -0.03) return `后半程人工改动下降 ${(Math.abs(delta) * 100).toFixed(0)} 个百分点——稿子在收敛。`;
    if (delta > 0.03) return `后半程人工改动上升 ${(delta * 100).toFixed(0)} 个百分点——可能跑偏，回头看看提示词与章纲。`;
    return '前后半程基本持平，改动量稳定。';
  })();
  const eta = process === null ? null : etaOf(process);

  return (
    <div className="page" data-testid="page-stats">
      <header className="page-header">
        <div>
          <div className="kicker">STATS</div>
          <h1>统计与成本</h1>
          <p>7 项指标与用量同源：内容取自 chapter_versions，成本取自 usage_ledger，套话密度取自 style_reports。</p>
        </div>
        <Button variant="ghost" onClick={() => void load()} disabled={loading}>
          {loading ? '加载中…' : '刷新'}
        </Button>
      </header>

      <div className="row">
        <div className="field">
          <label htmlFor="stats-volume">按卷筛选</label>
          <select
            id="stats-volume"
            aria-label="按卷筛选"
            value={volumeNo}
            onChange={(event) => setVolumeNo(event.target.value)}
          >
            <option value="">全部卷</option>
            {(stats?.byVolume ?? []).map((volume) => (
              <option key={volume.volumeNo} value={String(volume.volumeNo)}>
                第 {volume.volumeNo} 卷（{volume.chapterCount} 章）
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="stats-range">时间范围</label>
          <select
            id="stats-range"
            aria-label="时间范围"
            value={rangeOption}
            onChange={(event) => setRangeOption(event.target.value as 'all' | '7d' | '30d')}
          >
            <option value="all">全部</option>
            <option value="7d">近 7 天</option>
            <option value="30d">近 30 天</option>
          </select>
        </div>
      </div>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
      {resolved.loading || loading ? <Panel title="统计"><Skeleton lines={4} height={22} label="正在加载统计" /></Panel> : null}

      {!loading && resolved.id === '' ? (
        <div className="empty-state">
          <p>还没有作品。先新建作品并完成至少一章，再回来看统计。</p>
          <Button variant="primary" onClick={() => { window.location.hash = '#/works/new'; }}>新建作品</Button>
        </div>
      ) : null}

      {!loading && stats !== null ? (
        <>
          <StatStrip
            items={[
              { label: '总字数', value: formatWords(stats.content.wordCount), hint: `${String(stats.content.chapterCount)} 章（当前版本）` },
              { label: '章节数', value: String(stats.content.chapterCount), hint: '按筛选范围' },
              { label: 'AI 生成字数', value: formatWords(stats.content.aiCharCount), hint: 'AI 血统字符' },
              {
                label: '人工修改',
                value: `${formatWords(stats.content.humanEditChars)}（${(stats.content.humanEditRatio * 100).toFixed(1)}%）`,
                hint: '与 FR-09 diff 统计一致',
              },
              { label: '单章平均耗时', value: seconds(stats.duration.avgDurationMs), hint: `${String(stats.duration.generations)} 次生成` },
              { label: '总成本', value: yuan(stats.usage.totals.costMicro), hint: `预算 ${yuan(stats.usage.budget.limitMicro)}` },
              { label: '套话密度', value: stats.style.clicheDensityAvg.toFixed(4), hint: '每千字命中（均值）' },
            ]}
          />

          {diversity === null || diversity.chapters < 2 ? null : (
            <Panel title="叙事多样性（最近若干章）">
              <StatStrip
                items={[
                  {
                    label: '开场类型熵',
                    value: diversity.openingEntropy.toFixed(2),
                    hint: '1 = 四种开场轮换，0 = 每章一个样',
                  },
                  {
                    label: '章末钩子熵',
                    value: diversity.hookEntropy.toFixed(2),
                    hint: '低 = 每章都靠同一种悬念收尾',
                  },
                  {
                    label: '意象重合',
                    value: `${(diversity.imageryOverlap * 100).toFixed(0)}%`,
                    hint: '相邻章高频物象的 Jaccard',
                  },
                  {
                    label: '覆盖章数',
                    value: diversity.chapters,
                    hint:
                      diversity.chapterRange === null
                        ? ''
                        : `第 ${String(diversity.chapterRange.from)}–${String(diversity.chapterRange.to)} 章`,
                  },
                ]}
              />
              {diversity.warnings.length === 0 ? (
                <p className="muted">最近这批章的开场与收尾换着来，没有明显同型。</p>
              ) : (
                <ul className="muted" data-testid="diversity-warnings">
                  {diversity.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              )}
            </Panel>
          )}

          <PersonalLexiconPanel workId={resolved.id} />
          <Panel title="套话密度趋势（每千字）">
            {trend.length === 0 ? (
              <p className="muted">还没有文风检测记录。生成并采纳章节后会出现趋势。</p>
            ) : (
              <div className="bar-chart" role="img" aria-label={`套话密度趋势，共 ${String(trend.length)} 章，最高 ${maxDensity.toFixed(4)}`}>
                {trend.map((point) => (
                  <div
                    key={point.chapterNo}
                    className="bar"
                    title={`第 ${String(point.chapterNo)} 章：${point.clicheDensity.toFixed(4)}`}
                    style={{ height: `${String(Math.max(4, Math.round((point.clicheDensity / maxDensity) * 100)))}px` }}
                  />
                ))}
              </div>
            )}
          </Panel>

          <div className="grid grid--2">
            <Panel title="时速曲线（每日净增字数）">
              {daily.length === 0 ? (
                <p className="muted">还没有写作记录。写下第一章就会出现曲线。</p>
              ) : (
                <>
                  <div className="bar-chart" role="img" aria-label={`每日净增字数，共 ${String(daily.length)} 天，最高 ${String(maxDaily)} 字`}>
                    {daily.map((point) => (
                      <div
                        key={point.date}
                        className="bar"
                        title={`${point.date}：${String(point.words)} 字`}
                        style={{ height: `${String(Math.max(4, Math.round((point.words / maxDaily) * 100)))}px` }}
                      />
                    ))}
                  </div>
                  <p className="muted">时段分布（0–23 时，按净增字数）</p>
                  <div className="bar-chart bar-chart--short" role="img" aria-label="写作时段分布">
                    {hourPoints.map((point) => (
                      <div
                        key={point.hour}
                        className="bar"
                        title={`${String(point.hour)} 时：${String(point.words)} 字`}
                        style={{ height: `${String(Math.max(2, Math.round((point.words / maxHour) * 100)))}%` }}
                      />
                    ))}
                  </div>
                </>
              )}
            </Panel>
            <Panel title="卡文热力图（越深越难产）">
              {heatChapters.length === 0 ? (
                <p className="muted">还没有章节。</p>
              ) : (
                <>
                  <div className="heat-grid" role="img" aria-label={`卡文热力图，共 ${String(heatChapters.length)} 章`}>
                    {heatChapters.map((chapter) => (
                      <span
                        key={chapter.chapterNo}
                        className="heat-cell"
                        data-testid="heat-cell"
                        title={`第 ${String(chapter.chapterNo)} 章 · 生成 ${String(chapter.generations)} 次 · 版本 ${String(chapter.versions)} 个 · 跨度 ${String(daysBetween(chapter.firstAt, chapter.lastAt))} 天`}
                        style={{ opacity: 0.15 + heatOf(chapter) * 0.85 }}
                      />
                    ))}
                  </div>
                  <p className="muted">深色 = 生成多 / 版本多 / 拖得久；悬停看具体原因。</p>
                </>
              )}
            </Panel>
          </div>

          <div className="grid grid--2">
            <Panel title="修改率趋势（人工改动占比）">
              {ratioSeries.length === 0 ? (
                <p className="muted">还没有带 diff 统计的版本。</p>
              ) : (
                <>
                  <div className="bar-chart" role="img" aria-label={`修改率趋势，共 ${String(ratioSeries.length)} 个版本`}>
                    {ratioSeries.map((point, index) => (
                      <div
                        key={`${String(point.chapterNo)}-${String(index)}`}
                        className="bar"
                        title={`第 ${String(point.chapterNo)} 章：${(point.ratio * 100).toFixed(0)}%`}
                        style={{ height: `${String(Math.max(4, Math.round(point.ratio * 100)))}%` }}
                      />
                    ))}
                  </div>
                  <p className="muted" data-testid="edit-ratio-hint">{ratioHint}</p>
                </>
              )}
            </Panel>
            <Panel title="完稿预测">
              {eta === null ? <p className="muted">还没有数据。</p> : (
                <>
                  <p data-testid="eta-text"><strong>{eta.text}</strong></p>
                  <p className="muted">{eta.hint}</p>
                  {process?.targetLength === null || process?.targetLength === undefined ? null : (
                    <p className="muted">已写 {formatWords(process.writtenWords)} 字 / 目标 {formatWords(process.targetLength)} 字</p>
                  )}
                </>
              )}
            </Panel>
          </div>

          <div className="grid grid--2">
            <Panel title="按角色成本">
              {stats.usage.byRole.length === 0 ? (
                <p className="muted">暂无按角色记账（需要启用记忆官/巡检官或已在生成中使用角色）。</p>
              ) : (
                <ul className="list-plain" aria-label="按角色成本">
                  {stats.usage.byRole.map((row) => (
                    <li key={row.role} data-testid={`role-cost-${row.role}`}>
                      <span>{ROLE_LABEL[row.role] ?? row.role}</span>
                      <span className="mono">{yuan(row.costMicro)} · {String(row.calls)} 次</span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
            <Panel title="按模型成本与缓存">
              <ul className="list-plain" aria-label="按模型成本">
                {stats.usage.byModel.length === 0 ? <li><span className="muted">暂无模型调用</span></li> : null}
                {stats.usage.byModel.map((row, index) => (
                  <li key={`${row.modelId ?? 'none'}-${String(index)}`}>
                    <span>{row.modelName ?? '未绑定模型'}</span>
                    <span className="mono">{yuan(row.costMicro)} · 命中 {String(row.cacheHitTokens)} tok</span>
                  </li>
                ))}
                <li data-testid="cache-savings">
                  <span>缓存命中节省</span>
                  <span className="mono">{yuan(stats.usage.cacheSavingsMicro)}</span>
                </li>
              </ul>
            </Panel>
          </div>

          <Panel title="按卷汇总">
            <ul className="list-plain" aria-label="按卷汇总">
              {stats.byVolume.length === 0 ? <li><span className="muted">暂无章节</span></li> : null}
              {stats.byVolume.map((volume) => (
                <li key={volume.volumeNo}>
                  <span>第 {volume.volumeNo} 卷</span>
                  <span className="mono">{String(volume.chapterCount)} 章 · {formatWords(volume.wordCount)} 字</span>
                </li>
              ))}
            </ul>
          </Panel>
        </>
      ) : null}
    </div>
  );
}

/**
 * D3 个人词表面板：把「作者在合并稿里反复删除的表达」回炼成候选，
 * 作者一键确认后并入门禁零容忍清单；被作者反复加回的表达建议豁免。
 *
 * 放在统计页而不是设置页：它吃的是「最近若干章的 diff 证据」，跟内容统计是一路数据；
 * 提案在作者确认前只记 hint 不参与判级——这里不确认，检测就不会用它扣分。
 */
function PersonalLexiconPanel({ workId }: { readonly workId: string }): ReactElement {
  const { notify } = useToast();
  const [items, setItems] = useState<PersonalLexiconItemView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback((id: string): void => {
    if (id === '') return;
    api
      .getPersonalLexicon(id)
      .then((view) => {
        setItems(Array.isArray(view.items) ? [...view.items] : []);
        setError('');
      })
      .catch(() => {
        // 旧后端没有这张表时整块静默：这是锦上添花的回炼入口，不该让统计页红屏
        setItems(null);
      });
  }, []);

  useEffect(() => {
    load(workId);
  }, [workId, load]);

  const propose = (): void => {
    if (workId === '' || busy) return;
    setBusy(true);
    api
      .proposePersonalLexicon(workId)
      .then((report) => {
        notify(
          `已扫描最近 ${String(report.scannedChapters)} 章：新提案 ${String(report.inserted)} 条，证据更新 ${String(report.updated)} 条`,
          '确认后才会参与门禁；在作者点头之前只做提示，不扣分。',
        );
        load(workId);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : '回炼失败');
      })
      .finally(() => setBusy(false));
  };

  const decide = (phrase: string, status: 'confirmed' | 'dismissed'): void => {
    if (workId === '' || busy) return;
    setBusy(true);
    api
      .decidePersonalLexicon(workId, { phrases: [phrase], status })
      .then(() => {
        notify(status === 'confirmed' ? '已加入门禁词表' : '已驳回，不再提示', '');
        load(workId);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : '操作失败');
      })
      .finally(() => setBusy(false));
  };

  const proposed = items?.filter((item) => item.status === 'proposed') ?? [];
  const settled = items?.filter((item) => item.status !== 'proposed') ?? [];

  return (
    <Panel
      title="个人词表（D3 回炼）"
      actions={
        <Button size="sm" disabled={busy || workId === ''} onClick={propose} data-testid="lexicon-propose">
          {busy ? '处理中…' : '从最近 20 章回炼'}
        </Button>
      }
    >
      <p className="muted">
        系统对比每章的 AI 初稿与你的合并稿：被你反复删掉的表达会成为候选（删除满 3 次、删除率 ≥80%）；
        被你反复写回去的表达会成为豁免候选（门禁不再扣它）。确认之前一切候选都只是提示。
      </p>
      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
      {items === null ? (
        <p className="muted" data-testid="lexicon-empty">
          还没有词表数据。写几章、合并几章之后点「回炼」，作者的真实删除行为会变成检测词表。
        </p>
      ) : null}
      {proposed.length > 0 ? (
        <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {proposed.map((item) => (
            <li key={item.id} data-testid="lexicon-row">
              <strong>{item.tier === 'exempt' ? '豁免候选' : '零容忍候选'}</strong>
              <span className="mono" style={{ marginLeft: 8 }}>{item.phrase}</span>
              <span className="muted">
                {` · 删 ${String(item.deletedCount)} 次${item.keptCount > 0 ? ` · 留 ${String(item.keptCount)} 次` : ''}`}
              </span>
              <span className="row" style={{ gap: 6, display: 'inline-flex', marginLeft: 10 }}>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => decide(item.phrase, 'confirmed')} data-testid="lexicon-confirm">
                  确认
                </Button>
                <Button size="sm" disabled={busy} onClick={() => decide(item.phrase, 'dismissed')} data-testid="lexicon-dismiss">
                  驳回
                </Button>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {settled.length > 0 ? (
        <p className="muted" data-testid="lexicon-settled">
          {`已生效 ${String(settled.filter((item) => item.status === 'confirmed').length)} 条、已驳回 ${String(settled.filter((item) => item.status === 'dismissed').length)} 条。`}
        </p>
      ) : null}
    </Panel>
  );
}
