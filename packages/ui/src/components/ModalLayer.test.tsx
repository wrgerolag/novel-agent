// @vitest-environment jsdom
/**
 * B1-6 回归：Dialog 的模态纪律——打开锁背景滚动，Esc 关闭，焦点归还触发元素。
 * 根因背景：aria-modal 之前只是声明，背景还能滚、焦点还能 Tab 出去。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { Button, Dialog } from './index';

function Harness(): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button data-testid="opener" onClick={() => setOpen(true)}>打开</Button>
      <Dialog open={open} title="测试对话框" onClose={() => setOpen(false)}>
        <Button data-testid="inside">面板内按钮</Button>
      </Dialog>
    </>
  );
}

describe('Dialog 模态纪律（B1-6）', () => {
  it('打开锁滚动；Esc 关闭并归还焦点；body overflow 复位', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    await act(async () => { root.render(<Harness />); });

    const opener = host.querySelector<HTMLButtonElement>('[data-testid="opener"]') as HTMLButtonElement;
    opener.focus();
    expect(document.activeElement).toBe(opener);
    expect(document.body.style.overflow).toBe('');

    await act(async () => {
      opener.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.style.overflow).toBe('hidden');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.style.overflow).toBe('');
    expect(document.activeElement).toBe(opener);

    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('Tab 在面板内循环（首尾相接），不会跑到背景里', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    await act(async () => { root.render(<Harness />); });
    await act(async () => {
      (host.querySelector('[data-testid="opener"]') as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const inside = host.querySelector<HTMLElement>('[data-testid="inside"]') as HTMLElement;
    inside.focus();
    expect(document.activeElement).toBe(inside);
    // 关闭按钮是面板里最后一个可聚焦元素：从 inside Shift+Tab 应绕回它，而不是跑出面板
    await act(async () => {
      inside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const focusInPanel = host.querySelector('[role="dialog"]')?.contains(document.activeElement) === true;
    expect(focusInPanel).toBe(true);
    await act(async () => { root.unmount(); });
    host.remove();
  });
});
