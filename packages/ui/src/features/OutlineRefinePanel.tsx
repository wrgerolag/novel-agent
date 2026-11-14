/**
 * AI 修改与细化面板（Phase 1：同层级修订）。
 *
 * 修订结果仍是候选：采用才创建新的大纲草稿；放弃只把候选置 expired。
 * 页面不自动确认——L0/L1/L2 的确认门禁与下级失效语义沿用原有链路。
 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  api,
  ApiError,
  type OutlineCandidateBatchView,
  type OutlineCandidateChapterView,
  type OutlineCandidateView,
  type OutlineDetailView,
  type OutlineView,
} from '../api/client';
import { Button, Panel , Badge } from '../components';
import { useToast } from '../context';
import { formatOutlineField } from '../lib/outline-field-text';
import { diffOutline, type OutlineDiff } from '../lib/outline-diff';
import { inflightKey } from '../lib/inflight-task';
import { ReferencePicker } from './ReferencePicker';
import { useReferenceSelection } from './reference-selection';
import { useInflightTask } from './use-inflight-task';

type Level = 'L0' | 'L1' | 'L2';
type Mode = 'complete' | 'revise' | 'elaborate';
type Intent = 'refine' | 'expand';

const LEVELS: readonly Level[] = ['L0', 'L1', 'L2'];
const LEVEL_LABELS: Readonly<Record<Level, string>> = { L0: 'L0 总纲', L1: 'L1 卷纲', L2: 'L2 章纲' };
const MODE_LABELS: Readonly<Record<Mode, string>> = {
  complete: '只补全',
  revise: '按建议修改',
  elaborate: '修改并细化',
};
const L0_KEYS = new Set([
  'genre',
  'theme',
  'centralConflict',
  'ending',
  'pov',
  'pacing',
  'lengthTarget',
  'mainCharacters',
  'worldHook',
  'sellingPoint',
]);

function latestOf(items: readonly OutlineView[], level: Level): OutlineView | null {
  return (
    items
      .filter((item) => item.level === level && (item.status === 'draft' || item.status === 'confirmed'))
      .sort((left, right) => right.version - left.version)[0] ?? null
  );
}

function valueText(value: unknown): string {
  return formatOutlineField(value);
}

function statusLabel(status: 'added' | 'removed' | 'changed' | 'unchanged'): string {
  return status === 'added' ? '新增' : status === 'removed' ? '删除' : status === 'changed' ? '修改' : '未变';
}

function chapterLines(chapter: OutlineCandidateChapterView | null): string {
  if (chapter === null) return '—';
  return [
    chapter.title ?? '—',
    `事件：${valueText(chapter.events)}`,
    `钩子：${chapter.hook ?? '—'}`,
  ].join('；');
}

/**
 * 章纲对比表：默认 20 章、可展开全书。
 *
 * 以前硬截前 20 章——全书 200 章纲的修订只能看到十分之一，
 * 后面 180 章的改动等于盲改。
 */
