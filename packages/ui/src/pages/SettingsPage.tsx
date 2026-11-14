/**
 * 设置页（S1-UI-05）：模型 / 创作参数 / 提示词 / 数据。
 *
 * - 模型：chat/embedding/rerank 分别配置与连通性测试；Key 只在内存中用于测试，落库仅 last4；
 *   向量两类（嵌入/重排）本机服务不收钱、Key 可留空，只有对话模型强制填 Key；
 * - 流水线（S2-AI-06）：记忆官/主笔/巡检官三角色绑定、记忆频率与巡检开关；
 * - 参数：参考书 11 本拦截、6–10 本质量提示；保存走工作设置 API；
 * - 提示词：模板内容保存即生成新版本并生效；
 * - 数据：出域确认 + 会发送内容清单（与 shared-types 的 manifest 段白名单同源）。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  CHAT_TIMEOUT_MAX_MS,
  CHAT_TIMEOUT_MIN_MS,
  CONTEXT_SEGMENT_KINDS,
  DEFAULT_CONTEXT_WINDOW,
  EMBEDDING_TIMEOUT_MAX_MS,
  EMBEDDING_TIMEOUT_MIN_MS,
  MAX_REFS_PER_WORK,
  RERANK_CANDIDATE_LIMIT_DEFAULT,
  RERANK_CANDIDATE_LIMIT_MAX,
  RERANK_CANDIDATE_LIMIT_MIN,
  RERANK_TIMEOUT_MAX_MS,
  RERANK_TIMEOUT_MIN_MS,
  RERANK_TIMEOUT_PER_CANDIDATE_MS,
  AB_TEMPLATE_KEY,
  DEFAULT_PROMPT_KEY_BY_LAYER,
  defaultEmbeddingTimeoutMs,
  isLocalBaseUrl,
} from '@novel/shared-types';
import {
  api,
  ApiError,
  type AbTestView,
  type BackupView,
  type BudgetView,
  type ChapterItem,
  type DrillReportView,
  type ModelConfigView,
  type PipelineView,
  type PromptTemplateView,
  type WorkSettingsView,
} from '../api/client';
import { Button, Panel, Skeleton, Tabs , Badge } from '../components';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { imitationStrengthLabel } from '../lib/imitation-strength';
import { STYLE_PRESET_OPTIONS, stylePresetLabel } from '../lib/style-presets';
import { stylePresetOverrideHint } from '@novel/shared-types';
import { ModelSlotsPanel, WriterSamplingPanel } from './ModelSlotsPanel';
import { desktopShell } from '../lib/desktop-shell';
import { SEGMENT_LABELS } from '../lib/context-manifest';
import { DesktopSettingsPanel } from './DesktopSettingsPanel';
import { ResearchSettingsCard } from '../features/ResearchSettingsCard';
import { StyleDashboardPanel } from '../features/StyleDashboardPanel';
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

function modelDisplayName(item: ModelConfigView): string {
  const local = item.capabilities?.['local'];
  if (typeof local === 'object' && local !== null) {
    const name = (local as Record<string, unknown>)['displayName'];
    if (typeof name === 'string' && name.trim() !== '') return name;
  }
  return item.modelName;
}

function isLocalModelConfig(item: ModelConfigView): boolean {
  return (
    (typeof item.capabilities?.['local'] === 'object' && item.capabilities['local'] !== null) ||
    item.provider === 'llamacpp' ||
    item.provider === 'ollama' ||
    item.provider === 'tei' ||
    isLocalBaseUrl(item.baseUrl ?? '')
  );
}

/** 本机对话模型只允许在「模型编制」里选；作品级流水线覆盖只用于云端模型。 */
function isLocalChatModel(item: ModelConfigView): boolean {
  return item.kind === 'chat' && isLocalModelConfig(item);
}

/** 设置页的模型角色；`rerank` 是召回精排（可选，配了才生效）。 */
type ModelKindUi = 'chat' | 'embedding' | 'rerank';

const MODEL_KINDS: readonly ModelKindUi[] = ['chat', 'embedding', 'rerank'];

const MODEL_META: Record<ModelKindUi, { title: string; short: string; keyRequired: boolean; hint: string }> = {
  chat: {
    title: '对话模型（主笔/大纲）',
    short: '对话',
    keyRequired: true,
    hint: '全书只有这一环收钱。Key 加密保存在本机 KeyVault（keys.enc），页面只显示后 4 位；删除模型会同时删除 Key。',
  },
  embedding: {
    title: '嵌入模型（检索）',
    short: '嵌入',
    keyRequired: false,
    hint: '本机跑（Ollama / TEI）不收钱，Key 留空即按无鉴权访问；桌面版启动时会自动接上本机 Ollama，库里没有嵌入配置就替你写好这一条。维度由库内列类型决定（2560），这里不用填。',
  },
  rerank: {
    title: '重排模型（召回精排，可选）',
    short: '重排',
    keyRequired: false,
    hint: '填一个 TEI / Cohere 兼容的 /rerank 服务地址即可；本机服务不收钱、不需要 Key，留空也能保存。未配置或调用失败时自动回退到 RRF 顺序。',
  },
};

/** 只有「chat + 远端地址」才必须要 Key：本机 Ollama / llama.cpp 没有鉴权，逼着填 Key 只会塞进假 Key。 */
function needsApiKey(meta: { keyRequired: boolean }, baseUrl: string): boolean {
  return meta.keyRequired && !isLocalBaseUrl(baseUrl);
}

