/**
 * 查资料适配器的共用 HTTP 出口：超时 AbortController + 网关错误码映射。
 *
 * 与 embedding/openai-compatible 同口径，差别只在「读 body 也在超时窗口内」——
 * 搜索页可能很大，body 读取超时同样要算进 10s，否则一个慢响应能拖住整批查询。
 */
'use strict';

import type { FetchStub } from '@novel/storage';
import { classifyFetchFailure, errorForStatus, ModelGatewayError } from '../gateway/errors';

async function withTimeout<T>(
  fetchImpl: FetchStub,
  timeoutMs: number,
  url: string,
  init: RequestInit,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl.fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      throw classifyFetchFailure(error);
    }
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw errorForStatus(response.status, bodyText, response.headers);
    }
    return await read(response);
  } finally {
    clearTimeout(timer);
  }
}

export function researchFetchText(
  fetchImpl: FetchStub,
  timeoutMs: number,
  url: string,
  headers: Record<string, string>,
): Promise<string> {
  return withTimeout(fetchImpl, timeoutMs, url, { method: 'GET', headers }, (r) => r.text());
}

export async function researchFetchJson<T>(
  fetchImpl: FetchStub,
  timeoutMs: number,
  url: string,
  init: RequestInit,
): Promise<T> {
  return withTimeout(fetchImpl, timeoutMs, url, init, async (response) => {
    try {
      return (await response.json()) as T;
    } catch (error) {
      throw new ModelGatewayError('E_UPSTREAM', '搜索服务返回了非 JSON 响应', { cause: error });
    }
  });
}