function ChapterDiffTable({
  chapters,
}: {
  readonly chapters: OutlineDiff['chapters'];
}): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? chapters : chapters.slice(0, 20);
  return (
    <div className="stack">
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <caption className="visually-hidden">章纲对比</caption>
        <thead>
          <tr>
            <th scope="col" style={{ textAlign: 'left' }}>章</th>
            <th scope="col" style={{ textAlign: 'left' }}>状态</th>
            <th scope="col" style={{ textAlign: 'left' }}>原</th>
            <th scope="col" style={{ textAlign: 'left' }}>修订稿</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((chapter) => (
            <tr key={chapter.chapterNo} style={chapter.status !== 'unchanged' ? { background: 'var(--amber-weak)' } : undefined}>
              <td>{chapter.chapterNo} · {chapter.title}</td>
              <td>{statusLabel(chapter.status)}{chapter.changedFields.length > 0 ? `（${chapter.changedFields.join('/')}）` : ''}</td>
              <td>{chapterLines(chapter.before)}</td>
              <td>{chapterLines(chapter.after)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {chapters.length > 20 ? (
        <div className="row">
          <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)} data-testid="outline-diff-toggle">
            {expanded ? '收起' : `展开全部 ${String(chapters.length)} 章`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function DiffView({ diff }: { readonly diff: OutlineDiff }): ReactElement {
  if (diff.changedCount === 0) {
    return <p className="muted">没有检测到字段/卷/章级改动；可能模型只重写了措辞或输出与基线一致。</p>;
  }
  const fields = diff.fields.filter((field) => L0_KEYS.has(field.key) || field.changed);
  return (
    <div className="stack" data-testid="outline-refine-diff">
      {fields.length > 0 ? (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <caption className="visually-hidden">大纲字段对比</caption>
          <thead>
            <tr>
              <th scope="col" style={{ textAlign: 'left' }}>字段</th>
              <th scope="col" style={{ textAlign: 'left' }}>原</th>
              <th scope="col" style={{ textAlign: 'left' }}>修订稿</th>
            </tr>
          </thead>
          <tbody>
            {fields.map((field) => (
              <tr key={field.key} style={field.changed ? { background: 'var(--amber-weak)' } : undefined}>
                <td>{field.label}</td>
                <td>{valueText(field.before)}</td>
                <td>{valueText(field.after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {diff.volumes.length > 0 ? (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <caption className="visually-hidden">卷纲对比</caption>
          <thead>
            <tr>
              <th scope="col" style={{ textAlign: 'left' }}>卷</th>
              <th scope="col" style={{ textAlign: 'left' }}>状态</th>
              <th scope="col" style={{ textAlign: 'left' }}>原</th>
              <th scope="col" style={{ textAlign: 'left' }}>修订稿</th>
            </tr>
          </thead>
          <tbody>
            {diff.volumes.map((volume) => (
              <tr key={volume.no} style={volume.status !== 'unchanged' ? { background: 'var(--amber-weak)' } : undefined}>
                <td>第 {String(volume.no)} 卷 · {volume.title}</td>
                <td>{statusLabel(volume.status)}</td>
                <td>{valueText(volume.before?.['coreEvent'] ?? volume.before?.['goal'])}</td>
                <td>{valueText(volume.after?.['coreEvent'] ?? volume.after?.['goal'])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {diff.chapters.length > 0 ? (
        <ChapterDiffTable chapters={diff.chapters} />
      ) : null}
    </div>
  );
}

function ExpansionPreview({
  candidate,
  targetLevel,
}: {
  readonly candidate: OutlineCandidateView;
  readonly targetLevel: Level;
}): ReactElement {
  if (targetLevel === 'L1') {
    const volumes = Array.isArray(candidate.payload?.['volumes'])
      ? (candidate.payload?.['volumes'] as readonly Record<string, unknown>[])
      : [];
    if (volumes.length === 0) return <p className="muted">模型没有返回可读卷纲。</p>;
    return (
      <table style={{ width: '100%', borderCollapse: 'collapse' }} data-testid="outline-expand-preview">
        <caption className="visually-hidden">展开后的卷纲</caption>
        <thead>
          <tr>
            <th scope="col" style={{ textAlign: 'left' }}>卷</th>
            <th scope="col" style={{ textAlign: 'left' }}>核心事件</th>
            <th scope="col" style={{ textAlign: 'left' }}>章节范围</th>
            <th scope="col" style={{ textAlign: 'left' }}>卷目标</th>
          </tr>
        </thead>
        <tbody>
          {volumes.map((volume, index) => (
            <tr key={`${String(volume['no'] ?? index)}-${String(index)}`}>
              <td>第 {String(volume['no'] ?? index + 1)} 卷{typeof volume['title'] === 'string' ? ` · ${volume['title']}` : ''}</td>
              <td>{valueText(volume['coreEvent'])}</td>
              <td>
                {typeof volume['chapterFrom'] === 'number' && typeof volume['chapterTo'] === 'number'
                  ? `${String(volume['chapterFrom'])}–${String(volume['chapterTo'])}`
                  : '—'}
              </td>
              <td>{valueText(volume['goal'])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  if (candidate.chapters.length === 0) return <p className="muted">模型没有返回可读章纲。</p>;
  return <ExpansionChapterTable chapters={candidate.chapters} />;
}

/** 展开结果预览的章表：同样可展开全书（200 章纲不能只给人看前 20 章）。 */
function ExpansionChapterTable({
  chapters,
}: {
  readonly chapters: readonly OutlineCandidateChapterView[];
}): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? chapters : chapters.slice(0, 20);
  return (
    <div className="stack" data-testid="outline-expand-preview">
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <caption className="visually-hidden">展开后的章纲</caption>
        <thead>
          <tr>
            <th scope="col" style={{ textAlign: 'left' }}>章</th>
            <th scope="col" style={{ textAlign: 'left' }}>标题</th>
            <th scope="col" style={{ textAlign: 'left' }}>信息增量</th>
            <th scope="col" style={{ textAlign: 'left' }}>章末钩</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((chapter) => (
            <tr key={chapter.chapterNo}>
              <td>{chapter.chapterNo}</td>
              <td>{chapter.title ?? '—'}</td>
              <td>{chapter.infoGain ?? '—'}</td>
              <td>{chapter.hook ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {chapters.length > 20 ? (
        <div className="row">
          <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)} data-testid="outline-expand-toggle">
            {expanded ? '收起' : `展开全部 ${String(chapters.length)} 章`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function OutlineRefinePanel({
  workId,
  outlines,
  onAdopted,
}: {
  readonly workId: string;
  readonly outlines: readonly OutlineView[];
  readonly onAdopted?: () => void;
}): ReactElement {
  const { notify } = useToast();
  const [level, setLevel] = useState<Level>('L0');
  const [levelTouched, setLevelTouched] = useState(false);
  const [intent, setIntent] = useState<Intent>('refine');
  const [base, setBase] = useState<OutlineDetailView | null>(null);
  const [batch, setBatch] = useState<OutlineCandidateBatchView | null>(null);
  const [feedback, setFeedback] = useState('');
  const [mode, setMode] = useState<Mode>('elaborate');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  /** 长篇分批改纲（S-05）：本次会逐批改动的章号区间；单次调用时为空。 */
  const [batchSpans, setBatchSpans] = useState<readonly { startNo: number; endNo: number }[]>([]);
  const { refs, selectedRefIds, toggleRef } = useReferenceSelection(workId);

  const current = latestOf(outlines, level);
  const targetLevel: Level | null = current?.level === 'L0' ? 'L1' : current?.level === 'L1' ? 'L2' : null;
  const canExpand = current !== null && current.status === 'confirmed' && targetLevel !== null;
  const candidate: OutlineCandidateView | null = batch?.candidates[0] ?? null;
  const diff = useMemo(
    () =>
      intent === 'refine' && base !== null && candidate !== null
        ? diffOutline(base, candidate)
        : null,
    [base, candidate, intent],
  );
  const warnings = Array.isArray(batch?.source['warnings'])
    ? (batch.source['warnings'] as unknown[]).filter((item): item is string => typeof item === 'string')
    : [];
  const expansionCount =
    targetLevel === 'L1' && Array.isArray(candidate?.payload?.['volumes'])
      ? `${String((candidate?.payload?.['volumes'] as readonly unknown[]).length)} 卷`
      : `${String(candidate?.chapters.length ?? 0)} 章`;

  // 修订/展开的生成进度同样不放在本组件里：切页再回来要还在（与候选面板同一套口径）。
  const inflight = useInflightTask({
    key: inflightKey(`outline-${intent}`, workId, base?.id ?? 'none'),
    batch,
    onSettled: async (outcome) => {
      if (base === null) return;
      const latest =
        intent === 'expand'
          ? await api.getLatestOutlineExpansion(base.id).catch(() => null)
          : await api.getLatestOutlineRefinement(base.id).catch(() => null);
      if (latest !== null) setBatch(latest.batch);
      if (outcome === 'stopped') return;
      const action = intent === 'expand' ? '展开' : '修订';
      if (latest === null || latest.batch === null || latest.batch.candidates.length === 0) {
        setError(`${action}完成但没有可用结果，请调整建议后重试。`);
        setNotice('');
        return;
      }
      setError('');
      setNotice(
        intent === 'expand'
          ? `展开稿已生成（${targetLevel === null ? '' : LEVEL_LABELS[targetLevel]}）；查看后决定是否采用。`
          : `修订稿已生成（${MODE_LABELS[mode]}）；查看差异后决定是否采用。`,
      );
    },
  });
  const generating = inflight.busy;

  // 批次被新的一轮重写（taskId 非空且已有候选）时，上一轮的失败提示作废；
  // 只看「有候选」会误清：批次里可能是上一轮成功留下的结果，这一轮照样失败了。
  const refineTaskId = batch?.taskId ?? null;
  const refineCandidateCount = batch?.candidates.length ?? 0;
  useEffect(() => {
    if (refineTaskId !== null && refineCandidateCount > 0) inflight.dismissFailure();
  }, [refineTaskId, refineCandidateCount, inflight.dismissFailure]);

  useEffect(() => {
    if (levelTouched) return;
    setLevel(latestOf(outlines, 'L2') !== null ? 'L2' : latestOf(outlines, 'L1') !== null ? 'L1' : 'L0');
  }, [outlines, levelTouched]);

  useEffect(() => {
    if (intent === 'expand' && !canExpand) setIntent('refine');
  }, [canExpand, intent]);

  const load = useCallback(async (): Promise<void> => {
    if (current === null) {
      setBase(null);
      setBatch(null);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const detail = await api.getOutline(current.id);
      setBase(detail);
      const latest =
        intent === 'expand'
          ? await api.getLatestOutlineExpansion(current.id)
          : await api.getLatestOutlineRefinement(current.id);
      setBatch(latest.batch);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '大纲修订数据加载失败');
      setBase(null);
      setBatch(null);
    } finally {
      setLoading(false);
    }
  }, [current, intent]);

  useEffect(() => {
    void load();
  }, [load]);

  const changeLevel = (next: Level): void => {
    setLevelTouched(true);
    setLevel(next);
    setError('');
    setNotice('');
  };

  const changeIntent = (next: Intent): void => {
    setIntent(next);
    setBatch(null);
    setError('');
    setNotice('');
  };

  const generate = async (): Promise<void> => {
    if (base === null || busy || generating) return;
    if (intent === 'refine' && mode !== 'complete' && feedback.trim() === '') {
      setError('写一点修改建议：要改什么、往哪个方向细化。');
      return;
    }
    if (intent === 'expand' && !canExpand) {
      setError('展开到下一级前需先确认当前大纲。');
      return;
    }
    setError('');
    setNotice('');
    setBatchSpans([]);
    try {
      const started =
        intent === 'expand'
          ? await api.startOutlineExpansion(base.id, {
              feedback: feedback.trim(),
              refIds: selectedRefIds,
            })
          : await api.startOutlineRefinement(base.id, {
              feedback: feedback.trim(),
              mode,
              refIds: selectedRefIds,
            });
      // 分批改纲先告诉作者「这次会动哪几段」，跑起来之后也能对照进度看
      if ('batches' in started && Array.isArray(started.batches)) setBatchSpans(started.batches);
      // 挂上任务就返回：作者可以先去别的页面，回来仍显示「处理中」
      inflight.attach(started.taskId);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '生成候选失败');
    }
  };

  const adopt = async (): Promise<void> => {
    if (batch === null || candidate === null || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.selectOutlineCandidate(batch.id, candidate.ordinal);
      setBatch(result.batch);
      notify(intent === 'expand' ? '已采用展开稿' : '已采用修订稿', '已生成新大纲草稿；确认后才会生效');
      onAdopted?.();
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '采用候选失败');
    } finally {
      setBusy(false);
    }
  };

  const discard = async (): Promise<void> => {
    if (batch === null || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.discardOutlineCandidate(batch.id);
      setBatch(null);
      setNotice(intent === 'expand' ? '已放弃本次展开稿；当前大纲未改变。' : '已放弃本次修订稿；当前大纲未改变。');
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '放弃候选失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="AI 修改、细化与展开"
      actions={<Badge tone="accent">{LEVEL_LABELS[level]}</Badge>}
    >
      <div className="stack">
        <p className="muted">
          选一份当前大纲：修改当前级会生成一份修订候选；展开到下一级会把已确认的 L0 展开为 L1、L1 展开为 L2。
          两种结果都先预览，采用后才生成新草稿；放弃不会改动任何大纲。
        </p>
        <div className="row">
          <label htmlFor="outline-refine-level">当前层级</label>
          <select
            id="outline-refine-level"
            value={level}
            onChange={(event) => changeLevel(event.target.value as Level)}
          >
            {LEVELS.map((item) => (
              <option key={item} value={item} disabled={latestOf(outlines, item) === null}>
                {LEVEL_LABELS[item]}
              </option>
            ))}
          </select>
          <label htmlFor="outline-refine-intent">操作</label>
          <select
            id="outline-refine-intent"
            value={intent}
            onChange={(event) => changeIntent(event.target.value as Intent)}
            disabled={generating}
          >
            <option value="refine">修改当前级</option>
            <option value="expand" disabled={!canExpand}>
              {targetLevel === null ? '展开到下一级' : `展开到 ${LEVEL_LABELS[targetLevel]}`}
            </option>
          </select>
          {intent === 'refine' ? (
            <>
              <label htmlFor="outline-refine-mode">修改模式</label>
              <select
                id="outline-refine-mode"
                value={mode}
                onChange={(event) => setMode(event.target.value as Mode)}
                disabled={generating}
              >
                {(['complete', 'revise', 'elaborate'] as const).map((item) => (
                  <option key={item} value={item}>{MODE_LABELS[item]}</option>
                ))}
              </select>
            </>
          ) : (
            <span className="muted">
              从已确认的 {LEVEL_LABELS[level]} 展开到 {targetLevel === null ? '下一级' : LEVEL_LABELS[targetLevel]}
            </span>
          )}
          <span className="muted">
            {current === null
              ? '当前层级还没有大纲'
              : `当前 ${LEVEL_LABELS[level]} v${String(current.version)}（${current.status === 'confirmed' ? '已确认' : '草稿'}）`}
          </span>
        </div>

        <div className="field">
          <span>参考书（可多选）</span>
          <ReferencePicker refs={refs} selectedRefIds={selectedRefIds} onToggle={toggleRef} disabled={generating} />
          <p className="muted">默认选中参与融合且解析完成的书；本次{intent === 'expand' ? '展开' : '修订'}只读这些书的档案与片段。</p>
        </div>

        <div className="field">
          <label htmlFor="outline-refine-feedback">{intent === 'expand' ? '展开补充建议（可留空）' : '修改建议'}</label>
          <textarea
            id="outline-refine-feedback"
            rows={4}
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            placeholder={intent === 'expand' ? '例如：第一卷先把档案馆的规则交代清楚；第二卷再让反派浮出水面。' : '例如：第二卷节奏太拖，反派动机提前到第 8 章；每章补一个信息增量；章末钩要更硬。'}
            disabled={busy || current === null}
          />
          {intent === 'refine' && mode === 'complete' ? <p className="muted">只补全模式可以留空：只填缺失字段，不改已有内容。</p> : null}
        </div>

        <div className="row">
          <Button
            variant="primary"
            onClick={() => void generate()}
            disabled={busy || generating || loading || current === null}
            data-testid="outline-refine-generate"
          >
            {generating || busy ? (intent === 'expand' ? '展开中…' : '处理中…') : intent === 'expand' ? `展开到 ${targetLevel === null ? '下一级' : LEVEL_LABELS[targetLevel]}` : '生成修订稿'}
          </Button>
          {batch?.status === 'selected' ? <span className="muted">本{batch.kind === 'expand' ? '展开稿' : '修订稿'}已采用</span> : null}
        </div>

        {generating ? (
          <p role="status" className="muted" data-testid="outline-refine-progress">
            {`${inflight.progress === '' ? '处理中' : inflight.progress}；服务端在跑，切页或刷新都不会中断`}
          </p>
        ) : null}
        {inflight.failure !== '' ? (
          <p role="alert" style={{ color: 'var(--accent-ink)' }} data-testid="outline-refine-failure">
            {`上次${intent === 'expand' ? '展开' : '修订'}没有完成：${inflight.failure}。改建议后可以直接重试。`}
          </p>
        ) : null}

        {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
        {notice !== '' ? <p role="status" style={{ color: 'var(--green)' }}>{notice}</p> : null}
        {batchSpans.length > 1 ? (
          <p className="muted" data-testid="outline-refine-batches">
            {`本次分 ${String(batchSpans.length)} 批改纲：${batchSpans
              .slice(0, 4)
              .map((span) => `第 ${String(span.startNo)}–${String(span.endNo)} 章`)
              .join('、')}${batchSpans.length > 4 ? ` 等 ${String(batchSpans.length)} 段` : ''}；采用后仍只产生一个新版本，未涉及的章逐字不变。`}
          </p>
        ) : null}
        {loading ? <p className="muted">正在加载当前大纲…</p> : null}

        {batch === null || candidate === null ? null : (
          <Panel
            title={`${intent === 'expand' ? '展开候选' : '修订候选'} · ${candidate.angle}`}
            actions={
              <div className="row">
                <Badge tone={batch.status === 'selected' ? 'green' : 'amber'}>
                  {batch.status === 'selected'
                    ? '已采用'
                    : intent === 'expand'
                      ? `共 ${expansionCount}`
                      : `改动 ${String(diff?.changedCount ?? 0)} 处`}
                </Badge>
              </div>
            }
          >
            <div className="stack" data-testid="outline-refine-result">
              {warnings.length > 0 ? (
                <div style={{ borderLeft: '3px solid var(--amber)', paddingLeft: 10 }}>
                  <p className="muted">模型提示：</p>
                  <ul className="list-plain">
                    {warnings.map((warning) => <li key={warning}>{warning}</li>)}
                  </ul>
                </div>
              ) : null}
              {intent === 'expand' && targetLevel !== null ? (
                <ExpansionPreview candidate={candidate} targetLevel={targetLevel} />
              ) : diff === null ? (
                <p className="muted">正在计算差异…</p>
              ) : (
                <DiffView diff={diff} />
              )}
              <div className="row">
                <Button
                  variant="primary"
                  onClick={() => void adopt()}
                  disabled={busy || batch.status !== 'proposed'}
                  data-testid="outline-refine-adopt"
                >
                  {batch.status === 'selected' ? '已采用' : intent === 'expand' ? '采用展开稿' : '采用修订稿'}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => void discard()}
                  disabled={busy || batch.status !== 'proposed'}
                  data-testid="outline-refine-discard"
                >
                  放弃
                </Button>
              </div>
            </div>
          </Panel>
        )}
      </div>
    </Panel>
  );
}
