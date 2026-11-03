/**
 * 桌面版「启动即接上本机向量模型」的决策与落库（ADR-21 同族，不收钱路径默认自动配好）。
 *
 * 用户要的是：打开应用就能用本机嵌入，不要在设置页填 Key、也不要手填地址。
 * 拆成两步：①`ensureLocalVectorService()`（desktop-runtime）确认 Ollama 在跑且模型已装；
 * ②这里通过**服务自己的接口**落一条无 Key 的嵌入配置——复用 `POST /models` 这条契约，
 * 不在服务启动路径里加特例，也不绕过校验；设置页看到的和手工配出来的完全是同一行。
 *
 * 三条硬规矩：
 * - **已有嵌入配置一律不动**（哪怕它指向别处或带着一个历史遗留的假 Key）：那是作者的选择，
 *   自动补配只在「一条都没有」时发生；
 * - 本机服务没就绪就**什么都不写**，缺向量只是检索降级，写坏配置反而会让人以为向量在跑；
 * - 这一步永不阻断启动：报错进状态与日志，界面照常打开。
 */
'use strict';

import {
  LOCAL_EMBEDDING_DEFAULTS,
  LOCAL_RERANK_DEFAULTS,
  LOCAL_WRITER_DEFAULTS,
  localWriterBaseUrl,
  type LocalChatModel,
  type LocalRerankStatus,
  type LocalVectorStatus,
  type LocalWriterStatus,
} from '@novel/desktop-runtime';

/** 服务 `/models` 返回里我们关心的字段（不复制整张表，只够做「有没有这条配置」的判断）。 */
export interface ExistingModelRow {
  readonly id: string;
  readonly kind: string;
  readonly modelName: string;
  readonly baseUrl: string | null;
}

/** 自动补配的载荷：嵌入与重排只差 `capabilities`，其余同一条 `POST /models` 契约。 */
export type ModelSeedPayload =
  | {
      readonly mode: 'byok';
      readonly provider: string;
      readonly kind: 'embedding';
      readonly modelName: string;
      readonly baseUrl: string;
      readonly capabilities: {
        readonly embedding_dim: number;
        readonly timeout_ms: number;
        readonly local: Record<string, unknown>;
      };
    }
  | {
      readonly mode: 'byok';
      readonly provider: string;
      readonly kind: 'rerank';
      readonly modelName: string;
      readonly baseUrl: string;
      readonly capabilities: {
        readonly candidateLimit: number;
        readonly timeout_ms: number;
        readonly local: Record<string, unknown>;
      };
    }
  | {
      readonly mode: 'byok';
      readonly provider: string;
      readonly kind: 'chat';
      readonly modelName: string;
      readonly baseUrl: string;
      /** 本机主笔必须声明真实窗口与超时，否则预算按 128K 组装、调用 60 秒被掐断。 */
      readonly capabilities: {
        readonly stream: true;
        readonly context_window: number;
        readonly timeout_ms: number;
        readonly json_schema: boolean;
        readonly estimated_ram_mb: number;
        readonly local: Record<string, unknown>;
      };
    };

export type VectorSeedAction =
  | { readonly kind: 'skip'; readonly reason: string }
  | { readonly kind: 'reuse'; readonly reason: string }
  | { readonly kind: 'seed'; readonly payload: ModelSeedPayload };

/**
 * 纯决策：给出「本机服务状态 + 库里已有的模型行」，返回要不要补配。
 *
 * 单独抽出来是因为这三条规矩只能靠断言钉住——真机上「已有配置」和「一条都没有」
 * 差一个分支，写错就是覆盖作者手配的模型或对着没起的服务空写一行。
 */
export function planVectorSeed(
  status: LocalVectorStatus,
  existing: readonly ExistingModelRow[],
): VectorSeedAction {
  const embedding = existing.find((row) => row.kind === 'embedding');
  if (embedding !== undefined) {
    return {
      kind: 'reuse',
      reason: `库里已有嵌入配置（${embedding.modelName}${
        embedding.baseUrl === null ? '' : ` @ ${embedding.baseUrl}`
      }），自动补配不覆盖它。`,
    };
  }
  if (status.state !== 'ready') {
    return { kind: 'skip', reason: status.note };
  }
  return {
    kind: 'seed',
    payload: {
      mode: 'byok',
      provider: LOCAL_EMBEDDING_DEFAULTS.provider,
      kind: 'embedding',
      modelName: status.model,
      baseUrl: status.baseUrl,
      capabilities: {
        embedding_dim: LOCAL_EMBEDDING_DEFAULTS.dim,
        // 本机一批 32 块实测 60–120s；写死 60s 会让整本书停在「解析完成但向量生成失败」
        timeout_ms: LOCAL_EMBEDDING_DEFAULTS.timeoutMs,
        local: {
          runtime: 'ollama',
          model: status.model,
          baseUrl: status.baseUrl,
          estimated_ram_mb: 2500,
        },
      },
    },
  };
}

