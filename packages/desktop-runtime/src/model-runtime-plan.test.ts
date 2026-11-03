import { describe, expect, it } from 'vitest';

import type { LocalChatModel } from './local-catalog';
import {
  planModelRuntimes,
  type CurrentChatRuntime,
  type RuntimeModelRow,
  type RuntimeSlotSelection,
} from './model-runtime-plan';

function localChat(id: string, artifactId: string): RuntimeModelRow {
  return {
    id,
    kind: 'chat',
    provider: 'llamacpp',
    modelName: artifactId,
    baseUrl: 'http://127.0.0.1:8137/v1',
    capabilities: {
      stream: true,
      context_window: 24_576,
      local: { runtime: 'llamacpp', artifactId, displayName: artifactId },
    },
  };
}

const cloudChat: RuntimeModelRow = {
  id: 'cloud-chat',
  kind: 'chat',
  provider: 'deepseek',
  modelName: 'deepseek-chat',
  baseUrl: 'https://api.deepseek.com/v1',
  capabilities: { stream: true, json_schema: true },
};

const localEmbedding: RuntimeModelRow = {
  id: 'local-embed',
  kind: 'embedding',
  provider: 'ollama',
  modelName: 'qwen3-embedding:4b',
  baseUrl: 'http://127.0.0.1:11434/v1',
  capabilities: { embedding_dim: 2560, local: { runtime: 'ollama' } },
};

const cloudEmbedding: RuntimeModelRow = {
  id: 'cloud-embed',
  kind: 'embedding',
  provider: 'dashscope',
  modelName: 'text-embedding-v3',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  capabilities: { embedding_dim: 2560 },
};

const localRerank: RuntimeModelRow = {
  id: 'local-rerank',
  kind: 'rerank',
  provider: 'tei',
  modelName: 'BAAI/bge-reranker-v2-m3',
  baseUrl: 'http://127.0.0.1:8090',
  capabilities: { local: { runtime: 'python-tei' } },
};

const cloudRerank: RuntimeModelRow = {
  id: 'cloud-rerank',
  kind: 'rerank',
  provider: 'cohere',
  modelName: 'rerank-v3',
  baseUrl: 'https://api.cohere.com/v1',
  capabilities: null,
};

const catalog: LocalChatModel[] = [
  {
    artifactId: 'writer-a',
    displayName: 'Writer A',
    path: 'D:/models/a.gguf',
    fileName: 'a.gguf',
    sizeBytes: 16 * 1024 * 1024 * 1024,
    contextWindow: 24_576,
    estimatedRamMb: 20_000,
    jsonSchema: false,
    cpuMoe: true,
    qualityScore: 95,
    qualityLabel: '旗舰',
    qualityNote: '本机实测',
    censorship: 'uncensored',
    compatible: true,
    compatibilityNote: '',
    note: '',
  },
  {
    artifactId: 'writer-b',
    displayName: 'Writer B',
    path: 'D:/models/b.gguf',
    fileName: 'b.gguf',
    sizeBytes: 16 * 1024 * 1024 * 1024,
    contextWindow: 24_576,
    estimatedRamMb: 20_000,
    jsonSchema: false,
    cpuMoe: false,
    qualityScore: 88,
    qualityLabel: '高质量',
    qualityNote: '本机实测',
    censorship: 'censored',
    compatible: true,
    compatibilityNote: '',
    note: '',
  },
];

function emptyRuntime(): CurrentChatRuntime {
  return { artifactId: null, ready: false, owned: false };
}

function selection(overrides: Partial<RuntimeSlotSelection> = {}): RuntimeSlotSelection {
  return { writer: null, auditor: null, memory: null, embedding: null, rerank: null, ...overrides };
}

function plan(overrides: {
  readonly slots: RuntimeSlotSelection;
  readonly models?: readonly RuntimeModelRow[];
  readonly currentChat?: CurrentChatRuntime;
  readonly freeMemMb?: number;
  readonly totalMemMb?: number;
}) {
  return planModelRuntimes({
    slots: overrides.slots,
    models: overrides.models ?? [localChat('local-a', 'writer-a'), localChat('local-b', 'writer-b'), cloudChat, localEmbedding, cloudEmbedding, localRerank, cloudRerank],
    catalog,
    llamaServerExe: 'D:/llama/llama-server.exe',
    port: 8137,
    currentChat: overrides.currentChat ?? emptyRuntime(),
    ...(overrides.freeMemMb === undefined ? {} : { freeMemMb: overrides.freeMemMb }),
    ...(overrides.totalMemMb === undefined ? {} : { totalMemMb: overrides.totalMemMb }),
  });
}