/**
 * 本机向量服务的一键预设：向量这条路本机就能跑，不该逼人填付费配置。
 * 地址与模型名对齐本项目已实测的 Ollama / TEI 部署。
 */
const LOCAL_VECTOR_PRESETS: Record<'embedding' | 'rerank', ModelDraft> = {
  embedding: {
    ...defaultModel(),
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3-embedding:4b',
  },
  rerank: {
    ...defaultModel(),
    provider: 'tei',
    baseUrl: 'http://127.0.0.1:8090',
    model: 'BAAI/bge-reranker-v2-m3',
  },
};

function baseUrlPlaceholder(kind: ModelKindUi): string {
  if (kind === 'rerank') return LOCAL_VECTOR_PRESETS.rerank.baseUrl;
  if (kind === 'embedding') return LOCAL_VECTOR_PRESETS.embedding.baseUrl;
  return 'https://api.example.com/v1';
}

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
  /** 嵌入/对话模型共用：单次调用超时（秒），落 `capabilities.timeout_ms`。
   *  嵌入本地 CPU 一批 32 块实测 >60s；对话侧这个值是主笔网关超时与巡检超时的唯一来源。 */
  embedTimeoutSec: string;
  /** 仅对话模型使用：能力位，决定能否绑定记忆官 / 检察官。 */
  fileReference: boolean;
  jsonSchema: boolean;
}

function draftFromModelRow(row: ModelConfigView): ModelDraft {
  const timeoutMs = row.capabilities?.['timeout_ms'];
  return {
    ...defaultModel(),
    id: row.id,
    provider: row.provider,
    baseUrl: row.baseUrl ?? '',
    model: row.modelName,
    keyLast4: row.keyLast4 ?? '',
    status: row.status === 'verified' ? '已验证' : row.status === 'disabled' ? '已停用' : '未验证',
    candidateLimit: String(row.capabilities?.['candidateLimit'] ?? RERANK_CANDIDATE_LIMIT_DEFAULT),
    embedTimeoutSec:
      typeof timeoutMs === 'number' && timeoutMs > 0 ? String(Math.round(timeoutMs / 1000)) : '',
    fileReference: row.capabilities?.['file_reference'] === true,
    jsonSchema: row.capabilities?.['json_schema'] === true,
  };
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
    fileReference: false,
    jsonSchema: false,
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
    fileReference:
      typeof capabilities.file_reference === 'boolean'
        ? capabilities.file_reference
        : fallback.fileReference,
    jsonSchema:
      typeof capabilities.json_schema === 'boolean' ? capabilities.json_schema : fallback.jsonSchema,
  };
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
      referencePlanning:
        cfg.referencePlanning === 'off' || cfg.referencePlanning === 'always'
          ? cfg.referencePlanning
          : 'auto',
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

const SETTINGS_TAB_IDS = ['slots', 'models', 'pipeline', 'params', 'prompt', 'data'] as const;