/**
 * 重排这条的同一套规矩（与嵌入并列，不复用同一个判断是因为缺席后果不同）：
 * 已有 `kind='rerank'` 行一律不动；服务没起来什么都不写。
 *
 * 为什么要写这一行：生成期的召回只有在 `model_configs` 里存在可用的 rerank 配置时才会去调
 * 重排（见文档 §七.4），服务起了但库里没行，表现就是「重排在跑但召回没用它」。
 */
export function planRerankSeed(
  rerank: LocalRerankStatus,
  existing: readonly ExistingModelRow[],
): VectorSeedAction {
  const row = existing.find((item) => item.kind === 'rerank');
  if (row !== undefined) {
    return {
      kind: 'reuse',
      reason: `库里已有重排配置（${row.modelName}${row.baseUrl === null ? '' : ` @ ${row.baseUrl}`}），自动补配不覆盖它。`,
    };
  }
  if (rerank.state !== 'ready') {
    return { kind: 'skip', reason: rerank.note };
  }
  return {
    kind: 'seed',
    payload: {
      mode: 'byok',
      provider: LOCAL_RERANK_DEFAULTS.provider,
      kind: 'rerank',
      modelName: rerank.model,
      baseUrl: rerank.baseUrl,
      capabilities: {
        candidateLimit: LOCAL_RERANK_DEFAULTS.candidateLimit,
        // CPU 实测 50 块 ≈49s：超时按候选数留足，写死 15s 会把每次都判成超时并静默回落 RRF
        timeout_ms: LOCAL_RERANK_DEFAULTS.timeoutMs,
        local: {
          runtime: 'python-tei',
          model: rerank.model,
          baseUrl: rerank.baseUrl,
          estimated_ram_mb: 2200,
        },
      },
    },
  };
}
/**
 * 本机主笔这条的同一套规矩，但**更保守**：只要库里已有任何一条 `kind='chat'` 配置
 * （哪怕指向云端），就绝不自动补本机行——主笔是作者明确选定的，不能因为「本机起了个服务」就被改掉。
 */
export function planWriterSeed(
  writer: LocalWriterStatus,
  existing: readonly ExistingModelRow[],
): VectorSeedAction {
  const row = existing.find((item) => item.kind === 'chat');
  if (row !== undefined) {
    return {
      kind: 'reuse',
      reason: `库里已有对话模型（${row.modelName}${row.baseUrl === null ? '' : ` @ ${row.baseUrl}`}），本机主笔不自动补配。`,
    };
  }
  if (writer.state !== 'ready') {
    return { kind: 'skip', reason: writer.note };
  }
  return {
    kind: 'seed',
    payload: {
      mode: 'byok',
      provider: LOCAL_WRITER_DEFAULTS.provider,
      kind: 'chat',
      modelName: writer.model,
      baseUrl: writer.baseUrl,
      capabilities: {
        stream: true,
        context_window: LOCAL_WRITER_DEFAULTS.ctx,
        timeout_ms: LOCAL_WRITER_DEFAULTS.timeoutMs,
        json_schema: false,
        estimated_ram_mb: 20_000,
        local: {
          runtime: 'llamacpp',
          artifactId: writer.model,
          displayName: writer.model,
          estimatedRamMb: 20_000,
          contextWindow: LOCAL_WRITER_DEFAULTS.ctx,
          cpuMoe: false,
        },
      },
    },
  };
}

