/**
 * 生成 SSE 的进程内环形缓冲（S1-API-02 / §6.4）。
 *
 * - 每个 generation 一条 `SseRecorder`（容量 500），帧 id 严格递增；
 * - 订阅是「先补发 afterId 之后的帧，再挂监听」的同步动作，避免重连缝隙丢帧；
 * - done/error 之后保留缓冲，供断线重连补发；超时后释放。
 */
'use strict';

import { createRealSseRecorder, type SseFrame, type SseRecorder } from '@novel/storage';

const CAPACITY = 500;
const RETAIN_MS = 10 * 60 * 1000;

export interface StreamOpenResult {
  readonly overflow: boolean;
  readonly unsubscribe: () => void;
}

interface StreamState {
  readonly recorder: SseRecorder;
  nextId: number;
  finished: boolean;
  readonly listeners: Set<(frame: SseFrame) => void>;
  readonly endListeners: Set<() => void>;
}

export interface GenerationHub {
  ensure(generationId: string): void;
  publish(generationId: string, event: string, data: unknown): SseFrame;
  finish(generationId: string): void;
  frames(generationId: string): readonly SseFrame[];
  isFinished(generationId: string): boolean;
  hasFrame(generationId: string, frameId: string): boolean;
  open(
    generationId: string,
    afterId: string | undefined,
    onFrame: (frame: SseFrame) => void,
    onEnd: () => void,
  ): StreamOpenResult;
}

export function createGenerationHub(): GenerationHub {
  const streams = new Map<string, StreamState>();

  function ensure(generationId: string): StreamState {
    const existing = streams.get(generationId);
    if (existing !== undefined) return existing;
    const state: StreamState = {
      recorder: createRealSseRecorder(CAPACITY),
      nextId: 1,
      finished: false,
      listeners: new Set(),
      endListeners: new Set(),
    };
    streams.set(generationId, state);
    return state;
  }

  return {
    ensure(generationId) {
      ensure(generationId);
    },

    publish(generationId, event, data) {
      const state = ensure(generationId);
      const frame: SseFrame = {
        id: String(state.nextId),
        event,
        data: JSON.stringify(data),
      };
      state.nextId += 1;
      if (!state.finished) {
        state.recorder.record(frame);
        for (const listener of state.listeners) listener(frame);
      }
      return frame;
    },

    finish(generationId) {
      const state = ensure(generationId);
      if (state.finished) return;
      state.finished = true;
      for (const listener of state.endListeners) listener();
      state.listeners.clear();
      state.endListeners.clear();
      const timer = setTimeout(() => {
        if (streams.get(generationId) === state) streams.delete(generationId);
      }, RETAIN_MS);
      timer.unref?.();
    },

    frames(generationId) {
      return ensure(generationId).recorder.frames();
    },

    isFinished(generationId) {
      return ensure(generationId).finished;
    },

    hasFrame(generationId, frameId) {
      return ensure(generationId).recorder.frames().some((frame) => frame.id === frameId);
    },

    open(generationId, afterId, onFrame, onEnd) {
      const state = ensure(generationId);
      const frames = state.recorder.frames();
      const overflow =
        afterId !== undefined &&
        afterId !== '' &&
        afterId !== '0' &&
        !frames.some((frame) => frame.id === afterId);
      const replay = state.recorder.replay(afterId === '0' ? undefined : afterId);
      if (state.finished) {
        for (const frame of replay) onFrame(frame);
        onEnd();
        return { overflow, unsubscribe: () => undefined };
      }
      // 先补发再挂监听；两者之间没有 await，Node 单线程下不会插入 publish。
      for (const frame of replay) onFrame(frame);
      state.listeners.add(onFrame);
      state.endListeners.add(onEnd);
      return {
        overflow,
        unsubscribe: () => {
          state.listeners.delete(onFrame);
          state.endListeners.delete(onEnd);
        },
      };
    },
  };
}
