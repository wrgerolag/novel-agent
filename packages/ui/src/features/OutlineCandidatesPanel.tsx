/**
 * 大纲候选面板（参考书 + 用户提示词 → N 份候选 → 采用一份）。
 *
 * 三件事分开：
 * - 生成只读参考书档案/片段 + 上一级已确认大纲，不写 outlines；
 * - 采用才创建 outlines 草稿（由服务端事务保证），其它候选留作对比；
 * - 候选不是「AI 文风审查」，不改变正文与采纳规则。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { OUTLINE_CANDIDATE_COUNT_DEFAULT, OUTLINE_CANDIDATE_COUNT_MAX, OUTLINE_CANDIDATE_COUNT_MIN } from '@novel/shared-types';
import {
  api,
  ApiError,
  type OutlineCandidateChapterView,
  type OutlineCandidateBatchView,
  type OutlineCandidateView,
  type OutlineView,
} from '../api/client';
import { Button, Panel , Badge } from '../components';
import { useToast } from '../context';
import { formatOutlineField } from '../lib/outline-field-text';
import { inflightKey } from '../lib/inflight-task';
import { ReferencePicker } from './ReferencePicker';
import { useReferenceSelection } from './reference-selection';
import { useInflightTask } from './use-inflight-task';
import { ResearchPanel } from './ResearchPanel';

type Level = 'L0' | 'L1' | 'L2';

const LEVELS: readonly Level[] = ['L0', 'L1', 'L2'];
const LEVEL_LABELS: Readonly<Record<Level, string>> = { L0: 'L0 总纲', L1: 'L1 卷纲', L2: 'L2 章纲' };
/** 候选数下拉：由 shared-types 的上下限生成，服务端改数这里不会落后（原来是写死 [2,3,4,5]）。 */
const COUNT_OPTIONS: readonly number[] = Array.from(
  { length: OUTLINE_CANDIDATE_COUNT_MAX - OUTLINE_CANDIDATE_COUNT_MIN + 1 },
  (_, index) => OUTLINE_CANDIDATE_COUNT_MIN + index,
);
const L0_FIELDS: readonly (readonly [string, string])[] = [
  ['genre', '题材'],
  ['theme', '主题'],
  ['centralConflict', '核心冲突'],
  ['ending', '结局'],
  ['pov', '叙事视角'],
  ['pacing', '节奏'],
  ['lengthTarget', '目标篇幅'],
  ['mainCharacters', '主要人物'],
  ['worldHook', '世界观钩子'],
  ['sellingPoint', '卖点'],
];

function hasConfirmed(outlines: readonly OutlineView[], level: Level): boolean {
  return outlines.some((item) => item.level === level && item.status === 'confirmed');
}

function candidateSummary(candidate: OutlineCandidateView): string {
  if (Array.isArray(candidate.payload?.['volumes'])) {
    return `${String(candidate.payload?.['volumes'].length)} 卷`;
  }
  if (candidate.chapters.length > 0) return `${String(candidate.chapters.length)} 章`;
  return '待查看';
}

/**
 * 章纲表：默认只铺前 8 章，可展开全书。
 *
 * 全书章纲 200 章上下，一次性全渲染不是问题（表格很轻），但预读时铺满一屏
 * 会把人压住；给一个明确的「展开全部 / 收起」，作者自己决定看多少。
 */
