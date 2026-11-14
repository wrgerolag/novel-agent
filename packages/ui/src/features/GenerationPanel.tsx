/**
 * 工作台「智能体面板」（P1-C C5）：检查点 / 流水线 / 上下文 / 版本四个 Tab。
 *
 * 从 WorkspacePage 逐字搬出：本组件只做展示与事件转发，全部状态与动作来自 props——
 * 面板自己不持有业务状态，WorkspacePage 仍是唯一事实源。
 * AI 文风标签表、phaseLabel、versionOriginLabel 是面板专用 helper，随面板搬入。
 */
'use strict';

import type { Dispatch, SetStateAction } from 'react';
import {
  type AiStyleReportView,
  type ChapterContextView,
  type ChapterDetailView,
  type ChapterVersionItem,
  type ChapterVersionSummary,
  type PendingRevisionView,
  type RecoveryCandidateView,
  type ReviewSnapshotView,
  type TaskView,
  type AiStyleResponse,
  type ChapterItem,
  type ConsistencyIssueView,
  type MemoryFileView,
  type UsageView,
} from '../api/client';
import { isLiveTaskStatus } from '@novel/shared-types';
import { Badge, Button, Skeleton, Tabs } from '../components';
import { ROLE_LABELS } from '../lib/pipeline-capabilities';
import { yuan } from '../lib/money';
import { ContextManifestPanel } from './ContextManifestPanel';
import { StyleClosenessCard } from './StyleClosenessCard';
import { buildContextView } from '../lib/context-manifest';
import { failureActionLabel, issueKey, type GenerationFailure } from './generation-shared';

export type PhaseRole = 'memory' | 'writer' | 'auditor';

export function phaseLabel(status: string): string {
  if (status === 'pending') return '等待';
  if (status === 'started' || status === 'running') return '进行中';
  if (status === 'completed') return '完成';
  if (status === 'degraded') return '降级（不阻断）';
  if (status === 'skipped') return '跳过';
  if (status === 'failed') return '失败';
  return '未运行';
}

export const VERSION_ORIGIN_LABELS: Record<string, string> = {
  ai: '模型生成',
  human: '人工修改',
  revised: '修订合并',
  import: '导入落地',
};

export function versionOriginLabel(origin: string): string {
  return VERSION_ORIGIN_LABELS[origin] ?? origin;
}

// FR-23：风险分是「相对作者人类基线」的诊断档位，文案不得写成概率或判定。
export const AI_STYLE_BAND_LABELS: Record<AiStyleReportView['band'], string> = {
  low: '低',
  watch: '观察',
  high: '偏高',
  very_high: '很高',
};

export const AI_STYLE_CONFIDENCE_LABELS: Record<AiStyleReportView['confidence'], string> = {
  low: '低',
  medium: '中',
  high: '高',
};

export const AI_STYLE_METHOD_LABELS: Record<string, string> = {
  'ai-style-band-v1': 'F0 基线分档',
  'f1-logistic-v1': 'F1 校准模型',
};

export const AI_STYLE_SKIP_REASONS: Record<string, string> = {
  calibration_missing: '缺少作者人类基线校准文件',
  compute_failed: '本次计算失败',
};

export const AI_STYLE_WARNING_LABELS: Record<string, string> = {
  text_short: '正文偏短，结论仅供参考',
  baseline_small: '人类基线样本偏少',
  confidence_low: '置信度低',
};

export type BundleStatus = 'empty' | 'ok' | 'stale' | 'degraded';

export interface BundleSummary {
  readonly hash: string;
  readonly mustKeep: number;
  readonly mustNot: number;
  readonly chapterNo: number;
}

