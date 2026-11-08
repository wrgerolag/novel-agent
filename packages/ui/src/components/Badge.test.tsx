// @vitest-environment jsdom
/**
 * B1-3 回归：Badge 是只读徽标——不可聚焦、无 aria-pressed。
 * 根因背景：全站曾有 30+ 处静态 <Chip selected> 被当徽标用，键盘一路 Tab 过去全是死按钮。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { Badge } from './index';

describe('Badge（B1-3 只读徽标）', () => {
  it('渲染为 span：无 aria-pressed、不在 Tab 序列里、语气类正确', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    await act(async () => {
      root.render(
        <>
          <Badge tone="amber">已归档</Badge>
          <Badge>默认</Badge>
          <Badge tone="green" variant="plain">已采用</Badge>
        </>,
      );
    });
    const badges = host.querySelectorAll<HTMLElement>('span.ui-badge');
    expect(badges).toHaveLength(3);
    expect(badges[0]?.className).toContain('ui-badge--amber');
    expect(badges[0]?.getAttribute('aria-pressed')).toBeNull();
    expect(badges[0]?.tabIndex).toBe(-1);
    expect(badges[1]?.className).not.toContain('ui-badge--');
    expect(badges[2]?.className).toContain('ui-badge--plain');
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});
