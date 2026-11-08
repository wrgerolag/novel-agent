/**
 * 大纲查资料面板（FR-24）：模型提查询 → 搜索取摘要 → 蒸馏简报 → 作者逐条裁决 → 采纳注入。
 *
 * 三个硬边界落在交互上：
 * - 手动触发，不自动烧配额；「查资料」按钮只在开关打开时可见可点；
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

export function ResearchPanel({ workId }: { readonly workId: string }): ReactElement {
  const { notify } = useToast();
  const [settings, setSettings] = useState<WorkSettingsView | null>(null);
  const [providers, setProviders] = useState<ResearchProvidersView | null>(null);
  const [batch, setBatch] = useState<ResearchBatchView | null>(null);
  const [handwritten, setHandwritten] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [expanded, setExpanded] = useState(false);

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
    if (researchResult !== null) setBatch(researchResult.batch);
    if (providersResult !== null) setProviders(providersResult);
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

  useEffect(() => {
    void load();
  }, [load]);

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