export interface GenerationPanelProps {
  readonly phase: { readonly label: string; readonly tone: 'accent' | 'amber' | 'green' };
  readonly detail: ChapterDetailView | null;
  readonly generating: boolean;
  readonly genError: GenerationFailure | null;
  readonly genDone: Record<string, unknown> | null;
  readonly chapterLocked: boolean;
  readonly chapterCache: { readonly hitTokens?: number; readonly missTokens?: number };
  readonly styleReport: AiStyleReportView | null;
  readonly styleReviseBusy: boolean;
  readonly styleReviseElapsed: number;
  readonly styleReviseError: GenerationFailure | null;
  readonly issueDecisions: Record<string, 'apply' | 'ignore' | 'waive'>;
  readonly authorDraft: string;
  readonly authorItems: readonly { readonly id: string; readonly text: string }[];
  readonly guidance: string;
  readonly snapshotInfo: ReviewSnapshotView | null;
  readonly contextView: ChapterContextView | null;
  readonly contextBusy: boolean;
  readonly previewVersion: ChapterVersionItem | null;
  readonly agentOpen: boolean;
  readonly focusMode: boolean;
  readonly adopt: () => Promise<void>;
  readonly regenerate: () => Promise<void>;
  readonly pause: () => Promise<void>;
  readonly runStyleRevise: () => Promise<void>;
  readonly cancelStyleRevise: () => void;
  readonly cancelTask: (task: TaskView) => Promise<void>;
  readonly confirmSnapshot: () => Promise<void>;
  readonly discardRecovery: (candidate: RecoveryCandidateView) => Promise<void>;
  readonly loadRecovery: (candidate: RecoveryCandidateView) => Promise<void>;
  readonly openMerge: (revision: PendingRevisionView) => void;
  readonly refreshMemory: () => Promise<void>;
  readonly rerunAiStyle: () => Promise<void>;
  readonly rollbackToVersion: (version: ChapterVersionSummary) => Promise<void>;
  readonly discardRevision: (revision: PendingRevisionView) => Promise<void>;
  readonly previewChapterVersion: (versionId: string) => Promise<void>;
  readonly setAgentOpen: Dispatch<SetStateAction<boolean>>;
  readonly setContextOpen: Dispatch<SetStateAction<boolean>>;
  readonly setVersionsOpen: Dispatch<SetStateAction<boolean>>;
  readonly setIssueDecisions: Dispatch<SetStateAction<Record<string, 'apply' | 'ignore' | 'waive'>>>;
  readonly setAuthorDraft: Dispatch<SetStateAction<string>>;
  readonly setAuthorItems: Dispatch<SetStateAction<readonly { id: string; text: string }[]>>;
  readonly setGuidance: Dispatch<SetStateAction<string>>;
  readonly pendingRevisions: readonly PendingRevisionView[];
  readonly recovery: readonly RecoveryCandidateView[];
  readonly tasks: readonly TaskView[];
  readonly issues: readonly Record<string, unknown>[];
  readonly snapshotError: string;
  readonly snapshots: readonly ReviewSnapshotView[];
  readonly aiStyleBusy: boolean;
  readonly aiStyleError: string;
  readonly aiStyle: AiStyleResponse | null;
  readonly phases: Record<PhaseRole, string>;
  readonly pipelineMeta: Record<string, unknown> | null;
  readonly bundleStatus: BundleStatus;
  readonly bundle: BundleSummary | null;
  readonly memoryFile: MemoryFileView | null;
  readonly memoryBusy: boolean;
  readonly memoryMsg: string;
  readonly fullbookIssues: readonly ConsistencyIssueView[];
  readonly chapters: readonly ChapterItem[];
  readonly chapterRoles: Record<string, { readonly costMicro?: string; readonly tokensIn?: number } | undefined>;
  readonly rollingBackId: string;
  readonly versionNotice: string;
  readonly contextError: string;
  readonly versions: readonly ChapterVersionSummary[];
  readonly versionsBusy: boolean;
  readonly versionsError: string;
  readonly usage: UsageView | null;
  readonly cost: Record<string, unknown> | null;
  readonly setPreviewVersion: Dispatch<SetStateAction<ChapterVersionItem | null>>;
  readonly setContextNonce: Dispatch<SetStateAction<number>>;
}

