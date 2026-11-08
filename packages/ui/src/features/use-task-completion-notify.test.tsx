// @vitest-environment jsdom
/**
 * 后台任务完成全局提醒：running→completed 发完成 toast、running→failed 发错误 toast、
 * cancelled 不打扰、首载只记基线不重播历史。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTaskCompletionNotify } from '../features/use-task-completion-notify';

const now = new Date().toISOString();
let tasks: Record<string, unknown>[] = [];
const notifies: { title: string; message?: string; variant?: string }[] = [];
let root: Root | null = null;
let container: HTMLElement;

function Harness({ workId }: { workId: string }): null {
  useTaskCompletionNotify(workId, (title, message, variant) => {
    notifies.push({ title, ...(message === undefined ? {} : { message }), ...(variant === undefined ? {} : { variant }) });
  });
  return null;
}

const fetchMock = vi.fn(async (): Promise<Response> =>
  new Response(JSON.stringify({ code: 0, data: { items: tasks, nextCursor: null }, message: '' }), {
    headers: { 'content-type': 'application/json' },
  }),
);

function task(id: string, status: string, errorCode: string | null = null): Record<string, unknown> {
  return {
    id,
    type: 'archive_extract',
    status,
    doneUnits: 3,
    totalUnits: 10,
    currentUnit: null,
    currentChapterNo: null,
    wordsDone: 0,
    remainingUnits: 7,
    etaMs: null,
    etaReliable: false,
    errorCode,
    errorMessageJson: null,
    startedAt: now,
    pausedAt: null,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (): Promise<Response> =>
    new Response(JSON.stringify({ code: 0, data: { items: tasks, nextCursor: null }, message: '' }), {
      headers: { 'content-type': 'application/json' },
    }),
  );
  tasks = [];
  notifies.length = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('useTaskCompletionNotify', () => {
  it('首载只记基线：历史里的已完成任务不重播；running→completed 才发完成 toast', async () => {
    tasks = [task('t-done', 'completed'), task('t-run', 'running')];
    await act(async () => {
      root?.render(<Harness workId="w1" />);
      await vi.advanceTimersByTimeAsync(0);
    });
    // 第一次拉取：有历史完成任务也不发通知（重开应用不重播）
    expect(notifies).toHaveLength(0);

    tasks = [task('t-done', 'completed'), task('t-run', 'completed')];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(notifies).toHaveLength(1);
    expect(notifies[0]?.title).toBe('任务完成');
    expect(notifies[0]?.message).toContain('archive_extract');
    expect(notifies[0]?.message).toContain('3/10');
    // 已结算的任务停在基线里，后续轮询不再重复发
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(notifies).toHaveLength(1);
  });

  it('running→failed 发错误 toast；running→cancelled（作者自己点的）不打扰', async () => {
    tasks = [task('t-fail', 'running'), task('t-cancel', 'running')];
    await act(async () => {
      root?.render(<Harness workId="w1" />);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(notifies).toHaveLength(0);

    tasks = [task('t-fail', 'failed', 'E_UPSTREAM'), task('t-cancel', 'cancelled')];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(notifies).toHaveLength(1);
    expect(notifies[0]?.title).toBe('任务失败');
    expect(notifies[0]?.variant).toBe('error');
    expect(notifies[0]?.message).toContain('E_UPSTREAM');
  });

  it('服务不可达时静默保留基线，恢复后接着对比', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    tasks = [task('t-run', 'running')];
    await act(async () => {
      root?.render(<Harness workId="w1" />);
      await vi.advanceTimersByTimeAsync(0);
    });
    // 第一次拉取失败：没有基线，也不报错刷屏
    expect(notifies).toHaveLength(0);

    // 恢复后的第一拉把 running 记为基线（不是已完成，所以不发通知）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(notifies).toHaveLength(0);

    tasks = [task('t-run', 'completed')];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(notifies).toHaveLength(1);
    expect(notifies[0]?.title).toBe('任务完成');
  });

  it('workId 为空时不轮询', async () => {
    await act(async () => {
      root?.render(<Harness workId="" />);
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
