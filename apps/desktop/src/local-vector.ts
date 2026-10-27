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

import { LOCAL_EMBEDDING_DEFAULTS, localEmbeddingBaseUrl, type LocalVectorStatus } from '@novel/desktop-runtime';

/** 服务 `/models` 返回里我们关心的字段（不复制整张表，只够做「有没有嵌入配置」的判断）。 */
export interface ExistingModelRow {
  readonly id: string;
  readonly kind: string;
  readonly modelName: string;
  readonly baseUrl: string | null;
}

export type VectorSeedAction =
  | { readonly kind: 'skip'; readonly reason: string }
  | { readonly kind: 'reuse'; readonly reason: string }
  | {
      readonly kind: 'seed';
      readonly payload: {
        readonly mode: 'byok';
        readonly provider: string;
        readonly kind: 'embedding';
        readonly modelName: string;
        readonly baseUrl: string;
        readonly capabilities: { readonly embedding_dim: number; readonly timeout_ms: number };
      };
    };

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
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface SeedDeps {
  /** 服务的本地基址（桌面版端口由 service-host 分配）。 */
  readonly apiBase: string;
  readonly status: LocalVectorStatus;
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

/**
 * 确保本机嵌入服务可用，并在「一条嵌入配置都没有」时补上无 Key 的那条。
 *
 * 返回报告而不抛错：调用方是启动流程，向量没接上不该让应用打不开。
 */
export async function ensureLocalVectorConfigs(deps: SeedDeps): Promise<VectorSeedReport> {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const log = deps.log ?? ((line) => console.log(`[desktop] ${line}`));
  const base = `${deps.apiBase.replace(/\/+$/u, '')}/api/v1`;
  const fail = (note: string): VectorSeedReport => ({
    action: 'skip',
    state: deps.status.state,
    modelId: null,
    latencyMs: null,
    note,
  });

  let existing: ExistingModelRow[];
  try {
    existing = itemsOf(await jsonAt(fetchImpl, `${base}/models`));
  } catch (error) {
    return fail(`读取模型列表失败，本次不自动配向量：${(error as Error).message}`);
  }

  const plan = planVectorSeed(deps.status, existing);
  if (plan.kind !== 'seed') {
    log(plan.reason);
    return { action: plan.kind, state: deps.status.state, modelId: null, latencyMs: null, note: plan.reason };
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
    return fail(`自动写入本机嵌入配置失败（检索暂按词法降级）：${(error as Error).message}`);
  }

  try {
    const tested = await jsonAt(fetchImpl, `${base}/models/${modelId}/test`, { method: 'POST' });
    // 接口封套是 `{code, data}`：`latencyMs` 在 `data` 里，读顶层会永远拿到 null
    const data = (tested['data'] as Record<string, unknown> | undefined) ?? tested;
    const latencyMs = typeof data['latencyMs'] === 'number' ? data['latencyMs'] : null;
    const note = `已自动配好本机嵌入模型 ${plan.payload.modelName}（无 Key，${localEmbeddingBaseUrl()}），探活 ${
      latencyMs === null ? 'ok' : `${String(latencyMs)}ms`
    }。`;
    log(note);
    return { action: 'seed', state: 'ready', modelId, latencyMs, note };
  } catch (error) {
    // 配置已落库、探活失败：留着比删掉更有用（Ollama 稍后起来就能直接用），但要如实说
    const note = `已写入本机嵌入配置，但探活失败：${(error as Error).message}`;
    log(note);
    return { action: 'seed', state: 'failed', modelId, latencyMs: null, note };
  }
}
