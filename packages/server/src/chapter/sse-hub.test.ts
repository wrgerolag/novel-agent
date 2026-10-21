/**
 * SSE 环形缓冲单测（S1-API-02）：id 严格递增、Last-Event-ID 补发、缓冲外发 resync 信号。
 */
'use strict';

import { describe, expect, it } from 'vitest';
import { createGenerationHub } from './sse-hub';

describe('GenerationHub', () => {
  it('帧 id 严格递增；afterId 只补发后续帧', () => {
    const hub = createGenerationHub();
    hub.publish('g1', 'meta', { generationId: 'g1' });
    hub.publish('g1', 'token', { i: 0, text: '雨' });
    hub.publish('g1', 'token', { i: 1, text: '停' });
    hub.publish('g1', 'done', { status: 'completed' });
    hub.finish('g1');

    const frames = hub.frames('g1');
    expect(frames.map((frame) => frame.id)).toEqual(['1', '2', '3', '4']);
    expect(frames.map((frame) => frame.event)).toEqual(['meta', 'token', 'token', 'done']);

    const replayed: string[] = [];
    const opened = hub.open('g1', '2', (frame) => replayed.push(frame.event), () => undefined);
    expect(replayed).toEqual(['token', 'done']);
    expect(opened.overflow).toBe(false);
  });

  it('未知 Last-Event-ID（超出缓冲）→ overflow=true，由路由发 resync', () => {
    const hub = createGenerationHub();
    hub.publish('g2', 'meta', {});
    const opened = hub.open('g2', 'not-in-buffer', () => undefined, () => undefined);
    expect(opened.overflow).toBe(true);
  });

  it('已结束的流补发后立即结束；finish 后的 publish 不再写入', () => {
    const hub = createGenerationHub();
    hub.publish('g3', 'meta', {});
    hub.publish('g3', 'done', {});
    hub.finish('g3');
    expect(hub.isFinished('g3')).toBe(true);

    let ended = 0;
    const events: string[] = [];
    hub.open('g3', undefined, (frame) => events.push(frame.event), () => {
      ended += 1;
    });
    expect(events).toEqual(['meta', 'done']);
    expect(ended).toBe(1);

    hub.publish('g3', 'token', { i: 99 });
    expect(hub.frames('g3')).toHaveLength(2);
  });
});
