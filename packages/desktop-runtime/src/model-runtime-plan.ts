/**
 * 模型编制的纯计划层：输入“服务端槽位 + 模型配置 + 本机模型目录”，输出启停动作和冲突。
 *
 * 不碰进程、不碰网络、不读环境变量；所有判断可在单测里穷举。
 * 主进程只负责按计划执行，失败时用上一份计划回滚。
 */
'use strict';

import type { LocalChatModel } from './local-catalog';

export interface RuntimeModelRow {
  readonly id: string;
  readonly kind: string;
  readonly provider: string;
  readonly modelName: string;
  readonly baseUrl: string | null;
  readonly capabilities: Record<string, unknown> | null;
}

export interface RuntimeSlotSelection {
  readonly writer: string | null;
  readonly auditor: string | null;
  readonly memory: string | null;
  readonly embedding: string | null;
  readonly rerank: string | null;
}

export interface CurrentChatRuntime {
  readonly artifactId: string | null;
  readonly ready: boolean;
  readonly owned: boolean;
}

export interface LocalChatPlan {
  readonly modelId: string;
  readonly artifactId: string;
  readonly displayName: string;
  readonly modelPath: string;
  readonly exePath: string;
  readonly port: number;
  readonly contextWindow: number;
  readonly cpuMoe: boolean;
  readonly estimatedRamMb: number;
}

export type EmbeddingPlan =
  | { readonly mode: 'off' }
  | {
      readonly mode: 'cloud' | 'local';
      readonly model: string;
      readonly modelId: string;
      readonly baseUrl: string;
    };

export type RerankPlan =
  | { readonly mode: 'off' }
  | {
      readonly mode: 'cloud' | 'local';
      readonly model: string;
      readonly modelId: string;
      readonly baseUrl: string;
    };

export interface ModelRuntimePlan {
  readonly localChat: LocalChatPlan | null;
  /** 主笔/检察官整体处于本机、云端还是未绑定；用于界面状态文案。 */
  readonly chatMode: 'local' | 'cloud' | 'off';
  readonly chatModel: string | null;
  /** 当前本应用拉起的对话进程需要先停（换模型或切走）。 */
  readonly stopCurrentChat: boolean;
  readonly startChat: boolean;
  readonly embedding: EmbeddingPlan;
  readonly rerank: RerankPlan;
  readonly estimatedRamMb: number;
  readonly conflicts: readonly string[];
  readonly warnings: readonly string[];
}

/** 本机嵌入/重排的粗略常驻内存，来自实测（2.5GB / 2.2GB）。 */
export const LOCAL_EMBEDDING_ESTIMATED_RAM_MB = 2_500;
export const LOCAL_RERANK_ESTIMATED_RAM_MB = 2_200;

