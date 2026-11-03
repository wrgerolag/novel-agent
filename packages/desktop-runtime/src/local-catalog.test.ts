import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  discoverLocalChatModels,
  findLlamaServerExecutable,
  llamaServerCandidatePaths,
} from './local-catalog';

interface FakeEntry {
  readonly name: string;
  readonly dir: boolean;
}

function dirents(entries: Record<string, readonly FakeEntry[]>): {
  readdir: (path: string) => Promise<readonly { name: string; isDirectory: () => boolean; isFile: () => boolean }[]>;
} {
  return {
    readdir: async (path: string) =>
      (entries[path] ?? []).map((entry) => ({
        name: entry.name,
        isDirectory: () => entry.dir,
        isFile: () => !entry.dir,
      })),
  };
}

describe('本机 GGUF 目录', () => {
  it('递归发现 .gguf，忽略非模型文件，并按 sidecar 覆盖窗口/内存/JSON Schema', async () => {
    const files: Record<string, readonly FakeEntry[]> = {
      [join('D:/models')]: [
        { name: 'qwen35', dir: true },
        { name: 'readme.txt', dir: false },
      ],
      [join('D:/models', 'qwen35')]: [
        { name: 'Qwen3.6-35B-A3B-UD-Q3_K_XL.gguf', dir: false },
        { name: 'Qwen3.6-35B-A3B-UD-Q3_K_XL.gguf.json', dir: false },
      ],
    };
    const models = await discoverLocalChatModels({
      dirs: [join('D:/models')],
      ...dirents(files),
      exists: () => true,
      stat: async (path) => ({ size: path.endsWith('.gguf') ? 16 * 1024 * 1024 * 1024 : 100 }),
      readText: () =>
        JSON.stringify({
          displayName: 'Qwen3.6 35B A3B',
          contextWindow: 32768,
          estimatedRamMb: 21000,
          jsonSchema: true,
          cpuMoe: true,
        }),
    });
    expect(models).toHaveLength(1);
    expect(models[0]?.displayName).toBe('Qwen3.6 35B A3B');
    expect(models[0]?.contextWindow).toBe(32768);
    expect(models[0]?.estimatedRamMb).toBe(21000);
    expect(models[0]?.jsonSchema).toBe(true);
    expect(models[0]?.cpuMoe).toBe(true);
    expect(models[0]?.artifactId).toMatch(/^qwen3-6-35b-a3b-ud-q3-k-xl-[0-9a-f]{8}$/u);
  });

  it('没有 sidecar 时按文件名推断 MoE，并给出“未验证 JSON Schema”的说明', async () => {
    const models = await discoverLocalChatModels({
      dirs: [join('D:/models')],
      ...dirents({
        [join('D:/models')]: [{ name: 'Qwen3.6-35B-A3B-UD-Q4_K_M.gguf', dir: false }],
      }),
      exists: () => true,
      stat: async () => ({ size: 22 * 1024 * 1024 * 1024 }),
      readText: () => {
        throw new Error('no sidecar');
      },
    });
    expect(models[0]?.cpuMoe).toBe(true);
    expect(models[0]?.jsonSchema).toBe(false);
    expect(models[0]?.note).toContain('不可用于检察官');
  });

  it('同一文件被多个目录覆盖时只出现一次', async () => {
    const models = await discoverLocalChatModels({
      dirs: [join('D:/models'), join('D:/models')],
      ...dirents({
        [join('D:/models')]: [{ name: 'a.gguf', dir: false }],
      }),
      exists: () => true,
      stat: async () => ({ size: 1024 }),
      readText: () => {
        throw new Error('no sidecar');
      },
    });
    expect(models).toHaveLength(1);
  });

  it('llama-server 候选顺序：显式路径 → 随包目录 → PATH', () => {
    const candidates = llamaServerCandidatePaths({
      explicitExe: 'E:/llama/llama-server.exe',
      localAppData: 'C:/Users/x/AppData/Local',
      programFiles: 'C:/Program Files',
      pathEntries: ['C:/tools'],
      extraPaths: ['D:/app/llama/llama-server.exe'],
    });
    expect(candidates[0]).toBe('E:/llama/llama-server.exe');
    expect(candidates[1]).toBe('D:/app/llama/llama-server.exe');
    expect(candidates).toContain(join('C:/Users/x/AppData/Local', 'novel-agent', 'llama', 'llama-server.exe'));
    expect(candidates).toContain(join('C:/tools', 'llama-server.exe'));
    expect(findLlamaServerExecutable(
      {
        explicitExe: null,
        localAppData: 'C:/Users/x/AppData/Local',
        programFiles: null,
        pathEntries: [],
      },
      (path) => path.endsWith('llama-server.exe'),
    )).toContain('llama-server.exe');
  });
});
