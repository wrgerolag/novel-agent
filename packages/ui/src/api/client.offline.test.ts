/**
 * B1-11 回归：本地服务未启动 / 断网时，fetch 的 TypeError 统一折算为
 * ApiError('E_OFFLINE')——19 处页面 catch 只认 ApiError，此前会误报「XX 加载失败」。
 */
'use strict';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from './client';

describe('E_OFFLINE（B1-11 离线折算）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetch 抛 TypeError（本地服务未响应）→ ApiError E_OFFLINE，status 0', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    const error = await api.listWorks({ includeArchived: false }).then(
      () => { throw new Error('应当 reject'); },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('E_OFFLINE');
    expect((error as ApiError).status).toBe(0);
    expect((error as ApiError).message).toContain('本地服务未响应');
  });

  it('服务端正常回包的错误路径不受影响：HTTP 500 + 错误码原样透传', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ code: 'E_KEY_INVALID', data: null, message: 'Key 无效' }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    )));
    const error = await api.listWorks({ includeArchived: false }).then(
      () => { throw new Error('应当 reject'); },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('E_KEY_INVALID');
    expect((error as ApiError).status).toBe(500);
  });
});
