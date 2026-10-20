/**
 * 从 `model_configs` 行装配网关（FR-13：模型配置驱动，而不是把 baseUrl 写死在代码里）。
 *
 * 守卫（都是「配置错了要立刻说清楚」而不是等到第一次生成才 500）：
 * - `kind` 必须是 `chat`（embedding 配置不能拿来写正文）；
 * - `baseUrl` 必填（只在配置里存一次，代码里不留默认厂商地址）；
 * - Key 由调用方从 KeyVault 解出后传入，**本函数不读库、不解密、不落盘**。
 */
'use strict';

import type { ModelConfigRecord } from '@novel/storage';
import { ModelGatewayError } from './errors';
import { createOpenAiCompatibleGateway } from './openai-compatible';
import type { ChatGateway } from './types';

export interface FromConfigOptions {
  readonly timeoutMs?: number;
  /** 注入 fetch（测试固定用 ScriptedFetch，生产走 seam 默认）。 */
  readonly fetchStub?: Parameters<typeof createOpenAiCompatibleGateway>[0]['fetchStub'];
}

export function createGatewayFromConfig(
  config: ModelConfigRecord,
  apiKey: string,
  options: FromConfigOptions = {},
): ChatGateway {
  if (config.kind !== 'chat') {
    throw new ModelGatewayError(
      'E_UPSTREAM',
      `模型配置 ${config.id} 的 kind=${config.kind}，不能用于对话生成（需要 kind=chat）`,
    );
  }
  if (config.baseUrl === null || config.baseUrl.trim() === '') {
    throw new ModelGatewayError('E_UPSTREAM', `模型配置 ${config.id} 缺少 baseUrl（BYOK 必须显式配置端点）`);
  }
  if (apiKey.trim() === '') {
    throw new ModelGatewayError('E_KEY_INVALID', `模型配置 ${config.id} 没有可用 Key（KeyVault 解出为空）`);
  }

  return createOpenAiCompatibleGateway({
    baseUrl: config.baseUrl,
    apiKey,
    model: config.modelName,
    provider: config.provider,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchStub === undefined ? {} : { fetchStub: options.fetchStub }),
  });
}
