/**
 * 工作台「上下文」页（架构 §8.1：manifest 即发送清单）。
 *
 * 只做一件事：把 `generations.context_manifest_json` 摊开给作者看——
 * 这次生成实际发出去了哪些段、各段进了几条、预算吃了多少、谁被裁了、
 * 哪些材料没收进来。数字一律来自清单本身，不在前端重算预算。
 */
'use strict';

import type { ReactElement } from 'react';
import type { ChapterGenerationMeta } from '../api/client';
import {
  OMISSION_REASON_LABELS,
  TRIM_REASON_LABELS,
  formatRatio,
  ratioLevel,
  type ContextView,
} from '../lib/context-manifest';
import { yuan } from '../lib/money';
import { formatMs, summarizeStages } from '../lib/stage-timings';

interface ContextManifestPanelProps {
  readonly generation: ChapterGenerationMeta;
  /** 老作品的生成记录可能没有可读清单，此时为 null，界面必须明说而不是画空表。 */
  readonly view: ContextView | null;
}

/** 生成记录状态用中文（库里存的是 status 枚举原文，界面不甩英文键）。 */
const GENERATION_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '生成中',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  aborted: '已中止',
};

function statusLabel(status: string): string {
  return GENERATION_STATUS_LABELS[status] ?? status;
}

function shortId(value: string | null): string {
  if (value === null) return '—';
  return value.length > 12 ? `${value.slice(0, 8)}…` : value;
}

function ratioTone(ratio: number): string {
  const level = ratioLevel(ratio);
  if (level === 'over') return 'var(--accent-ink)';
  if (level === 'high') return 'var(--amber)';
  return 'var(--ink)';
}

/** 时间来自库里的 timestamptz；万一不是合法时间就把原串摆出来，不显示 Invalid Date。 */
function when(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString('zh-CN');
}

