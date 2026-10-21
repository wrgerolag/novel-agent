/**
 * 模型解析（S2-API-01 / S2-API-02 的公共入口）。
 *
 * 唯一职责：按优先级选出可用 chat 配置 → 从 KeyVault 解 Key → 装配网关。
 * **不缓存明文 Key**；每次调用取一次，避免长驻内存。
 */
'use strict';

import { createGatewayFromConfig, type ChatGateway } from '@novel/ai-engine';
import type { KeyVault, ModelConfigRecord, RepositorySet } from '@novel/storage';

export interface ResolvedChatModel {
  readonly gateway: ChatGateway;
  readonly config: ModelConfigRecord;
  /** 仅用于调用方决定计费标记；禁止写日志/响应。 */
  readonly apiKey: string;
}

/**
 * 选一个可用 chat 模型：
 * - 优先 `preferredMode`（默认 byok），同 mode 内按 priority DESC；
 * - 跳过 disabled（仓储已过滤）、缺 baseUrl、KeyVault 解不出 Key 的配置；
 * - 全部不可用 → null（调用方返回 E_KEY_MISSING）。
 */
export async function resolveChatModel(
  repos: RepositorySet,
  vault: KeyVault | null,
  preferredMode: 'byok' | 'platform' = 'byok',
): Promise<ResolvedChatModel | null> {
  if (vault === null) return null;
  const candidates = await repos.models.listByKind('chat');
  const ordered = [...candidates].sort((a, b) => {
    const modeRank = (config: ModelConfigRecord): number => (config.mode === preferredMode ? 0 : 1);
    const byMode = modeRank(a) - modeRank(b);
    return byMode !== 0 ? byMode : b.priority - a.priority;
  });
  for (const config of ordered) {
    if (config.baseUrl === null || config.baseUrl.trim() === '') continue;
    const apiKey = await vault.get(config.id);
    if (apiKey === null || apiKey.trim() === '') continue;
    return { gateway: createGatewayFromConfig(config, apiKey), config, apiKey };
  }
  return null;
}
