/**
 * 统计与成本看板（S2-UI-01 / FR-18）。
 *
 * 数据唯一来源：`GET /works/:id/stats`（内容/耗时/文风）＋ `usage`（成本，与 getUsage 同一算法）。
 * 7 项指标：总字数、章节数、AI 生成字数、人工修改字符与比例、单章平均耗时、总成本、套话密度趋势。
 * 筛选：按卷 / 时间范围（近 7 天 / 近 30 天 / 全部）。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { api, ApiError, type StatsView } from '../api/client';
import { Button, Panel, Skeleton, StatStrip } from '../components';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';

function yuan(micro: string | undefined): string {
  if (micro === undefined) return '¥ 0.0000';
  return `¥ ${(Number(micro) / 1_000_000).toFixed(4)}`;
}

function wan(value: number): string {
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)} 万`;
  return String(value);
}

function seconds(ms: number | null): string {
  if (ms === null) return '—';
  return `${(ms / 1000).toFixed(1)}s`;
}

function rangeTo(option: 'all' | '7d' | '30d'): string | undefined {
  if (option === 'all') return undefined;
  const days = option === '7d' ? 7 : 30;
  return new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
}

const ROLE_LABEL: Record<string, string> = { memory: '记忆官', writer: '主笔', auditor: '巡检官' };

export function StatsPage(): ReactElement {
  const { notify } = useToast();
  const resolved = useResolvedWorkId();
  const [stats, setStats] = useState<StatsView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [volumeNo, setVolumeNo] = useState('');
  const [rangeOption, setRangeOption] = useState<'all' | '7d' | '30d'>('all');

  const load = useCallback(async (): Promise<void> => {
    if (resolved.id === '') {
      setStats(null);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const from = rangeTo(rangeOption);
      const view = await api.getStats(resolved.id, {
        ...(volumeNo === '' ? {} : { volumeNo: Number(volumeNo) }),
        ...(from === undefined ? {} : { from }),
      });
      setStats(view);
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
              { label: '总字数', value: wan(stats.content.wordCount), hint: `${String(stats.content.chapterCount)} 章（当前版本）` },
              { label: '章节数', value: String(stats.content.chapterCount), hint: '按筛选范围' },
              { label: 'AI 生成字数', value: wan(stats.content.aiCharCount), hint: 'AI 血统字符' },
              {
                label: '人工修改',
                value: `${wan(stats.content.humanEditChars)}（${(stats.content.humanEditRatio * 100).toFixed(1)}%）`,
                hint: '与 FR-09 diff 统计一致',
              },
              { label: '单章平均耗时', value: seconds(stats.duration.avgDurationMs), hint: `${String(stats.duration.generations)} 次生成` },
              { label: '总成本', value: yuan(stats.usage.totals.costMicro), hint: `预算 ${yuan(stats.usage.budget.limitMicro)}` },
              { label: '套话密度', value: stats.style.clicheDensityAvg.toFixed(4), hint: '每千字命中（均值）' },
            ]}
          />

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
                  <span className="mono">{String(volume.chapterCount)} 章 · {wan(volume.wordCount)} 字</span>
                </li>
              ))}
            </ul>
          </Panel>
        </>
      ) : null}
    </div>
  );
}
