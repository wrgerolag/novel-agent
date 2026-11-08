/**
 * 设置页「模型编制」：五个槽位分别选择云端或本机模型。
 *
 * 这一栏只负责“选谁”和展示结论；本机进程的启停、探活、失败回滚全部在桌面主进程。
 * 浏览器形态没有 preload 桥，本机选项会禁用，只允许保存云端选择。
 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';

import {
  MODEL_SLOT_KIND,
  MODEL_SLOT_LABELS,
  MODEL_SLOT_REQUIRED_CAPABILITIES,
  MODEL_SLOT_TYPES,
  REPEAT_PENALTY_MAX,
  REPEAT_PENALTY_MIN,
  SEED_MAX,
  TOP_P_MAX,
  TOP_P_MIN_EXCLUSIVE,
  isLocalBaseUrl,
  type DesktopInfo,
  type DesktopModelRuntimeStatus,
  type ModelSlotSelection,
  type ModelSlotType,
} from '@novel/shared-types';

import {
  api,
  ApiError,
  type ModelConfigView,
  type ModelRouteView,
  type ModelSlotModelView,
  type ModelSlotsView,
} from '../api/client';
import { Button, Panel, Skeleton , Badge } from '../components';
import { desktopShell, type DesktopShell } from '../lib/desktop-shell';

const SLOT_HINT: Readonly<Record<ModelSlotType, string>> = {
  writer: '每章正文；本机与检察官共用同一个 llama-server',
  auditor: '全书语义巡检；本机模型必须支持 JSON Schema',
  memory: '长上下文 + file_reference；本机模型暂不支持',
  embedding: '参考书召回；换模型需要重建向量',
  rerank: '召回精排；本机缺席只回落 RRF',
};

const RUNTIME_LABEL: Readonly<Record<DesktopModelRuntimeStatus['state'], string>> = {
  stopped: '未启动',
  starting: '启动中',
  ready: '运行中',
  stopping: '停止中',
  failed: '失败',
  external: '外部服务',
};

function localDescriptor(row: ModelConfigView | ModelSlotModelView | undefined): Record<string, unknown> | null {
  const local = row?.capabilities?.['local'];
  return typeof local === 'object' && local !== null ? (local as Record<string, unknown>) : null;
}

function displayName(row: ModelConfigView | ModelSlotModelView): string {
  const local = localDescriptor(row);
  const name = local?.['displayName'];
  return typeof name === 'string' && name.trim() !== '' ? name : row.modelName;
}

function isLocal(row: ModelConfigView | ModelSlotModelView): boolean {
  return (
    localDescriptor(row) !== null ||
    ['ollama', 'tei', 'llamacpp'].includes(row.provider) ||
    isLocalBaseUrl(row.baseUrl ?? '')
  );
}

interface LocalMeta {
  readonly qualityScore: number;
  readonly qualityLabel: string;
  readonly qualityNote: string;
  readonly censorship: 'censored' | 'uncensored' | 'unknown';
  readonly compatible: boolean;
  readonly compatibilityNote: string;
}

function localMeta(row: ModelConfigView | ModelSlotModelView | undefined): LocalMeta {
  const local = localDescriptor(row);
  const score = local?.['qualityScore'];
  const label = local?.['qualityLabel'];
  const note = local?.['qualityNote'];
  const censorship = local?.['censorship'];
  const compatibilityNote = local?.['compatibilityNote'];
  return {
    qualityScore: typeof score === 'number' && Number.isFinite(score) ? score : 0,
    qualityLabel: typeof label === 'string' && label.trim() !== '' ? label : '未评级',
    qualityNote: typeof note === 'string' ? note : '',
    censorship:
      censorship === 'censored' || censorship === 'uncensored' || censorship === 'unknown'
        ? censorship
        : 'unknown',
    compatible: local?.['compatible'] !== false,
    compatibilityNote: typeof compatibilityNote === 'string' ? compatibilityNote : '',
  };
}

function censorshipLabel(value: LocalMeta['censorship']): string {
  return value === 'uncensored' ? '无审查' : value === 'censored' ? '有审查' : '审查状态未知';
}

function compareLocalOptions(a: ModelConfigView, b: ModelConfigView): number {
  const left = localMeta(a);
  const right = localMeta(b);
  if (left.qualityScore !== right.qualityScore) return right.qualityScore - left.qualityScore;
  const rank = (value: LocalMeta['censorship']): number =>
    value === 'uncensored' ? 2 : value === 'censored' ? 1 : 0;
  if (rank(left.censorship) !== rank(right.censorship)) {
    return rank(right.censorship) - rank(left.censorship);
  }
  if (left.compatible !== right.compatible) return left.compatible ? -1 : 1;
  return displayName(a).localeCompare(displayName(b));
}

function localQualityLabel(row: ModelConfigView | ModelSlotModelView): string {
  const meta = localMeta(row);
  return `质量 ${String(meta.qualityScore)} · ${meta.qualityLabel} · ${censorshipLabel(meta.censorship)}`;
}

function runtimeKindOf(slot: ModelSlotType): DesktopModelRuntimeStatus['kind'] {
  if (slot === 'writer' || slot === 'auditor') return 'local-chat';
  if (slot === 'embedding') return 'local-embedding';
  return 'local-rerank';
}

function runtimeFor(
  slot: ModelSlotType,
  selected: ModelSlotModelView | null,
  runtimes: readonly DesktopModelRuntimeStatus[] | null | undefined,
): DesktopModelRuntimeStatus | null {
  if (selected === null || !selected.local) return null;
  return runtimes?.find((runtime) => runtime.kind === runtimeKindOf(slot)) ?? null;
}

function optionReason(slot: ModelSlotType, row: ModelConfigView, desktop: boolean): string | null {
  if (row.kind !== MODEL_SLOT_KIND[slot]) return `不是 ${MODEL_SLOT_KIND[slot]} 模型`;
  const missing = MODEL_SLOT_REQUIRED_CAPABILITIES[slot].filter(
    (key) => row.capabilities?.[key] !== true,
  );
  if (missing.length > 0) return `缺 ${missing.join(' / ')}`;
  if (slot === 'embedding') {
    const raw = row.capabilities?.['embedding_dim'] ?? row.capabilities?.['dim'];
    const dim = typeof raw === 'number' ? raw : 2560;
    if (dim !== 2560) return `维度 ${String(dim)} ≠ 2560`;
  }
  if (isLocal(row) && !desktop) return '本机模型需要桌面版托管';
  if (slot === 'writer' || slot === 'auditor') {
    if (isLocal(row) && typeof localDescriptor(row)?.['artifactId'] !== 'string') {
      return '缺少本机 artifactId，请重新扫描本机模型目录';
    }
    if (isLocal(row) && !localMeta(row).compatible) {
      const note = localMeta(row).compatibilityNote;
      return `当前运行时不可用${note === '' ? '' : `：${note}`}`;
    }
  }
  return null;
}

function groupModels(
  slot: ModelSlotType,
  models: readonly ModelConfigView[],
): { readonly cloud: readonly ModelConfigView[]; readonly local: readonly ModelConfigView[] } {
  const eligible = models.filter((model) => model.kind === MODEL_SLOT_KIND[slot]);
  return {
    cloud: eligible.filter((model) => !isLocal(model)),
    // 本机主笔/检察官统一按质量降序；同分无审查优先，不可用项排在可用项之后。
    local: eligible.filter((model) => isLocal(model)).sort(compareLocalOptions),
  };
}

function toSlotView(slot: ModelSlotType, row: ModelConfigView): ModelSlotModelView {
  const missing = MODEL_SLOT_REQUIRED_CAPABILITIES[slot].filter(
    (key) => row.capabilities?.[key] !== true,
  );
  return {
    id: row.id,
    mode: row.mode,
    provider: row.provider,
    kind: row.kind,
    modelName: row.modelName,
    baseUrl: row.baseUrl,
    capabilities: row.capabilities,
    status: row.status,
    local: isLocal(row),
    requiredCapabilities: MODEL_SLOT_REQUIRED_CAPABILITIES[slot],
    missingCapabilities: missing,
    ready: missing.length === 0,
  };
}

function selectedView(
  slot: ModelSlotType,
  selection: ModelSlotSelection,
  views: ModelSlotsView | null,
  models: readonly ModelConfigView[],
): ModelSlotModelView | null {
  const id = selection[slot] ?? null;
  if (id === null) return null;
  const fromServer = views?.slots[slot] ?? null;
  if (fromServer !== null && fromServer.id === id) return fromServer;
  const row = models.find((model) => model.id === id);
  return row === undefined ? null : toSlotView(slot, row);
}

export interface ModelSlotsPanelProps {
  readonly onChanged?: () => void;
}

export function ModelSlotsPanel({ onChanged }: ModelSlotsPanelProps): ReactElement {
  const [shell, setShell] = useState<DesktopShell | null>(null);
  const [models, setModels] = useState<readonly ModelConfigView[]>([]);
  const [views, setViews] = useState<ModelSlotsView | null>(null);
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [selection, setSelection] = useState<ModelSlotSelection>({
    writer: null,
    auditor: null,
    memory: null,
    embedding: null,
    rerank: null,
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  /** 选择后自动应用：桌面端默认开；失败会自动关掉，避免同一个坏选择反复重启本机服务。 */
  const [autoApply, setAutoApply] = useState(true);

  useEffect(() => {
    setShell(desktopShell());
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    setError('');
    try {
      const [nextViews, nextModels] = await Promise.all([api.getModelSlots(), api.listModels()]);
      setViews(nextViews);
      setModels(nextModels.items);
      const nextSelection = {
        writer: nextViews.slots.writer?.id ?? null,
        auditor: nextViews.slots.auditor?.id ?? null,
        memory: nextViews.slots.memory?.id ?? null,
        embedding: nextViews.slots.embedding?.id ?? null,
        rerank: nextViews.slots.rerank?.id ?? null,
      };
      setSelection((current) => ({ ...current, ...nextSelection }));
      if (shell !== null) setInfo(await shell.getInfo());
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '读取模型编制失败');
    } finally {
      setLoading(false);
    }
  }, [shell]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 启动/切换期间状态会从 starting 走到 ready；只在中间态轮询，避免页面常驻打桥。
  useEffect(() => {
    const runtimes = info?.modelRuntimes ?? [];
    const active = busy
      || info?.modelRuntimeBusy === true
      || runtimes.some((runtime) => runtime.state === 'starting' || runtime.state === 'stopping');
    if (!active || shell === null) return;
    const timer = setInterval(() => {
      void shell.getInfo().then(setInfo);
    }, 1_500);
    return () => clearInterval(timer);
  }, [busy, info?.modelRuntimeBusy, info?.modelRuntimes, shell]);

  const estimatedMb = useMemo(() => {
    const catalog = new Map((info?.localModels ?? []).map((model) => [model.artifactId, model]));
    let total = 0;
    const countedChat = new Set<string>();
    for (const slot of ['writer', 'auditor'] as const) {
      const row = selectedView(slot, selection, views, models);
      const artifact = localDescriptor(row ?? undefined)?.['artifactId'];
      if (typeof artifact === 'string' && !countedChat.has(artifact)) {
        countedChat.add(artifact);
        total += catalog.get(artifact)?.estimatedRamMb ?? 0;
      }
    }
    for (const slot of ['embedding', 'rerank'] as const) {
      const row = selectedView(slot, selection, views, models);
      if (row !== null && row.local) total += slot === 'embedding' ? 2_500 : 2_200;
    }
    return total;
  }, [info?.localModels, models, selection, views]);

  const localRowFor = (artifactId: string): ModelConfigView | undefined =>
    models.find((model) => {
      const local = localDescriptor(model);
      return local?.['artifactId'] === artifactId;
    });

  const allowLocalAuditor = async (artifactId: string): Promise<void> => {
    const row = localRowFor(artifactId);
    if (row === undefined) return;
    setBusy(true);
    setError('');
    try {
      const local = localDescriptor(row) ?? {};
      await api.saveModel({
        mode: 'byok',
        provider: row.provider,
        kind: 'chat',
        modelName: row.modelName,
        baseUrl: row.baseUrl ?? '',
        capabilities: {
          ...(row.capabilities ?? {}),
          json_schema: true,
          local: { ...local, jsonSchema: true },
        },
      });
      await refresh();
      setMessage(`${displayName(row)} 已允许用于检察官；巡检失败仍按既有口径降级为 warning。`);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '更新本机模型能力失败');
    } finally {
      setBusy(false);
    }
  };

  const apply = async (): Promise<void> => {
    setBusy(true);
    setMessage('');
    setError('');
    try {
      if (shell === null) {
        const hasLocal = MODEL_SLOT_TYPES.some((slot) => selectedView(slot, selection, views, models)?.local === true);
        if (hasLocal) {
          setError('本机模型需要桌面版托管；浏览器形态只能保存云端选择。');
          return;
        }
        const saved = await api.saveModelSlots(selection);
        setViews(saved);
        setMessage('模型编制已保存（云端模型，无需本机启停）。');
        onChanged?.();
        return;
      }
      const result = await shell.applyModelSelection(selection);
      setInfo(await shell.getInfo());
      if (!result.ok) {
        setAutoApply(false);
        setError(result.message);
        return;
      }
      setMessage(result.message);
      await refresh();
      onChanged?.();
    } catch (catchError) {
      setAutoApply(false);
      setError(catchError instanceof Error ? catchError.message : '应用模型编制失败');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!autoApply || busy || loading || shell === null) return;
    const server = {
      writer: views?.slots.writer?.id ?? null,
      auditor: views?.slots.auditor?.id ?? null,
      memory: views?.slots.memory?.id ?? null,
      embedding: views?.slots.embedding?.id ?? null,
      rerank: views?.slots.rerank?.id ?? null,
    };
    const dirty = MODEL_SLOT_TYPES.some(
      (slot) => (selection[slot] ?? null) !== (server[slot] ?? null),
    );
    if (!dirty) return;
    const timer = setTimeout(() => {
      void apply();
    }, 1_200);
    return () => clearTimeout(timer);
    // apply 故意不放进依赖：它每次渲染都是新函数，放进去会让防抖永远重新计时。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoApply, busy, loading, selection, shell, views]);

  if (loading) return <Skeleton lines={5} height={22} label="正在读取模型编制" />;

  return (
    <div className="stack" data-testid="model-slots-panel">
      <div className="spread">
        <div>
          <h3 style={{ fontFamily: 'var(--serif)' }}>当前模型编制</h3>
          <p className="muted">
            选择即进入应用流程：桌面端会先停掉不再需要的本机进程，再启动选中的本机模型；
            全部就绪后才保存。主笔与检察官只能共用一个本机对话模型。本机下拉按质量分从高到低排列，
            并标注有审查 / 无审查；已知当前运行时不可用的模型不会出现在列表中。
          </p>
        </div>
        <div className="row">
          <Badge tone={estimatedMb === 0 ? 'green' : estimatedMb > 24 * 1024 ? 'amber' : 'accent'}>
            预计占用 {estimatedMb === 0 ? '—' : `${(estimatedMb / 1024).toFixed(1)} GB`}
          </Badge>
          <label className="muted">
            <input
              type="checkbox"
              checked={autoApply}
              disabled={shell === null}
              onChange={(event) => setAutoApply(event.target.checked)}
            />{' '}
            选择后自动应用
          </label>
          <Button onClick={() => void refresh()} disabled={busy}>刷新状态</Button>
          <Button variant="primary" onClick={() => void apply()} disabled={busy}>
            {busy ? '正在应用…' : '应用模型编制'}
          </Button>
        </div>
      </div>

      {message !== '' ? <p role="status" className="muted">{message}</p> : null}
      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}

      <div className="grid grid--2">
        {MODEL_SLOT_TYPES.map((slot) => {
          const selected = selectedView(slot, selection, views, models);
          const groups = groupModels(slot, models);
          const runtime = runtimeFor(slot, selected, info?.modelRuntimes);
          const candidates = [...groups.cloud, ...groups.local];
          return (
            <section key={slot} className="panel stack" aria-label={`${MODEL_SLOT_LABELS[slot]}槽位`}>
              <div className="spread">
                <h3 style={{ fontFamily: 'var(--serif)' }}>{MODEL_SLOT_LABELS[slot]}</h3>
                {selected === null ? (
                  <Badge tone="amber">未绑定</Badge>
                ) : selected.local ? (
                  <Badge tone={runtime?.state === 'ready' ? 'green' : runtime?.state === 'failed' ? 'amber' : 'accent'}>
                    {runtime === null ? '本机 · 未启动' : `本机 · ${RUNTIME_LABEL[runtime.state]}`}
                  </Badge>
                ) : (
                  <Badge tone="green">云端 API</Badge>
                )}
              </div>
              <p className="muted">{SLOT_HINT[slot]}</p>
              <div className="field">
                <label htmlFor={`model-slot-${slot}`}>模型</label>
                <select
                  id={`model-slot-${slot}`}
                  value={selection[slot] ?? ''}
                  onChange={(event) =>
                    setSelection((current) => ({
                      ...current,
                      [slot]: event.target.value === '' ? null : event.target.value,
                    }))
                  }
                >
                  <option value="">未绑定</option>
                  {groups.cloud.length > 0 ? (
                    <optgroup label="云端模型">
                      {groups.cloud.map((model) => {
                        const reason = optionReason(slot, model, shell !== null);
                        return (
                          <option key={model.id} value={model.id} disabled={reason !== null}>
                            {displayName(model)}（{model.provider}）{reason === null ? '' : ` — ${reason}`}
                          </option>
                        );
                      })}
                    </optgroup>
                  ) : null}
                  {groups.local.length > 0 ? (
                    <optgroup label="本机模型">
                      {groups.local.map((model) => {
                        const reason = optionReason(slot, model, shell !== null);
                        return (
                          <option key={model.id} value={model.id} disabled={reason !== null}>
                            {displayName(model)}（本机）
                            {slot === 'writer' || slot === 'auditor'
                              ? ` · ${localQualityLabel(model)}`
                              : ''}
                            {reason === null ? '' : ` — ${reason}`}
                          </option>
                        );
                      })}
                    </optgroup>
                  ) : null}
                </select>
              </div>
              {selected !== null ? (
                <div className="stack">
                  <span className="muted mono">
                    {selected.modelName} @ {selected.baseUrl ?? '（无地址）'}
                  </span>
                  {selected.local && (slot === 'writer' || slot === 'auditor') ? (
                    <span className="muted">
                      {localQualityLabel(selected)}
                      {localMeta(selected).qualityNote === '' ? '' : ` · ${localMeta(selected).qualityNote}`}
                    </span>
                  ) : null}
                  {runtime !== null ? (
                    <span className="muted">
                      {runtime.note}
                      {runtime.pid === null ? '' : `（PID ${String(runtime.pid)}）`}
                    </span>
                  ) : selected.local ? (
                    <span className="muted">本机模型尚未启动；应用编制后由桌面端拉起。</span>
                  ) : (
                    <span className="muted">调用云端 API；不占用本机模型内存。</span>
                  )}
                  {(selected.missingCapabilities ?? []).length > 0 ? (
                    <span style={{ color: 'var(--amber-ink)' }}>
                      缺少必需能力：{(selected.missingCapabilities ?? []).join('、')}
                    </span>
                  ) : null}
                </div>
              ) : (
                <span className="muted">未绑定：该角色不会调用模型。</span>
              )}
              {candidates.length === 0 ? (
                <span className="muted">
                  还没有可选的 {MODEL_SLOT_KIND[slot]} 模型；先到「模型」分栏添加云端模型，或把 GGUF 放进本机模型目录。
                </span>
              ) : null}
            </section>
          );
        })}
      </div>

      <Panel title="本机模型目录">
        {info?.localModels === null || info?.localModels === undefined ? (
          <p className="muted">未连接桌面壳，读不到本机模型目录。</p>
        ) : info.localModels.length === 0 ? (
          <p className="muted">
            没有发现本机 GGUF。把模型放到数据目录的 models 子目录，或设 NOVEL_MODEL_DIRS 指向模型目录。
          </p>
        ) : (
          <>
          <p className="muted">
            在 GGUF 旁放同名的 <span className="mono">.gguf.json</span> 可覆盖显示名、上下文窗口、
            预计内存与 JSON Schema 声明；应用不静默下载权重。
          </p>
          <ul className="list-plain">
            {info.localModels.map((model) => {
              const row = localRowFor(model.artifactId);
              const allowed = row?.capabilities?.['json_schema'] === true;
              return (
                <li key={model.artifactId}>
                  <span>{model.displayName}</span>
                  <span className="muted mono">
                    质量 {model.qualityScore} · {model.qualityLabel} ·{' '}
                    {censorshipLabel(model.censorship)} · {model.contextWindow} ctx ·{' '}
                    {Math.round(model.estimatedRamMb / 102.4) / 10} GB ·{' '}
                    {model.compatible ? '' : '当前运行时不可用 · '}
                    {allowed ? '可绑定检察官' : '未声明 JSON Schema'}
                  </span>
                  <span className="muted mono">{model.path}</span>
                  {model.qualityNote !== '' ? <span className="muted">{model.qualityNote}</span> : null}
                  {!model.compatible && model.compatibilityNote !== '' ? (
                    <span style={{ color: 'var(--amber-ink)' }}>{model.compatibilityNote}</span>
                  ) : null}
                  {allowed ? (
                    <span className="muted">用于检察官时按提示词约束 JSON；巡检失败只降级 warning。</span>
                  ) : (
                    <Button
                      size="sm"
                      disabled={busy || row === undefined}
                      onClick={() => void allowLocalAuditor(model.artifactId)}
                    >
                      允许用于检察官
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          </>
        )}
      </Panel>

      {info?.modelRuntimes !== null && info?.modelRuntimes !== undefined && info.modelRuntimes.length > 0 ? (
        <Panel title="本机运行时">
          <ul className="list-plain">
            {info.modelRuntimes.map((runtime) => (
              <li key={runtime.key}>
                <span>{RUNTIME_LABEL[runtime.state]} · {runtime.model}</span>
                <span className="muted mono">
                  {runtime.baseUrl}
                  {runtime.owned ? ' · 本应用管理' : ' · 外部/不归本应用停止'}
                  {runtime.pid === null ? '' : ` · PID ${String(runtime.pid)}`}
                </span>
                <span className="muted">{runtime.note}</span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </div>
  );
}

/**
 * 主笔采样参数（`model_routes.params_json`，writer 路由）：
 * top_p / repeat_penalty / seed / 关思考。此前只能裸调 API 或改库。
 * 留空 = 不下发该参数（模型用自己的默认）；越界值服务端会丢弃并记警告。
 */
export function WriterSamplingPanel(): ReactElement {
  const [route, setRoute] = useState<ModelRouteView | null>(null);
  const [topP, setTopP] = useState('');
  const [repeatPenalty, setRepeatPenalty] = useState('');
  const [seed, setSeed] = useState('');
  const [think, setThink] = useState<'on' | 'off' | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async (): Promise<void> => {
    try {
      const result = await api.listModelRoutes();
      const writer = result.items.find((item) => item.taskType === 'writer') ?? null;
      setRoute(writer);
      const params = writer?.params ?? null;
      setTopP(typeof params?.top_p === 'number' ? String(params.top_p) : '');
      setRepeatPenalty(typeof params?.repeat_penalty === 'number' ? String(params.repeat_penalty) : '');
      setSeed(typeof params?.seed === 'number' ? String(params.seed) : '');
      setThink(params?.think === 'on' || params?.think === 'off' ? params.think : '');
      setError('');
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '读取主笔路由失败');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(async (): Promise<void> => {
    setBusy(true);
    setError('');
    setMessage('');
    const params: Record<string, unknown> = {};
    const num = (value: string): number | null => {
      const parsed = Number(value);
      return value.trim() === '' || Number.isNaN(parsed) ? null : parsed;
    };
    const topPValue = num(topP);
    const penaltyValue = num(repeatPenalty);
    const seedValue = num(seed);
    try {
      if (topPValue !== null && (topPValue <= TOP_P_MIN_EXCLUSIVE || topPValue > TOP_P_MAX)) {
        setError('top_p 必须在 (0, 1] 区间（例如 0.9）');
        return;
      }
      if (penaltyValue !== null && (penaltyValue < REPEAT_PENALTY_MIN || penaltyValue > REPEAT_PENALTY_MAX)) {
        setError(`重复惩罚必须在 ${String(REPEAT_PENALTY_MIN)}–${String(REPEAT_PENALTY_MAX)}（低于 0.8 等于鼓励重复）`);
        return;
      }
      if (seedValue !== null && (!Number.isInteger(seedValue) || seedValue < 0 || seedValue > SEED_MAX)) {
        setError('seed 必须是 0 到 2147483647 的整数；留空表示不固定');
        return;
      }
      if (topPValue !== null) params.top_p = topPValue;
      if (penaltyValue !== null) params.repeat_penalty = penaltyValue;
      if (seedValue !== null) params.seed = seedValue;
      if (think !== '') params.think = think;
      // 采样参数和「选谁」同存一条路由：保存时必须原样带回主备模型，否则会把编制清空。
      const saved = await api.saveModelRoute({
        taskType: 'writer',
        primaryModelId: route?.primaryModelId ?? null,
        fallbackModelIds: route?.fallbackModelIds ?? [],
        params,
      });
      setRoute(saved);
      setMessage('采样参数已保存；从下一章生成开始生效。');
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '保存采样参数失败');
    } finally {
      setBusy(false);
    }
  }, [route, repeatPenalty, seed, think, topP]);

  return (
    <Panel title="主笔采样参数">
      <div className="stack">
        <p className="muted">
          只影响「主笔」的采样：top_p 与重复惩罚调文风的随机度和复读感，seed 固定后同参数可复现，
          「关思考」适配会把正文写进思考通道的模型。留空 = 不下发，用模型默认；从下一章生效，已生成的章不变。
        </p>
        {error === '' ? null : <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p>}
        {message === '' ? null : <p role="status">{message}</p>}
        <div className="form-grid">
          <div className="field">
            <label htmlFor="writer-top-p">top_p（0–1，留空用默认）</label>
            <input id="writer-top-p" inputMode="decimal" value={topP} onChange={(event) => setTopP(event.target.value)} placeholder="0.9" />
          </div>
          <div className="field">
            <label htmlFor="writer-repeat-penalty">重复惩罚（0.8–2，留空用默认）</label>
            <input id="writer-repeat-penalty" inputMode="decimal" value={repeatPenalty} onChange={(event) => setRepeatPenalty(event.target.value)} placeholder="1.1" />
          </div>
          <div className="field">
            <label htmlFor="writer-seed">seed（整数，留空不固定）</label>
            <input id="writer-seed" inputMode="numeric" value={seed} onChange={(event) => setSeed(event.target.value)} placeholder="不固定" />
          </div>
          <div className="field">
            <label htmlFor="writer-think">思考通道</label>
            <select id="writer-think" value={think} onChange={(event) => setThink(event.target.value as 'on' | 'off' | '')}>
              <option value="">模型默认</option>
              <option value="off">关（正文跑进思考通道的模型选这个）</option>
              <option value="on">开</option>
            </select>
          </div>
        </div>
        <Button disabled={busy} onClick={() => void save()} data-testid="writer-sampling-save">
          {busy ? '保存中…' : '保存采样参数'}
        </Button>
      </div>
    </Panel>
  );
}