function CandidateChapters({ chapters }: { readonly chapters: readonly OutlineCandidateChapterView[] }): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? chapters : chapters.slice(0, 8);
  return (
    <div className="stack">
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <caption className="visually-hidden">候选章纲</caption>
        <thead>
          <tr>
            <th scope="col" style={{ textAlign: 'left' }}>章</th>
            <th scope="col" style={{ textAlign: 'left' }}>标题</th>
            <th scope="col" style={{ textAlign: 'left' }}>章末钩</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((chapter) => (
            <tr key={chapter.chapterNo}>
              <td>{chapter.chapterNo}</td>
              <td>{chapter.title ?? '—'}</td>
              <td>{chapter.hook ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {chapters.length > 8 ? (
        <div className="row">
          <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)} data-testid="candidate-chapters-toggle">
            {expanded ? '收起' : `展开全部 ${String(chapters.length)} 章`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function CandidateBody({ candidate }: { readonly candidate: OutlineCandidateView }): ReactElement {
  if (Array.isArray(candidate.payload?.['volumes'])) {
    const volumes = candidate.payload?.['volumes'] as readonly Record<string, unknown>[];
    return (
      <ul className="list-plain">
        {volumes.slice(0, 8).map((volume, index) => (
          <li key={`${String(volume['no'] ?? index)}-${String(index)}`}>
            <span>
              第 {String(volume['no'] ?? index + 1)} 卷
              {typeof volume['title'] === 'string' ? ` · ${volume['title']}` : ''}
            </span>
            <span className="muted">
              {typeof volume['chapterFrom'] === 'number' && typeof volume['chapterTo'] === 'number'
                ? ` 第 ${String(volume['chapterFrom'])}–${String(volume['chapterTo'])} 章`
                : ''}
              {typeof volume['coreEvent'] === 'string' ? ` · ${volume['coreEvent']}` : ''}
            </span>
          </li>
        ))}
      </ul>
    );
  }
  if (candidate.chapters.length > 0) {
    return <CandidateChapters chapters={candidate.chapters} />;
  }
  const payload = candidate.payload;
  if (payload === null) return <p className="muted">模型没有返回可读内容。</p>;
  return (
    <dl className="candidate-fields">
      {L0_FIELDS.map(([key, label]) => (
        <div key={key}>
          <dt>{label}</dt>
          <dd>{formatOutlineField(payload[key])}</dd>
        </div>
      ))}
    </dl>
  );
}

export function OutlineCandidatesPanel({
  workId,
  outlines,
  initialPrompt = '',
  onAdopted,
}: {
  readonly workId: string;
  readonly outlines: readonly OutlineView[];
  /** 新建向导把第 4 步的需求带进来当首填；用户改过之后不再覆盖。 */
  readonly initialPrompt?: string;
  readonly onAdopted?: () => void;
}): ReactElement {
  const { notify } = useToast();
  const [level, setLevel] = useState<Level>('L0');
  const [levelTouched, setLevelTouched] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [count, setCount] = useState<number>(OUTLINE_CANDIDATE_COUNT_DEFAULT);
  const { refs, selectedRefIds, toggleRef } = useReferenceSelection(workId);
  const [batch, setBatch] = useState<OutlineCandidateBatchView | null>(null);
  /** 「采用候选」是本地即时动作，与「生成」分开占用，免得生成中不能采用上一批。 */
  const [adopting, setAdopting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const busy = adopting;

  // 生成进度不放在本组件里：切页再回来、甚至整页刷新后都要能接上（详见 use-inflight-task）。
  const inflight = useInflightTask({
    key: inflightKey('outline-candidates', workId, level),
    batch,
    onSettled: async (outcome) => {
      const latest = await api
        .getLatestOutlineCandidateBatch(workId, level)
        .catch(() => null);
      if (latest !== null) setBatch(latest.batch);
      if (outcome === 'stopped') {
        setNotice('');
        return;
      }
      if (latest === null || latest.batch === null || latest.batch.candidates.length === 0) {
        setError('生成完成但没有可用候选，请调整提示词或参考书后重试。');
        setNotice('');
        return;
      }
      setError('');
      setNotice(`已生成 ${String(latest.batch.candidates.length)} 份候选；采用一份后进入大纲草稿。`);
    },
  });
  const generating = inflight.busy;

  const confirmedL0 = hasConfirmed(outlines, 'L0');
  const confirmedL1 = hasConfirmed(outlines, 'L1');
  const parentReady = level === 'L0' || (level === 'L1' ? confirmedL0 : confirmedL1);
  /**
   * 部分失败（3 份里只出 1 份）以前是静默的：批次只留成功的候选，另外两个角度为什么失败
   * 谁也看不到，只能一遍遍重试（2026-11-03 白折腾两轮）。服务端把 failures 写进批次 source，
   * 这里照实摆出来——「缺 pacing」和「JSON 少引号」是两回事，待遇也不同。
   */
  const partialFailures =
    batch !== null && batch.status === 'proposed' && Array.isArray(batch.source['failures'])
      ? (batch.source['failures'] as unknown[]).filter((item): item is string => typeof item === 'string')
      : [];

  /**
   * C5 多样性闸门：服务端生成完候选后会算两两相似度，太像的两案把警告写进 source.diversity。
   * 只是提示不是阻断——作者仍可以采用其中一份，但至少知道「角度指令没拉开差距」。
   */
  const diversityWarnings =
    batch !== null && typeof batch.source['diversity'] === 'object' && batch.source['diversity'] !== null
      ? ((batch.source['diversity'] as Record<string, unknown>)['warnings'] as unknown)
      : null;
  const diversityList = Array.isArray(diversityWarnings)
    ? diversityWarnings.filter((item): item is string => typeof item === 'string')
    : [];

  /**
   * 批次被「新的一轮」重写（taskId 非空且已有候选）时，上一轮的失败提示就该作废——
   * 重试很可能是在任务中心点的，本面板没走 attach，旧红字会一直留着
   * （2026-11-03 实际踩到：明明已生成 3 份还显示「上次生成没有完成」）。
   * 注意不能只看「有候选」：批次里可能是上一轮成功留下的候选，这一轮照样失败了。
   */
  const batchTaskId = batch?.taskId ?? null;
  const batchCandidateCount = batch?.candidates.length ?? 0;
  useEffect(() => {
    if (batchTaskId !== null && batchCandidateCount > 0) inflight.dismissFailure();
  }, [batchTaskId, batchCandidateCount, inflight.dismissFailure]);

  useEffect(() => {
    if (levelTouched) return;
    setLevel(!confirmedL0 ? 'L0' : !confirmedL1 ? 'L1' : 'L2');
  }, [confirmedL0, confirmedL1, levelTouched]);

  const loadBatch = useCallback(
    async (target: Level): Promise<void> => {
      if (workId === '') return;
      try {
        const result = await api.getLatestOutlineCandidateBatch(workId, target);
        setBatch(result.batch);
        if (result.batch !== null && result.batch.prompt.trim() !== '') {
          setPrompt((current) => (current.trim() === '' ? result.batch?.prompt ?? '' : current));
        }
      } catch {
        // 旧库/后端未就绪时不要让面板红屏；生成按钮仍可试。
        setBatch(null);
      }
    },
    [workId],
  );

  useEffect(() => {
    void loadBatch(level);
  }, [level, loadBatch]);

  useEffect(() => {
    const seed = initialPrompt.trim();
    if (seed === '') return;
    setPrompt((current) => (current.trim() === '' ? seed : current));
  }, [initialPrompt]);

  const generate = async (): Promise<void> => {
    if (generating || adopting) return;
    if (prompt.trim() === '') {
      setError('先写创作提示词：你希望这部书写什么、给谁看、最在意什么。');
      return;
    }
    setError('');
    setNotice('');
    try {
      const started = await api.startOutlineCandidates(workId, {
        level,
        count,
        prompt: prompt.trim(),
        refIds: selectedRefIds,
      });
      // 只挂上去，不等到底：作者可以立刻去别的页面，回来仍显示「生成中」。
      inflight.attach(started.taskId);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '生成候选失败');
    }
  };

  const adopt = async (candidate: OutlineCandidateView): Promise<void> => {
    if (batch === null || adopting) return;
    setAdopting(true);
    setError('');
    try {
      const result = await api.selectOutlineCandidate(batch.id, candidate.ordinal);
      setBatch(result.batch);
      notify('已采用候选', '已生成大纲草稿；确认后进入下一级');
      onAdopted?.();
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '采用候选失败');
    } finally {
      setAdopting(false);
    }
  };

  const changeLevel = (next: Level): void => {
    setLevelTouched(true);
    setLevel(next);
    setError('');
    setNotice('');
  };

  return (
    <Panel
      title="AI 生成候选大纲"
      actions={<Badge tone="accent">{LEVEL_LABELS[level]}</Badge>}
    >
      <div className="stack">
        {/* 查资料辅助（FR-24）：向导第 5 步与大纲页共用本面板，一处嵌入两个入口 */}
        <ResearchPanel workId={workId} />
        <p className="muted">
          读取参与融合的参考书档案与片段，按你的创作提示词生成多份结构不同的候选；
          采用一份后才会进入大纲版本链。
        </p>
        <div className="row">
          <label htmlFor="outline-candidate-level">生成层级</label>
          <select
            id="outline-candidate-level"
            value={level}
            onChange={(event) => changeLevel(event.target.value as Level)}
          >
            {LEVELS.map((item) => (
              <option
                key={item}
                value={item}
                disabled={item === 'L1' ? !confirmedL0 : item === 'L2' ? !confirmedL1 : false}
              >
                {LEVEL_LABELS[item]}
              </option>
            ))}
          </select>
          <label htmlFor="outline-candidate-count">候选数</label>
          <select
            id="outline-candidate-count"
            value={count}
            onChange={(event) => setCount(Number(event.target.value))}
          >
            {COUNT_OPTIONS.map((item) => (
              <option key={item} value={item}>{item} 份</option>
            ))}
          </select>
          <span className="muted">
            {selectedRefIds.length === 0
              ? '本次不使用参考书：只按提示词生成'
              : `本次使用 ${String(selectedRefIds.length)} 本参考书`}
          </span>
        </div>
        <div className="field">
          <span>参考书（可多选）</span>
          <ReferencePicker refs={refs} selectedRefIds={selectedRefIds} onToggle={toggleRef} />
          <p className="muted">默认选中参与融合且解析完成的书；取消勾选后本次生成不读取它。</p>
        </div>
        <div className="field">
          <label htmlFor="outline-candidate-prompt">创作提示词</label>
          <textarea
            id="outline-candidate-prompt"
            rows={4}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="例如：一个档案员发现自己的记忆被人存档并篡改；想要冷峻、慢热、章末有钩子的悬疑长篇。"
            disabled={generating}
          />
        </div>
        <div className="row">
          <Button
            variant="primary"
            onClick={() => void generate()}
            disabled={generating || busy || !parentReady}
            data-testid="outline-candidate-generate"
          >
            {generating ? '生成中…' : `生成 ${String(count)} 份候选`}
          </Button>
          {!parentReady ? (
            <span className="muted">先确认 {level === 'L1' ? 'L0' : 'L1'} 才能生成 {level}</span>
          ) : null}
          {batch !== null && batch.status === 'selected' ? (
            <span className="muted">本批已采用候选 {String(batch.selectedOrdinal)}</span>
          ) : null}
        </div>
        {generating ? (
          <p role="status" className="muted" data-testid="outline-candidate-progress">
            {`${inflight.progress === '' ? '生成中' : inflight.progress}；服务端在跑，切页或刷新都不会中断`}</p>
        ) : null}
        {inflight.failure !== '' ? (
          <p role="alert" style={{ color: 'var(--accent-ink)' }} data-testid="outline-candidate-failure">
            {`上次生成没有完成：${inflight.failure}。候选不会凭空丢，改提示词后可以直接重试。`}
          </p>
        ) : null}
        {partialFailures.length > 0 ? (
          <p role="status" className="muted" data-testid="outline-candidate-partial">
            {`本批成功 ${String(batch?.candidates.length ?? 0)} 份，另有 ${String(partialFailures.length)} 份失败：${partialFailures.join('；')}`}
          </p>
        ) : null}
        {diversityList.length > 0 ? (
          <ul className="muted" data-testid="outline-candidate-diversity" style={{ margin: 0, paddingLeft: 18 }}>
            {diversityList.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        ) : null}
        {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
        {notice !== '' ? <p role="status" style={{ color: 'var(--green)' }}>{notice}</p> : null}

        {batch === null || batch.candidates.length === 0 ? (
          <div className="empty-state" data-testid="outline-candidate-empty">
            <p>
              {generating
                ? '候选生成中：可以先去别的页面，回来还在这里。'
                : '还没有候选。写清提示词后点「生成候选」；参考书越多，结构参考越充分。'}
            </p>
          </div>
        ) : (
          <div className="grid grid--2" data-testid="outline-candidate-list">
            {batch.candidates.map((candidate) => (
              <Panel
                key={candidate.ordinal}
                title={`候选 ${String(candidate.ordinal)} · ${candidate.angle}`}
                actions={
                  batch.selectedOrdinal === candidate.ordinal ? (
                    <Badge tone="green">已采用</Badge>
                  ) : (
                    <span className="muted mono">{candidateSummary(candidate)}</span>
                  )
                }
              >
                <div className="stack">
                  <p className="muted">{candidate.angleDirective}</p>
                  <CandidateBody candidate={candidate} />
                  <div className="row">
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void adopt(candidate)}
                      disabled={busy || batch.status !== 'proposed'}
                      data-testid={`outline-candidate-adopt-${String(candidate.ordinal)}`}
                    >
                      {batch.selectedOrdinal === candidate.ordinal ? '已采用' : '采用此候选'}
                    </Button>
                  </div>
                </div>
              </Panel>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}