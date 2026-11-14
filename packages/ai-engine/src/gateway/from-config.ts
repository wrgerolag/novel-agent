/**
 * 从 `model_configs` 行装配网关（FR-13：模型配置驱动，而不是把 baseUrl 写死在代码里）。
 *
 * 守卫（都是「配置错了要立刻说清楚」而不是等到第一次生成才 500）：
 * - `kind` 必须是 `chat`（embedding 配置不能拿来写正文）；
 * - `baseUrl` 必填（只在配置里存一次，代码里不留默认厂商地址）；
 * - Key 由调用方从 KeyVault 解出后传入，**本函数不读库、不解密、不落盘**；
 *   但**指向本机的 baseUrl 允许空 Key**——Ollama / llama.cpp 这类本机服务没有鉴权，
 *   拦成「必填 Key」等于逼人给本机模型塞一个假 Key（与 embedding/rerank 同口径）。
 */
'use strict';

import { isLocalBaseUrl, resolveChatTimeoutMs } from '@novel/shared-types';
import type { ModelConfigRecord } from '@novel/storage';
import { ModelGatewayError } from './errors';
import { withLocalCallLease } from './lease-hook';
import { createOpenAiCompatibleGateway } from './openai-compatible';
import type { ChatGateway } from './types';

export interface FromConfigOptions {
  readonly timeoutMs?: number;
  /** 资源租约的场景名（诊断用，例如「单章生成」「档案抽取」）。 */
  readonly scene?: string;
  /** 注入 fetch（测试固定用 ScriptedFetch，生产走 seam 默认）。 */
  readonly fetchStub?: Parameters<typeof createOpenAiCompatibleGateway>[0]['fetchStub'];
}

/**
 * 网关超时口径（单独导出以便单测钉住：真跑 10 秒级的超时用例太贵）。
 * 显式覆盖（探活 10s）优先 > capabilities.timeout_ms > 默认 60s。
 */
export function resolveGatewayTimeoutMs(
  config: Pick<ModelConfigRecord, 'capabilities'>,
  overrideMs?: number,
): number {
  return overrideMs ?? resolveChatTimeoutMs(config.capabilities);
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
  if (apiKey.trim() === '' && !isLocalBaseUrl(config.baseUrl)) {
    throw new ModelGatewayError(
      'E_KEY_INVALID',
      `模型配置 ${config.id} 没有可用 Key（KeyVault 解出为空，且 baseUrl 不是本机地址）`,
    );
  }

  const inner = createOpenAiCompatibleGateway({
    baseUrl: config.baseUrl,
    apiKey,
    model: config.modelName,
    provider: config.provider,
    // 显式传入优先（探活会给 10s）；否则按配置的 capabilities.timeout_ms，
    // 缺省才落到 60s——本机主笔一章二十多分钟，吃默认值必被掐断。
    timeoutMs: resolveGatewayTimeoutMs(config, options.timeoutMs),
    ...(options.fetchStub === undefined ? {} : { fetchStub: options.fetchStub }),
  });
  // S-02：本机端点每次调用都过一次资源租约（云端端点由钩子自行放行）。
  // 租约持有期 = 单次模型调用，而不是整个任务；流中断/异常同样在 finally 释放。
  const baseUrl = config.baseUrl;
  return {
    ...inner,
    streamChat: (request, onToken) =>
      withLocalCallLease(baseUrl, options.scene ?? '本地模型调用', config.modelName, () =>
        inner.streamChat(request, onToken),
      ),
  };
}