export function ContextManifestPanel({ generation, view }: ContextManifestPanelProps): ReactElement {
  const createdAt = when(generation.createdAt);
  const stages = summarizeStages(generation.stageTimings);
  const promptVersions = Object.entries(generation.promptVersions ?? {});

  return (
    <div className="stack" data-testid="context-manifest">
      <p className="muted" data-testid="context-which">
        生成记录 {generation.id.slice(0, 8)} · {createdAt} · {statusLabel(generation.status)}
      </p>

      <div className="ui-stat-strip" data-testid="context-headline">
        <div className="ui-stat">
          <div className="ui-stat__label">输入 tokens</div>
          <div className="ui-stat__value">{String(generation.tokensIn)}</div>
          <div className="ui-stat__hint">记账值（真实 usage 优先）；清单里的输入已含提示词层估算</div>
        </div>
        <div className="ui-stat">
          <div className="ui-stat__label">占模型窗口</div>
          <div className="ui-stat__value" style={{ color: view === null ? 'var(--ink)' : ratioTone(view.ratio) }}>
            {view === null ? '—' : formatRatio(view.ratio)}
          </div>
          <div className="ui-stat__hint">
            {view === null ? '无清单' : `窗口 ${String(view.modelWindow)} · 预留输出 ${String(view.reservedOutputTokens)}`}
          </div>
        </div>
        <div className="ui-stat">
          <div className="ui-stat__label">成本</div>
          <div className="ui-stat__value">{yuan(generation.costMicro)}</div>
          <div className="ui-stat__hint">输出 {String(generation.tokensOut)} tokens</div>
        </div>
      </div>

      {/* P0-C：阶段耗时。数据一直落在 generations.stage_timings_json 里，但此前没有任何界面读它，
          作者只看到「这章慢」，看不出慢在记忆官、主笔还是自动修订。 */}
      {stages.rows.length === 0 ? null : (
        <>
          <div className="ui-rule"><span>阶段耗时</span></div>
          <ul className="list-plain" aria-label="阶段耗时" data-testid="stage-timings">
            {stages.rows.map((row) => (
              <li key={row.key} data-testid={`stage-${row.key}`}>
                <span>
                  {row.label}
                  {row.dominant ? <span className="muted">（占大半）</span> : null}
                </span>
                <span className="mono" style={{ color: row.slowest ? 'var(--amber-ink)' : undefined }}>
                  {formatMs(row.ms)} · {Math.round(row.share * 100)}%
                </span>
              </li>
            ))}
            <li>
              <span>合计</span>
              <span className="mono">{formatMs(stages.totalMs)}</span>
            </li>
          </ul>
          {stages.unknownKeys.length === 0 ? null : (
            <p className="muted" data-testid="stage-unknown">
              未登记的阶段键：{stages.unknownKeys.join('、')}（耗时未计入合计）
            </p>
          )}
        </>
      )}

      <div className="ui-rule"><span>提示词与约束</span></div>
      <ul className="list-plain" aria-label="提示词与约束来源">
        {promptVersions.length === 0 ? null : (
          <li data-testid="prompt-versions">
            <span>本次各层模板</span>
            <span
              className="mono"
              title={promptVersions.map(([layer, versionId]) => `${layer}=${versionId}`).join('\n')}
            >
              {promptVersions
                .map(([layer, versionId]) => `${layer}=${versionId.length > 16 ? `${versionId.slice(0, 14)}…` : versionId}`)
                .join(' · ')}
            </span>
          </li>
        )}
        <li>
          <span>提示词包</span>
          <span className="mono" title={generation.promptBundleHash ?? undefined}>{shortId(generation.promptBundleHash)}</span>
        </li>
        <li>
          <span>稳定前缀（缓存）</span>
          <span className="mono" title={generation.cachePrefixHash ?? undefined}>{shortId(generation.cachePrefixHash)}</span>
        </li>
        <li>
          <span>记忆约束包</span>
          <span
            className="mono"
            title={view?.constraintBundleHash ?? generation.constraintBundleHash ?? undefined}
            data-testid="context-constraint"
          >
            {shortId(view?.constraintBundleHash ?? generation.constraintBundleHash)}
          </span>
        </li>
        {view === null || view.memoryModel === null ? null : (
          <li>
            <span>记忆官模型</span>
            <span className="muted mono">{view.memoryModel}</span>
          </li>
        )}
        {view === null || !view.memoryDegraded ? null : (
          <li data-testid="context-memory-degraded">
            <span>记忆官降级</span>
            <span style={{ color: 'var(--amber-ink)' }}>本章改用本地上下文，没有约束包</span>
          </li>
        )}
        {view === null ? null : (
          <li>
            <span>token 估算系数 k</span>
            <span className="mono">{String(view.calibratedK)}</span>
          </li>
        )}
      </ul>

      {view === null ? (
        <p role="status" data-testid="context-no-manifest" style={{ color: 'var(--amber-ink)' }}>
          这次生成没有留下可读的发送清单（清单是 S1-AI-05 之后才写进生成记录的）。
          上面的 tokens 与成本来自调用记账，可以确认它确实发过；要看清单，重新生成一次即可。
        </p>
      ) : (
        <>
          <div className="ui-rule"><span>发送清单（{String(view.segments.length)} 段）</span></div>
          <ul className="list-plain" aria-label="发送清单">
            {view.segments.map((segment) => (
              <li key={segment.kind} data-testid="context-segment">
                <span>
                  {segment.label}
                  {segment.required ? ' · 不可裁' : ''}
                  {segment.cacheable ? ' · 可缓存' : ''}
                  {segment.sourceLabel === null && segment.sourceId === null ? null : (
                    <span
                      className="muted mono"
                      title={segment.sourceId ?? segment.sourceLabel ?? undefined}
                      data-testid={`context-segment-source-${segment.kind}`}
                    >
                      {' ←'}
                      {segment.sourceLabel ?? shortId(segment.sourceId)}
                    </span>
                  )}
                </span>
                <span className="muted mono" data-testid={`context-segment-${segment.kind}`}>
                  {String(segment.count)}/{String(segment.originalCount)} 条 · {String(segment.tokens)} tok
                  {segment.trimmed ? ' · 已裁' : ''}
                </span>
              </li>
            ))}
          </ul>
          {view.notSent.length === 0 ? null : (
            <p className="muted" data-testid="context-not-sent">
              这次没发送：{view.notSent.join('、')}（该段没有内容时不写清单，不谎报「用了它」）
            </p>
          )}

          {view.budget.length === 0 ? null : (
            <details data-testid="context-budget">
              <summary className="muted">
                预算分配（{String(view.budget.length)} 段的目标、实发与条数上限）
              </summary>
              <ul className="list-plain" aria-label="预算分配">
                {view.budget.map((line) => (
                  <li key={line.kind} data-testid="context-budget-line">
                    <span>{line.label}</span>
                    <span className="muted mono">
                      目标 {String(line.targetTokens)} · 实发 {String(line.actualTokens)} · 占窗 {formatRatio(line.ratio)}
                      {line.maxCount === null ? '' : ` · 上限 ${String(line.maxCount)} 条`}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}

          <div className="ui-rule"><span>裁剪与准入</span></div>
          {view.trims.length === 0 ? (
            <p className="muted" data-testid="context-no-trim">这次没有触发预算阶梯裁剪。</p>
          ) : (
            <ul className="list-plain" aria-label="裁剪记录">
              {view.trims.map((trim, index) => (
                <li key={`${trim.kind}-${String(index)}`} data-testid="context-trim">
                  <span>{trim.label}</span>
                  <span className="muted mono">
                    {TRIM_REASON_LABELS[trim.reason] ?? trim.reason}：{String(trim.fromCount)} → {String(trim.toCount)} 条，
                    省 {String(trim.freedTokens)} tok
                  </span>
                </li>
              ))}
            </ul>
          )}
          {!view.hasReceipts ? (
            <p className="muted" data-testid="context-no-receipts">
              这次生成没有留下逐条准入收据（A-05 之后才有），只能看到上面的段级数字。
            </p>
          ) : (
            <>
              <p className="muted" data-testid="context-receipts">
                准入收据：{String(view.admittedReceipts)} 条进入上下文
                {view.omissions.length === 0 ? '，没有被挡在门外的材料' : `，${String(view.omissions.length)} 条没进`}。
              </p>
              {view.omissions.length === 0 ? null : (
                <ul className="list-plain" aria-label="未进入上下文的材料">
                  {view.omissions.map((omission, index) => (
                    <li key={`${omission.kind}-${omission.itemId}-${String(index)}`} data-testid="context-omission">
                      <span>
                        {omission.label}
                        <span className="muted mono"> #{omission.itemId.slice(0, 8)}</span>
                      </span>
                      <span className="muted">{OMISSION_REASON_LABELS[omission.reason] ?? omission.reason}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </>
      )}
      <p className="muted">
        本页只读：不重算预算、不改正文。清单里只有编号与条数，正文内容不会因为这里而被二次发送或留存。
      </p>
    </div>
  );
}