export interface VectorSeedReport {
  readonly action: VectorSeedAction['kind'];
  readonly state: LocalVectorStatus['state'];
  readonly modelId: string | null;
  readonly latencyMs: number | null;
  readonly note: string;
  /** 传了 `rerank` 才有这三项：重排这条与嵌入分开报，缺席后果不同。 */
  readonly rerankAction?: VectorSeedAction['kind'];
  readonly rerankModelId?: string | null;
  readonly rerankNote?: string;
  /** 传了 `writer` 才有这三项：本机主笔与向量服务分开报，缺席只影响「本机写作」。 */
  readonly writerAction?: VectorSeedAction['kind'];
  readonly writerModelId?: string | null;
  readonly writerNote?: string;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface SeedDeps {
  /** 服务的本地基址（桌面版端口由 service-host 分配）。 */
  readonly apiBase: string;
  readonly status: LocalVectorStatus;
  /** 本机重排服务的结论；不给就不碰 rerank 这条（浏览器/测试形态）。 */
  readonly rerank?: LocalRerankStatus;
  /** 本机主笔的结论；不给就不碰 chat 这条。 */
  readonly writer?: LocalWriterStatus;
  readonly fetchImpl?: FetchLike;
  readonly log?: (line: string) => void;
}

async function jsonAt(fetchImpl: FetchLike, url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, init);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${url} → HTTP ${String(response.status)}｜${text.slice(0, 200)}`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function itemsOf(payload: Record<string, unknown>): ExistingModelRow[] {
  const data = payload['data'] as { items?: unknown } | undefined;
  const items = Array.isArray(data?.items) ? (data?.items as Record<string, unknown>[]) : [];
  return items.map((item) => ({
    id: String(item['id'] ?? ''),
    kind: String(item['kind'] ?? ''),
    modelName: String(item['modelName'] ?? ''),
    baseUrl: typeof item['baseUrl'] === 'string' ? item['baseUrl'] : null,
  }));
}

interface SeedOutcome {
  readonly action: VectorSeedAction['kind'];
  readonly modelId: string | null;
  readonly latencyMs: number | null;
  readonly note: string;
  /** `ready` 探活通过；`failed` 写过但探活不过；`skipped` 压根没写。 */
  readonly state: 'ready' | 'failed' | 'skipped';
}

/**
 * 把一条计划落到库里并探活（嵌入与重排共用同一条 `POST /models` → `POST /models/:id/test` 契约）。
 *
 * 写失败与探活失败分两报：配置已经落库时留着比删掉有用（服务稍后起来就能直接用），
 * 但结论必须如实标 `failed`，不能让它读起来像「已经配好可用」。
 */
async function seedOne(
  plan: VectorSeedAction,
  label: string,
  fetchImpl: FetchLike,
  base: string,
  log: (line: string) => void,
): Promise<SeedOutcome> {
  if (plan.kind !== 'seed') {
    log(plan.reason);
    return { action: plan.kind, modelId: null, latencyMs: null, note: plan.reason, state: 'skipped' };
  }
  let modelId = '';
  try {
    // 不带 key 字段：`saveModel` 只在 key 非空时写 KeyVault，本机服务本来就没有鉴权
    const created = await jsonAt(fetchImpl, `${base}/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(plan.payload),
    });
    modelId = String((created['data'] as { id?: string } | undefined)?.id ?? '');
    if (modelId === '') throw new Error('建了配置却没返回 id');
  } catch (error) {
    const note = `自动写入本机${label}配置失败：${(error as Error).message}`;
    log(note);
    return { action: 'seed', modelId: null, latencyMs: null, note, state: 'failed' };
  }
  try {
    const tested = await jsonAt(fetchImpl, `${base}/models/${modelId}/test`, { method: 'POST' });
    // 接口封套是 `{code, data}`：`latencyMs` 在 `data` 里，读顶层会永远拿到 null
    const data = (tested['data'] as Record<string, unknown> | undefined) ?? tested;
    const latencyMs = typeof data['latencyMs'] === 'number' ? data['latencyMs'] : null;
    const note = `已自动配好本机${label}模型 ${plan.payload.modelName}（无 Key，${plan.payload.baseUrl}），探活 ${
      latencyMs === null ? 'ok' : `${String(latencyMs)}ms`
    }。`;
    log(note);
    return { action: 'seed', modelId, latencyMs, note, state: 'ready' };
  } catch (error) {
    const note = `已写入本机${label}配置，但探活失败：${(error as Error).message}`;
    log(note);
    return { action: 'seed', modelId, latencyMs: null, note, state: 'failed' };
  }
}

export interface LocalChatConfigReport {
  readonly artifactId: string;
  readonly modelId: string | null;
  readonly note: string;
}

/**
 * 把本机模型目录登记成 `model_configs` 行（幂等 upsert）。
 *
 * 不探活：llama-server 只在槽位选中后才启动，启动前探活必然失败；
 * 能力位（stream / json_schema）来自目录描述，未声明 JSON Schema 的模型不会出现在检察官可选项里。
 */
