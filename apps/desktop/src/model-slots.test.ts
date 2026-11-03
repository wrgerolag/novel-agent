import { describe, expect, it } from 'vitest';

import { deleteModelConfig, loadModelSlotState, saveModelSlots } from './model-slots';

function jsonResponse(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ code: 0, data, message: 'ok' }),
    json: async () => ({ code: 0, data, message: 'ok' }),
  } as unknown as Response;
}

describe('桌面模型编制客户端', () => {
  it('读取槽位时保留 configured，区分“主动解绑”和“从未配置”', async () => {
    const state = await loadModelSlotState('http://127.0.0.1:3000', async () =>
      jsonResponse({
        slots: {
          writer: { id: 'w-1', modelName: 'writer' },
          embedding: null,
          rerank: null,
        },
        configured: { writer: true, embedding: true, rerank: false },
      }),
    );
    expect(state.selection.writer).toBe('w-1');
    expect(state.selection.embedding).toBeNull();
    expect(state.configured['writer']).toBe(true);
    expect(state.configured['embedding']).toBe(true);
    expect(state.configured['rerank']).toBe(false);
  });

  it('保存时把五个槽位（含 null）一起 PUT 给服务端', async () => {
    let body = '';
    await saveModelSlots(
      'http://127.0.0.1:3000/',
      { writer: 'w-1', auditor: null, memory: null, embedding: 'e-1', rerank: null },
      async (url, init) => {
        expect(url).toBe('http://127.0.0.1:3000/api/v1/model-slots');
        expect(init?.method).toBe('PUT');
        body = String(init?.body ?? '');
        return jsonResponse({ slots: {} });
      },
    );
    expect(JSON.parse(body)).toEqual({
      writer: 'w-1',
      auditor: null,
      memory: null,
      embedding: 'e-1',
      rerank: null,
    });
  });
});

describe('清理不可用本机模型', () => {
  it('删除配置走 DELETE /models/:id', async () => {
    const calls: string[] = [];
    await deleteModelConfig('http://127.0.0.1:3000', 'm-1', async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      return jsonResponse({ deleted: true });
    });
    expect(calls).toEqual(['DELETE http://127.0.0.1:3000/api/v1/models/m-1']);
  });
});
