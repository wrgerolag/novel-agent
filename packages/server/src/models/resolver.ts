/**
 * 模型解析（S2-API-01 / S2-API-02 的公共入口）。
 *
 * 唯一职责：按 **任务路由（9 类）→ 模式偏好 → 优先级** 选出可用配置 → 取 Key → 装配网关。
 * - byok：Key 从 KeyVault 解（`model_configs.id` 为键）；
 * - platform：Key 从服务端环境（`NOVEL_PLATFORM_KEY[_PROVIDER]`）取，**用户无需填 Key**；
 * - 不缓存明文 Key；每次调用取一次，避免长驻内存。
 *
 * `resolveChatCandidates` 返回**有序候选列表**（主 → 备 → 兜底），供 S2-AI-01 故障切换直接用，
 * 避免那边再写一套「哪个是备用」的判断。
 */
'use strict';

import { createGatewayFromConfig, type ChatGateway } from '@novel/ai-engine';
import { isLocalBaseUrl, MODEL_TASK_ALIASES, type ModelTaskType } from '@novel/shared-types';
import type { KeyVault, ModelConfigRecord, RepositorySet } from '@novel/storage';

export interface ResolvedChatModel {
  readonly gateway: ChatGateway;
  readonly config: ModelConfigRecord;
  /** 仅用于调用方决定计费标记；禁止写日志/响应。 */
  readonly apiKey: string;
  readonly mode: 'byok' | 'platform';
  /** 命中的任务路由（未配置路由时为 undefined）。 */
  readonly taskType?: ModelTaskType;
}

export interface ResolveChatOptions {
  /** 任务类型（9 类之一）；未配置路由时回落到全局优先级。 */
  readonly taskType?: ModelTaskType;
  readonly preferredMode?: 'byok' | 'platform';
  /** 服务端平台 Key（`'*'` 为通用兜底）。 */
  readonly platformKeys?: Readonly<Record<string, string>>;
}

function normalizeOptions(
  input: 'byok' | 'platform' | ResolveChatOptions | undefined,
): ResolveChatOptions {
  if (input === undefined) return {};
  if (typeof input === 'string') return { preferredMode: input };
  return input;
}

/** 平台 Key：先按 provider，再取 `'*'`。 */
function platformKeyFor(
  provider: string,
  platformKeys: Readonly<Record<string, string>> | undefined,
): string | null {
  if (platformKeys === undefined) return null;
  const exact = platformKeys[provider];
  if (exact !== undefined && exact.trim() !== '') return exact.trim();
  const generic = platformKeys['*'];
  return generic !== undefined && generic.trim() !== '' ? generic.trim() : null;
}

async function keyFor(
  config: ModelConfigRecord,
  vault: KeyVault | null,
  platformKeys: Readonly<Record<string, string>> | undefined,
): Promise<string | null> {
  if (config.mode === 'platform') {
    // 平台 Key 优先；运维也可把 Key 写进 Vault（过渡期/自建网关）。
    const fromEnv = platformKeyFor(config.provider, platformKeys);
    if (fromEnv !== null) return fromEnv;
  }
  if (vault === null) return null;
  const stored = await vault.get(config.id);
  return stored === null || stored.trim() === '' ? null : stored;
}

/**
 * 有序候选：任务路由（主 → 备）→ 同义路由 → 其余按模式偏好/优先级。
 * 去重按 `config.id`；不可用配置（无 baseUrl / 无 Key）直接剔除。
 */
