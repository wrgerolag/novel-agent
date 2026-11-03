/**
 * 重排提供方装配（P3：召回 50 → 重排 → top-12）。
 *
 * 与嵌入同一条规则：**本地服务通常不要 Key**（TEI / 自写 CrossEncoder 都没有鉴权），
 * 所以这里不能沿用 chat 的「拿不到 Key 就跳过」——
 * 否则用户配好本地重排也会被静默忽略，且表现是「重排好像没生效」，很难查。
 *
 * 选配置的顺序：`verified` 优先 → 模式偏好（byok → platform）→ `priority` 降序。
 * 为什么 verified 排在最前：未验证的多半是刚填错地址的那条，让它抢先生效只会每章多等一次超时。
 */
'use strict';

import { createHttpRerankProvider, type RerankProvider } from '@novel/ai-engine';
import type { KeyVault, ModelConfigRecord, RepositorySet } from '@novel/storage';

import { normalizeRerankCandidateLimit, rerankTimeoutMs } from './rerank-config';

export interface RerankFactoryOptions {
  readonly preferredMode?: 'byok' | 'platform';
  /** 装配失败/跳过时的留痕口（不抛错——检索必须能无重排继续跑）。 */
  readonly onWarn?: (message: string) => void;
}

export interface ResolvedRerank {
  readonly provider: RerankProvider;
  /** 送给重排的候选块数；来自模型配置 `capabilities.candidateLimit`，缺省 50。 */
  readonly candidateLimit: number;
}

function timeoutOf(config: ModelConfigRecord): number | undefined {
  const raw = config.capabilities?.timeout_ms ?? config.capabilities?.timeoutMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  // 上限 120s：50 块 CPU 实测约 49s，60s 会把默认档误判成超时
  return Math.min(Math.round(raw), 120_000);
}

function rank(config: ModelConfigRecord, preferredMode: 'byok' | 'platform'): number {
  const verified = config.status === 'verified' ? 0 : 10;
  const mode = config.mode === preferredMode ? 0 : 1;
  return verified + mode;
}

export async function resolveRerank(
  repos: RepositorySet | null,
  vault: KeyVault | null,
  options: RerankFactoryOptions = {},
): Promise<ResolvedRerank | null> {
  if (repos === null) return null;
  const preferredMode = options.preferredMode ?? 'byok';

  const candidates = (await repos.models.listByKind('rerank')).filter(
    (config) => config.baseUrl !== null && config.baseUrl.trim() !== '',
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const byRank = rank(a, preferredMode) - rank(b, preferredMode);
    return byRank !== 0 ? byRank : b.priority - a.priority;
  });

  // 重排没有持久化数据，但仍按槽位精确选择：用户选了哪条就只调哪条，
  // 不能因为另一条 priority 更高就静默换服务。路由存在但主模型为空 = 主动关闭重排。
  const route = await repos.modelRoutes?.get('rerank').catch(() => null) ?? null;
  const config =
    route === null
      ? candidates[0]
      : route.primaryModelId === null
        ? undefined
        : candidates.find((item) => item.id === route.primaryModelId);
  if (config === undefined) {
    if (route !== null) options.onWarn?.('重排槽位未绑定或绑定的模型不可用，本次不重排');
    return null;
  }
  // Key 是可选的：本地服务没有鉴权，不能因为没 Key 就跳过
  const apiKey = vault === null ? null : await vault.get(config.id).catch(() => null);
  const candidateLimit = normalizeRerankCandidateLimit(config.capabilities?.candidateLimit);
  // 没配 timeout_ms 就按候选数推导：固定 15s 会把默认 50 条（CPU 约 20s）判成超时
  // 旧配置可能还写着 15s；按候选数保底，避免静默回退 RRF
  const timeoutMs = Math.max(timeoutOf(config) ?? 0, rerankTimeoutMs(candidateLimit));
  try {
    const provider = createHttpRerankProvider({
      baseUrl: config.baseUrl as string,
      model: config.modelName,
      apiKey,
      provider: config.provider,
      timeoutMs,
    });
    return { provider, candidateLimit };
  } catch (error) {
    options.onWarn?.(`重排装配失败（本次不重排）：${(error as Error).message}`);
    return null;
  }
}
