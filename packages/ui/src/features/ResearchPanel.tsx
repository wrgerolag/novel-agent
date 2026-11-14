/**
 * 大纲查资料面板（FR-24）+ 核实模式（FR-24.1 二期）。
 *
 * 查资料：模型提查询 → 搜索取摘要 → 蒸馏简报 → 作者逐条裁决 → 采纳注入。
 * 核实：已确认章纲 → 抽现实断言 → 搜索取证 → 判一致/不一致/存疑 → 作者逐条
 * apply（记为待改参考）/ ignore（不采信）/ waive（声明有意虚构）。**不自动改纲**。
 *
 * 三个硬边界落在交互上：
 * - 手动触发，不自动烧配额；「查资料」「核实」按钮只在开关打开时可见可点；
 * - 未配置 Key 的提供商（tavily）触发入口禁用并说明，不假跑；
 * - 任何失败只给红字与重试入口，大纲候选生成永远不被它挡住（面板坏了大纲照常）。
 *
 * 嵌在 OutlineCandidatesPanel 顶部：向导第 5 步与大纲页共用该面板，一处嵌入两个入口。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import {
  api,
  ApiError,
  type ResearchBatchView,
  type ResearchProvidersView,
  type VerificationFindingView,
  type VerificationView,
  type WorkSettingsView,
} from '../api/client';
import { Badge, Button, Panel } from '../components';
import { useToast } from '../context';
import { inflightKey } from '../lib/inflight-task';
import { useInflightTask } from './use-inflight-task';

/** 作者手写查询词输入分隔：支持中英文逗号与换行。 */
function parseHandwritten(raw: string): string[] {
  return raw
    .split(/[,，\n]/u)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

const VERDICT_LABELS: Readonly<Record<VerificationFindingView['verdict'], string>> = {
  consistent: '一致',
  inconsistent: '不一致',
  unclear: '存疑',
};
const DECISION_LABELS: Readonly<Record<'apply' | 'ignore' | 'waive', string>> = {
  apply: '采纳待改',
  ignore: '不采信',
  waive: '有意虚构',
};

function BriefPreview({ batch }: { readonly batch: ResearchBatchView }): ReactElement {
  if (batch.brief === null) {
    return <p className="muted">简报还没蒸馏出来：任务结束后这里会显示分主题的事实清单。</p>;
  }
  const itemByIdx = new Map(batch.items.map((item) => [item.idx, item]));
  return (
    <div className="stack" data-testid="research-brief-preview">
      {batch.brief.topics.map((topic) => (
        <div key={topic.topic}>
          <strong>◆ {topic.topic}</strong>
          <ul className="list-plain">
            {topic.facts.map((fact, index) => (
              <li key={`${topic.topic}-${String(index)}`}>
                {fact.fact}
                {fact.contested === true ? <Badge tone="amber">有争议</Badge> : null}
                <span className="muted">
                  {' '}
                  {fact.sourceIdx.map((idx) => `[${String(idx + 1)}]`).join('')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <p className="muted">
        来源：
        {[...new Set(batch.brief.topics.flatMap((topic) => topic.facts.flatMap((fact) => [...fact.sourceIdx])))]
          .sort((a, b) => a - b)
          .map((idx) => {
            const item = itemByIdx.get(idx);
            return item === undefined ? null : (
              <a key={item.idx} href={item.url} target="_blank" rel="noopener noreferrer" style={{ marginRight: 12 }}>
                [{String(idx + 1)}] {item.title}
              </a>
            );
          })}
      </p>
    </div>
  );
}

/** 核实发现清单：断言 + 三态判定 + 证据 + 来源 + 作者裁决。 */
function FindingsList({
  verification,
  deciding,
  onDecide,
}: {
  readonly verification: VerificationView;
  readonly deciding: boolean;
  readonly onDecide: (assertionId: string, decision: 'apply' | 'ignore' | 'waive') => void;
}): ReactElement {
  const findings = verification.findings ?? [];
  const assertionById = new Map(verification.assertions.map((assertion) => [assertion.id, assertion]));
  const itemByIdx = new Map(verification.items.map((item) => [item.idx, item]));
  if (findings.length === 0) {
    return <p className="muted">还没有核实发现：任务完成后这里会逐条列出断言的核对结果。</p>;
  }
  return (
    <div className="stack" data-testid="verify-findings">
      {findings.map((finding) => {
        const assertion = assertionById.get(finding.assertionId);
        const verdictTone =
          finding.verdict === 'consistent' ? 'green' : finding.verdict === 'inconsistent' ? 'amber' : 'neutral';
        return (
          <div key={finding.assertionId} className="stack" style={{ borderBottom: '1px solid var(--border, #ddd)', paddingBottom: 8 }}>
            <div className="row" style={{ alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Badge tone={verdictTone}>{VERDICT_LABELS[finding.verdict]}</Badge>
              <strong>{assertion?.text ?? finding.assertionId}</strong>
            </div>
            <span className="muted">{finding.evidence}</span>
            <span className="muted" style={{ fontSize: 12 }}>
              来源：
              {finding.sourceIdx.map((idx) => {
                const item = itemByIdx.get(idx);
                return item === undefined ? null : (
                  <a key={idx} href={item.url} target="_blank" rel="noopener noreferrer" style={{ marginRight: 10 }}>
                    [{String(idx + 1)}] {item.title}
                  </a>
                );
              })}
            </span>
            <div className="row" style={{ gap: 6 }}>
              {(['apply', 'ignore', 'waive'] as const).map((decision) => (
                <Button
                  key={decision}
                  size="sm"
                  variant={finding.decision === decision ? 'primary' : 'ghost'}
                  disabled={deciding}
                  onClick={() => onDecide(finding.assertionId, decision)}
                  data-testid={`verify-decide-${finding.assertionId}-${decision}`}
                >
                  {DECISION_LABELS[decision]}
                  {finding.decision === decision ? '✓' : ''}
                </Button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function ResearchPanel({ workId }: { readonly workId: string }): ReactElement {
  const { notify } = useToast();
  const [settings, setSettings] = useState<WorkSettingsView | null>(null);
  const [providers, setProviders] = useState<ResearchProvidersView | null>(null);
  const [batch, setBatch] = useState<ResearchBatchView | null>(null);
  const [handwritten, setHandwritten] = useState('');
  const [suggestions, setSuggestions] = useState<readonly string[]>([]);
  const [deciding, setDeciding] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [expanded, setExpanded] = useState(false);
  // 核实模式（二期）
  const [verification, setVerification] = useState<VerificationView | null>(null);
  const [findingBusy, setFindingBusy] = useState(false);

  const enabled = settings?.researchEnabled === true;
  const provider = providers?.items.find((item) => item.provider === providers.selected) ?? null;
  /** 有 Key 档没配 Key：触发入口禁用并说明（不假跑，EX-28 在界面层的前置）。 */
  const keyMissing = provider !== null && provider.requiresKey && !provider.hasKey;
  const pending = batch !== null && batch.status === 'pending';

  const load = useCallback(async (): Promise<void> => {
    if (workId === '') return;
    const [settingsResult, researchResult, providersResult] = await Promise.all([
      api.getWorkSettings(workId).catch(() => null),
      api.getResearch(workId).catch(() => null),
      api.getResearchProviders().catch(() => null),
    ]);
    if (settingsResult !== null) setSettings(settingsResult);
    // `batch` 缺失按「还没有查资料批」处理：旧后端或代理兜底回来的空对象
    // 会让 `batch.status` 直接抛错，把整个大纲页带崩。
    if (researchResult !== null) setBatch(researchResult.batch ?? null);
    if (providersResult !== null) setProviders(providersResult);
  }, [workId]);

  const loadVerification = useCallback(async (): Promise<void> => {
    if (workId === '') return;
    const result = await api.getVerification(workId).catch(() => null);
    if (result !== null) setVerification(result.verification ?? null);
  }, [workId]);

  const inflight = useInflightTask({
    key: inflightKey('outline-research', workId, 'batch'),
    batch: null,
    onSettled: async (outcome) => {
      await load();
      if (outcome === 'stopped') return;
      setNotice('查资料完成：逐条核对来源后点「采纳」，采纳后大纲生成会带这份简报。');
    },
  });

  const verifyInflight = useInflightTask({
    key: inflightKey('outline-verify', workId, 'batch'),
    batch: null,
    onSettled: async (outcome) => {
      await loadVerification();
      if (outcome === 'stopped') return;
      setNotice('核实完成：逐条裁决（采纳待改 / 不采信 / 有意虚构）；不会自动改大纲。');
    },
  });

  // 刷新/切页回来时，若还有「没蒸出简报的 pending 批」，把它的任务接回进度轮询。
  // 只在「pending 且无简报」时接：任务已结束的批接回会重复结算（ settled 记账会挡住，但不值得冒）。
  const pendingTaskId =
    batch !== null && batch.status === 'pending' && batch.brief === null && typeof batch.taskId === 'string'
      ? batch.taskId
      : null;
  useEffect(() => {
    if (pendingTaskId !== null && pendingTaskId !== '') inflight.attach(pendingTaskId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在批的任务 id 变化时接回一次
  }, [pendingTaskId]);

  const pendingVerifyTaskId =
    verification !== null && verification.status === 'running' && verification.findings === null && typeof verification.taskId === 'string'
      ? verification.taskId
      : null;
  useEffect(() => {
    if (pendingVerifyTaskId !== null && pendingVerifyTaskId !== '') verifyInflight.attach(pendingVerifyTaskId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在核实批的任务 id 变化时接回一次
  }, [pendingVerifyTaskId]);

  useEffect(() => {
    void load();
    void loadVerification();
  }, [load, loadVerification]);

  // 建议查询：开关开着才拉（bible 实体 + 题材词，没有为空）
  useEffect(() => {
    if (!enabled || workId === '') return;
    void api
      .getResearchSuggestions(workId)
      .then((result) => setSuggestions(result.queries))
      .catch(() => setSuggestions([]));
  }, [enabled, workId]);

  const toggleEnabled = async (): Promise<void> => {
    setError('');
    try {
      const result = await api.updateWorkSettings(workId, { researchEnabled: !enabled });
      setSettings(result.settings);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '开关保存失败');
    }
  };

  const start = async (): Promise<void> => {
    if (inflight.busy || !enabled) return;
    setError('');
    setNotice('');
    try {
      const started = await api.startResearch(workId, { queries: parseHandwritten(handwritten) });
      inflight.attach(started.taskId);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '触发查资料失败');
    }
  };

  const appendSuggestion = (query: string): void => {
    setHandwritten((current) => (current.trim() === '' ? query : `${current}，${query}`));
  };

  const decide = async (idx: number, kept: boolean): Promise<void> => {
    if (batch === null || deciding || batch.status !== 'pending') return;
    setDeciding(true);
    const previous = batch;
    // 乐观更新：作者逐条过清单时不想等一次往返；失败回滚 + 红字（服务端是全有或全无事务）。
    setBatch({
      ...batch,
      items: batch.items.map((item) => (item.idx === idx ? { ...item, kept } : item)),
    });
    try {
      await api.decideResearchItems(batch.batchId, [{ idx, kept }]);
    } catch (catchError) {
      setBatch(previous);
      setError(catchError instanceof ApiError ? catchError.message : '裁决保存失败');
    } finally {
      setDeciding(false);
    }
  };

  const adopt = async (): Promise<void> => {
    if (batch === null || adopting || batch.status !== 'pending') return;
    setAdopting(true);
    setError('');
    try {
      await api.adoptResearch(batch.batchId);
      notify('简报已采纳', '下一次生成大纲候选/修订/展开时会注入这份材料');
      await load();
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '采纳失败');
    } finally {
      setAdopting(false);
    }
  };

  const startVerification = async (): Promise<void> => {
    if (verifyInflight.busy || !enabled) return;
    setError('');
    setNotice('');
    try {
      const started = await api.startVerification(workId);
      verifyInflight.attach(started.taskId);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '触发核实失败');
    }
  };

  const decideFinding = async (
    assertionId: string,
    decision: 'apply' | 'ignore' | 'waive',
  ): Promise<void> => {
    if (verification === null || findingBusy) return;
    setFindingBusy(true);
    const previous = verification;
    // 乐观更新 + 失败回滚（服务端全有或全无）。
    setVerification({
      ...verification,
      findings:
        verification.findings?.map((finding) =>
          finding.assertionId === assertionId ? { ...finding, decision } : finding,
        ) ?? null,
    });
    try {
      await api.decideVerificationFindings(verification.verificationId, [{ assertionId, decision }]);
    } catch (catchError) {
      setVerification(previous);
      setError(catchError instanceof ApiError ? catchError.message : '裁决保存失败');
    } finally {
      setFindingBusy(false);
    }
  };

  return (
    <Panel
      title="查资料辅助（可选）"
      actions={
        <label className="row" style={{ gap: 6, alignItems: 'center' }}>
          <input
            type="checkbox"
            checked={enabled}
            onChange={() => void toggleEnabled()}
            data-testid="research-enabled"
          />
          启用
        </label>
      }
    >
      {enabled ? (
        <div className="stack">
          <p className="muted">
            按你的创作需求搜索现实层资料（制度、器物、地理、职业流程等），蒸馏成简报；你逐条裁决后采纳，
            生成大纲候选时作为参考注入。只发送查询关键词，不发正文；
            <span data-testid="research-egress-note">查询关键词会发送至搜索服务商</span>。
          </p>
          <div className="row">
            <span className="muted">
              提供商：{provider?.label ?? providers?.selected ?? '未配置'}
              {provider !== null && provider.hasKey ? `（Key 尾号 ${provider.keyLast4 ?? '****'}）` : ''}
            </span>
            <input
              aria-label="作者手写查询词（可选，逗号分隔）"
              placeholder="手写查询词（可选，逗号分隔）"
              value={handwritten}
              onChange={(event) => setHandwritten(event.target.value)}
              disabled={inflight.busy}
              data-testid="research-handwritten"
            />
            <Button
              variant="primary"
              size="sm"
              onClick={() => void start()}
              disabled={inflight.busy || keyMissing}
              data-testid="research-start"
            >
              {inflight.busy ? '查资料中…' : '查资料'}
            </Button>
          </div>
          {suggestions.length > 0 ? (
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }} data-testid="research-suggestions">
              <span className="muted">设定建议：</span>
              {suggestions.map((query) => (
                <Button key={query} size="sm" variant="ghost" onClick={() => appendSuggestion(query)} disabled={inflight.busy}>
                  + {query}
                </Button>
              ))}
            </div>
          ) : null}
          {keyMissing ? (
            <p role="status" className="muted" data-testid="research-key-missing">
              当前提供商「{provider?.label}」需要 Key：去 设置 → 创作参数 的查资料卡片配置后即可使用；
              或在设置里切到免 Key 的 Bing。
            </p>
          ) : null}
          {inflight.busy ? (
            <p role="status" className="muted" data-testid="research-progress">
              {inflight.progress === '' ? '查资料中' : inflight.progress}；切页或刷新不会中断。
            </p>
          ) : null}
          {inflight.failure !== '' ? (
            <p role="alert" style={{ color: 'var(--accent-ink)' }} data-testid="research-failure">
              {`上次查资料没有完成：${inflight.failure}。大纲生成不受影响，可直接重试或换提供商。`}
            </p>
          ) : null}

          {batch !== null ? (
            <div className="stack">
              <div className="row" style={{ alignItems: 'center' }}>
                <Badge tone={batch.status === 'adopted' ? 'green' : batch.status === 'pending' ? 'amber' : 'neutral'}>
                  {batch.status === 'adopted' ? '已采纳' : batch.status === 'pending' ? '待裁决' : '已失效'}
                </Badge>
                <span className="muted">
                  {batch.queries.length > 0 ? `查询：${batch.queries.join(' / ')}` : '查询词生成中'}
                </span>
                {pending ? (
                  <Button size="sm" variant="primary" onClick={() => void adopt()} disabled={adopting || batch.brief === null} data-testid="research-adopt">
                    采纳简报
                  </Button>
                ) : null}
                {batch.status === 'adopted' ? (
                  <span className="muted">下一次大纲生成会注入这份简报</span>
                ) : null}
              </div>

              {batch.items.length > 0 ? (
                <div>
                  <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)} data-testid="research-items-toggle">
                    {expanded ? '收起来源清单' : `来源清单（${String(batch.items.length)} 条）`}
                  </Button>
                  {expanded ? (
                    <ul className="list-plain" data-testid="research-items">
                      {batch.items.map((item) => (
                        <li key={item.idx} className="row" style={{ alignItems: 'flex-start', gap: 8 }}>
                          <label className="row" style={{ gap: 4, alignItems: 'center' }}>
                            <input
                              type="checkbox"
                              checked={item.kept}
                              onChange={(event) => void decide(item.idx, event.target.checked)}
                              disabled={!pending || deciding}
                              data-testid={`research-item-${String(item.idx)}`}
                            />
                            保留
                          </label>
                          <span>
                            <a href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a>
                            <span className="muted">{` — ${item.snippet.slice(0, 120)}`}</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}

              <BriefPreview batch={batch} />
            </div>
          ) : (
            <p className="muted">还没有查资料记录。打开开关后点「查资料」开始。</p>
          )}

          {/* ── 核实模式（FR-24.1 二期）：不自动改纲，裁决纯标记 ── */}
          <div className="stack" data-testid="verify-section" style={{ borderTop: '1px solid var(--border, #ddd)', paddingTop: 8 }}>
            <div className="row" style={{ alignItems: 'center' }}>
              <strong>核实现实设定</strong>
              <span className="muted">从已确认章纲抽出现实断言，搜索取证并判定；不会自动改大纲。</span>
              <Button
                size="sm"
                onClick={() => void startVerification()}
                disabled={verifyInflight.busy || keyMissing}
                data-testid="verify-start"
              >
                {verifyInflight.busy ? '核实中…' : '核实现实设定'}
              </Button>
            </div>
            {verifyInflight.busy ? (
              <p role="status" className="muted" data-testid="verify-progress">
                {verifyInflight.progress === '' ? '核实中' : verifyInflight.progress}；切页或刷新不会中断。
              </p>
            ) : null}
            {verifyInflight.failure !== '' ? (
              <p role="alert" style={{ color: 'var(--accent-ink)' }} data-testid="verify-failure">
                {`上次核实没有完成：${verifyInflight.failure}。可直接重试。`}
              </p>
            ) : null}
            {verification !== null && verification.findings !== null ? (
              <FindingsList verification={verification} deciding={findingBusy} onDecide={(id, decision) => void decideFinding(id, decision)} />
            ) : null}
          </div>
        </div>
      ) : (
        <p className="muted">
          已关闭。打开后可按创作需求搜索现实层资料，蒸馏成简报供你裁决；不打开时大纲生成完全不受影响。
        </p>
      )}
      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
      {notice !== '' ? <p role="status" style={{ color: 'var(--green)' }}>{notice}</p> : null}
    </Panel>
  );
}
