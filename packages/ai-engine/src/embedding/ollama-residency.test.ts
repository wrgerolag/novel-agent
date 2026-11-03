/**
 * 本机嵌入让位的判定与调用（全离线，用注入的 fetch）。
 *
 * 钉住的四件事：
 * ① 只有「主笔在本机 + 嵌入是本机 Ollama」才让位，远端一律不碰；
 * ② OpenAI 兼容地址要正确推回原生地址（`/v1` 去掉、端口保留）；
 * ③ 卸载失败绝不抛穿——让位是加速，不能把抽取批次弄挂；
 * ④ 不主动预热：模型该回来的时候由 Ollama 自己载。
 */
import { describe, expect, it } from 'vitest';
import {
  isLocalChatBaseUrl,
  ollamaNativeBaseUrl,
  parkOllamaEmbedding,
  shouldParkEmbeddingForLocalWriter,
} from './ollama-residency';

describe('本机地址判定', () => {
  it('兼容层地址推回原生地址，端口与协议保留', () => {
    expect(ollamaNativeBaseUrl('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434');
    expect(ollamaNativeBaseUrl('http://localhost:11434/v1/')).toBe('http://localhost:11434');
  });

  it('远端嵌入、空值、非法 URL 一律不让位', () => {
    expect(ollamaNativeBaseUrl('https://api.example.com/v1')).toBeNull();
    expect(ollamaNativeBaseUrl('')).toBeNull();
    expect(ollamaNativeBaseUrl(null)).toBeNull();
    expect(ollamaNativeBaseUrl('不是地址')).toBeNull();
  });

  it('主笔在本机的判据与嵌入同口径', () => {
    expect(isLocalChatBaseUrl('http://127.0.0.1:8137/v1')).toBe(true);
    expect(isLocalChatBaseUrl('https://relay.example.com/v1')).toBe(false);
    expect(isLocalChatBaseUrl(undefined)).toBe(false);
  });

  it('让位需要三样齐：本机主笔、本机 Ollama 嵌入、模型名', () => {
    const local = {
      chatBaseUrl: 'http://127.0.0.1:8137/v1',
      embeddingBaseUrl: 'http://127.0.0.1:11434/v1',
      embeddingModel: 'qwen3-embedding:4b',
    };
    expect(shouldParkEmbeddingForLocalWriter(local)).toBe(true);
    expect(shouldParkEmbeddingForLocalWriter({ ...local, chatBaseUrl: 'https://relay.example.com/v1' })).toBe(false);
    expect(shouldParkEmbeddingForLocalWriter({ ...local, embeddingBaseUrl: 'https://api.example.com/v1' })).toBe(false);
    expect(shouldParkEmbeddingForLocalWriter({ ...local, embeddingModel: '  ' })).toBe(false);
    expect(shouldParkEmbeddingForLocalWriter({ ...local, embeddingModel: null })).toBe(false);
  });
});

describe('卸载调用', () => {
  it('带 keep_alive=0 打原生 /api/embed，只卸点名的模型', async () => {
    const seen: { url: string; body: string }[] = [];
    const result = await parkOllamaEmbedding({
      embeddingBaseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen3-embedding:4b',
      fetchImpl: async (url, init) => {
        seen.push({ url, body: String(init?.body ?? '') });
        return new Response('{}', { status: 200 });
      },
    });
    expect(result.parked).toBe(true);
    expect(seen[0]?.url).toBe('http://127.0.0.1:11434/api/embed');
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ model: 'qwen3-embedding:4b', keep_alive: 0 });
  });

  it('远端嵌入不发任何请求', async () => {
    let calls = 0;
    const result = await parkOllamaEmbedding({
      embeddingBaseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      fetchImpl: async () => {
        calls += 1;
        return new Response('{}', { status: 200 });
      },
    });
    expect(calls).toBe(0);
    expect(result.parked).toBe(false);
  });

  it('HTTP 非 2xx 只记原因，不抛', async () => {
    const result = await parkOllamaEmbedding({
      embeddingBaseUrl: 'http://127.0.0.1:11434/v1',
      model: 'm',
      fetchImpl: async () => new Response('nope', { status: 500 }),
    });
    expect(result.parked).toBe(false);
    expect(result.note).toContain('500');
  });

  it('网络异常/服务没起也不抛穿，抽取批次照跑', async () => {
    const result = await parkOllamaEmbedding({
      embeddingBaseUrl: 'http://127.0.0.1:11434/v1',
      model: 'm',
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
      },
    });
    expect(result.parked).toBe(false);
    expect(result.note).toContain('ECONNREFUSED');
  });
});
