// @vitest-environment jsdom
/**
 * Progress：全站唯一进度条。
 *
 * 两条规则值得钉死：
 * - ≤40 单位画章格（作者能数出还剩几章），再多降级细条——600 章塞成 600 格等于噪点；
 * - 总量未知（大纲/解析类任务）不能报 0%：那是谎报，改成不承诺百分比的滑动条。
 */
'use strict';

import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { Progress, PROGRESS_SEGMENT_MAX } from './index';

async function render(node: ReactElement): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  const bar = host.querySelector<HTMLElement>('[role="progressbar"]') as HTMLElement;
  await act(async () => {
    root.unmount();
  });
  host.remove();
  return bar;
}

describe('Progress', () => {
  it('≤40 单位画章格：完成格 / 正在写的那一格 / 空格各自分开', async () => {
    const bar = await render(<Progress value={14} max={20} active label="批量生成进度" valueText="14/20 章" />);
    expect(bar.className).toContain('ui-progress--segment');
    expect(bar.querySelectorAll('.ui-progress__cell')).toHaveLength(20);
    expect(bar.querySelectorAll('.ui-progress__cell--done')).toHaveLength(14);
    expect(bar.querySelectorAll('.ui-progress__cell--now')).toHaveLength(1);
    // 第 15 格（index 14）是「正在写」，不是已完成
    const cells = [...bar.querySelectorAll('.ui-progress__cell')];
    expect(cells[14]?.className).toContain('ui-progress__cell--now');
    expect(bar.getAttribute('aria-valuenow')).toBe('14');
    expect(bar.getAttribute('aria-valuemax')).toBe('20');
    expect(bar.getAttribute('aria-valuetext')).toBe('14/20 章');
  });

  it('超过 40 单位自动降级细条，并且不再渲染格子', async () => {
    const bar = await render(<Progress value={68} max={200} label="档案抽取进度" />);
    expect(PROGRESS_SEGMENT_MAX).toBe(40);
    expect(bar.className).not.toContain('ui-progress--segment');
    expect(bar.querySelectorAll('.ui-progress__cell')).toHaveLength(0);
    expect(bar.querySelector<HTMLElement>('.ui-progress__fill')?.style.width).toBe('34%');
  });

  it('总量未知：不承诺百分比，也不给 aria-valuenow', async () => {
    const bar = await render(<Progress value={0} max={0} label="大纲生成进度" />);
    expect(bar.querySelector('.ui-progress__fill--indeterminate')).not.toBeNull();
    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(bar.getAttribute('aria-valuemax')).toBeNull();
  });

  it('value 越界夹紧：写多了不会画出 21 格', async () => {
    const bar = await render(<Progress value={99} max={20} label="进度" />);
    expect(bar.querySelectorAll('.ui-progress__cell--done')).toHaveLength(20);
    expect(bar.getAttribute('aria-valuenow')).toBe('20');
  });
});