export function GenerationPanel(props: GenerationPanelProps) {
  const {
    phase, detail, generating, genError, genDone, chapterLocked, chapterCache,
    styleReport, styleReviseBusy, styleReviseElapsed, styleReviseError, issueDecisions, authorDraft,
    authorItems, guidance, snapshotInfo, contextView, contextBusy, previewVersion, agentOpen, focusMode,
    adopt, regenerate, pause, runStyleRevise, cancelStyleRevise, cancelTask, confirmSnapshot,
    discardRecovery, loadRecovery, openMerge, refreshMemory, rerunAiStyle, rollbackToVersion,
    discardRevision, previewChapterVersion, setAgentOpen, setContextOpen, setVersionsOpen, setIssueDecisions,
    setAuthorDraft, setAuthorItems, setGuidance,
    pendingRevisions, recovery, tasks, issues, snapshotError, snapshots,
    aiStyleBusy, aiStyleError, aiStyle, phases, pipelineMeta, bundleStatus, bundle,
    memoryFile, memoryBusy, memoryMsg, fullbookIssues, chapters, chapterRoles,
    rollingBackId, versionNotice, contextError, versions, versionsBusy, versionsError,
    usage, cost, setPreviewVersion, setContextNonce,
  } = props;
  return (
    <>
          {focusMode ? null : (
          <section className="workspace-col workspace-col--agent" aria-label="智能体面板">
            <details
              className="agent-fold"
              open={agentOpen}
              onToggle={(event) => setAgentOpen((event.target as HTMLDetailsElement).open)}
            >
              <summary className="agent-fold__bar" title="智能体面板（Ctrl+3 展开）">
                <span className="agent-fold__title">智能体</span>
                <Badge tone={phase.tone}>{phase.label}</Badge>
                <span className="kbd agent-fold__hint" aria-hidden="true">Ctrl 3</span>
              </summary>
              <div className="agent-fold__body">              <Tabs
                label="智能体面板"
                onChange={(id) => {
                  setContextOpen(id === 'context');
                  setVersionsOpen(id === 'versions');
                }}
                items={[
                  {
                    id: 'checkpoint',
                    label: '检查点',
                    content: (
                      <div className="stack">
                        {genError !== null ? (
                          <div role="alert" className="stack" data-testid="generation-error">
                            <p style={{ color: 'var(--accent-ink)', margin: 0 }}>{genError.message}</p>
                            {genError.code !== undefined && genError.code !== '' ? (
                              <span className="mono muted" style={{ fontSize: 'var(--fs-xs, 12px)' }}>{genError.code}</span>
                            ) : null}
                            {genError.actionUrl !== undefined ? (
                              <div className="row">
                                <Button
                                  size="sm"
                                  data-testid="generation-error-action"
                                  onClick={() => {
                                    window.location.hash = `#${genError.actionUrl}`;
                                  }}
                                >
                                  {failureActionLabel(genError)}
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {genDone === null ? <p className="muted">生成完成后在这里采纳、重生成或暂停。</p> : (
                          <p className="muted" data-testid="generation-done">
                            第 {String(genDone.versionNo ?? '')} 版 · {String(genDone.words ?? '')} 字
                            {genDone.pending === true ? ' · 待合并（未覆盖正文）' : ''}
                          </p>
                        )}
                        <div className="row">
                          <Button variant="primary" onClick={() => void adopt()} disabled={detail === null || generating || genDone?.pending === true}>采纳并继续</Button>
                          <Button onClick={() => void regenerate()} disabled={detail === null || generating}>重生成</Button>
                          <Button variant="ghost" onClick={() => void pause()} disabled={!generating}>暂停</Button>
                        </div>

                        <div className="row" style={{ alignItems: 'center' }}>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void runStyleRevise()}
                            disabled={styleReviseBusy || detail === null || chapterLocked}
                            data-testid="style-revise-run"
                          >
                            {styleReviseBusy ? `修订中…已等待 ${String(styleReviseElapsed)} 秒` : '文风修订（只改语言不改剧情）'}
                          </Button>
                          {styleReviseBusy ? (
                            <Button size="sm" variant="ghost" onClick={cancelStyleRevise} data-testid="style-revise-cancel">取消</Button>
                          ) : null}
                        </div>
                        {styleReviseError !== null ? (
                          <div role="alert" className="stack" data-testid="style-revise-error">
                            <p style={{ color: 'var(--accent-ink)', margin: 0 }}>{styleReviseError.message}</p>
                            {styleReviseError.actionUrl !== undefined ? (
                              <div className="row">
                                <Button
                                  size="sm"
                                  onClick={() => { window.location.hash = `#${styleReviseError.actionUrl}`; }}
                                  data-testid="style-revise-error-action"
                                >
                                  {failureActionLabel(styleReviseError)}
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        <p className="muted">文风修订产出一版「待合并修订稿」，逐段确认后才替换正文；剧情不变式不通过时该稿直接作废。</p>

                        <h3>待合并修订稿</h3>
                        {pendingRevisions.length === 0 ? <p className="muted">没有待合并的修订稿。</p> : (
                          <ul className="list-plain">
                            {pendingRevisions.map((revision) => (
                              <li key={revision.id} data-testid="pending-revision">
                                <span>v{revision.versionNo} · {revision.wordCount} 字</span>
                                <span className="row">
                                  <Button size="sm" onClick={() => openMerge(revision)}>逐段确认</Button>
                                  <Button size="sm" variant="ghost" onClick={() => void discardRevision(revision)}>丢弃</Button>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}

                        <h3>恢复候选</h3>
                        {recovery.length === 0 ? <p className="muted">没有未处理的恢复候选。</p> : (
                          <ul className="list-plain">
                            {recovery.map((candidate) => (
                              <li key={candidate.id} data-testid="recovery-candidate">
                                <span>{candidate.partialText.length} 字（{candidate.kind === 'batch' ? '批量' : '单章'}）</span>
                                <span className="row">
                                  <Button size="sm" onClick={() => void loadRecovery(candidate)}>继续</Button>
                                  <Button size="sm" variant="ghost" onClick={() => void discardRecovery(candidate)}>丢弃</Button>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}

                        <h3>任务</h3>
                        {tasks.length === 0 ? <p className="muted">本作品暂无任务。</p> : (
                          <ul className="list-plain">
                            {tasks.slice(0, 5).map((task) => (
                              <li key={task.id}>
                                <span className="mono">{task.type} · {task.status} · {task.doneUnits}/{task.totalUnits}</span>
                                {isLiveTaskStatus(task.status) ? (
                                  <Button size="sm" variant="ghost" onClick={() => void cancelTask(task)}>取消</Button>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ),
                  },
                  {
                    id: 'issues',
                    label: '校验',
                    content: (
                      <div className="stack">
                        <p className="muted">勾选纳入修稿；「不修改」把决定写进快照。只提示不阻断。</p>
                        {issues.length === 0 ? <p>本章暂无校验问题。</p> : (
                          <ul className="list-plain">
                            {issues.map((issue, index) => {
                              const key = issueKey(issue, index);
                              const decision = issueDecisions[key] ?? 'apply';
                              return (
                                <li key={key} data-testid="issue-item">
                                  <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                                    <input
                                      type="checkbox"
                                      aria-label={`纳入 ${key}`}
                                      checked={decision === 'apply'}
                                      onChange={(event) => setIssueDecisions((current) => ({ ...current, [key]: event.target.checked ? 'apply' : 'ignore' }))}
                                    />
                                    <span>{String(issue.dimension ?? '')} · {String(issue.quote ?? '')}</span>
                                  </label>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => setIssueDecisions((current) => ({ ...current, [key]: 'waive' }))}
                                  >
                                    {decision === 'waive' ? '已选不修改' : '不修改'}
                                  </Button>
                                </li>
                              );
                            })}
                          </ul>
                        )}

                        <div className="row">
                          <input
                            aria-label="添加我的意见"
                            placeholder="添加我的意见（作者）"
                            value={authorDraft}
                            onChange={(event) => setAuthorDraft(event.target.value)}
                            style={{ flex: 1 }}
                          />
                          <Button
                            size="sm"
                            onClick={() => {
                              if (authorDraft.trim() === '') return;
                              setAuthorItems((current) => [...current, { id: `author-${String(Date.now())}`, text: authorDraft.trim() }]);
                              setAuthorDraft('');
                            }}
                          >
                            添加
                          </Button>
                        </div>
                        {authorItems.length > 0 ? (
                          <ul className="list-plain">
                            {authorItems.map((item) => (
                              <li key={item.id}>
                                <span>{item.text}</span>
                                <Button size="sm" variant="ghost" onClick={() => setAuthorItems((current) => current.filter((row) => row.id !== item.id))}>移除</Button>
                              </li>
                            ))}
                          </ul>
                        ) : null}

                        <div className="field">
                          <label htmlFor="revision-guidance">总体修稿指导</label>
                          <textarea id="revision-guidance" value={guidance} onChange={(event) => setGuidance(event.target.value)} rows={2} />
                        </div>
                        {snapshotError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{snapshotError}</p> : null}
                        <Button variant="primary" onClick={() => void confirmSnapshot()} disabled={snapshotInfo !== null || issues.length + authorItems.length === 0}>
                          {snapshotInfo === null ? '确认清单（生成快照）' : '已确认'}
                        </Button>
                        {snapshotInfo !== null ? (
                          <p className="muted" data-testid="snapshot-confirmed">
                            快照 {snapshotInfo.id.slice(0, 8)} 已生成 · {snapshotInfo.items.length} 项 · 原始校验记录未被修改
                          </p>
                        ) : null}
                        {snapshots.length > 0 ? <p className="muted">本章历史快照 {snapshots.length} 份（不可修改，只能新增）。</p> : null}
                      </div>
                    ),
                  },
                  {
                    id: 'style-risk',
                    label: '文风风险',
                    content: (
                      <div className="stack" data-testid="style-risk-card">
                        {/* 只读卡片：风险分只提示不拦截，任何档位都不改变采纳可用性（FR-23）。 */}
                        <p data-testid="style-risk-note" style={{ color: 'var(--accent-ink)' }}>
                          AI 文风风险分只提示不拦截，不是 AI 概率，也不作为验收门槛。
                        </p>
                        <div className="row">
                          <Button size="sm" onClick={() => void rerunAiStyle()} disabled={aiStyleBusy || generating || detail === null}>
                            {aiStyleBusy ? '检测中…' : '重新检测'}
                          </Button>
                          {aiStyleError === '' ? null : (
                            <span role="alert" data-testid="style-risk-error" style={{ color: 'var(--accent-ink)' }}>{aiStyleError}</span>
                          )}
                        </div>
                        {aiStyle === null || aiStyle.status === 'not_computed' ? (
                          <p className="muted" data-testid="style-risk-empty">本章还没有文风风险诊断，可点「重新检测」。</p>
                        ) : null}
                        {aiStyle?.status === 'skipped' ? (
                          <p role="status" data-testid="style-risk-skipped" style={{ color: 'var(--amber-ink)' }}>
                            文风风险已跳过：{AI_STYLE_SKIP_REASONS[aiStyle.reason ?? ''] ?? aiStyle.reason ?? '未知原因'}；不影响本章采纳。
                          </p>
                        ) : null}
                        {styleReport === null ? null : (
                          <div data-testid="style-risk-report">
                            <p>
                              风险分{' '}
                              <span className="mono" data-testid="style-risk-score">{String(styleReport.score)}</span>
                              <span className="muted">/100 · 分档 </span>
                              {AI_STYLE_BAND_LABELS[styleReport.band]}
                              <span className="muted"> · 置信度 </span>
                              {AI_STYLE_CONFIDENCE_LABELS[styleReport.confidence]}
                            </p>
                            <p className="muted">
                              校准方式：
                              {styleReport.calibration === undefined
                                ? '—'
                                : (AI_STYLE_METHOD_LABELS[styleReport.calibration.method] ?? styleReport.calibration.method)}
                              {styleReport.calibration === undefined ? '' : ` · 人类基线 ${String(styleReport.calibration.sampleCount)} 段`}
                            </p>
                            {styleReport.warnings.length === 0 ? null : (
                              <ul className="list-plain" aria-label="文风风险口径提示">
                                {styleReport.warnings.map((warning) => (
                                  <li key={warning} className="muted" data-testid="style-risk-warning">
                                    {AI_STYLE_WARNING_LABELS[warning] ?? warning}
                                  </li>
                                ))}
                              </ul>
                            )}
                            <h3>证据与建议</h3>
                            {styleReport.evidence.length === 0 ? (
                              <p className="muted">没有可指出的具体证据段落。</p>
                            ) : (
                              <ul className="list-plain" aria-label="文风风险证据">
                                {styleReport.evidence.slice(0, 3).map((item, index) => (
                                  <li key={`${item.kind}-${String(index)}`} data-testid="style-risk-evidence" style={{ display: 'block' }}>
                                    <span>{item.label}</span>
                                    <span className="muted">「{item.quote}」</span>
                                    <span className="muted mono"> 人类基线分位 {String(Math.round(item.metric.percentile * 100))}%</span>
                                    <div>建议：{item.suggestion}</div>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                        {/* P0-3：与风险分并列的「像不像参考书」闭环；卡片自取数，不进本面板 props 契约。 */}
                        <StyleClosenessCard chapterId={detail?.chapter.id ?? ''} />
                        <p className="muted">本卡只读：不改正文、不拦截采纳与定稿。</p>
                      </div>
                    ),
                  },
                  {
                    id: 'pipeline',
                    label: '流水线',
                    content: (
                      <div className="stack">
                        <p className="muted">记忆官失败只降级、不阻断采纳；巡检只报不改。</p>
                        <h3>本章阶段</h3>
                        <ul className="list-plain" aria-label="本章阶段">
                          {(['memory', 'writer', 'auditor'] as const).map((role) => (
                            <li key={role} data-testid={`phase-${role}`}>
                              <span>{ROLE_LABELS[role]}</span>
                              <span className="mono">{phaseLabel(phases[role])}</span>
                            </li>
                          ))}
                        </ul>
                        {pipelineMeta === null ? null : (
                          <p className="muted" data-testid="pipeline-meta">
                            记忆 {String(pipelineMeta.memoryModel ?? '—')} · 主笔 {String(pipelineMeta.writerModel ?? '—')} · 巡检{' '}
                            {String(pipelineMeta.auditorModel ?? '—')}
                          </p>
                        )}

                        <h3>约束包</h3>
                        {bundleStatus === 'empty' ? (
                          <p className="muted" data-testid="bundle-empty">
                            本章还没有约束包：记忆官未绑定、未到频率，或本章尚未生成。主笔会使用本地上下文写作。
                          </p>
                        ) : null}
                        {bundleStatus === 'degraded' ? (
                          <p role="status" data-testid="bundle-degraded" style={{ color: 'var(--amber-ink)' }}>
                            记忆官已降级：本章用本地上下文写作，没有生成约束包；不影响成稿与采纳。
                          </p>
                        ) : null}
                        {bundle !== null && (bundleStatus === 'ok' || bundleStatus === 'stale') ? (
                          <div data-testid="bundle-summary">
                            <p className="mono">
                              hash {bundle.hash.slice(0, 8)}{' '}
                              {bundleStatus === 'stale' ? <span className="ui-badge ui-badge--off">已过期</span> : null}
                            </p>
                            <p className="muted">
                              mustKeep {bundle.mustKeep} 条 · mustNot {bundle.mustNot} 条 · 来自第 {bundle.chapterNo} 章
                            </p>
                            {bundleStatus === 'stale' ? (
                              <p style={{ color: 'var(--amber-ink)' }} data-testid="bundle-stale">
                                约束包来自第 {bundle.chapterNo} 章，当前是第 {String(detail?.chapter.chapterNo ?? '?')} 章 —— 已过期，建议在下方刷新记忆。
                              </p>
                            ) : null}
                          </div>
                        ) : null}

                        <h3>记忆文件</h3>
                        {memoryFile === null ? (
                          <p className="muted" data-testid="memory-empty">
                            还没有记忆文件：首次生成或手动刷新后出现（未绑定记忆官时不会上传）。
                          </p>
                        ) : (
                          <ul className="list-plain" aria-label="记忆文件">
                            <li><span>file-id</span><span className="mono">{memoryFile.fileId ?? '—'}</span></li>
                            <li>
                              <span>状态</span>
                              <span>
                                {memoryFile.stale ? '已过期 / 待重传' : '有效'}
                                {memoryFile.orphanFileIds.length > 0
                                  ? ` · 待清理 ${String(memoryFile.orphanFileIds.length)} 个`
                                  : ''}
                              </span>
                            </li>
                            {memoryFile.lastError === null ? null : (
                              <li><span>最近错误</span><span className="muted">{memoryFile.lastError}</span></li>
                            )}
                          </ul>
                        )}
                        <div className="row">
                          <Button size="sm" onClick={() => void refreshMemory()} disabled={memoryBusy}>
                            {memoryBusy ? '刷新中…' : '刷新记忆文件'}
                          </Button>
                          {memoryMsg === '' ? null : <span className="muted" data-testid="memory-msg">{memoryMsg}</span>}
                        </div>

                        <h3>巡检问题（跨章）</h3>
                        {fullbookIssues.length === 0 ? (
                          <p className="muted" data-testid="audit-empty">
                            暂无巡检问题：巡检默认每 N 章一次，可在设置里开启「采纳后自动巡检」或手动触发。
                          </p>
                        ) : (
                          <ul className="list-plain" aria-label="巡检问题">
                            {fullbookIssues.map((issue) => {
                              const chapter = chapters.find((item) => item.id === issue.chapterId);
                              const left = typeof issue.evidence.left === 'string' ? issue.evidence.left : '';
                              const right = typeof issue.evidence.right === 'string' ? issue.evidence.right : '';
                              return (
                                <li key={issue.id} data-testid="audit-issue">
                                  <span>
                                    {chapter === undefined ? '跨章' : `第 ${String(chapter.chapterNo)} 章`} · {issue.dimension} ·{' '}
                                    {issue.severity}
                                  </span>
                                  {issue.quote === null ? null : <span className="muted">「{issue.quote}」</span>}
                                  <span className="muted mono">依据：{left} ↔ {right}</span>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                        <p className="muted">巡检问题只提示，不阻断采纳与定稿。</p>
                      </div>
                    ),
                  },
                  {
                    id: 'cost',
                    label: '成本',
                    content: (
                      <div className="stack">
                        <h3>本章</h3>
                        <ul className="list-plain" aria-label="本章成本">
                          <li><span>合计</span><span className="mono">{yuan(typeof cost?.costMicro === 'string' ? cost.costMicro : undefined)}</span></li>
                          <li><span>输入 / 输出 tokens</span><span className="mono">{String(cost?.tokensIn ?? 0)} / {String(cost?.tokensOut ?? 0)}</span></li>
                          <li>
                            <span>缓存命中</span>
                            <span className="mono">{String(chapterCache.hitTokens ?? 0)} hit / {String(chapterCache.missTokens ?? 0)} miss</span>
                          </li>
                          {(['memory', 'writer', 'auditor'] as const).map((role) => (
                            <li key={role} data-testid={`chapter-cost-${role}`}>
                              <span>{ROLE_LABELS[role]}</span>
                              <span className="mono">{yuan(chapterRoles[role]?.costMicro)}</span>
                            </li>
                          ))}
                        </ul>
                        <h3>作品累计（usage_ledger）</h3>
                        {usage === null ? (
                          <p className="muted">暂无累计用量。</p>
                        ) : (
                          <ul className="list-plain" aria-label="作品累计成本">
                            <li><span>总成本</span><span className="mono">{yuan(usage.totals.costMicro)}</span></li>
                            {usage.byRole.map((row) => (
                              <li key={row.role}>
                                <span>{row.role === 'embedding' ? '嵌入' : ROLE_LABELS[row.role]}</span>
                                <span className="mono">{yuan(row.costMicro)} · {String(row.calls)} 次</span>
                              </li>
                            ))}
                            <li><span>缓存命中节省</span><span className="mono">{yuan(usage.cacheSavingsMicro)}</span></li>
                          </ul>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => { window.location.hash = '#/stats'; }}>打开统计看板</Button>
                      </div>
                    ),
                  },
                  {
                    id: 'context',
                    label: '上下文',
                    content: (
                      <div className="stack" data-testid="context-panel">
                        <p className="muted">
                          这一章最近一次主笔生成实际发出去了什么：段清单、进入条数、预算占比与裁剪记录；
                          段名白名单与设置页「会发送哪些内容」同源。
                        </p>
                        <div className="row" style={{ alignItems: 'center' }}>
                          <Button
                            size="sm"
                            variant="ghost"
                            data-testid="context-reload"
                            disabled={contextBusy}
                            onClick={() => setContextNonce((value) => value + 1)}
                          >
                            {contextBusy ? '读取中…' : '重新读取'}
                          </Button>
                          {contextError === '' ? null : (
                            <span role="alert" data-testid="context-error" style={{ color: 'var(--accent-ink)' }}>
                              {contextError}
                            </span>
                          )}
                        </div>
                        {contextBusy ? <Skeleton lines={4} label="正在读取发送清单" /> : null}
                        {!contextBusy && contextView === null && contextError === '' ? (
                          <p className="muted" data-testid="context-idle">还没有读取这一章的发送清单，点「重新读取」。</p>
                        ) : null}
                        {!contextBusy && contextView !== null && contextView.generation === null ? (
                          <p className="muted" data-testid="context-none">
                            这一章还没有主笔生成记录：发送清单是生成时写进生成记录的，生成一次之后这里就有内容了。
                          </p>
                        ) : null}
                        {!contextBusy && contextView?.generation != null ? (
                          <ContextManifestPanel
                            generation={contextView.generation}
                            view={buildContextView(contextView.manifest)}
                          />
                        ) : null}
                      </div>
                    ),
                  },
                  {
                    id: 'versions',
                    label: '历史版本',
                    content: (
                      <div className="stack" data-testid="version-panel">
                        <p className="muted">
                          这一章的每一次落盘都在版本链上（模型生成、人工修改、修订合并）。
                          回退只换「当前正文」的指针，不删任何版本；后续写过正文的章会被标待复核。
                        </p>
                        {versionsBusy ? <Skeleton lines={4} label="正在读取历史版本" /> : null}
                        {!versionsBusy && versions.length === 0 && versionsError === '' ? (
                          <p className="muted" data-testid="version-empty">还没有历史版本：本章生成或保存过一次正文之后就有内容了。</p>
                        ) : null}
                        {versionsError === '' ? null : (
                          <p role="alert" data-testid="version-error" style={{ color: 'var(--accent-ink)' }}>{versionsError}</p>
                        )}
                        {versionNotice === '' ? null : (
                          <p role="status" data-testid="version-notice" style={{ color: 'var(--accent-ink)' }}>{versionNotice}</p>
                        )}
                        {versions.length === 0 ? null : (
                          <ul className="list-plain" aria-label="历史版本">
                            {versions.map((version) => (
                              <li key={version.id} data-testid={`version-row-${String(version.versionNo)}`}>
                                <span>
                                  v{String(version.versionNo)} · {versionOriginLabel(version.origin)} · {String(version.wordCount)} 字
                                  {version.isCurrent ? <Badge tone="green">当前</Badge> : null}
                                  {version.isAdopted ? <Badge tone="accent">已定稿</Badge> : null}
                                </span>
                                <span className="row">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    data-testid={`version-preview-${String(version.versionNo)}`}
                                    onClick={() => void previewChapterVersion(version.id)}
                                  >
                                    查看
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    data-testid={`version-rollback-${String(version.versionNo)}`}
                                    disabled={version.isCurrent || rollingBackId !== ''}
                                    title={version.isCurrent ? '这一版就是当前正文' : '把当前正文换成这一版'}
                                    onClick={() => void rollbackToVersion(version)}
                                  >
                                    {rollingBackId === version.id ? '回退中…' : '回退到此版'}
                                  </Button>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {previewVersion === null ? null : (
                          <div className="stack" data-testid="version-preview">
                            <div className="row">
                              <strong>{`v${String(previewVersion.versionNo)} 正文预览`}</strong>
                              <Button size="sm" variant="ghost" data-testid="version-preview-close" onClick={() => setPreviewVersion(null)}>
                                收起
                              </Button>
                            </div>
                            <pre className="mono" style={{ whiteSpace: 'pre-wrap', maxHeight: '18rem', overflow: 'auto' }}>
                              {previewVersion.body}
                            </pre>
                          </div>
                        )}
                      </div>
                    ),
                  },
                ]}
              />
              </div>
            </details>
          </section>
          )}
    </>
  );
}
