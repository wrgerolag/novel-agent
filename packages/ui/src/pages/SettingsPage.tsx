/**
 * 设置页（S1-UI-05）：模型 / 创作参数 / 提示词 / 数据。
 *
 * - 模型：chat/embedding 分别配置与连通性测试；Key 只在内存中用于测试，落库仅 last4；
 * - 流水线（S2-AI-06）：记忆官/主笔/巡检官三角色绑定、记忆频率与巡检开关；
 * - 参数：参考书 11 本拦截、6–10 本质量提示；保存走工作设置 API；
 * - 提示词：保存前调用服务端 PromptPurityGuard，命中片段按 span 高亮；
 * - 数据：出域确认 + 会发送内容清单（与 shared-types 的 manifest 段白名单同源）。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  CONTEXT_SEGMENT_KINDS,
  EMBEDDING_TIMEOUT_MAX_MS,
  EMBEDDING_TIMEOUT_MIN_MS,
  RERANK_CANDIDATE_LIMIT_DEFAULT,
  RERANK_CANDIDATE_LIMIT_MAX,
  RERANK_CANDIDATE_LIMIT_MIN,
  RERANK_TIMEOUT_MAX_MS,
  RERANK_TIMEOUT_MIN_MS,
  RERANK_TIMEOUT_PER_CANDIDATE_MS,
  defaultEmbeddingTimeoutMs,
} from '@novel/shared-types';
import {
  api,
  ApiError,
  type AbTestView,
  type BackupView,
  type ChapterItem,
  type ModelConfigView,
  type PipelineView,
  type PromptTemplateView,
  type WorkSettingsView,
} from '../api/client';
import { Button, Chip, Panel, Skeleton, Tabs } from '../components';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import {
  CAPABILITY_BADGES,
  REQUIRED_CAPABILITIES,
  ROLE_LABELS,
  capabilityLabel,
  missingCapabilities,
} from '../lib/pipeline-capabilities';
import { diffLines, similarityOf } from '../lib/line-diff';

const BACKUP_KIND_LABEL: Record<string, string> = {
  manual: '手动备份',
  daily: '每日自动',
  pre_upgrade: '升级前',
  pre_delete: '删除前',
};

const SEGMENT_LABELS: Record<string, string> = {
  bible: '设定圣经（人物/世界观/时间线/伏笔）',
  outline: '当前章纲与相邻章纲',
  constraint: '记忆约束包（mustKeep / mustNot / 时间线）',
  previous_chapter: '上一章全文',
  future_plan: '后续计划边界（只作「不得提前」约束）',
  threads: '活跃叙事线索（伏笔/剧情线 ≤6）',
  summary: '近章摘要 / 卷级摘要',
  recall: '召回片段（混合检索）',
  reference: '参考书片段（≤12 条）',
  prompt: 'L1/L2/L4/L5 提示词核心',
  sample: 'L3 文风样本（2–5 段）',
  material: '灵感素材（作者精选，≤6 条，预算吃紧时先裁）',
  output_reserve: '输出预留（不发送给模型）',
};

/** 设置页的模型角色；`rerank` 是召回精排（可选，配了才生效）。 */
type ModelKindUi = 'chat' | 'embedding' | 'rerank';

const MODEL_KINDS: readonly ModelKindUi[] = ['chat', 'embedding', 'rerank'];

const MODEL_META: Record<ModelKindUi, { title: string; short: string; keyRequired: boolean; hint: string }> = {
  chat: {
    title: '对话模型（主笔/大纲）',
    short: '对话',
    keyRequired: true,
    hint: 'Key 加密保存在本机 KeyVault（keys.enc），页面只显示后 4 位；删除模型会同时删除 Key。',
  },
  embedding: {
    title: '嵌入模型（检索）',
    short: '嵌入',
    keyRequired: true,
    hint: '维度由库内列类型决定（2560），这里不用填；Key 只显示后 4 位。',
  },
  rerank: {
    title: '重排模型（召回精排，可选）',
    short: '重排',
    keyRequired: false,
    hint: '填一个 TEI / Cohere 兼容的 /rerank 服务地址即可；本地服务通常不需要 Key，留空也能保存。未配置或调用失败时自动回退到 RRF 顺序。',
  },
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
  /** 仅重排模型使用：送给 cross-encoder 的候选块数（12–100）。 */
  candidateLimit: string;
  /** 仅嵌入模型使用：单次嵌入请求超时（秒）。本地 CPU 一批 32 块实测 >60s。 */
  embedTimeoutSec: string;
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
    candidateLimit: String(RERANK_CANDIDATE_LIMIT_DEFAULT),
    embedTimeoutSec: '',
  };
}