export async function resolveChatCandidates(
  repos: RepositorySet,
  vault: KeyVault | null,
  options?: ResolveChatOptions | 'byok' | 'platform',
): Promise<ResolvedChatModel[]> {
  const opts = normalizeOptions(options);
  const all = (await repos.models.listByKind('chat')).filter(
    (config) => config.status !== 'disabled' && config.baseUrl !== null && config.baseUrl.trim() !== '',
  );
  if (all.length === 0) return [];
  const byId = new Map(all.map((config) => [config.id, config]));

  const ordered: ModelConfigRecord[] = [];
  const seen = new Set<string>();
  const push = (config: ModelConfigRecord | undefined): void => {
    if (config === undefined || seen.has(config.id)) return;
    seen.add(config.id);
    ordered.push(config);
  };

  const taskTypes: ModelTaskType[] = [];
  if (opts.taskType !== undefined) {
    taskTypes.push(opts.taskType, ...MODEL_TASK_ALIASES[opts.taskType]);
  }
  for (const taskType of taskTypes) {
    const route = await repos.modelRoutes.get(taskType).catch(() => null);
    if (route === null) continue;
    if (route.primaryModelId !== null) push(byId.get(route.primaryModelId));
    for (const id of route.fallbackModelIds) push(byId.get(id));
  }

  const preferredMode = opts.preferredMode ?? 'byok';
  const rest = [...all].sort((a, b) => {
    const rank = (config: ModelConfigRecord): number => (config.mode === preferredMode ? 0 : 1);
    const byMode = rank(a) - rank(b);
    return byMode !== 0 ? byMode : b.priority - a.priority;
  });
  for (const config of rest) push(config);

  const resolved: ResolvedChatModel[] = [];
  for (const config of ordered) {
    const stored = await keyFor(config, vault, opts.platformKeys);
    // 本机服务（Ollama / llama.cpp）没有鉴权：无 Key 的回环配置照样进候选，
    // 否则「设好了本机主笔，却等于没配任何模型」。远端缺 Key 仍然跳过——
    // 让 401 混进故障切换链会把一次本可成功的生成拖成整章失败。
    if (stored === null && !isLocalBaseUrl(config.baseUrl ?? '')) continue;
    const apiKey = stored ?? '';
    resolved.push({
      gateway: createGatewayFromConfig(config, apiKey),
      config,
      apiKey,
      mode: config.mode,
      ...(opts.taskType === undefined ? {} : { taskType: opts.taskType }),
    });
  }
  return resolved;
}

/** 选第一个可用 chat 模型（无 → null，调用方返回 E_KEY_MISSING）。 */
export async function resolveChatModel(
  repos: RepositorySet,
  vault: KeyVault | null,
  options?: ResolveChatOptions | 'byok' | 'platform',
): Promise<ResolvedChatModel | null> {
  const candidates = await resolveChatCandidates(repos, vault, options);
  return candidates[0] ?? null;
}

/**
 * embedding 配置解析（`kind='embedding'`，同样支持平台 Key；无 Vault 也可用平台模式）。
 *
 * 返回 `apiKey: ''` 表示「这条配置没有鉴权 Key」，是本机服务（Ollama / TEI）的正常形态，
 * 不是错误：调用方照常装配 provider，只是不发 `authorization` 头。
 */
export async function resolveEmbeddingModel(
  repos: RepositorySet,
  vault: KeyVault | null,
  options?: Omit<ResolveChatOptions, 'taskType'>,
): Promise<{ readonly config: ModelConfigRecord; readonly apiKey: string } | null> {
  const opts = options ?? {};
  const candidates = (await repos.models.listByKind('embedding')).filter(
    (config) => config.status !== 'disabled' && config.baseUrl !== null && config.baseUrl.trim() !== '',
  );
  candidates.sort((a, b) => {
    const rank = (config: ModelConfigRecord): number =>
      config.mode === (opts.preferredMode ?? 'byok') ? 0 : 1;
    const byMode = rank(a) - rank(b);
    return byMode !== 0 ? byMode : b.priority - a.priority;
  });
  // 带 Key 的优先（保持原有的主备顺序），一个都没有时退回第一个无 Key 的配置：
  // 本机服务（Ollama / TEI）本来就没有鉴权。早先这里只认有 Key 的，等于强制「嵌入必须填 Key」，
  // 结果就是给人家的本机模型塞一个假 Key（库里那行 key_last4=ocal 是这么来的）。
  // 远端 provider 缺 Key 会在连通性测试里以 401 明确报出来，那时说清楚比在这里拦掉更准。
  let keyless: ModelConfigRecord | null = null;
  for (const config of candidates) {
    const apiKey = await keyFor(config, vault, opts.platformKeys);
    if (apiKey !== null) return { config, apiKey };
    if (keyless === null) keyless = config;
  }
  return keyless === null ? null : { config: keyless, apiKey: '' };
}
