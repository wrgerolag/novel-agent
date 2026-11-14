// @vitest-environment node
/**
 * SS1 断线续传的客户端契约（P0-A）：
 * 1. 每个带 id 的帧都要回调 `onEventId`——断线时调用方靠它拿到续传点；
 * 2. 正常结束时返回值与回调的最后一帧一致；
 * 3. 中途断流时抛错，但**已经收到的 id 不会丢**（重连就靠这个）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { streamGeneration } from './client';

const encoder = new TextEncoder();

function sseResponse(chunks: readonly string[], options: { failAfter?: number } = {}): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const limit = options.failAfter ?? chunks.length;
      for (let index = 0; index < Math.min(limit, chunks.length); index += 1) {
        controller.enqueue(encoder.encode(chunks[index]!));
      }
      if (options.failAfter === undefined) {
        controller.close();
        return;
      }
      // 断流：先让读取端把这 N 帧消费掉，再以错误结束（error 会清空队列，
      // 同步 error 会让这一批帧直接丢失，测不出「断线前的 id 已拿到」）。
      setTimeout(() => controller.error(new Error('network down')), 5);
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const frame = (id: number, event: string, data: unknown): string =>
  `id: ${String(id)}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('streamGeneration 续传契约', () => {
  it('逐帧回调 onEventId，返回值等于最后一帧 id', async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          frame(1, 'meta', { pipeline: {} }),
          frame(2, 'token', { text: '雨', i: 0 }),
          frame(3, 'done', { versionId: 'v1' }),
        ]),
      ),
    );
    const ids = await streamGeneration('g1', {}, { onEventId: (id) => seen.push(id) });
    expect(seen).toEqual(['1', '2', '3']);
    expect(ids).toBe('3');
  });

  it('中途断流：抛错，但断线前收到的 id 已被调用方拿到', async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([frame(1, 'meta', {}), frame(2, 'token', { text: '一' })], { failAfter: 2 }),
      ),
    );
    await expect(
      streamGeneration('g1', {}, { onEventId: (id) => seen.push(id) }),
    ).rejects.toThrow(/network down/u);
    expect(seen).toEqual(['1', '2']);
  });

  it('带 lastEventId 重连时把续传点放进请求头', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      sseResponse([frame(9, 'done', {})]),
    );
    vi.stubGlobal('fetch', fetchMock);
    await streamGeneration('g1', {}, { lastEventId: '7' });
    const init = fetchMock.mock.calls[0]?.[1];
    expect((init?.headers as Record<string, string>)['last-event-id']).toBe('7');
  });
});