function modelFromSettings(value: unknown, fallback: ModelDraft): ModelDraft {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fallback;
  const row = value as Record<string, unknown>;
  const capabilities =
    typeof row.capabilities === 'object' && row.capabilities !== null && !Array.isArray(row.capabilities)
      ? (row.capabilities as Record<string, unknown>)
      : {};
  const candidateLimit = capabilities.candidateLimit;
  const timeoutMs = capabilities.timeout_ms;
  return {
    id: '',
    provider: typeof row.provider === 'string' ? row.provider : fallback.provider,
    baseUrl: typeof row.baseUrl === 'string' ? row.baseUrl : '',
    model: typeof row.model === 'string' ? row.model : '',
    key: '',
    keyLast4: typeof row.keyLast4 === 'string' ? row.keyLast4 : '',
    status: '',
    latencyMs: null,
    candidateLimit:
      typeof candidateLimit === 'number' && Number.isFinite(candidateLimit)
        ? String(candidateLimit)
        : typeof candidateLimit === 'string' && candidateLimit.trim() !== ''
          ? candidateLimit
          : fallback.candidateLimit,
    embedTimeoutSec:
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 1000
        ? String(Math.round(timeoutMs / 1000))
        : fallback.embedTimeoutSec,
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


const EMPTY_PIPELINE_ROLE = {
  modelId: null,
  modelName: null,
  ready: false,
  missingCapabilities: [] as readonly string[],
};

/** 后端字段缺失或形状意外时兜底（设置页不能因配置接口异常白屏）。 */
function normalizePipelineView(raw: PipelineView): PipelineView {
  const cfg = raw.config ?? ({} as PipelineView['config']);
  return {
    config: {
      roles: cfg.roles ?? { memory: null, writer: null, auditor: null },
      mode: cfg.mode === 'per_chapter' ? 'per_chapter' : 'checkpoint',
      checkpointEvery: Number(cfg.checkpointEvery ?? 5),
      auditEvery: Number(cfg.auditEvery ?? 10),
      postAudit: cfg.postAudit === true,
      memoryCostCapMicro: String(cfg.memoryCostCapMicro ?? '300000'),
    },
    roles: {
      memory: raw.roles?.memory ?? EMPTY_PIPELINE_ROLE,
      writer: raw.roles?.writer ?? EMPTY_PIPELINE_ROLE,
      auditor: raw.roles?.auditor ?? EMPTY_PIPELINE_ROLE,
    },
    warnings: raw.warnings ?? [],
    memoryInterval: Number(raw.memoryInterval ?? 5),
    auditInterval: Number(raw.auditInterval ?? 10),
  };
}

export function SettingsPage(): ReactElement {
  const { notify } = useToast();
  const work = useResolvedWorkId();
  const [tab, setTab] = useState('models');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [chat, setChat] = useState<ModelDraft>(defaultModel);
  const [embedding, setEmbedding] = useState<ModelDraft>(defaultModel);
  const [rerank, setRerank] = useState<ModelDraft>(defaultModel);

  const [exfiltrationAck, setExfiltrationAck] = useState(false);
  const [backupEncrypt, setBackupEncrypt] = useState(false);
  /** 批次 7 补漏：备份列表 / 手动备份 / 恢复入口（此前只有 API，界面上看不到）。 */
  const [backups, setBackups] = useState<readonly BackupView[]>([]);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState('');
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [restoreTarget, setRestoreTarget] = useState<BackupView | null>(null);
  const [restoreConfirm, setRestoreConfirm] = useState('');
  const [workSettings, setWorkSettings] = useState<WorkSettingsView | null>(null);
  const [refCount, setRefCount] = useState('3');
  const [strength, setStrength] = useState<'light' | 'medium' | 'heavy'>('medium');
  const [autonomy, setAutonomy] = useState<'step' | 'auto_after_outline' | 'checkpoint'>('auto_after_outline');
  const [autoRevise, setAutoRevise] = useState(true);
  const [paramError, setParamError] = useState('');

  const [promptLayer, setPromptLayer] = useState<'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7'>('L1');
  const [prompts, setPrompts] = useState<readonly PromptTemplateView[]>([]);
  const [promptContent, setPromptContent] = useState('');
  const [violations, setViolations] = useState<readonly { ruleId: string; message: string; span: [number, number]; excerpt: string }[]>([]);
  const [promptError, setPromptError] = useState('');
  const [compareA, setCompareA] = useState('');
  const [compareB, setCompareB] = useState('');
  const [chapters, setChapters] = useState<readonly ChapterItem[]>([]);
  const [abChapterId, setAbChapterId] = useState('');
  const [abVersionA, setAbVersionA] = useState('');
  const [abVersionB, setAbVersionB] = useState('');
  const [abRunning, setAbRunning] = useState(false);
  const [abView, setAbView] = useState<AbTestView | null>(null);
  const [abMessage, setAbMessage] = useState('');

  // ── 多模型流水线（S2-AI-06；FR-22） ──
  const [pipeline, setPipeline] = useState<PipelineView | null>(null);
  const [pipelineError, setPipelineError] = useState('');
  const [chatModels, setChatModels] = useState<readonly ModelConfigView[]>([]);

  const loadPrompts = useCallback(async (workId: string): Promise<void> => {
    try {
      const [promptList, chapterList] = await Promise.all([
        api.listPrompts(workId),
        api.listAllChapters(workId).catch(() => [] as readonly ChapterItem[]),
      ]);
      setPrompts(promptList.items);
      setChapters(chapterList);
      setAbChapterId((current) => (current !== '' ? current : (chapterList[0]?.id ?? '')));
    } catch {
      setPrompts([]);
    }
  }, []);

  const loadPipeline = useCallback(async (workId: string): Promise<void> => {
    setPipelineError('');
    try {
      setPipeline(normalizePipelineView(await api.getPipeline(workId)));
    } catch {
      setPipeline(null);
    }
  }, []);

  const savePipeline = useCallback(async (): Promise<void> => {
    if (work.id === '' || pipeline === null) return;
    setPipelineError('');
    try {
      setPipeline(
        normalizePipelineView(
          await api.putPipeline(work.id, {
          roles: pipeline.config.roles,
          mode: pipeline.config.mode,
          checkpointEvery: pipeline.config.checkpointEvery,
          auditEvery: pipeline.config.auditEvery,
          postAudit: pipeline.config.postAudit,
              memoryCostCapYuan: Number(pipeline.config.memoryCostCapMicro) / 1e6,
            }),
        ),
      );
      notify('流水线已保存', '后续章节按新配置调用记忆官与巡检官', 'success');
    } catch (catchError) {
      setPipelineError(catchError instanceof ApiError ? catchError.message : '保存失败，请稍后重试');
    }
  }, [notify, pipeline, work.id]);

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
      setRerank(modelFromSettings(models.rerank, defaultModel()));
      const savedModels = await api
        .listModels()
        .catch(() => ({ items: [] as readonly ModelConfigView[] }));
      setChatModels(savedModels.items.filter((item) => item.kind === 'chat'));
      const pick = (kind: ModelKindUi): ModelConfigView | undefined =>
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
      const rerankSaved = pick('rerank');
      if (rerankSaved !== undefined) {
        setRerank({
          ...defaultModel(),
          id: rerankSaved.id,
          provider: rerankSaved.provider,
          baseUrl: rerankSaved.baseUrl ?? '',
          model: rerankSaved.modelName,
          keyLast4: rerankSaved.keyLast4 ?? '',
          status: rerankSaved.status === 'verified' ? '已验证' : '未验证',
        });
      }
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

  useEffect(() => {
    if (work.id === '') return;
    void loadPipeline(work.id);
    void loadPrompts(work.id);
  }, [loadPipeline, loadPrompts, work.id]);

  const draftOf = (kind: ModelKindUi): ModelDraft =>
    kind === 'chat' ? chat : kind === 'embedding' ? embedding : rerank;
  const setterOf = (kind: ModelKindUi): ((next: ModelDraft) => void) =>
    kind === 'chat' ? setChat : kind === 'embedding' ? setEmbedding : setRerank;

  const testModel = async (kind: ModelKindUi): Promise<void> => {
    const draft = draftOf(kind);
    const setDraft = setterOf(kind);
    const meta = MODEL_META[kind];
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
    // 重排服务（TEI / 自写 CrossEncoder）通常没有鉴权，Key 可以不填
    if (
      draft.baseUrl.trim() === '' ||
      draft.model.trim() === '' ||
      (meta.keyRequired && draft.key.trim() === '')
    ) {
      setDraft({
        ...draft,
        status: meta.keyRequired
          ? '请填写 baseUrl / 模型名 / Key 后再测试'
          : '请填写 baseUrl / 模型名后再测试',
        latencyMs: null,
      });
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
      notify('模型连通性正常', `${meta.short}模型 ${draft.model} · ${String(result.latencyMs)}ms`);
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
      const drafts = { chat, embedding, rerank } as const;
      const saved: Partial<Record<ModelKindUi, ModelConfigView>> = {};
      for (const kind of MODEL_KINDS) {
        const draft = drafts[kind];
        // 未填写的类型跳过（允许只配对话模型 / 只配嵌入 / 只配重排）
        if (draft.baseUrl.trim() === '' && draft.model.trim() === '') continue;
        if (draft.baseUrl.trim() === '' || draft.model.trim() === '') {
          throw new Error(`${MODEL_META[kind].short}模型需要同时填写 Base URL 与模型名`);
        }
        let rerankCandidates = RERANK_CANDIDATE_LIMIT_DEFAULT;
        if (kind === 'rerank') {
          rerankCandidates = Number(draft.candidateLimit.trim());
          if (
            !Number.isInteger(rerankCandidates) ||
            rerankCandidates < RERANK_CANDIDATE_LIMIT_MIN ||
            rerankCandidates > RERANK_CANDIDATE_LIMIT_MAX
          ) {
            throw new Error(
              `重排候选数必须是 ${String(RERANK_CANDIDATE_LIMIT_MIN)}–${String(RERANK_CANDIDATE_LIMIT_MAX)} 的整数`,
            );
          }
        }
        let embedTimeoutMs: number | null = null;
        if (kind === 'embedding') {
          const raw = draft.embedTimeoutSec.trim();
          if (raw === '') {
            // 留空 = 按地址自动：本地 300s、远端 60s
            embedTimeoutMs = defaultEmbeddingTimeoutMs(draft.baseUrl);
          } else {
            const seconds = Number(raw);
            if (!Number.isInteger(seconds) || seconds * 1000 < EMBEDDING_TIMEOUT_MIN_MS) {
              throw new Error(
                `嵌入超时至少 ${String(EMBEDDING_TIMEOUT_MIN_MS / 1000)} 秒（本地 CPU 一批 32 块实测 60–120s）`,
              );
            }
            embedTimeoutMs = Math.min(seconds * 1000, EMBEDDING_TIMEOUT_MAX_MS);
          }
        }
        saved[kind] = await api.saveModel({
          mode: 'byok',
          provider: draft.provider.trim() === '' ? 'openai-compatible' : draft.provider.trim(),
          kind,
          modelName: draft.model.trim(),
          baseUrl: draft.baseUrl.trim(),
          ...(draft.key.trim() === '' ? {} : { key: draft.key.trim() }),
          // 嵌入维度不在前端写死：装配侧以 chunk_vec 列类型（2560）为准，
          // 前端一旦写错（如 1024）会让提供者在装配阶段被静默降级。
          ...(kind === 'chat' ? { capabilities: { context_len: 128000, file_reference: false } } : {}),
          // 嵌入超时必须落库：本地模型一批 32 块 >60s，写死 60s 会让整本书卡在「解析完成但向量生成失败」
          ...(kind === 'embedding' && embedTimeoutMs !== null
            ? { capabilities: { timeout_ms: embedTimeoutMs } }
            : {}),
          // 重排超时随候选数给（0.6s/条，至少 15s）：CPU 实测 0.38s/条，
          // 固定 15s 会让默认 50 条（约 20s）必然超时并静默回退 RRF。
          ...(kind === 'rerank'
            ? {
                capabilities: {
                  timeout_ms: Math.min(
                    RERANK_TIMEOUT_MAX_MS,
                    Math.max(RERANK_TIMEOUT_MIN_MS, rerankCandidates * RERANK_TIMEOUT_PER_CANDIDATE_MS),
                  ),
                  candidateLimit: rerankCandidates,
                },
              }
            : {}),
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
      const rerankRecord = saved.rerank;
      if (rerankRecord !== undefined) {
        setRerank((current) => ({ ...current, id: rerankRecord.id, key: '', keyLast4: rerankRecord.keyLast4 ?? '', status: '已保存' }));
      }
      await api.updateSettings({
        models: {
          chat: { provider: chatRecord?.provider ?? chat.provider, baseUrl: chat.baseUrl, model: chat.model, keyLast4: chatRecord?.keyLast4 ?? chat.keyLast4 },
          embedding: { provider: embeddingRecord?.provider ?? embedding.provider, baseUrl: embedding.baseUrl, model: embedding.model, keyLast4: embeddingRecord?.keyLast4 ?? embedding.keyLast4 },
          rerank: { provider: rerankRecord?.provider ?? rerank.provider, baseUrl: rerank.baseUrl, model: rerank.model, keyLast4: rerankRecord?.keyLast4 ?? rerank.keyLast4 },
        },
      });
      notify('模型设置已保存', 'Key 已加密存入本机 KeyVault，界面只显示后 4 位');
    } catch (catchError) {
      notify('保存失败', catchError instanceof ApiError ? catchError.message : catchError instanceof Error ? catchError.message : '请稍后重试', 'error');
    }
  };

  const removeModel = async (kind: ModelKindUi): Promise<void> => {
    const draft = draftOf(kind);
    const setDraft = setterOf(kind);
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

  const selectedTemplate = useMemo(
    () => prompts.find((item) => item.layer === promptLayer) ?? null,
    [prompts, promptLayer],
  );

  useEffect(() => {
    const current = prompts.find((item) => item.layer === promptLayer);
    setPromptContent(current?.currentVersion?.content ?? '');
    setViolations([]);
    setPromptError('');
    setCompareA('');
    setCompareB('');
  }, [prompts, promptLayer]);

  useEffect(() => {
    const l4Versions = prompts.find((item) => item.layer === 'L4')?.versions ?? [];
    setAbVersionA(l4Versions[0]?.id ?? '');
    setAbVersionB(l4Versions[1]?.id ?? '');
  }, [prompts]);

  const versionOf = useCallback(
    (id: string) => selectedTemplate?.versions.find((version) => version.id === id) ?? null,
    [selectedTemplate],
  );

  const compareRows = useMemo(
    () =>
      compareA === '' || compareB === ''
        ? []
        : diffLines(versionOf(compareA)?.content ?? '', versionOf(compareB)?.content ?? ''),
    [compareA, compareB, versionOf],
  );

  const toggleCompare = (id: string): void => {
    if (compareA === id) {
      setCompareA('');
      return;
    }
    if (compareB === id) {
      setCompareB('');
      return;
    }
    if (compareA === '') {
      setCompareA(id);
      return;
    }
    setCompareB(id);
  };

  const savePrompt = useCallback(async (): Promise<void> => {
    setPromptError('');
    setViolations([]);
    if (selectedTemplate === null) {
      setPromptError('该层还没有模板，无法保存新版本');
      return;
    }
    try {
      await api.createPromptVersion(selectedTemplate.id, promptContent);
      await loadPrompts(work.id);
      notify('提示词已保存', `${promptLayer} 新版本已生效；后续章节使用新版本，历史章节仍关联旧版本`);
    } catch (catchError) {
      if (catchError instanceof ApiError && catchError.code === 'E_PROMPT_PURITY') {
        const detail = catchError.detail as
          | { violations?: { ruleId: string; message: string; span: [number, number]; excerpt?: string }[] }
          | undefined;
        setViolations(
          (detail?.violations ?? []).map((item) => ({
            ruleId: item.ruleId,
            message: item.message,
            span: item.span,
            excerpt: item.excerpt ?? '',
          })),
        );
        setPromptError(catchError.message);
        return;
      }
      setPromptError(catchError instanceof ApiError ? catchError.message : '提示词保存失败');
    }
  }, [selectedTemplate, promptContent, loadPrompts, work.id, notify, promptLayer]);

  const rollbackPromptVersion = async (versionId: string): Promise<void> => {
    if (selectedTemplate === null) return;
    try {
      await api.rollbackPrompt(selectedTemplate.id, versionId);
      await loadPrompts(work.id);
      notify('已回滚', `${promptLayer} 当前版本已切换；历史版本仍保留`);
    } catch (catchError) {
      setPromptError(catchError instanceof ApiError ? catchError.message : '回滚失败');
    }
  };

  const startAb = async (): Promise<void> => {
    if (abChapterId === '' || abVersionA === '' || abVersionB === '') {
      setAbMessage('请选择章节与两个 L4 版本');
      return;
    }
    if (abVersionA === abVersionB) {
      setAbMessage('两个版本必须不同');
      return;
    }
    setAbRunning(true);
    setAbView(null);
    setAbMessage('已提交 A/B 生成（两次，可能耗时较长）…');
    try {
      const started = await api.startAbTest(abChapterId, { versionA: abVersionA, versionB: abVersionB });
      const task = await api.waitForTask(started.taskId, { intervalMs: 600, timeoutMs: 240_000 });
      if (task.status !== 'completed') {
        throw new Error(task.errorCode ?? `A/B 任务未完成（${task.status}）`);
      }
      const view = await api.getAbTest(started.abTestId);
      setAbView(view);
      setAbMessage('A/B 生成完成：可并排对比并选用其一');
    } catch (catchError) {
      setAbMessage(catchError instanceof ApiError ? catchError.message : 'A/B 生成失败');
    } finally {
      setAbRunning(false);
    }
  };

  const chooseAb = async (chosen: 'a' | 'b'): Promise<void> => {
    if (abView === null) return;
    try {
      await api.chooseAbTest(abView.abTest.id, { chosen });
      setAbView({
        ...abView,
        abTest: { ...abView.abTest, chosen: chosen === 'b' },
      });
      notify(
        `已选用 ${chosen.toUpperCase()}`,
        `理由与选择已写入 prompt_ab_tests；所选版本已采纳为章节正文`,
      );
    } catch (catchError) {
      setAbMessage(catchError instanceof ApiError ? catchError.message : '选用失败');
    }
  };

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

  const loadBackups = useCallback(async (): Promise<void> => {
    setBackupBusy(true);
    setBackupError('');
    try {
      const { items } = await api.listBackups();
      setBackups(items);
    } catch (catchError) {
      setBackupError(catchError instanceof ApiError ? catchError.message : '备份列表读取失败');
    } finally {
      setBackupBusy(false);
    }
  }, []);

  const makeBackup = useCallback(async (encrypt: boolean): Promise<void> => {
    if (encrypt && backupPassphrase.trim() === '') {
      setBackupError('加密备份要先填口令；口令丢失等于数据丢失');
      return;
    }
    setBackupBusy(true);
    setBackupError('');
    try {
      await api.createBackup({
        kind: 'manual',
        label: '手动备份',
        ...(encrypt ? { encrypt: true, passphrase: backupPassphrase } : {}),
      });
      const { items } = await api.listBackups();
      setBackups(items);
      notify('备份完成', encrypt ? '加密备份已生成；口令请另行保存' : '已生成手动备份');
    } catch (catchError) {
      setBackupError(catchError instanceof ApiError ? catchError.message : '备份失败');
    } finally {
      setBackupBusy(false);
    }
  }, [backupPassphrase, notify]);

  const runRestore = useCallback(async (): Promise<void> => {
    if (restoreTarget === null || restoreConfirm !== '恢复') return;
    setBackupBusy(true);
    setBackupError('');
    try {
      await api.restoreBackup({
        backupId: restoreTarget.id,
        ...(backupPassphrase.trim() === '' ? {} : { passphrase: backupPassphrase }),
      });
      setRestoreTarget(null);
      setRestoreConfirm('');
      notify('恢复完成', '界面数据已按该备份替换，请重新打开作品确认');
      await loadBackups();
    } catch (catchError) {
      setBackupError(catchError instanceof ApiError ? catchError.message : '恢复失败（当前库未被改动）');
    } finally {
      setBackupBusy(false);
    }
  }, [backupPassphrase, loadBackups, notify, restoreConfirm, restoreTarget]);

  // 进「数据」Tab 才拉备份列表：首屏不为它多打一次接口
  useEffect(() => {
    if (tab === 'data') void loadBackups();
  }, [tab, loadBackups]);

  const commands = useMemo(
    () => [
      {
        id: 'settings.save',
        label: '保存当前设置',
        hint:
          tab === 'models'
            ? '模型（Key 只留后 4 位）'
            : tab === 'pipeline'
              ? '多模型流水线（记忆官/主笔/巡检官）'
              : tab === 'params'
                ? '创作参数'
                : tab === 'prompt'
                  ? '提示词纯净检查'
                  : '数据设置即时保存',
        run: () => {
          if (tab === 'models') void saveModels();
          else if (tab === 'pipeline') void savePipeline();
          else if (tab === 'params') void saveParams();
          else if (tab === 'prompt') void savePrompt();
        },
      },
    ],
    [tab, saveParams, savePipeline, savePrompt, saveModels],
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
          {tab === 'pipeline' ? <Button variant="primary" onClick={() => void savePipeline()}>保存流水线</Button> : null}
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
                    {MODEL_KINDS.map((kind) => {
                      const draft =
                        kind === 'chat' ? chat : kind === 'embedding' ? embedding : rerank;
                      const setDraft =
                        kind === 'chat' ? setChat : kind === 'embedding' ? setEmbedding : setRerank;
                      const meta = MODEL_META[kind];
                      return (
                        <section key={kind} aria-label={`${meta.short}模型`} className="stack">
                          <div className="spread">
                            <h3 style={{ fontFamily: 'var(--serif)' }}>{meta.title}</h3>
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
                            <input
                              id={`${kind}-base`}
                              value={draft.baseUrl}
                              placeholder={kind === 'rerank' ? 'http://127.0.0.1:8080' : 'https://api.example.com/v1'}
                              onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${kind}-model`}>模型名</label>
                            <input id={`${kind}-model`} value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })} />
                          </div>
                          {kind === 'rerank' ? (
                            <div className="field">
                              <label htmlFor="rerank-candidates">召回候选数</label>
                              <input
                                id="rerank-candidates"
                                type="number"
                                min={RERANK_CANDIDATE_LIMIT_MIN}
                                max={RERANK_CANDIDATE_LIMIT_MAX}
                                step={1}
                                value={draft.candidateLimit}
                                onChange={(event) => setDraft({ ...draft, candidateLimit: event.target.value })}
                              />
                              <span className="muted">
                                送进重排的块数（{RERANK_CANDIDATE_LIMIT_MIN}–{RERANK_CANDIDATE_LIMIT_MAX}）。CPU
                                实测 50≈49s/查询、30≈30s、20≈20s；越大越准也越慢。
                              </span>
                            </div>
                          ) : null}
                          {kind === 'embedding' ? (
                            <div className="field">
                              <label htmlFor="embedding-timeout">嵌入超时（秒）</label>
                              <input
                                id="embedding-timeout"
                                type="number"
                                min={EMBEDDING_TIMEOUT_MIN_MS / 1000}
                                max={EMBEDDING_TIMEOUT_MAX_MS / 1000}
                                step={1}
                                value={draft.embedTimeoutSec}
                                placeholder={String(
                                  Math.round(defaultEmbeddingTimeoutMs(draft.baseUrl) / 1000),
                                )}
                                onChange={(event) => setDraft({ ...draft, embedTimeoutSec: event.target.value })}
                              />
                              <span className="muted">
                                留空按地址自动：本机 300 秒、远端 60 秒。本地 CPU 模型一批 32 块实测
                                60–120 秒，写死 60 秒会让整本书停在「解析完成但向量生成失败」。
                              </span>
                            </div>
                          ) : null}
                          <div className="field">
                            <label htmlFor={`${kind}-key`}>API Key</label>
                            <input
                              id={`${kind}-key`}
                              type="password"
                              value={draft.key}
                              autoComplete="off"
                              placeholder={
                                meta.keyRequired
                                  ? draft.keyLast4 === ''
                                    ? '输入 Key（仅内存测试，不落库）'
                                    : `已保存 ••••••••${draft.keyLast4}`
                                  : '本地服务可留空'
                              }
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
                          <p className="muted">{meta.hint}</p>
                        </section>
                      );
                    })}
                  </div>
                ),
              },
              {
                id: 'pipeline',
                label: '流水线',
                content: work.id === '' ? (
                  <p>请先在作品库选择或创建作品，再配置流水线。</p>
                ) : pipeline === null ? (
                  <Skeleton lines={3} height={20} label="正在加载流水线配置" />
                ) : (
                  <div className="stack">
                    <div className="form-grid">
                      {(['memory', 'writer', 'auditor'] as const).map((role) => {
                        const label = ROLE_LABELS[role];
                        const hint = role === 'memory' ? '长上下文 + 文件引用' : role === 'writer' ? '流式写作' : '全书语义巡检';
                        const view = pipeline.roles[role];
                        const selected = chatModels.find((item) => item.id === view.modelId);
                        const selectedMissing = selected === undefined ? [] : missingCapabilities(role, selected.capabilities);
                        return (
                          <div className="panel" key={role} data-testid={`role-card-${role}`}>
                            <h3>
                              {label}
                              <span className="muted"> · {hint}</span>
                            </h3>
                            <div className="field">
                              <label htmlFor={`pipeline-${role}`}>模型</label>
                              <select
                                id={`pipeline-${role}`}
                                value={pipeline.config.roles[role] ?? ''}
                                onChange={(event) =>
                                  setPipeline({
                                    ...pipeline,
                                    config: {
                                      ...pipeline.config,
                                      roles: { ...pipeline.config.roles, [role]: event.target.value === '' ? null : event.target.value },
                                    },
                                  })
                                }
                              >
                                <option value="">未绑定（只用主笔）</option>
                                {chatModels.map((item) => {
                                  const missing = missingCapabilities(role, item.capabilities);
                                  return (
                                    <option key={item.id} value={item.id} disabled={missing.length > 0}>
                                      {item.modelName}（{item.provider}）
                                      {missing.length === 0 ? '' : ` — 缺 ${missing.map(capabilityLabel).join(' / ')}`}
                                    </option>
                                  );
                                })}
                              </select>
                            </div>
                            <div className="row" aria-label={`${label}能力位`}>
                              {CAPABILITY_BADGES.map((badge) => {
                                const on = selected?.capabilities?.[badge.key] === true;
                                const required = REQUIRED_CAPABILITIES[role].includes(badge.key);
                                return (
                                  <span
                                    key={badge.key}
                                    className={`ui-badge${on ? ' ui-badge--on' : required ? ' ui-badge--off' : ''}`}
                                  >
                                    {badge.label}
                                  </span>
                                );
                              })}
                            </div>
                            {view.modelId === null ? (
                              <span className="muted">
                                {role === 'memory'
                                  ? '未绑定：记忆官不参与，主笔用本地上下文'
                                  : role === 'auditor'
                                    ? '未绑定：不自动巡检'
                                    : '未绑定：没有主笔无法生成'}
                              </span>
                            ) : selectedMissing.length > 0 ? (
                              <span style={{ color: 'var(--amber)' }}>
                                缺少必需能力：{selectedMissing.map(capabilityLabel).join('、')}（保存会被拒绝）
                              </span>
                            ) : (
                              <span className="muted">已就绪：{view.modelName ?? ''}</span>
                            )}
                          </div>
                        );
                      })}
                      <div className="field">
                        <label htmlFor="pipeline-mode">记忆频率</label>
                        <select
                          id="pipeline-mode"
                          value={pipeline.config.mode}
                          onChange={(event) =>
                            setPipeline({
                              ...pipeline,
                              config: { ...pipeline.config, mode: event.target.value === 'per_chapter' ? 'per_chapter' : 'checkpoint' },
                            })
                          }
                        >
                          <option value="per_chapter">逐章调用</option>
                          <option value="checkpoint">按 checkpoint 间隔</option>
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor="pipeline-checkpoint">checkpoint 间隔（章）</label>
                        <input
                          id="pipeline-checkpoint"
                          type="number"
                          min={2}
                          max={50}
                          value={pipeline.config.checkpointEvery}
                          onChange={(event) =>
                            setPipeline({
                              ...pipeline,
                              config: { ...pipeline.config, checkpointEvery: Number(event.target.value) },
                            })
                          }
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="pipeline-audit">巡检间隔（章）</label>
                        <input
                          id="pipeline-audit"
                          type="number"
                          min={1}
                          max={50}
                          value={pipeline.config.auditEvery}
                          onChange={(event) =>
                            setPipeline({
                              ...pipeline,
                              config: { ...pipeline.config, auditEvery: Number(event.target.value) },
                            })
                          }
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="pipeline-post-audit">采纳后自动巡检</label>
                        <select
                          id="pipeline-post-audit"
                          value={pipeline.config.postAudit ? 'on' : 'off'}
                          onChange={(event) =>
                            setPipeline({
                              ...pipeline,
                              config: { ...pipeline.config, postAudit: event.target.value === 'on' },
                            })
                          }
                        >
                          <option value="on">开</option>
                          <option value="off">关（仅手动巡检）</option>
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor="pipeline-cap">记忆官单次成本上限（元）</label>
                        <input
                          id="pipeline-cap"
                          type="number"
                          min={0}
                          step={0.01}
                          value={Number(pipeline.config.memoryCostCapMicro) / 1e6}
                          onChange={(event) =>
                            setPipeline({
                              ...pipeline,
                              config: {
                                ...pipeline.config,
                                memoryCostCapMicro: String(Math.round(Number(event.target.value) * 1e6)),
                              },
                            })
                          }
                        />
                      </div>
                    </div>
                    {pipelineError === '' ? null : <p role="alert" style={{ color: 'var(--accent-ink)' }}>{pipelineError}</p>}
                    {pipeline.warnings.length === 0 ? null : (
                      <ul className="list-plain" aria-label="流水线告警">
                        {pipeline.warnings.map((warning) => (
                          <li key={warning}><span style={{ color: 'var(--amber)' }}>{warning}</span></li>
                        ))}
                      </ul>
                    )}
                    <p className="muted">
                      记忆官与巡检官失败只会降级为提示（主笔用本地上下文继续），不会让章节失败；用量按角色分别记账，可在成本看板查看。
                    </p>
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
                    <div className="field">
                      <label htmlFor="prompt-layer">层级（L1–L7）</label>
                      <select
                        id="prompt-layer"
                        aria-label="提示词层级"
                        value={promptLayer}
                        onChange={(event) =>
                          setPromptLayer(event.target.value as 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7')
                        }
                      >
                        {(['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7'] as const).map((layer) => {
                          const template = prompts.find((item) => item.layer === layer);
                          return (
                            <option key={layer} value={layer}>
                              {layer}
                              {template === undefined
                                ? ' · 未配置模板'
                                : ` · 当前 v${String(template.currentVersion?.versionNo ?? '?')}（${String(template.versions.length)} 个版本）`}
                            </option>
                          );
                        })}
                      </select>
                    </div>

                    {selectedTemplate === null ? (
                      <p className="muted" data-testid="prompt-empty">
                        该层还没有模板：新建模板后即可管理版本（L1/L2/L3/L4/L5/L6/L7 默认已播种占位模板）。
                      </p>
                    ) : (
                      <>
                        <div className="field">
                          <label htmlFor="prompt-content">
                            模板内容（当前 v{String(selectedTemplate.currentVersion?.versionNo ?? '?')}，保存即生成新版本）
                          </label>
                          <textarea
                            id="prompt-content"
                            aria-label="模板内容"
                            rows={8}
                            value={promptContent}
                            onChange={(event) => setPromptContent(event.target.value)}
                          />
                        </div>
                        {violations.length > 0 ? (
                          <div className="stack" data-testid="purity-block">
                            <p role="alert" style={{ color: 'var(--accent-ink)' }}>{promptError}</p>
                            <HighlightedContent content={promptContent} violations={violations} />
                            <ul className="list-plain">
                              {violations.map((violation, index) => (
                                <li key={`${violation.ruleId}-${String(index)}`}>
                                  <span>{violation.ruleId}</span>
                                  <span className="muted">
                                    {violation.message}
                                    {violation.excerpt === '' ? '' : ` · 「${violation.excerpt}」`}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : promptError === '' ? null : (
                          <p role="alert" style={{ color: 'var(--accent-ink)' }}>{promptError}</p>
                        )}
                        <p className="muted">保存前服务端跑同一个纯净检查；审核/合规类指令会被拦截（EX-17）并高亮命中片段。</p>
                        <div className="row">
                          <Button variant="primary" onClick={() => void savePrompt()}>保存为新版本</Button>
                        </div>

                        <h3>版本历史</h3>
                        <ul className="list-plain" aria-label="版本历史">
                          {selectedTemplate.versions.map((version) => (
                            <li key={version.id} data-testid={`prompt-version-${String(version.versionNo)}`}>
                              <label>
                                <input
                                  type="checkbox"
                                  aria-label={`选择 v${String(version.versionNo)} 对比`}
                                  checked={compareA === version.id || compareB === version.id}
                                  onChange={() => toggleCompare(version.id)}
                                />{' '}
                                v{String(version.versionNo)}
                                {version.id === selectedTemplate.currentVersionId ? ' · 当前' : ''}
                              </label>
                              <span className="muted">
                                {new Date(version.createdAt).toLocaleString('zh-CN')} · {version.createdBy}
                              </span>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => void rollbackPromptVersion(version.id)}
                                disabled={version.id === selectedTemplate.currentVersionId}
                              >
                                回滚到 v{String(version.versionNo)}
                              </Button>
                            </li>
                          ))}
                        </ul>
                        <p className="muted">
                          勾选两个版本进行对比（已选 {(compareA === '' ? 0 : 1) + (compareB === '' ? 0 : 1)}/2）；回滚只切换当前版本，历史不删除。
                        </p>

                        {compareRows.length === 0 ? null : (
                          <Panel
                            title={`版本对比 v${String(versionOf(compareA)?.versionNo ?? '?')} ↔ v${String(versionOf(compareB)?.versionNo ?? '?')}（相似度 ${(similarityOf(compareRows) * 100).toFixed(1)}%）`}
                          >
                            <div className="grid grid--2">
                              <div>
                                <h3>v{String(versionOf(compareA)?.versionNo ?? '?')}</h3>
                                <pre className="mono" style={{ whiteSpace: 'pre-wrap' }}>{versionOf(compareA)?.content ?? ''}</pre>
                              </div>
                              <div>
                                <h3>v{String(versionOf(compareB)?.versionNo ?? '?')}</h3>
                                <pre className="mono" style={{ whiteSpace: 'pre-wrap' }}>{versionOf(compareB)?.content ?? ''}</pre>
                              </div>
                            </div>
                            <h3>差异行</h3>
                            <ul className="list-plain" aria-label="版本差异行">
                              {compareRows.filter((row) => row.kind === 'change').map((row, index) => (
                                <li key={`diff-${String(index)}`}>
                                  <span className="mono">- {row.left === '' ? '（空）' : row.left}</span>
                                  <span className="mono">+ {row.right === '' ? '（空）' : row.right}</span>
                                </li>
                              ))}
                            </ul>
                          </Panel>
                        )}
                      </>
                    )}

                    <h3>A/B 对比（章节 L4 模板）</h3>
                    <div className="form-grid">
                      <div className="field">
                        <label htmlFor="ab-chapter">章节</label>
                        <select
                          id="ab-chapter"
                          aria-label="A/B 章节"
                          value={abChapterId}
                          onChange={(event) => setAbChapterId(event.target.value)}
                        >
                          {chapters.length === 0 ? <option value="">（暂无章节）</option> : null}
                          {chapters.map((chapter) => (
                            <option key={chapter.id} value={chapter.id}>
                              第 {String(chapter.chapterNo)} 章 {chapter.title ?? ''}
                            </option>
                          ))}
                        </select>
                      </div>
                      {(['a', 'b'] as const).map((side) => {
                        const versions = prompts.find((item) => item.layer === 'L4')?.versions ?? [];
                        const value = side === 'a' ? abVersionA : abVersionB;
                        const setter = side === 'a' ? setAbVersionA : setAbVersionB;
                        return (
                          <div className="field" key={side}>
                            <label htmlFor={`ab-version-${side}`}>版本 {side.toUpperCase()}</label>
                            <select
                              id={`ab-version-${side}`}
                              aria-label={`A/B 版本 ${side.toUpperCase()}`}
                              value={value}
                              onChange={(event) => setter(event.target.value)}
                            >
                              {versions.length === 0 ? <option value="">（L4 暂无版本）</option> : null}
                              {versions.map((version) => (
                                <option key={version.id} value={version.id}>
                                  v{String(version.versionNo)} {version.id === prompts.find((item) => item.layer === 'L4')?.currentVersionId ? '（当前）' : ''}
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      })}
                    </div>
                    <div className="row">
                      <Button onClick={() => void startAb()} disabled={abRunning || abChapterId === ''}>
                        {abRunning ? 'A/B 生成中…' : '生成 A/B'}
                      </Button>
                      {abMessage === '' ? null : <span className="muted" data-testid="ab-message">{abMessage}</span>}
                    </div>
                    {abView === null ? null : (
                      <>
                        <Panel title="A/B 结果（并排对比）">
                          <div className="grid grid--2">
                            <div>
                              <h3>A · v{String(abView.promptA?.versionNo ?? '?')}</h3>
                              <pre className="mono" data-testid="ab-body-a" style={{ whiteSpace: 'pre-wrap' }}>{abView.a?.body ?? '（未生成）'}</pre>
                              <Button size="sm" onClick={() => void chooseAb('a')}>选用 A</Button>
                            </div>
                            <div>
                              <h3>B · v{String(abView.promptB?.versionNo ?? '?')}</h3>
                              <pre className="mono" data-testid="ab-body-b" style={{ whiteSpace: 'pre-wrap' }}>{abView.b?.body ?? '（未生成）'}</pre>
                              <Button size="sm" onClick={() => void chooseAb('b')}>选用 B</Button>
                            </div>
                          </div>
                          <p className="muted">
                            {abView.abTest.chosen === null
                              ? '尚未选用；选用会写入 prompt_ab_tests 并采纳为章节正文。'
                              : `已选用 ${abView.abTest.chosen ? 'B' : 'A'}`}
                          </p>
                        </Panel>
                      </>
                    )}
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
                    <h3>会发送到哪些服务商、发送什么</h3>
                    <ul className="list-plain" aria-label="出域服务商与发送范围">
                      <li data-testid="exfil-providers">
                        <span>服务商</span>
                        <span className="mono">
                          {[...new Set(chatModels.map((item) => item.provider))].join('、') || '尚未配置模型'}
                        </span>
                      </li>
                      <li>
                        <span>记忆官</span>
                        <span className="muted">全书正文文件（file-id 上传）+ 本地摘要</span>
                      </li>
                      <li>
                        <span>主笔</span>
                        <span className="muted">当前上下文（设定圣经 / 章纲 / 上一章 / 摘要 / 召回片段 / 参考书片段）</span>
                      </li>
                      <li>
                        <span>巡检官</span>
                        <span className="muted">全书文件 + 最近 N 章当前稿</span>
                      </li>
                    </ul>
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

                    <h3>备份与恢复</h3>
                    <p className="muted">
                      每日自动备份只保留最近 7 份；升级前与删除前的备份不参与这个保留数，不会被自动清掉。
                    </p>
                    <div className="row">
                      <Button variant="ghost" disabled={backupBusy} onClick={() => void loadBackups()}>
                        刷新列表
                      </Button>
                      <Button variant="primary" disabled={backupBusy} onClick={() => void makeBackup(false)}>
                        {backupBusy ? '处理中…' : '立即备份'}
                      </Button>
                      <input
                        aria-label="加密备份口令"
                        type="password"
                        value={backupPassphrase}
                        onChange={(event) => setBackupPassphrase(event.target.value)}
                        placeholder="留空则不加密"
                      />
                      <Button
                        variant="ghost"
                        disabled={backupBusy || backupPassphrase.trim() === ''}
                        onClick={() => void makeBackup(true)}
                      >
                        加密备份
                      </Button>
                    </div>
                    {backupError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{backupError}</p> : null}
                    {backups.length === 0 ? (
                      <p className="muted">还没有备份记录。</p>
                    ) : (
                      <ul className="list-plain" aria-label="备份列表">
                        {backups.map((item) => (
                          <li key={item.id} data-testid="backup-item">
                            <span>{BACKUP_KIND_LABEL[item.kind] ?? item.kind}</span>
                            <span className="muted mono">{item.createdAt.slice(0, 16).replace('T', ' ')}</span>
                            <span className="muted mono">
                              {item.sizeBytes === null ? '—' : `${(item.sizeBytes / 1024).toFixed(0)} KB`}
                              {item.encrypted ? ' · 已加密' : ''}
                            </span>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={restoreTarget !== null}
                              onClick={() => {
                                setRestoreTarget(item);
                                setRestoreConfirm('');
                                setBackupError('');
                              }}
                            >
                              恢复到此份
                            </Button>
                          </li>
                        ))}
                      </ul>
                    )}
                    {restoreTarget === null ? null : (
                      <div className="stack" role="dialog" aria-label="恢复确认">
                        <p style={{ color: 'var(--accent-ink)' }}>
                          恢复会**覆盖当前全部作品与设定**。输入「恢复」两字确认。
                        </p>
                        <input
                          aria-label="恢复确认词"
                          value={restoreConfirm}
                          onChange={(event) => setRestoreConfirm(event.target.value)}
                          placeholder="恢复"
                        />
                        <div className="row">
                          <Button variant="ghost" onClick={() => setRestoreTarget(null)}>取消</Button>
                          <Button
                            variant="primary"
                            disabled={restoreConfirm !== '恢复' || backupBusy}
                            onClick={() => void runRestore()}
                          >
                            确认恢复
                          </Button>
                        </div>
                      </div>
                    )}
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