/** 深链定位初始 Tab：`#/settings/data`、`#/settings/params` 等（来自 409 错误的 actionUrl）。 */
function tabFromHash(): string {
  const segment = window.location.hash.replace(/^#\/?/u, '').split('/').filter((part) => part !== '')[1];
  if (segment !== undefined && SETTINGS_TAB_IDS.includes(segment as (typeof SETTINGS_TAB_IDS)[number])) {
    return segment;
  }
  return 'models';
}

export function SettingsPage(): ReactElement {
  const { notify } = useToast();
  const work = useResolvedWorkId();
  const [tab, setTab] = useState<string>(tabFromHash);
  const [night, setNight] = useState<boolean>(() => document.documentElement.dataset.theme === 'night');
  const desktop = useMemo(() => desktopShell(), []);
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
  /** S-11 恢复演练：报告留在页面上，作者能看清「恢复到哪一步、临时库删没删」。 */
  const [drillReport, setDrillReport] = useState<DrillReportView | null>(null);
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [restoreTarget, setRestoreTarget] = useState<BackupView | null>(null);
  const [restoreConfirm, setRestoreConfirm] = useState('');
  const [workSettings, setWorkSettings] = useState<WorkSettingsView | null>(null);
  const [refCount, setRefCount] = useState('3');
  const [strength, setStrength] = useState<'light' | 'medium' | 'heavy'>('medium');
  const [autonomy, setAutonomy] = useState<'step' | 'auto_after_outline' | 'checkpoint'>('auto_after_outline');
  const [autoRevise, setAutoRevise] = useState(true);
  const [stylePreset, setStylePreset] = useState<string>('');
  /** C1 精修档：direct = 直出；refined = 先规划拍点。 */
  const [beatMode, setBeatMode] = useState<'direct' | 'refined'>('direct');
  const [paramError, setParamError] = useState('');
  const [budget, setBudget] = useState<BudgetView | null>(null);
  const [budgetLimitYuan, setBudgetLimitYuan] = useState('');
  const [budgetAction, setBudgetAction] = useState<'warn' | 'pause'>('warn');
  const [budgetError, setBudgetError] = useState('');

  const [promptLayer, setPromptLayer] = useState<'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7'>('L1');
  /** P0-3：按 key 选中模板；空串表示该层用默认 key（L4 固定主笔模板）。 */
  const [promptKey, setPromptKey] = useState('');
  const [prompts, setPrompts] = useState<readonly PromptTemplateView[]>([]);
  const [promptContent, setPromptContent] = useState('');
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
  const [allModels, setAllModels] = useState<readonly ModelConfigView[]>([]);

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
              referencePlanning: pipeline.config.referencePlanning,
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
      setAllModels(savedModels.items);
      const pick = (kind: ModelKindUi): ModelConfigView | undefined =>
        savedModels.items.find(
          (item) => item.mode === 'byok' && item.kind === kind && !isLocalModelConfig(item),
        );
      const chatSaved = pick('chat');
      if (chatSaved !== undefined) {
        setChat(draftFromModelRow(chatSaved));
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
        setStylePreset(current.stylePreset ?? '');
        setBeatMode(current.beatMode === 'refined' ? 'refined' : 'direct');
        const savedBudget = await api.getBudget(work.id).catch(() => null);
        setBudget(savedBudget);
        setBudgetLimitYuan(
          savedBudget !== null && savedBudget.hasBudget ? String(Number(savedBudget.limitMicro) / 1e6) : '',
        );
        setBudgetAction(savedBudget !== null && savedBudget.hasBudget ? savedBudget.action : 'warn');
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
    // 嵌入/重排走本机服务时没有鉴权，Key 可以不填；chat 只有远端地址才强制
    const keyNeeded = needsApiKey(meta, draft.baseUrl);
    if (
      draft.baseUrl.trim() === '' ||
      draft.model.trim() === '' ||
      (keyNeeded && draft.key.trim() === '')
    ) {
      setDraft({
        ...draft,
        status: keyNeeded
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
        const existingCapabilities = allModels.find((item) => item.id === draft.id)?.capabilities ?? {};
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
        // 对话超时：主笔网关与巡检的唯一来源。此前只有嵌入能写 timeout_ms，
        // 于是「慢模型/本机模型把超时调大」在界面上根本做不到——只能改库。
        let chatTimeoutMs: number | null = null;
        if (kind === 'chat') {
          const raw = draft.embedTimeoutSec.trim();
          if (raw !== '') {
            const seconds = Number(raw);
            if (
              !Number.isInteger(seconds) ||
              seconds * 1000 < CHAT_TIMEOUT_MIN_MS ||
              seconds * 1000 > CHAT_TIMEOUT_MAX_MS
            ) {
              throw new Error(
                `对话超时必须是 ${String(CHAT_TIMEOUT_MIN_MS / 1000)}–${String(CHAT_TIMEOUT_MAX_MS / 1000)} 秒的整数`,
              );
            }
            chatTimeoutMs = seconds * 1000;
          }
        }
        const chatCapabilities: Record<string, unknown> = {
          ...existingCapabilities,
          // 运行时 resolveContextWindow 只读 context_window。历史上这里写的是
          // context_len，于是无论库里配了什么，窗口都回落到 128K——本机 24K 模型
          // 会被按 102.4K 组装上下文，上游直接报错或静默截断。旧键做兼容读入，
          // 新数据一律写正确键。
          context_window:
            existingCapabilities['context_window'] ??
            existingCapabilities['context_len'] ??
            DEFAULT_CONTEXT_WINDOW,
          file_reference: draft.fileReference,
          json_schema: draft.jsonSchema,
          stream: true,
        };
        if (chatTimeoutMs === null) delete chatCapabilities['timeout_ms'];
        else chatCapabilities['timeout_ms'] = chatTimeoutMs;
        saved[kind] = await api.saveModel({
          mode: 'byok',
          provider: draft.provider.trim() === '' ? 'openai-compatible' : draft.provider.trim(),
          kind,
          modelName: draft.model.trim(),
          baseUrl: draft.baseUrl.trim(),
          ...(draft.key.trim() === '' ? {} : { key: draft.key.trim() }),
          // 嵌入维度不在前端写死：装配侧以 chunk_vec 列类型（2560）为准，
          // 前端一旦写错（如 1024）会让提供者在装配阶段被静默降级。
          // 对话模型必须声明 stream 能力位：主笔（writer）绑定与生成期都按能力位取模型，
          // 缺它就一直报「主笔缺少 stream 能力」。OpenAI 兼容网关本就实现了 streamChat，所以随卡片写死。
          ...(kind === 'chat'
            ? {
                capabilities: chatCapabilities,
              }
            : {}),
          // 嵌入超时必须落库：本地模型一批 32 块 >60s，写死 60s 会让整本书卡在「解析完成但向量生成失败」
          ...(kind === 'embedding' && embedTimeoutMs !== null
            ? {
                capabilities: {
                  ...existingCapabilities,
                  timeout_ms: embedTimeoutMs,
                },
              }
            : {}),
          // 重排超时随候选数给（0.6s/条，至少 15s）：CPU 实测 0.38s/条，
          // 固定 15s 会让默认 50 条（约 20s）必然超时并静默回退 RRF。
          ...(kind === 'rerank'
            ? {
                capabilities: {
                  ...existingCapabilities,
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
      const refreshed = await api.listModels().catch(() => null);
      if (refreshed !== null) {
        setAllModels(refreshed.items);
        setChatModels(refreshed.items.filter((item) => item.kind === 'chat'));
      }
      notify('模型设置已保存', 'Key 已加密存入本机 KeyVault，界面只显示后 4 位');
    } catch (catchError) {
      notify('保存失败', catchError instanceof ApiError ? catchError.message : catchError instanceof Error ? catchError.message : '请稍后重试', 'error');
    }
  };

  const editSavedModel = (kind: ModelKindUi, row: ModelConfigView): void => {
    setterOf(kind)(draftFromModelRow(row));
  };

  const newModel = (kind: ModelKindUi): void => {
    // 以前这里只把表单重置成空值：表单本来就空（还没保存过任何模型）时零可见变化，
    // 用户读到的就是「点了没反应」。三处反馈：状态文案 + 聚焦 Base URL + toast。
    setterOf(kind)({ ...defaultModel(), status: '新建：填完点「保存模型设置」' });
    const input = document.getElementById(`${kind}-base`);
    if (input instanceof HTMLInputElement) {
      // jsdom 不实现 scrollIntoView；缺它也不能挡住聚焦
      if (typeof input.scrollIntoView === 'function') input.scrollIntoView({ block: 'center' });
      input.focus();
    }
    notify(
      `新建${MODEL_META[kind].short}模型`,
      '填 Base URL、模型名与 Key，然后点页面顶部的「保存模型设置」',
    );
  };

  const deleteSavedModel = async (row: ModelConfigView): Promise<void> => {
    if (!window.confirm(`删除模型「${row.modelName}」？Key 会一并从 KeyVault 删除。`)) return;
    try {
      await api.deleteModel(row.id);
      const refreshed = await api.listModels().catch(() => null);
      if (refreshed !== null) {
        setAllModels(refreshed.items);
        setChatModels(refreshed.items.filter((item) => item.kind === 'chat'));
      }
      notify('已删除模型', row.modelName);
    } catch (catchError) {
      notify('删除失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const removeModel = async (kind: ModelKindUi): Promise<void> => {
    const draft = draftOf(kind);
    const setDraft = setterOf(kind);
    if (draft.id === '') return;
    try {
      await api.deleteModel(draft.id);
      setDraft({ ...defaultModel(), provider: draft.provider, baseUrl: draft.baseUrl, model: draft.model });
      const refreshed = await api.listModels().catch(() => null);
      if (refreshed !== null) {
        setAllModels(refreshed.items);
        setChatModels(refreshed.items.filter((item) => item.kind === 'chat'));
      }
      notify('已删除模型', 'Key 已从 KeyVault 删除');
    } catch (catchError) {
      notify('删除失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const saveParams = useCallback(async (): Promise<void> => {
    const count = Number(refCount);
    if (!Number.isInteger(count) || count < 1) {
      setParamError(`参考书数量必须是 1–${String(MAX_REFS_PER_WORK)} 的整数`);
      return;
    }
    if (count > MAX_REFS_PER_WORK) {
      setParamError(`最多 ${String(MAX_REFS_PER_WORK)} 本参考书；第 ${String(MAX_REFS_PER_WORK + 1)} 本会被拦截`);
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
        // '' = 不使用预设（传 null 清掉），其余为预设 id
        stylePreset: stylePreset === '' ? null : stylePreset,
        beatMode,
      });
      setWorkSettings(result.settings);
      setStylePreset(result.settings.stylePreset ?? '');
      notify('创作参数已保存', `参考书 ${String(count)} 本 · ${result.effectiveFrom}生效`);
    } catch (catchError) {
      setParamError(catchError instanceof ApiError ? catchError.message : '参数保存失败');
    }
  }, [refCount, strength, autonomy, autoRevise, stylePreset, beatMode, work.id, notify]);

  const saveBudget = useCallback(async (): Promise<void> => {
    if (work.id === '') return;
    setBudgetError('');
    const limitYuan = Number(budgetLimitYuan);
    if (budgetLimitYuan.trim() === '' || Number.isNaN(limitYuan) || limitYuan <= 0) {
      setBudgetError('预算上限必须是大于 0 的元数，例如 50');
      return;
    }
    try {
      const saved = await api.putBudget(work.id, { limitYuan, action: budgetAction });
      setBudget(saved);
      notify(
        '预算已保存',
        budgetAction === 'pause' ? '超限后暂停发起新任务，已完成章节保留' : '超限后仅告警，不中断生成',
      );
    } catch (catchError) {
      setBudgetError(catchError instanceof ApiError ? catchError.message : '预算保存失败');
    }
  }, [budgetAction, budgetLimitYuan, notify, work.id]);

  const layerTemplates = useMemo(
    () => prompts.filter((item) => item.layer === promptLayer),
    [prompts, promptLayer],
  );

  // 按 key 选中，而不是按 layer 取 find 的第一条（L4 排序第一是拍点模板）。
  const selectedTemplate = useMemo(() => {
    if (layerTemplates.length === 0) return null;
    return (
      layerTemplates.find((item) => item.key === promptKey) ??
      layerTemplates.find((item) => item.key === DEFAULT_PROMPT_KEY_BY_LAYER[promptLayer]) ??
      layerTemplates[0] ??
      null
    );
  }, [layerTemplates, promptKey, promptLayer]);

  useEffect(() => {
    setPromptContent(selectedTemplate?.currentVersion?.content ?? '');
    setPromptError('');
    setCompareA('');
    setCompareB('');
  }, [selectedTemplate]);

  // A/B 只对比章节主笔模板的版本；不再把拍点模板的版本喂给主笔链路。
  useEffect(() => {
    const abVersions = prompts.find((item) => item.key === AB_TEMPLATE_KEY)?.versions ?? [];
    setAbVersionA(abVersions[0]?.id ?? '');
    setAbVersionB(abVersions[1]?.id ?? '');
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
    if (selectedTemplate === null) {
      setPromptError('该层还没有模板，无法保存新版本');
      return;
    }
    if (selectedTemplate.editable === false) {
      setPromptError('该模板当前不参与生成，保存新版本不会改变生成结果，因此已停用编辑');
      return;
    }
    try {
      await api.createPromptVersion(selectedTemplate.id, promptContent);
      await loadPrompts(work.id);
      notify('提示词已保存', `${selectedTemplate.key} 新版本已生效；后续章节使用新版本，历史章节仍关联旧版本`);
    } catch (catchError) {
      setPromptError(catchError instanceof ApiError ? catchError.message : '提示词保存失败');
    }
  }, [selectedTemplate, promptContent, loadPrompts, work.id, notify]);

  const rollbackPromptVersion = async (versionId: string): Promise<void> => {
    if (selectedTemplate === null) return;
    try {
      await api.rollbackPrompt(selectedTemplate.id, versionId);
      await loadPrompts(work.id);
      notify('已回滚', `${selectedTemplate.key} 当前版本已切换；历史版本仍保留`);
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

  /**
   * 恢复演练（S-11）：把最近一份备份恢复到一个临时库，校验后立刻删掉。
   * 它要回答的问题是「这份备份到底能不能用」——而不是「点了没报错」。
   */
  const runDrill = useCallback(async (): Promise<void> => {
    setBackupBusy(true);
    setBackupError('');
    setDrillReport(null);
    try {
      const report = await api.drillBackup({
        ...(backupPassphrase.trim() === '' ? {} : { passphrase: backupPassphrase }),
      });
      setDrillReport(report);
      notify(
        report.ok ? '恢复演练通过' : '恢复演练失败',
        report.ok
          ? `恢复到临时库校验通过（${String(report.tables)} 张表 / ${String(report.works)} 部作品），已删除临时库`
          : (report.failureReason ?? '未知原因'),
        report.ok ? 'success' : 'error',
      );
    } catch (catchError) {
      setBackupError(catchError instanceof ApiError ? catchError.message : '演练失败（正式库未被改动）');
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
          tab === 'slots'
            ? '模型编制（主笔/检察官/向量/重排）'
            : tab === 'models'
            ? '模型（Key 只留后 4 位）'
            : tab === 'pipeline'
              ? '多模型流水线（记忆官/主笔/巡检官）'
              : tab === 'params'
                ? '创作参数'
                : tab === 'prompt'
                  ? '提示词版本库'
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
    ? `6–${String(MAX_REFS_PER_WORK)} 本参考书可能稀释本书文风，请确认质量影响；超过 ${String(MAX_REFS_PER_WORK)} 本会被接口拦截。`
    : '';

  /** 风格预设的服务器保存值（workSettings 只在加载/保存成功后回写），用于与编辑值对比出「未保存」状态。 */
  const savedId = workSettings?.stylePreset ?? '';

  return (
    <div className="page" data-testid="page-settings">
      <header className="page-header">
        <div>
          <div className="kicker">SETTINGS</div>
          <h1>设置</h1>
          <p>模型编制 / 模型 / 创作参数 / 提示词 / 数据；Key 仅显示后 4 位。</p>
        </div>
        <div className="row">
          <Button
            variant="ghost"
            onClick={() => {
              const nextNight = !night;
              if (nextNight) document.documentElement.dataset.theme = 'night';
              else delete document.documentElement.dataset.theme;
              localStorage.setItem('novel:theme', nextNight ? 'night' : 'day');
              setNight(nextNight);
            }}
          >
            {night ? '日间纸' : '夜间纸'}
          </Button>
          <Button variant="ghost" onClick={() => { window.location.hash = '#/components'; }}>组件库</Button>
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
                id: 'slots',
                label: '模型编制',
                content: (
                  <div className="stack">
                    <ModelSlotsPanel onChanged={() => void load()} />
                    <WriterSamplingPanel />
                  </div>
                ),
              },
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
                            <Badge tone={draft.latencyMs === null ? 'amber' : 'green'}>
                              {draft.latencyMs === null ? '未测试' : `连通 ${String(draft.latencyMs)}ms`}
                            </Badge>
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
                              placeholder={baseUrlPlaceholder(kind)}
                              onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${kind}-model`}>模型名</label>
                            <input id={`${kind}-model`} value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })} />
                          </div>
                          {kind === 'chat' ? (
                            <div className="row" aria-label="对话模型能力位">
                              <label className="muted">
                                <input
                                  type="checkbox"
                                  checked={draft.fileReference}
                                  onChange={(event) => setDraft({ ...draft, fileReference: event.target.checked })}
                                />{' '}
                                支持 file-id（记忆官）
                              </label>
                              <label className="muted">
                                <input
                                  type="checkbox"
                                  checked={draft.jsonSchema}
                                  onChange={(event) => setDraft({ ...draft, jsonSchema: event.target.checked })}
                                />{' '}
                                支持 JSON Schema（检察官）
                              </label>
                            </div>
                          ) : null}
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
                          {kind === 'embedding' || kind === 'chat' ? (
                            <div className="field">
                              <label htmlFor={`${kind}-timeout`}>
                                {kind === 'chat' ? '对话超时（秒）' : '嵌入超时（秒）'}
                              </label>
                              <input
                                id={`${kind}-timeout`}
                                type="number"
                                min={
                                  kind === 'chat'
                                    ? CHAT_TIMEOUT_MIN_MS / 1000
                                    : EMBEDDING_TIMEOUT_MIN_MS / 1000
                                }
                                max={
                                  kind === 'chat'
                                    ? CHAT_TIMEOUT_MAX_MS / 1000
                                    : EMBEDDING_TIMEOUT_MAX_MS / 1000
                                }
                                step={1}
                                value={draft.embedTimeoutSec}
                                placeholder={
                                  kind === 'chat'
                                    ? '60'
                                    : String(Math.round(defaultEmbeddingTimeoutMs(draft.baseUrl) / 1000))
                                }
                                onChange={(event) => setDraft({ ...draft, embedTimeoutSec: event.target.value })}
                              />
                              <span className="muted">
                                {kind === 'chat'
                                  ? '留空 = 60 秒。这是该模型单次调用的上限：本机/慢模型写一章要几分钟，' +
                                    '不填大就会被网关掐断；检察官（巡检）的超时也读这一处（夹在 10 秒–10 分钟）。'
                                  : '留空按地址自动：本机 300 秒、远端 60 秒。本地 CPU 模型一批 32 块实测' +
                                    ' 60–120 秒，写死 60 秒会让整本书停在「解析完成但向量生成失败」。'}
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
                                needsApiKey(meta, draft.baseUrl)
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
                            {kind === 'chat' ? null : (
                              <Button
                                variant="ghost"
                                onClick={() =>
                                  setDraft({
                                    ...LOCAL_VECTOR_PRESETS[kind],
                                    id: draft.id,
                                    keyLast4: draft.keyLast4,
                                  })
                                }
                              >
                                填入本机预设
                              </Button>
                            )}
                            <Button onClick={() => void testModel(kind)}>测试连通性</Button>
                            {draft.id === '' ? null : (
                              <Button variant="ghost" onClick={() => void removeModel(kind)}>删除模型</Button>
                            )}
                            {draft.status === '' ? null : <span className="muted" role="status">{draft.status}</span>}
                          </div>
                          <div className="stack">
                            <div className="spread">
                              <h4 style={{ margin: 0 }}>已保存的{meta.short}模型</h4>
                              <Button size="sm" onClick={() => newModel(kind)}>
                                新建{meta.short}模型
                              </Button>
                            </div>
                            {allModels.filter((item) => item.kind === kind).length === 0 ? (
                              <span className="muted">还没有保存的模型。</span>
                            ) : (
                              <ul className="list-plain">
                                {allModels.filter((item) => item.kind === kind).map((item) => (
                                  <li key={item.id}>
                                    <span>
                                      {modelDisplayName(item)}（{item.provider}）
                                      {isLocalModelConfig(item) ? ' · 本机' : ' · 云端'}
                                    </span>
                                    <span className="muted mono">{item.status}</span>
                                    {isLocalModelConfig(item) ? (
                                      <span className="muted">本机模型由「模型编制」统一启停</span>
                                    ) : (
                                      <span className="row">
                                        <Button size="sm" onClick={() => editSavedModel(kind, item)}>编辑</Button>
                                        <Button size="sm" variant="ghost" onClick={() => void deleteSavedModel(item)}>删除</Button>
                                      </span>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            )}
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
                        const selectedLocal = selected !== undefined && isLocalChatModel(selected);
                        return (
                          <div className="person-card" key={role} data-testid={`role-card-${role}`}>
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
                                  const local = isLocalChatModel(item);
                                  return (
                                    <option
                                      key={item.id}
                                      value={item.id}
                                      disabled={missing.length > 0 || local}
                                    >
                                      {item.modelName}（{item.provider}）
                                      {missing.length > 0
                                        ? ` — 缺 ${missing.map(capabilityLabel).join(' / ')}`
                                        : local
                                          ? ' — 本机模型请在「模型编制」中选'
                                          : ''}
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
                                  ? '未绑定＝自动跟随「记忆抽取」路由：路由里有能力齐全的模型就按间隔自动跑；一个都没有才跳过，主笔仍用本地上下文'
                                  : role === 'auditor'
                                    ? '未绑定＝自动跟随「全书巡检」路由：巡检开关打开且路由里有支持结构化输出的模型就自动跑；否则跳过'
                                    : '未绑定：没有主笔无法生成'}
                              </span>
                            ) : selectedLocal ? (
                              <span style={{ color: 'var(--amber-ink)' }}>
                                本机模型只按「模型编制」的全局选择启停；作品级绑定不会单独拉起本机进程。
                              </span>
                            ) : selectedMissing.length > 0 ? (
                              <span style={{ color: 'var(--amber-ink)' }}>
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
                        <label htmlFor="pipeline-planning">参考书按需检索</label>
                        <select
                          id="pipeline-planning"
                          value={pipeline.config.referencePlanning}
                          onChange={(event) =>
                            setPipeline({
                              ...pipeline,
                              config: {
                                ...pipeline.config,
                                referencePlanning: event.target.value as 'off' | 'auto' | 'always',
                              },
                            })
                          }
                        >
                          <option value="auto">开：仅「重」仿写档（默认）</option>
                          <option value="always">开：每章都规划</option>
                          <option value="off">关：只用章纲词项检索</option>
                        </select>
                        <p className="muted">
                          开时每章动笔前多一次轻量调用：模型先看参考书目录，说出「这一章该翻哪几处」，
                          系统再按这些意图去检索，与章纲词项召回的片段合并。关掉不影响其他任何环节。
                        </p>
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
                          <li key={warning}><span style={{ color: 'var(--amber-ink)' }}>{warning}</span></li>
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
                  <div className="stack">
                    <div className="form-grid">
                      <div className="field">
                        <label htmlFor="ref-count">{`参考书数量（1–${String(MAX_REFS_PER_WORK)}）`}</label>
                        <input id="ref-count" type="number" min={1} max={MAX_REFS_PER_WORK} value={refCount} onChange={(event) => setRefCount(event.target.value)} />
                        {refWarning === '' ? null : <span style={{ color: 'var(--amber-ink)' }}>{refWarning}</span>}
                        {paramError === '' ? null : <span role="alert" style={{ color: 'var(--accent-ink)' }}>{paramError}</span>}
                      </div>
                      <div className="field">
                        <label htmlFor="imitation">仿写强度</label>
                        <select id="imitation" value={strength} onChange={(event) => setStrength(event.target.value as typeof strength)}>
                          {/* 与融合面板、采用通知共用同一份文案：三处写法不一致时作者对不上自己选了哪档 */}
                          <option value="light">{imitationStrengthLabel('light')}</option>
                          <option value="medium">{imitationStrengthLabel('medium')}</option>
                          <option value="heavy">{imitationStrengthLabel('heavy')}</option>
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
                      <div className="field">
                        <label htmlFor="style-preset">风格预设</label>
                        <select
                          id="style-preset"
                          value={stylePreset}
                          onChange={(event) => setStylePreset(event.target.value)}
                        >
                          {/* 预设与默认反AI味底线叠加生效；预设间互斥（古言禁现代词 vs 幽默流依赖现代梗） */}
                          {STYLE_PRESET_OPTIONS.map((preset) => (
                            <option key={preset.id} value={preset.id}>{preset.name}</option>
                          ))}
                        </select>
                        {/* 保存状态回显：编辑值 vs 服务器值（workSettings 是保存成功后的回写），
                            让「选了但没点保存」「已保存生效」两种状态都肉眼可辨——此前选完只能看到下拉变化，
                            是否落库全靠猜（实测数据库里全是空，用户就是没点右上角保存）。 */}
                        {workSettings === null ? null : savedId !== stylePreset ? (
                          <span role="status" data-testid="style-preset-state" style={{ color: 'var(--amber-ink)' }}>
                            已选「{stylePresetLabel(stylePreset)}」尚未保存——点击右上角「保存参数」后生效
                          </span>
                        ) : (
                          <span role="status" data-testid="style-preset-state" className="muted">
                            {savedId === '' ? '当前未使用预设（默认反AI味底线生效）' : `当前已保存生效：${stylePresetLabel(savedId)}`}
                          </span>
                        )}
                        {stylePreset === '' ? null : (
                          <span className="muted" data-testid="style-preset-overrides">
                            {stylePresetOverrideHint(stylePreset)}
                          </span>
                        )}
                      </div>
                      {work.id === '' ? null : (
                        <StyleDashboardPanel workId={work.id} />
                      )}
                      <div className="field">
                        <label htmlFor="beat-mode">生成档位（C1 两段式）</label>
                        <select
                          id="beat-mode"
                          value={beatMode}
                          onChange={(event) => setBeatMode(event.target.value as 'direct' | 'refined')}
                          data-testid="beat-mode"
                        >
                          <option value="direct">直出（默认，单次调用）</option>
                          <option value="refined">精修档（先规划拍点再写，+1 次轻量调用）</option>
                        </select>
                        <span className="muted">
                          精修档先让便宜模型规划 3–6 个拍点（每段必须改变什么），再按拍点写正文；
                          规划失败自动降级直出，不会让章节失败。
                        </span>
                      </div>
                    </div>

                    <div className="field" data-testid="budget-field">
                      <label htmlFor="budget-limit">预算上限（元，按云端模型用量累计）</label>
                      <div className="row">
                        <input
                          id="budget-limit"
                          type="number"
                          min={0}
                          step="any"
                          placeholder={budget !== null && budget.hasBudget ? '' : '未设置（不限制）'}
                          value={budgetLimitYuan}
                          onChange={(event) => setBudgetLimitYuan(event.target.value)}
                          style={{ maxWidth: 180 }}
                        />
                        <select
                          aria-label="超限动作"
                          value={budgetAction}
                          onChange={(event) => setBudgetAction(event.target.value as 'warn' | 'pause')}
                        >
                          <option value="warn">超限仅告警</option>
                          <option value="pause">超限暂停新任务</option>
                        </select>
                        <Button size="sm" onClick={() => void saveBudget()} data-testid="budget-save">保存预算</Button>
                      </div>
                      {budget !== null && budget.hasBudget ? (
                        <span className="muted">
                          已用 ¥ {(Number(budget.usedMicro) / 1e6).toFixed(4)} / 上限 ¥ {(Number(budget.limitMicro) / 1e6).toFixed(2)}（{budget.pct.toFixed(1)}%）
                        </span>
                      ) : null}
                      {budgetError === '' ? null : (
                        <span role="alert" style={{ color: 'var(--accent-ink)' }}>{budgetError}</span>
                      )}
                    </div>

                    {/* 查资料提供商（FR-24）：Key 密文存储、免 Key 档默认可用 */}
                    <ResearchSettingsCard />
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
                        <label htmlFor="prompt-layer">层级（L1–L7）</label>
                        <select
                          id="prompt-layer"
                          aria-label="提示词层级"
                          value={promptLayer}
                          onChange={(event) => {
                            const next = event.target.value as 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7';
                            setPromptLayer(next);
                            setPromptKey(DEFAULT_PROMPT_KEY_BY_LAYER[next] ?? '');
                          }}
                        >
                          {(['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7'] as const).map((layer) => (
                            <option key={layer} value={layer}>
                              {layer} · {String(prompts.filter((item) => item.layer === layer).length)} 个模板
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor="prompt-key">模板（按 key 选择）</label>
                        <select
                          id="prompt-key"
                          aria-label="提示词模板"
                          value={selectedTemplate?.key ?? ''}
                          onChange={(event) => setPromptKey(event.target.value)}
                        >
                          {layerTemplates.length === 0 ? <option value="">（该层暂无模板）</option> : null}
                          {layerTemplates.map((item) => (
                            <option key={item.id} value={item.key}>
                              {item.name ?? item.key} · {item.key}
                              {item.participates === false
                                ? ' · 当前不参与生成'
                                : ` · ${item.taskKind ?? '生效中'}`}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    {selectedTemplate !== null && selectedTemplate.participates === false ? (
                      <p className="muted" data-testid="prompt-not-participating">
                        {selectedTemplate.taskKind ?? '该模板当前不参与生成'}：保存新版本不会改变生成结果。
                      </p>
                    ) : null}
                    {selectedTemplate !== null ? (
                      <p className="muted" data-testid="prompt-selected-key">
                        当前编辑 {selectedTemplate.key}
                        {selectedTemplate.participates === false ? '（不参与生成）' : `（生效任务：${selectedTemplate.taskKind ?? '未登记'}）`}
                      </p>
                    ) : null}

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
                            readOnly={selectedTemplate.editable === false}
                            onChange={(event) => setPromptContent(event.target.value)}
                          />
                        </div>
                        {selectedTemplate.variables == null ? null : (
                          <div className="field" data-testid="prompt-variables">
                            <p className="muted">
                              必需变量（{String(selectedTemplate.variables.requiredVars.length)}）：
                              {selectedTemplate.variables.requiredVars.length === 0
                                ? '无，该模板不使用占位符'
                                : selectedTemplate.variables.requiredVars
                                    .map((name) => `{{${name}}}`)
                                    .join(' ')}
                            </p>
                            <details>
                              <summary>可用变量（{String(selectedTemplate.variables.allowedVars.length)} 个）</summary>
                              <p className="mono muted">
                                {selectedTemplate.variables.allowedVars.map((name) => `{{${name}}}`).join(' ')}
                              </p>
                            </details>
                            <details>
                              <summary>样例渲染预览</summary>
                              <pre className="mono" data-testid="prompt-preview" style={{ whiteSpace: 'pre-wrap' }}>
                                {promptContent.replace(/\{\{(\w+)\}\}/g, '〔$1〕')}
                              </pre>
                              <p className="muted">
                                预览只把占位符换成标记，实际值在生成时注入；保存时服务端会按变量契约校验，删除必需变量或写入未登记变量会返回 422。
                              </p>
                            </details>
                          </div>
                        )}
                        {promptError === '' ? null : (
                          <p role="alert" style={{ color: 'var(--accent-ink)' }}>{promptError}</p>
                        )}
                        <div className="row">
                          <Button
                            variant="primary"
                            onClick={() => void savePrompt()}
                            disabled={selectedTemplate.editable === false || selectedTemplate.participates === false}
                          >
                            保存为新版本
                          </Button>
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

                    <h3>A/B 对比（章节主笔模板 {AB_TEMPLATE_KEY}）</h3>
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
                        const abTemplate = prompts.find((item) => item.key === AB_TEMPLATE_KEY);
                        const versions = abTemplate?.versions ?? [];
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
                              {versions.length === 0 ? <option value="">（该模板暂无版本）</option> : null}
                              {versions.map((version) => (
                                <option key={version.id} value={version.id}>
                                  v{String(version.versionNo)} {version.id === abTemplate?.currentVersionId ? '（当前）' : ''}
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
                      每日自动备份只保留最近 7 份；手动与「删除前」的备份不参与这个保留数，不会被自动清掉。
                      桌面版另有一类「升级前」备份由应用自己打在数据目录的 backups/ 下、只保留最近 2 份——
                      它发生在迁移之前，因此不走这里的账本，也不出现在下面的列表里。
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
                      <Button
                        variant="ghost"
                        data-testid="backup-drill"
                        disabled={backupBusy || backups.length === 0}
                        onClick={() => void runDrill()}
                        title="把最近一份备份恢复到一个临时库并校验，随后删除临时库；不会动正式数据"
                      >
                        {backupBusy ? '处理中…' : '恢复演练'}
                      </Button>
                    </div>
                    {drillReport === null ? null : (
                      <div
                        className={drillReport.ok ? 'notice' : 'notice notice-warn'}
                        role="status"
                        data-testid="backup-drill-report"
                      >
                        <span>
                          {drillReport.ok ? '可恢复' : '不可用'}：{String(drillReport.tables)} /{' '}
                          {String(drillReport.expectedTables)} 张表，{String(drillReport.works)} 部作品、
                          {String(drillReport.chapters)} 章，耗时 {(drillReport.durationMs / 1000).toFixed(1)}s
                          {drillReport.missingTables.length > 0 ? `；缺表：${drillReport.missingTables.join('、')}` : ''}
                          {drillReport.failureReason === null ? '' : `；原因：${drillReport.failureReason}`}
                          {drillReport.cleanedUp ? '；临时库已删除' : `；临时库残留：${drillReport.drillDatabase}`}
                        </span>
                      </div>
                    )}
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
              // 桌面壳状态只在 Electron 里可问（走 preload 桥，不是后端接口），
              // 浏览器里连分栏标签都不出现——留一个空页比让人点了没反应好。
              ...(desktop === null
                ? []
                : [
                    {
                      id: 'desktop',
                      label: '桌面',
                      content: <DesktopSettingsPanel />,
                    },
                  ]),
            ]}
          />
        </Panel>
      ) : null}
    </div>
  );
}
