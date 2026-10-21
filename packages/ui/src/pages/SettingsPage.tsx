/**
 * 设置页（S1-UI-05）：模型 / 创作参数 / 提示词 / 数据。
 *
 * - 模型：chat/embedding 分别配置与连通性测试；Key 只在内存中用于测试，落库仅 last4；
 * - 参数：参考书 11 本拦截、6–10 本质量提示；保存走工作设置 API；
 * - 提示词：保存前调用服务端 PromptPurityGuard，命中片段按 span 高亮；
 * - 数据：出域确认 + 会发送内容清单（与 shared-types 的 manifest 段白名单同源）。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { CONTEXT_SEGMENT_KINDS } from '@novel/shared-types';
import {
  api,
  ApiError,
  type ModelConfigView,
  type WorkSettingsView,
} from '../api/client';
import { Button, Chip, Panel, Skeleton, Tabs } from '../components';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';

const SEGMENT_LABELS: Record<string, string> = {
  bible: '设定圣经（人物/世界观/时间线/伏笔）',
  outline: '当前章纲与相邻章纲',
  constraint: '记忆约束包（mustKeep / mustNot / 时间线）',
  summary: '近章摘要 / 卷级摘要',
  recall: '召回片段（混合检索）',
  reference: '参考书片段（≤12 条）',
  prompt: 'L1/L2/L4/L5 提示词核心',
  sample: 'L3 文风样本（2–5 段）',
  output_reserve: '输出预留（不发送给模型）',
};

interface ModelDraft {
  id: string;
  provider: string;
  baseUrl: string;
  model: string;
  key: string;
  keyLast4: string;
  status: string;
  latencyMs: number | null;
}

function defaultModel(): ModelDraft {
  return {
    id: '',
    provider: 'openai-compatible',
    baseUrl: '',
    model: '',
    key: '',
    keyLast4: '',
    status: '',
    latencyMs: null,
  };
}

function modelFromSettings(value: unknown, fallback: ModelDraft): ModelDraft {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fallback;
  const row = value as Record<string, unknown>;
  return {
    id: '',
    provider: typeof row.provider === 'string' ? row.provider : fallback.provider,
    baseUrl: typeof row.baseUrl === 'string' ? row.baseUrl : '',
    model: typeof row.model === 'string' ? row.model : '',
    key: '',
    keyLast4: typeof row.keyLast4 === 'string' ? row.keyLast4 : '',
    status: '',
    latencyMs: null,
  };
}

function HighlightedContent({
  content,
  violations,
}: {
  readonly content: string;
  readonly violations: readonly { span: [number, number] }[];
}): ReactElement {
  const spans = [...violations].sort((a, b) => a.span[0] - b.span[0]);
  const parts: ReactElement[] = [];
  let cursor = 0;
  for (const [index, violation] of spans.entries()) {
    const [start, end] = violation.span;
    if (start < cursor || end > content.length) continue;
    if (start > cursor) parts.push(<span key={`text-${String(index)}`}>{content.slice(cursor, start)}</span>);
    parts.push(<mark key={`mark-${String(index)}`}>{content.slice(start, end)}</mark>);
    cursor = end;
  }
  if (cursor < content.length) parts.push(<span key="tail">{content.slice(cursor)}</span>);
  return <pre className="mono" aria-label="提示词命中高亮" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{parts}</pre>;
}

export function SettingsPage(): ReactElement {
  const { notify } = useToast();
  const work = useResolvedWorkId();
  const [tab, setTab] = useState('models');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [chat, setChat] = useState<ModelDraft>(defaultModel);
  const [embedding, setEmbedding] = useState<ModelDraft>(defaultModel);

  const [exfiltrationAck, setExfiltrationAck] = useState(false);
  const [backupEncrypt, setBackupEncrypt] = useState(false);
  const [workSettings, setWorkSettings] = useState<WorkSettingsView | null>(null);
  const [refCount, setRefCount] = useState('3');
  const [strength, setStrength] = useState<'light' | 'medium' | 'heavy'>('medium');
  const [autonomy, setAutonomy] = useState<'step' | 'auto_after_outline' | 'checkpoint'>('auto_after_outline');
  const [autoRevise, setAutoRevise] = useState(true);
  const [paramError, setParamError] = useState('');

  const [promptLayer, setPromptLayer] = useState('L1');
  const [promptContent, setPromptContent] = useState('你是小说主笔，只写当前章节；保持人物、时间线与世界观一致。');
  const [violations, setViolations] = useState<readonly { ruleId: string; message: string; span: [number, number]; excerpt: string }[]>([]);
  const [promptError, setPromptError] = useState('');
  const [promptDrafts, setPromptDrafts] = useState<readonly Record<string, unknown>[]>([]);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError('');
    try {
      const global = await api.getSettings();
      setExfiltrationAck(global.exfiltrationAck === true);
      setBackupEncrypt(global['backup.encrypt'] === true);
      const models = typeof global.models === 'object' && global.models !== null ? (global.models as Record<string, unknown>) : {};
      setChat(modelFromSettings(models.chat, defaultModel()));
      setEmbedding(modelFromSettings(models.embedding, defaultModel()));
      const savedModels = await api
        .listModels()
        .catch(() => ({ items: [] as readonly ModelConfigView[] }));
      const pick = (kind: 'chat' | 'embedding'): ModelConfigView | undefined =>
        savedModels.items.find((item) => item.mode === 'byok' && item.kind === kind);
      const chatSaved = pick('chat');
      if (chatSaved !== undefined) {
        setChat({
          ...defaultModel(),
          id: chatSaved.id,
          provider: chatSaved.provider,
          baseUrl: chatSaved.baseUrl ?? '',
          model: chatSaved.modelName,
          keyLast4: chatSaved.keyLast4 ?? '',
          status: chatSaved.status === 'verified' ? '已验证' : '未验证',
        });
      }
      const embeddingSaved = pick('embedding');
      if (embeddingSaved !== undefined) {
        setEmbedding({
          ...defaultModel(),
          id: embeddingSaved.id,
          provider: embeddingSaved.provider,
          baseUrl: embeddingSaved.baseUrl ?? '',
          model: embeddingSaved.modelName,
          keyLast4: embeddingSaved.keyLast4 ?? '',
          status: embeddingSaved.status === 'verified' ? '已验证' : '未验证',
        });
      }
      setPromptDrafts(Array.isArray(global.promptDrafts) ? (global.promptDrafts as Record<string, unknown>[]) : []);
      if (work.id !== '') {
        const current = await api.getWorkSettings(work.id);
        setWorkSettings(current);
        setRefCount(String(current.refCount));
        setStrength(current.imitationStrength);
        setAutonomy(current.autonomyMode);
        setAutoRevise(current.autoRevise);
      }
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '设置加载失败');
    } finally {
      setLoading(false);
    }
  }, [work.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const testModel = async (kind: 'chat' | 'embedding'): Promise<void> => {
    const draft = kind === 'chat' ? chat : embedding;
    const setDraft = kind === 'chat' ? setChat : setEmbedding;
    if (draft.id !== '' && draft.key.trim() === '') {
      setDraft({ ...draft, status: '测试中…', latencyMs: null });
      try {
        const result = await api.testModelById(draft.id);
        setDraft({ ...draft, status: `连通正常（${String(result.latencyMs)}ms）`, latencyMs: result.latencyMs });
        notify('模型连通性正常', `${draft.model} · ${String(result.latencyMs)}ms`);
      } catch (catchError) {
        setDraft({ ...draft, status: catchError instanceof ApiError ? catchError.message : '测试失败', latencyMs: null });
      }
      return;
    }
    if (draft.baseUrl.trim() === '' || draft.model.trim() === '' || draft.key.trim() === '') {
      setDraft({ ...draft, status: '请填写 baseUrl / 模型名 / Key 后再测试', latencyMs: null });
      return;
    }
    setDraft({ ...draft, status: '测试中…', latencyMs: null });
    try {
      const result = await api.testModel({
        kind,
        provider: draft.provider,
        baseUrl: draft.baseUrl,
        model: draft.model,
        key: draft.key,
      });
      const last4 = draft.key.trim().slice(-4);
      setDraft({ ...draft, key: '', keyLast4: last4, status: '连通正常', latencyMs: result.latencyMs });
      notify('模型连通性正常', `${kind === 'chat' ? '对话' : '嵌入'}模型 ${draft.model} · ${String(result.latencyMs)}ms`);
    } catch (catchError) {
      setDraft({
        ...draft,
        status: catchError instanceof ApiError ? catchError.message : '测试失败',
        latencyMs: null,
      });
    }
  };

  const saveModels = async (): Promise<void> => {
    try {
      const drafts = { chat, embedding } as const;
      const saved: Partial<Record<'chat' | 'embedding', ModelConfigView>> = {};
      for (const kind of ['chat', 'embedding'] as const) {
        const draft = drafts[kind];
        // 未填写的类型跳过（允许只配对话模型或只配嵌入模型）
        if (draft.baseUrl.trim() === '' && draft.model.trim() === '') continue;
        if (draft.baseUrl.trim() === '' || draft.model.trim() === '') {
          throw new Error(`${kind === 'chat' ? '对话' : '嵌入'}模型需要同时填写 Base URL 与模型名`);
        }
        saved[kind] = await api.saveModel({
          mode: 'byok',
          provider: draft.provider.trim() === '' ? 'openai-compatible' : draft.provider.trim(),
          kind,
          modelName: draft.model.trim(),
          baseUrl: draft.baseUrl.trim(),
          ...(draft.key.trim() === '' ? {} : { key: draft.key.trim() }),
          ...(kind === 'chat'
            ? { capabilities: { context_len: 128000, file_reference: false } }
            : { capabilities: { dim: 1024 } }),
        });
      }
      const chatRecord = saved.chat;
      const embeddingRecord = saved.embedding;
      if (chatRecord !== undefined) {
        setChat((current) => ({ ...current, id: chatRecord.id, key: '', keyLast4: chatRecord.keyLast4 ?? '', status: '已保存' }));
      }
      if (embeddingRecord !== undefined) {
        setEmbedding((current) => ({ ...current, id: embeddingRecord.id, key: '', keyLast4: embeddingRecord.keyLast4 ?? '', status: '已保存' }));
      }
      await api.updateSettings({
        models: {
          chat: { provider: chatRecord?.provider ?? chat.provider, baseUrl: chat.baseUrl, model: chat.model, keyLast4: chatRecord?.keyLast4 ?? chat.keyLast4 },
          embedding: { provider: embeddingRecord?.provider ?? embedding.provider, baseUrl: embedding.baseUrl, model: embedding.model, keyLast4: embeddingRecord?.keyLast4 ?? embedding.keyLast4 },
        },
      });
      notify('模型设置已保存', 'Key 已加密存入本机 KeyVault，界面只显示后 4 位');
    } catch (catchError) {
      notify('保存失败', catchError instanceof ApiError ? catchError.message : catchError instanceof Error ? catchError.message : '请稍后重试', 'error');
    }
  };

  const removeModel = async (kind: 'chat' | 'embedding'): Promise<void> => {
    const draft = kind === 'chat' ? chat : embedding;
    const setDraft = kind === 'chat' ? setChat : setEmbedding;
    if (draft.id === '') return;
    try {
      await api.deleteModel(draft.id);
      setDraft({ ...defaultModel(), provider: draft.provider, baseUrl: draft.baseUrl, model: draft.model });
      notify('已删除模型', 'Key 已从 KeyVault 删除');
    } catch (catchError) {
      notify('删除失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const saveParams = useCallback(async (): Promise<void> => {
    const count = Number(refCount);
    if (!Number.isInteger(count) || count < 1) {
      setParamError('参考书数量必须是 1–10 的整数');
      return;
    }
    if (count > 10) {
      setParamError('最多 10 本参考书；第 11 本会被拦截');
      return;
    }
    setParamError('');
    if (work.id === '') {
      setParamError('请先在作品库选择或创建一个作品');
      return;
    }
    try {
      const result = await api.updateWorkSettings(work.id, {
        ref_count: count,
        imitationStrength: strength,
        autonomyMode: autonomy,
        auto_revise: autoRevise,
      });
      setWorkSettings(result.settings);
      notify('创作参数已保存', `参考书 ${String(count)} 本 · ${result.effectiveFrom}生效`);
    } catch (catchError) {
      setParamError(catchError instanceof ApiError ? catchError.message : '参数保存失败');
    }
  }, [refCount, strength, autonomy, autoRevise, work.id, notify]);

  const savePrompt = useCallback(async (): Promise<void> => {
    setPromptError('');
    setViolations([]);
    try {
      const result = await api.checkPrompt(promptLayer, promptContent);
      if (!result.ok) {
        setViolations(result.violations);
        setPromptError(`提示词未通过纯净检查：命中 ${String(result.violations.length)} 处审核/合规类指令`);
        return;
      }
      const next = [
        ...promptDrafts,
        { layer: promptLayer, content: promptContent, version: promptDrafts.length + 1, savedAt: new Date().toISOString() },
      ];
      await api.updateSettings({ promptDrafts: next });
      setPromptDrafts(next);
      notify('提示词已保存', `${promptLayer} 通过纯净检查（本地模板库）`);
    } catch (catchError) {
      setPromptError(catchError instanceof ApiError ? catchError.message : '提示词保存失败');
    }
  }, [promptLayer, promptContent, promptDrafts, notify]);

  const toggleAck = async (next: boolean): Promise<void> => {
    setExfiltrationAck(next);
    try {
      await api.updateSettings({ exfiltrationAck: next });
      notify(next ? '出域已确认' : '已撤销出域确认', next ? '模型调用前会携带确认状态' : '下次生成会被 409 拦截');
    } catch (catchError) {
      setExfiltrationAck(!next);
      notify('保存失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const commands = useMemo(
    () => [
      {
        id: 'settings.save',
        label: '保存当前设置',
        hint: tab === 'models' ? '模型（Key 只留后 4 位）' : tab === 'params' ? '创作参数' : tab === 'prompt' ? '提示词纯净检查' : '数据设置即时保存',
        run: () => {
          if (tab === 'models') void saveModels();
          else if (tab === 'params') void saveParams();
          else if (tab === 'prompt') void savePrompt();
        },
      },
    ],
    [tab, saveParams, savePrompt, saveModels],
  );
  usePageCommands(commands);

  const refWarning = Number(refCount) >= 6 && Number(refCount) <= 10
    ? '6–10 本参考书可能稀释本书文风，请确认质量影响；超过 10 本会被接口拦截。'
    : '';

  return (
    <div className="page" data-testid="page-settings">
      <header className="page-header">
        <div>
          <div className="kicker">SETTINGS</div>
          <h1>设置</h1>
          <p>模型 / 创作参数 / 提示词 / 数据；Key 仅显示后 4 位，提示词保存前必须通过纯净检查。</p>
        </div>
        <div className="row">
          {tab === 'models' ? <Button variant="primary" onClick={() => void saveModels()}>保存模型设置</Button> : null}
          {tab === 'params' ? <Button variant="primary" onClick={() => void saveParams()}>保存参数</Button> : null}
          {tab === 'prompt' ? <Button variant="primary" onClick={() => void savePrompt()}>保存模板</Button> : null}
        </div>
      </header>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
      {loading ? <Panel title="设置"><Skeleton lines={4} height={22} label="正在加载设置" /></Panel> : null}

      {!loading ? (
        <Panel title="设置分栏">
          <Tabs
            label="设置分类"
            activeId={tab}
            onChange={setTab}
            items={[
              {
                id: 'models',
                label: '模型',
                content: (
                  <div className="grid grid--2">
                    {(['chat', 'embedding'] as const).map((kind) => {
                      const draft = kind === 'chat' ? chat : embedding;
                      const setDraft = kind === 'chat' ? setChat : setEmbedding;
                      return (
                        <section key={kind} aria-label={kind === 'chat' ? '对话模型' : '嵌入模型'} className="stack">
                          <div className="spread">
                            <h3 style={{ fontFamily: 'var(--serif)' }}>{kind === 'chat' ? '对话模型（主笔/大纲）' : '嵌入模型（检索）'}</h3>
                            <Chip selected tone={draft.latencyMs === null ? 'amber' : 'green'}>
                              {draft.latencyMs === null ? '未测试' : `连通 ${String(draft.latencyMs)}ms`}
                            </Chip>
                          </div>
                          <div className="field">
                            <label htmlFor={`${kind}-provider`}>服务商</label>
                            <input id={`${kind}-provider`} value={draft.provider} onChange={(event) => setDraft({ ...draft, provider: event.target.value })} />
                          </div>
                          <div className="field">
                            <label htmlFor={`${kind}-base`}>Base URL</label>
                            <input id={`${kind}-base`} value={draft.baseUrl} placeholder="https://api.example.com/v1" onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} />
                          </div>
                          <div className="field">
                            <label htmlFor={`${kind}-model`}>模型名</label>
                            <input id={`${kind}-model`} value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })} />
                          </div>
                          <div className="field">
                            <label htmlFor={`${kind}-key`}>API Key</label>
                            <input
                              id={`${kind}-key`}
                              type="password"
                              value={draft.key}
                              autoComplete="off"
                              placeholder={draft.keyLast4 === '' ? '输入 Key（仅内存测试，不落库）' : `已保存 ••••••••${draft.keyLast4}`}
                              onChange={(event) => setDraft({ ...draft, key: event.target.value })}
                            />
                            <span className="muted mono">
                              {draft.keyLast4 === '' ? '尚未保存 Key' : `仅显示后 4 位：••••••••${draft.keyLast4}`}
                            </span>
                          </div>
                          <div className="row">
                            <Button onClick={() => void testModel(kind)}>测试连通性</Button>
                            {draft.id === '' ? null : (
                              <Button variant="ghost" onClick={() => void removeModel(kind)}>删除模型</Button>
                            )}
                            {draft.status === '' ? null : <span className="muted" role="status">{draft.status}</span>}
                          </div>
                          <p className="muted">Key 加密保存在本机 KeyVault（keys.enc），页面只显示后 4 位；删除模型会同时删除 Key。</p>
                        </section>
                      );
                    })}
                  </div>
                ),
              },
              {
                id: 'params',
                label: '创作参数',
                content: workSettings === null && work.id === '' ? (
                  <p>请先在作品库选择或创建作品，再设置创作参数。</p>
                ) : (
                  <div className="form-grid">
                    <div className="field">
                      <label htmlFor="ref-count">参考书数量（1–10）</label>
                      <input id="ref-count" type="number" min={1} max={10} value={refCount} onChange={(event) => setRefCount(event.target.value)} />
                      {refWarning === '' ? null : <span style={{ color: 'var(--amber)' }}>{refWarning}</span>}
                      {paramError === '' ? null : <span role="alert" style={{ color: 'var(--accent-ink)' }}>{paramError}</span>}
                    </div>
                    <div className="field">
                      <label htmlFor="imitation">仿写强度</label>
                      <select id="imitation" value={strength} onChange={(event) => setStrength(event.target.value as typeof strength)}>
                        <option value="light">轻（样本 2 段）</option>
                        <option value="medium">中（样本 3 段）</option>
                        <option value="heavy">重（样本 5 段）</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="autonomy">自主档位</label>
                      <select id="autonomy" value={autonomy} onChange={(event) => setAutonomy(event.target.value as typeof autonomy)}>
                        <option value="step">逐章确认</option>
                        <option value="auto_after_outline">大纲确认后全自动</option>
                        <option value="checkpoint">关键节点确认</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="auto-revise">自动修订</label>
                      <select id="auto-revise" value={autoRevise ? 'on' : 'off'} onChange={(event) => setAutoRevise(event.target.value === 'on')}>
                        <option value="on">开（只改语言不改剧情）</option>
                        <option value="off">关</option>
                      </select>
                    </div>
                  </div>
                ),
              },
              {
                id: 'prompt',
                label: '提示词',
                content: (
                  <div className="stack">
                    <div className="form-grid">
                      <div className="field">
                        <label htmlFor="prompt-layer">层级</label>
                        <select id="prompt-layer" value={promptLayer} onChange={(event) => setPromptLayer(event.target.value)}>
                          {['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7'].map((layer) => <option key={layer}>{layer}</option>)}
                        </select>
                      </div>
                    </div>
                    <div className="field">
                      <label htmlFor="prompt-content">模板内容</label>
                      <textarea id="prompt-content" rows={6} value={promptContent} onChange={(event) => setPromptContent(event.target.value)} />
                    </div>
                    {promptError === '' ? null : <p role="alert" style={{ color: 'var(--accent-ink)' }}>{promptError}</p>}
                    {violations.length === 0 ? null : (
                      <div className="stack">
                        <h3>命中片段</h3>
                        <HighlightedContent content={promptContent} violations={violations} />
                        <ul className="list-plain">
                          {violations.map((violation, index) => (
                            <li key={`${violation.ruleId}-${String(index)}`}><span>{violation.ruleId}</span><span className="muted">{violation.message}</span></li>
                          ))}
                        </ul>
                      </div>
                    )}
                    <p className="muted">保存前调用与服务端同一个 PromptPurityGuard；审核/合规类指令会被拦截（EX-17）。</p>
                    {promptDrafts.length === 0 ? null : <p className="muted">已保存模板草稿 {promptDrafts.length} 份（本地设置，后续接入提示词库）。</p>}
                  </div>
                ),
              },
              {
                id: 'data',
                label: '数据',
                content: (
                  <div className="stack">
                    <h3>会发送哪些内容</h3>
                    <ul className="list-plain" aria-label="会发送哪些内容">
                      {CONTEXT_SEGMENT_KINDS.map((kind) => (
                        <li key={kind} data-segment-kind={kind}>
                          <span>{SEGMENT_LABELS[kind] ?? kind}</span>
                          <span className="muted mono">{kind}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="muted">字段白名单来自 shared-types.CONTEXT_SEGMENT_KINDS，与 manifest.segments 同源。</p>
                    <div className="field">
                      <label htmlFor="exfiltration-ack">
                        <input
                          id="exfiltration-ack"
                          type="checkbox"
                          checked={exfiltrationAck}
                          onChange={(event) => void toggleAck(event.target.checked)}
                        />{' '}
                        我确认：上述内容会发送至当前配置的模型服务商
                      </label>
                    </div>
                    <div className="field">
                      <label htmlFor="backup-encrypt">
                        <input
                          id="backup-encrypt"
                          type="checkbox"
                          checked={backupEncrypt}
                          onChange={(event) => {
                            setBackupEncrypt(event.target.checked);
                            void api.updateSettings({ 'backup.encrypt': event.target.checked }).catch(() => setBackupEncrypt(!event.target.checked));
                          }}
                        />{' '}
                        备份加密（默认关闭；口令丢失=数据丢失）
                      </label>
                    </div>
                  </div>
                ),
              },
            ]}
          />
        </Panel>
      ) : null}
    </div>
  );
}
