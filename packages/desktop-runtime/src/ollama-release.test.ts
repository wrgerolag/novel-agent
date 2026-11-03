/**
 * 退出/停后台时的 Ollama 释放逻辑（离线，全部注入）。
 *
 * 钉住三件事：① 只卸本应用会用到的模型，别的程序载着的不动；
 * ② 「预热过」不再是前提——以 `/api/ps` 的实况为准（服务端嵌入请求也会把模型载回来）；
 * ③ 问不到就当没载着，绝不因为探测失败而抛错拖住退出流程。
 */
import { describe, expect, it } from 'vitest';
import {
  LOCAL_EMBEDDING_DEFAULTS,
  listLoadedOllamaModels,
  releaseOllamaEmbeddingOnQuit,
} from './local-models';

function jsonResponse(body: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
  } as unknown as Response;
}

const fetchReturning = (body: unknown) => async (): Promise<Response> => jsonResponse(body);

describe('listLoadedOllamaModels', () => {
  it('读出模型名列表', async () => {
    const loaded = await listLoadedOllamaModels({
      fetchImpl: fetchReturning({ models: [{ name: 'qwen3-embedding:4b' }, { name: 'llama3.2:3b' }] }),
    });
    expect(loaded).toEqual(['qwen3-embedding:4b', 'llama3.2:3b']);
  });

  it('拿不到就返回空：探测失败不许抛', async () => {
    expect(await listLoadedOllamaModels({ fetchImpl: async () => { throw new Error('connection refused'); } })).toEqual([]);
    expect(await listLoadedOllamaModels({ fetchImpl: async () => jsonResponse({}, false) })).toEqual([]);
  });
});

describe('releaseOllamaEmbeddingOnQuit', () => {
  it('载着本应用要用的模型 → 卸掉它', async () => {
    const stopped: string[] = [];
    const result = await releaseOllamaEmbeddingOnQuit({
      exe: 'C:/ollama.exe',
      candidates: [null, LOCAL_EMBEDDING_DEFAULTS.model],
      fetchImpl: fetchReturning({ models: [{ name: LOCAL_EMBEDDING_DEFAULTS.model }] }),
      runStop: async (_exe, args) => {
        stopped.push(String(args[1]));
      },
    });
    expect(stopped).toEqual([LOCAL_EMBEDDING_DEFAULTS.model]);
    expect(result.unloaded).toEqual([LOCAL_EMBEDDING_DEFAULTS.model]);
    expect(result.notes.join('')).toContain('未停');
  });

  it('别的程序载着的模型一律不碰', async () => {
    let calls = 0;
    const result = await releaseOllamaEmbeddingOnQuit({
      exe: 'C:/ollama.exe',
      candidates: [LOCAL_EMBEDDING_DEFAULTS.model],
      fetchImpl: fetchReturning({ models: [{ name: 'llama3.2:3b' }] }),
      runStop: async () => {
        calls += 1;
      },
    });
    expect(calls).toBe(0);
    expect(result.unloaded).toEqual([]);
  });

  it('名字带不带 tag 都算同一个模型（qwen3-embedding 与 qwen3-embedding:4b）', async () => {
    const stopped: string[] = [];
    const result = await releaseOllamaEmbeddingOnQuit({
      exe: 'C:/ollama.exe',
      candidates: ['qwen3-embedding'],
      fetchImpl: fetchReturning({ models: [{ name: 'qwen3-embedding:4b' }] }),
      runStop: async (_exe, args) => {
        stopped.push(String(args[1]));
      },
    });
    expect(stopped).toEqual(['qwen3-embedding:4b']);
    expect(result.unloaded).toEqual(['qwen3-embedding:4b']);
  });

  it('没有 CLI 时走 native API 的 keep_alive:0', async () => {
    const bodies: Record<string, unknown>[] = [];
    const result = await releaseOllamaEmbeddingOnQuit({
      exe: null,
      candidates: [LOCAL_EMBEDDING_DEFAULTS.model],
      fetchImpl: async (url, init) =>
        String(url).endsWith('/api/ps')
          ? jsonResponse({ models: [{ name: LOCAL_EMBEDDING_DEFAULTS.model }] })
          : (bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>), jsonResponse({})),
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ model: LOCAL_EMBEDDING_DEFAULTS.model, keep_alive: 0 });
    expect(result.unloaded).toEqual([LOCAL_EMBEDDING_DEFAULTS.model]);
  });

  it('候选为空时连问都不问（不为退出多加一次网络往返）', async () => {
    let fetched = 0;
    const result = await releaseOllamaEmbeddingOnQuit({
      exe: 'C:/ollama.exe',
      candidates: [null, undefined, '  '],
      fetchImpl: async () => {
        fetched += 1;
        return jsonResponse({ models: [] });
      },
    });
    expect(fetched).toBe(0);
    expect(result.unloaded).toEqual([]);
  });

  it('Ollama 压根没载模型 → 什么都不做', async () => {
    const result = await releaseOllamaEmbeddingOnQuit({
      exe: 'C:/ollama.exe',
      candidates: [LOCAL_EMBEDDING_DEFAULTS.model],
      fetchImpl: fetchReturning({ models: [] }),
    });
    expect(result).toEqual({ unloaded: [], notes: [] });
  });
});