export async function ensureLocalChatConfigs(deps: {
  readonly apiBase: string;
  readonly catalog: readonly LocalChatModel[];
  readonly fetchImpl?: FetchLike;
  readonly log?: (line: string) => void;
}): Promise<LocalChatConfigReport[]> {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const log = deps.log ?? ((line) => console.log(`[desktop] ${line}`));
  const base = `${deps.apiBase.replace(/\/+$/u, '')}/api/v1`;
  const out: LocalChatConfigReport[] = [];
  // 已有行里可能带有用户点过「允许用于检察官」的 json_schema=true；
  // 重新扫描目录不能把这个声明覆盖回目录默认值。
  let existing: Record<string, unknown>[] = [];
  try {
    const payload = await jsonAt(fetchImpl, `${base}/models`);
    const items = (payload['data'] as { items?: unknown } | undefined)?.items;
    existing = Array.isArray(items) ? (items as Record<string, unknown>[]) : [];
  } catch {
    existing = [];
  }
  for (const model of deps.catalog) {
    try {
      const previous = existing.find(
        (item) =>
          item['provider'] === LOCAL_WRITER_DEFAULTS.provider &&
          item['kind'] === 'chat' &&
          item['modelName'] === model.artifactId,
      );
      const previousCapabilities =
        typeof previous?.['capabilities'] === 'object' && previous['capabilities'] !== null
          ? (previous['capabilities'] as Record<string, unknown>)
          : {};
      const previousLocal =
        typeof previousCapabilities['local'] === 'object' && previousCapabilities['local'] !== null
          ? (previousCapabilities['local'] as Record<string, unknown>)
          : {};
      const created = await jsonAt(fetchImpl, `${base}/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'byok',
          provider: LOCAL_WRITER_DEFAULTS.provider,
          kind: 'chat',
          modelName: model.artifactId,
          baseUrl: localWriterBaseUrl(),
          capabilities: {
            ...previousCapabilities,
            stream: true,
            json_schema: model.jsonSchema || previousCapabilities['json_schema'] === true,
            context_window: model.contextWindow,
            timeout_ms: LOCAL_WRITER_DEFAULTS.timeoutMs,
            estimated_ram_mb: model.estimatedRamMb,
            local: {
              ...previousLocal,
              runtime: 'llamacpp',
              artifactId: model.artifactId,
              displayName: model.displayName,
              estimatedRamMb: model.estimatedRamMb,
              contextWindow: model.contextWindow,
              cpuMoe: model.cpuMoe,
              jsonSchema: model.jsonSchema || previousLocal['jsonSchema'] === true,
              qualityScore: model.qualityScore,
              qualityLabel: model.qualityLabel,
              qualityNote: model.qualityNote,
              censorship: model.censorship,
              compatible: model.compatible,
              compatibilityNote: model.compatibilityNote,
            },
          },
        }),
      });
      const modelId = String((created['data'] as { id?: string } | undefined)?.id ?? '');
      out.push({
        artifactId: model.artifactId,
        modelId: modelId === '' ? null : modelId,
        note: modelId === '' ? '登记本机模型失败：响应没有 id' : `已登记本机模型 ${model.displayName}`,
      });
    } catch (error) {
      const note = `登记本机模型 ${model.displayName} 失败：${(error as Error).message}`;
      log(note);
      out.push({ artifactId: model.artifactId, modelId: null, note });
    }
  }
  return out;
}

/**
 * 启动后把两条本机模型服务对齐到库里：嵌入与重排各自「已有配置就不动、服务就绪才补配」。
 *
 * 返回报告而不抛错：调用方是启动流程，模型没接上不该让应用打不开。
 */
export async function ensureLocalVectorConfigs(deps: SeedDeps): Promise<VectorSeedReport> {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const log = deps.log ?? ((line) => console.log(`[desktop] ${line}`));
  const base = `${deps.apiBase.replace(/\/+$/u, '')}/api/v1`;

  let existing: ExistingModelRow[];
  try {
    existing = itemsOf(await jsonAt(fetchImpl, `${base}/models`));
  } catch (error) {
    const note = `读取模型列表失败，本次不自动配本机模型：${(error as Error).message}`;
    log(note);
    return {
      action: 'skip',
      state: deps.status.state,
      modelId: null,
      latencyMs: null,
      note,
      ...(deps.rerank === undefined ? {} : { rerankAction: 'skip' as const, rerankModelId: null, rerankNote: note }),
    };
  }

  const embedding = await seedOne(planVectorSeed(deps.status, existing), '嵌入', fetchImpl, base, log);
  const rerank =
    deps.rerank === undefined
      ? null
      : await seedOne(planRerankSeed(deps.rerank, existing), '重排', fetchImpl, base, log);
  const writer =
    deps.writer === undefined
      ? null
      : await seedOne(planWriterSeed(deps.writer, existing), '主笔', fetchImpl, base, log);

  return {
    action: embedding.action,
    // 没写成功时 `state` 回落到服务本身的结论（ready/not_installed/…），
    // 「skipped」只是我们没动手，不是服务状态，别把它冒充成服务出问题。
    state: embedding.state === 'skipped' ? deps.status.state : embedding.state,
    modelId: embedding.modelId,
    latencyMs: embedding.latencyMs,
    note: embedding.note,
    ...(rerank === null
      ? {}
      : { rerankAction: rerank.action, rerankModelId: rerank.modelId, rerankNote: rerank.note }),
    ...(writer === null
      ? {}
      : { writerAction: writer.action, writerModelId: writer.modelId, writerNote: writer.note }),
  };
}