describe('模型运行时计划', () => {
  it('主笔/检察官都用云端，向量+重排本机 → 不起本机对话，拉起两个本机服务', () => {
    const result = plan({
      slots: selection({ writer: 'cloud-chat', auditor: 'cloud-chat', embedding: 'local-embed', rerank: 'local-rerank' }),
    });
    expect(result.conflicts).toEqual([]);
    expect(result.localChat).toBeNull();
    expect(result.stopCurrentChat).toBe(false);
    expect(result.embedding.mode).toBe('local');
    expect(result.rerank.mode).toBe('local');
    expect(result.chatMode).toBe('cloud');
  });

  it('主笔与检察官共用同一个本机模型 → 只计划一个 llama-server', () => {
    const result = plan({
      slots: selection({ writer: 'local-a', auditor: 'local-a', embedding: 'local-embed', rerank: 'local-rerank' }),
    });
    expect(result.localChat?.artifactId).toBe('writer-a');
    expect(result.startChat).toBe(true);
    expect(result.estimatedRamMb).toBe(20_000 + 2_500 + 2_200);
  });

  it('主笔与检察官选不同本机模型 → 冲突，不启动任何进程', () => {
    const result = plan({ slots: selection({ writer: 'local-a', auditor: 'local-b' }) });
    expect(result.conflicts.join('')).toContain('只允许一个常驻');
  });

  it('本机模型被一个角色引用时，另一个角色切云端仍保留进程', () => {
    const result = plan({
      slots: selection({ writer: 'cloud-chat', auditor: 'local-a' }),
      currentChat: { artifactId: 'writer-a', ready: true, owned: true },
    });
    expect(result.localChat?.artifactId).toBe('writer-a');
    expect(result.startChat).toBe(false);
    expect(result.stopCurrentChat).toBe(false);
  });

  it('全部切云端 → 停掉本应用拉起的对话进程，向量/重排也不启动', () => {
    const result = plan({
      slots: selection({ writer: 'cloud-chat', auditor: 'cloud-chat', embedding: 'cloud-embed', rerank: 'cloud-rerank' }),
      currentChat: { artifactId: 'writer-a', ready: true, owned: true },
    });
    expect(result.stopCurrentChat).toBe(true);
    expect(result.localChat).toBeNull();
    expect(result.embedding.mode).toBe('cloud');
    expect(result.rerank.mode).toBe('cloud');
  });

  it('换本机模型 → 先停旧进程再启动新模型', () => {
    const result = plan({
      slots: selection({ writer: 'local-b' }),
      currentChat: { artifactId: 'writer-a', ready: true, owned: true },
    });
    expect(result.stopCurrentChat).toBe(true);
    expect(result.startChat).toBe(true);
    expect(result.localChat?.artifactId).toBe('writer-b');
  });

  it('目录里找不到选中权重 → 冲突并指出 artifactId', () => {
    const result = plan({
      slots: selection({ writer: 'local-a' }),
      models: [localChat('local-a', 'missing-artifact')],
    });
    expect(result.conflicts.join('')).toContain('missing-artifact');
  });

  it('capabilities.local.compatible=false 的本机模型不进入启动计划', () => {
    const incompatible = {
      ...localChat('local-a', 'writer-a'),
      capabilities: {
        stream: true,
        local: {
          runtime: 'llamacpp',
          artifactId: 'writer-a',
          displayName: 'Bad',
          compatible: false,
          compatibilityNote: 'Vulkan 崩溃',
        },
      },
    };
    const result = plan({ slots: selection({ writer: 'local-a' }), models: [incompatible] });
    expect(result.localChat).toBeNull();
    expect(result.conflicts.join('')).toContain('Vulkan 崩溃');
  });

  it('内存超过物理总量 → 冲突；只超过当前可用 → 警告', () => {
    const overTotal = plan({
      slots: selection({ writer: 'local-a', embedding: 'local-embed', rerank: 'local-rerank' }),
      freeMemMb: 10_000,
      totalMemMb: 20_000,
    });
    expect(overTotal.conflicts.join('')).toContain('超过本机总内存');
    const overFree = plan({
      slots: selection({ writer: 'local-a', embedding: 'local-embed', rerank: 'local-rerank' }),
      freeMemMb: 10_000,
      totalMemMb: 32_000,
    });
    expect(overFree.conflicts).toEqual([]);
    expect(overFree.warnings.join('')).toContain('当前可用内存');
  });

  it('外部 llama-server 占着端口：选云端允许通过并警告，换另一个本机模型则冲突', () => {
    const cloud = plan({
      slots: selection({ writer: 'cloud-chat' }),
      currentChat: { artifactId: 'external-model', ready: true, owned: false },
    });
    expect(cloud.conflicts).toEqual([]);
    expect(cloud.warnings.join('')).toContain('外部 llama-server');
    const switchLocal = plan({
      slots: selection({ writer: 'local-a' }),
      currentChat: { artifactId: 'external-model', ready: true, owned: false },
    });
    expect(switchLocal.conflicts.join('')).toContain('外部 llama-server');
  });
});
