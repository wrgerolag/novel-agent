import { describe, expect, it } from 'vitest';

import {
  EMBEDDING_TIMEOUT_LOCAL_MS,
  EMBEDDING_TIMEOUT_MAX_MS,
  EMBEDDING_TIMEOUT_REMOTE_MS,
  defaultEmbeddingTimeoutMs,
  isLocalBaseUrl,
} from '@novel/shared-types';

import { embeddingTimeoutMs } from './embedding-factory';

describe('embeddingTimeoutMs', () => {
  it('缺省按地址分本地/远端（本地一批 32 块实测 >60s）', () => {
    expect(embeddingTimeoutMs(null, 'http://127.0.0.1:11434/v1')).toBe(EMBEDDING_TIMEOUT_LOCAL_MS);
    expect(embeddingTimeoutMs(undefined, 'http://localhost:11434/v1')).toBe(EMBEDDING_TIMEOUT_LOCAL_MS);
    expect(embeddingTimeoutMs({}, 'https://api.openai.com/v1')).toBe(EMBEDDING_TIMEOUT_REMOTE_MS);
    expect(embeddingTimeoutMs(null, '')).toBe(EMBEDDING_TIMEOUT_REMOTE_MS);
  });

  it('非法值一律回落，不能把超时变成 0', () => {
    for (const raw of ['abc', Number.NaN, null, 0, -1, 4_999]) {
      expect(embeddingTimeoutMs({ timeout_ms: raw }, 'https://api.example.com/v1')).toBe(
        EMBEDDING_TIMEOUT_REMOTE_MS,
      );
    }
  });

  it('合法配置生效，并夹到 30 分钟上限', () => {
    expect(embeddingTimeoutMs({ timeout_ms: 120_000 }, 'http://127.0.0.1:11434')).toBe(120_000);
    expect(embeddingTimeoutMs({ timeout_ms: 10_000_000 }, 'http://127.0.0.1:11434')).toBe(
      EMBEDDING_TIMEOUT_MAX_MS,
    );
  });

  it('isLocalBaseUrl 认本机地址，非 URL 与远端都不算本机', () => {
    expect(isLocalBaseUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLocalBaseUrl('http://[::1]:11434/v1')).toBe(true);
    expect(isLocalBaseUrl('https://api.openai.com/v1')).toBe(false);
    expect(isLocalBaseUrl('not-a-url')).toBe(false);
    expect(isLocalBaseUrl('')).toBe(false);
    expect(defaultEmbeddingTimeoutMs('http://localhost:11434')).toBe(EMBEDDING_TIMEOUT_LOCAL_MS);
  });
});