export function isLoopbackUrl(baseUrl: string | null): boolean {
  const value = (baseUrl ?? '').trim().toLowerCase();
  if (value === '') return false;
  try {
    const host = new URL(value).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function localDescriptor(row: RuntimeModelRow): Record<string, unknown> | null {
  const local = row.capabilities?.['local'];
  return typeof local === 'object' && local !== null ? (local as Record<string, unknown>) : null;
}

function localRuntime(row: RuntimeModelRow): string | null {
  const runtime = localDescriptor(row)?.['runtime'];
  return typeof runtime === 'string' && runtime.trim() !== '' ? runtime.trim() : null;
}

function artifactIdOf(row: RuntimeModelRow): string | null {
  const value = localDescriptor(row)?.['artifactId'];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function contextWindowOf(row: RuntimeModelRow, fallback: number): number {
  const raw = row.capabilities?.['context_window'];
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 4_096
    ? Math.round(raw)
    : fallback;
}

function rowOf(models: readonly RuntimeModelRow[], id: string | null): RuntimeModelRow | null {
  if (id === null) return null;
  return models.find((model) => model.id === id) ?? null;
}

/** 对话模型是否由桌面端托管：只有显式带 `capabilities.local.runtime` 的才算。 */
function isManagedLocalChat(row: RuntimeModelRow): boolean {
  return row.kind === 'chat' && localRuntime(row) === 'llamacpp';
}

function isLocalEmbedding(row: RuntimeModelRow): boolean {
  // 只认“由本应用托管的 Ollama”；手填一个 localhost 的 vLLM 仍按外部/云端处理，
  // 否则会把别人的服务当成自己的 Ollama 去预热和卸载。
  return localRuntime(row) === 'ollama' || row.provider === 'ollama';
}

function isLocalRerank(row: RuntimeModelRow): boolean {
  return localRuntime(row) === 'python-tei' || row.provider === 'tei';
}

export interface PlanModelRuntimesInput {
  readonly slots: RuntimeSlotSelection;
  readonly models: readonly RuntimeModelRow[];
  readonly catalog: readonly LocalChatModel[];
  readonly llamaServerExe: string | null;
  readonly port: number;
  readonly currentChat: CurrentChatRuntime;
  /** 当前系统可用/总内存（MB）；用于预算提示，不替代真实 OOM 处理。 */
  readonly freeMemMb?: number;
  readonly totalMemMb?: number;
}

/**
 * 生成计划。冲突非空时调用方不得启停任何进程。
 * 规则：本机对话单槽；同一模型被主笔和检察官同时引用时只起一个进程。
 */
export function planModelRuntimes(input: PlanModelRuntimesInput): ModelRuntimePlan {
  const conflicts: string[] = [];
  const warnings: string[] = [];

  const writer = rowOf(input.models, input.slots.writer);
  const auditor = rowOf(input.models, input.slots.auditor);
  const localChatRows = [writer, auditor].filter(
    (row): row is RuntimeModelRow => row !== null && isManagedLocalChat(row),
  );
  const localArtifacts = new Map<string, RuntimeModelRow>();
  for (const row of localChatRows) {
    const descriptor = localDescriptor(row);
    if (descriptor?.['compatible'] === false) {
      const note = descriptor['compatibilityNote'];
      conflicts.push(
        `本机模型「${row.modelName}」当前运行时不可用${
          typeof note === 'string' && note !== '' ? `：${note}` : ''
        }`,
      );
      continue;
    }
    const artifact = artifactIdOf(row);
    if (artifact === null) {
      conflicts.push(`本机对话模型「${row.modelName}」缺少 capabilities.local.artifactId，无法定位权重`);
      continue;
    }
    localArtifacts.set(artifact, row);
  }
  if (localArtifacts.size > 1) {
    conflicts.push(
      '本机对话模型只允许一个常驻：主笔与检察官选了不同的本机模型。请让两个角色共用同一模型，或把其中一个改为云端。',
    );
  }

  let localChat: LocalChatPlan | null = null;
  if (localArtifacts.size === 1) {
    const [artifactId, row] = [...localArtifacts.entries()][0] as [string, RuntimeModelRow];
    const entry = input.catalog.find((model) => model.artifactId === artifactId);
    if (entry === undefined) {
      conflicts.push(`模型目录里找不到 ${artifactId}（GGUF 可能已被移动或删除）`);
    } else if (input.llamaServerExe === null) {
      conflicts.push('找不到 llama-server 可执行文件：请设 NOVEL_LLAMA_SERVER 或放到随包模型目录');
    } else {
      localChat = {
        modelId: row.id,
        artifactId,
        displayName: entry.displayName,
        modelPath: entry.path,
        exePath: input.llamaServerExe,
        port: input.port,
        contextWindow: contextWindowOf(row, entry.contextWindow),
        cpuMoe: entry.cpuMoe,
        estimatedRamMb: entry.estimatedRamMb,
      };
    }
  }

  const currentArtifact = input.currentChat.artifactId;
  const desiredArtifact = localChat?.artifactId ?? null;
  let stopCurrentChat = false;
  let startChat = localChat !== null;
  if (input.currentChat.owned) {
    if (desiredArtifact === currentArtifact && input.currentChat.ready) {
      startChat = false;
    } else {
      // 换模型、切云端或当前进程还没就绪：先停掉本应用自己的进程，再按计划启动。
      stopCurrentChat = true;
    }
  } else if (currentArtifact !== null) {
    // 端口上是别人起的 llama-server：只能复用，不能换模型，也不能停。
    if (desiredArtifact === currentArtifact && input.currentChat.ready) {
      startChat = false;
    } else if (desiredArtifact !== null) {
      conflicts.push(
        `端口上有外部 llama-server（模型 ${currentArtifact}），本应用无权停止，无法在原地换成本机模型 ${desiredArtifact}`,
      );
      startChat = false;
    } else {
      warnings.push(
        `端口上的外部 llama-server（模型 ${currentArtifact}）仍在运行；它不归本应用管理，本应用不会停止它。`,
      );
      startChat = false;
    }
  }

  const embeddingRow = rowOf(input.models, input.slots.embedding);
  const rerankRow = rowOf(input.models, input.slots.rerank);
  const embedding: EmbeddingPlan =
    embeddingRow === null
      ? { mode: 'off' }
      : {
          mode: isLocalEmbedding(embeddingRow) ? 'local' : 'cloud',
          model: embeddingRow.modelName,
          modelId: embeddingRow.id,
          baseUrl: embeddingRow.baseUrl ?? '',
        };
  const rerank: RerankPlan =
    rerankRow === null
      ? { mode: 'off' }
      : {
          mode: isLocalRerank(rerankRow) ? 'local' : 'cloud',
          model: rerankRow.modelName,
          modelId: rerankRow.id,
          baseUrl: rerankRow.baseUrl ?? '',
        };

  const estimatedRamMb =
    (localChat?.estimatedRamMb ?? 0) +
    (embedding.mode === 'local' ? LOCAL_EMBEDDING_ESTIMATED_RAM_MB : 0) +
    (rerank.mode === 'local' ? LOCAL_RERANK_ESTIMATED_RAM_MB : 0);

  if (input.freeMemMb !== undefined && estimatedRamMb > input.freeMemMb) {
    warnings.push(
      `预计同时占用约 ${(estimatedRamMb / 1024).toFixed(1)} GB，当前可用内存约 ${(
        input.freeMemMb / 1024
      ).toFixed(1)} GB；启动大模型时可能触发系统换页。`,
    );
  }
  if (
    input.totalMemMb !== undefined &&
    estimatedRamMb > Math.max(1_024, input.totalMemMb - 2_048)
  ) {
    conflicts.push(
      `预计同时占用约 ${(estimatedRamMb / 1024).toFixed(1)} GB，超过本机总内存 ${(
        input.totalMemMb / 1024
      ).toFixed(1)} GB 的安全范围；请换小模型、减少常驻本机服务，或把其中一个角色改为云端。`,
    );
  }

  const chatMode: 'local' | 'cloud' | 'off' =
    localChat !== null ? 'local' : writer !== null || auditor !== null ? 'cloud' : 'off';
  return {
    localChat,
    chatMode,
    chatModel: localChat?.displayName ?? writer?.modelName ?? auditor?.modelName ?? null,
    stopCurrentChat,
    startChat,
    embedding,
    rerank,
    estimatedRamMb,
    conflicts,
    warnings,
  };
}
