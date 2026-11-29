// @vitest-environment jsdom
/**
 * VirtualList：高度必须落在外框上。
 *
 * 回归背景（2026-11-15 实测）：高度原先给内层 `.ui-virtual__viewport`，而外框
 * `.ui-virtual` 自带 1px 上下边框 → 外框实际高度 = height + 2px。工作台章节树拿
 * 「外层容器实测高度」（ResizeObserver）回灌这个 height，于是每轮测量都把容器再
 * 撑高 2px：2 秒涨 596px，页面自己一直往下滑、用户滚不回去。
 * 约束：外框 height 精确等于传入值，内层视口取满，绝不外溢。
 */
'use strict';

import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { VirtualList } from './index';

async function render(node: ReactElement): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  return host;
}

describe('VirtualList 高度约束', () => {
  it('height 落在外框（.ui-virtual），不是内层视口', async () => {
    const host = await render(
      <VirtualList items={['a', 'b', 'c']} height={320} label="测试列表" renderItem={(item) => item} />,
    );
    const frame = host.querySelector<HTMLDivElement>('.ui-virtual');
    const viewport = host.querySelector<HTMLDivElement>('.ui-virtual__viewport');
    expect(frame).not.toBeNull();
    expect(viewport).not.toBeNull();
    expect(frame?.style.height).toBe('320px');
    // 内层只负责「填满外框」，再写死像素就会把外框的边框算重、撑出 +2px。
    expect(viewport?.style.height).toBe('100%');
    expect(viewport?.style.height).not.toBe('320px');
  });

  it('默认高度同样落在外框', async () => {
    const host = await render(
      <VirtualList items={['a']} label="默认高度" renderItem={(item) => item} />,
    );
    const frame = host.querySelector<HTMLDivElement>('.ui-virtual');
    // 默认 320（VirtualListProps.height 缺省值）；关键是它必须在外框上。
    expect(frame?.style.height).toBe('320px');
  });
});
