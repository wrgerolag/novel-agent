/**
 * 桌面壳与服务端之间的“模型编制”薄客户端。
 *
 * 桌面主进程不 import storage/server：所有选择都经服务自己的 HTTP 契约读写，
 * 与 local-vector.ts 的自动补配同一条纪律。
 */
'use strict';

import type { ModelSlotSelection } from '@novel/shared-types';

export interface ServerModelRow {
  readonly id: string;
  readonly mode: string;
  readonly provider: string;
  readonly kind: string;
  readonly modelName: string;
  readonly baseUrl: string | null;
  readonly capabilities: Record<string, unknown> | null;
  readonly status: string;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

async function jsonAt(
  fetchImpl: FetchLike,
  url: string,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, init);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${url} → HTTP ${String(response.status)}｜${text.slice(0, 240)}`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function baseOf(apiBase: string): string {
  return `${apiBase.replace(/\/+$/u, '')}/api/v1`;
}

export async function loadModelRows(
  apiBase: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<ServerModelRow[]> {
  const payload = await jsonAt(fetchImpl, `${baseOf(apiBase)}/models`);
  const data = payload['data'] as { items?: unknown } | undefined;
  const items = Array.isArray(data?.items) ? (data?.items as Record<string, unknown>[]) : [];
  return items.map((item) => ({
    id: String(item['id'] ?? ''),
    mode: String(item['mode'] ?? ''),
    provider: String(item['provider'] ?? ''),
    kind: String(item['kind'] ?? ''),
    modelName: String(item['modelName'] ?? ''),
    baseUrl: typeof item['baseUrl'] === 'string' ? item['baseUrl'] : null,
    capabilities:
      typeof item['capabilities'] === 'object' && item['capabilities'] !== null
        ? (item['capabilities'] as Record<string, unknown>)
        : null,
    status: String(item['status'] ?? ''),
  }));
}

export interface ModelSlotState {
  readonly selection: ModelSlotSelection;
  /** 路由是否已存在：存在但主模型为 null = 用户主动解绑，启动迁移不得覆盖。 */
  readonly configured: Readonly<Record<string, boolean>>;
  /** 当前生成/巡检在跑的数量；>0 时应用模型编制应先拒绝，避免停掉正在用的进程。 */
  readonly activeTasks: number;
}

export async function loadModelSlotState(
  apiBase: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<ModelSlotState> {
  const payload = await jsonAt(fetchImpl, `${baseOf(apiBase)}/model-slots`);
  const data = payload['data'] as
    | {
        slots?: Record<string, unknown>;
        configured?: Record<string, unknown>;
        activeTasks?: unknown;
      }
    | undefined;
  const slots = data?.slots ?? {};
  const configured: Record<string, boolean> = {};
  for (const [slot, value] of Object.entries(data?.configured ?? {})) {
    configured[slot] = value === true;
  }
  const idOf = (slot: string): string | null => {
    const row = slots[slot];
    if (typeof row !== 'object' || row === null) return null;
    const id = (row as { id?: unknown }).id;
    return typeof id === 'string' && id !== '' ? id : null;
  };
  return {
    selection: {
      writer: idOf('writer'),
      auditor: idOf('auditor'),
      memory: idOf('memory'),
      embedding: idOf('embedding'),
      rerank: idOf('rerank'),
    },
    configured,
    activeTasks: typeof data?.activeTasks === 'number' ? data.activeTasks : 0,
  };
}

export async function loadModelSlots(
  apiBase: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<ModelSlotSelection> {
  return (await loadModelSlotState(apiBase, fetchImpl)).selection;
}

export async function saveModelSlots(
  apiBase: string,
  selection: ModelSlotSelection,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<void> {
  await jsonAt(fetchImpl, `${baseOf(apiBase)}/model-slots`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(selection),
  });
}

/** 删除一条模型配置（同时让槽位路由按外键置空）；只用于本机模型目录的清理。 */
export async function deleteModelConfig(
  apiBase: string,
  modelId: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<void> {
  await jsonAt(fetchImpl, `${baseOf(apiBase)}/models/${encodeURIComponent(modelId)}`, {
    method: 'DELETE',
  });
}
