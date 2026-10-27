// @vitest-environment jsdom
/**
 * 改纲待确认面板测试（契约 #44 / FR-06.4 的界面那一半）。
 *
 * 钉住三件事，因为它们是这个功能存在的理由：
 * ① 没有待确认提案时面板不出现（不占地方、不制造「好像有东西没处理」的错觉）；
 * ② 三个按钮发出的请求**确实不同**——尤其 partial 带的是「留下的那几章」，
 *    而不是全部（否则 partial 与 accept 在服务端就分不出来了）；
 * ③ 基线漂移的 409 要把原因显示出来，不能只报「失败」。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

import { api, type OutlineChangeChapterView, type OutlineChangeView } from '../api/client';
import { OutlineChangePanel } from './OutlineChangePanel';

let root: Root | null = null;
let container: HTMLElement;

function chapter(chapterNo: number, hook: string): OutlineChangeView['proposed'][number] {
  return { chapterNo, title: `第${String(chapterNo)}章`, hook, infoGain: null, function: null, wordTarget: 3000 };
}

const PROPOSAL: OutlineChangeView = {
  id: 'oc-1',
  proposedAtChapter: 1,
  original: [chapter(2, '原钩子2'), chapter(3, '原钩子3')],
  proposed: [chapter(2, '新钩子2'), chapter(3, '新钩子3')],
  affectedFromChapter: 2,
  affectedToChapter: 3,
  status: 'pending',
  applied: null,
  outlineId: null,
};

async function render(onDecided?: () => void): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<OutlineChangePanel workId="w1" {...(onDecided === undefined ? {} : { onDecided })} />);
  });
}

function button(text: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll('button')).find((item) => item.textContent?.includes(text));
}

async function click(element: Element | undefined | null): Promise<void> {
  expect(element, '找不到要点的控件').toBeTruthy();
  await act(async () => {
    element?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function uncheck(index: number): Promise<void> {
  const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  const box = boxes[index];
  expect(box, '找不到复选框').toBeTruthy();
  // React 的 checkbox onChange 挂在原生 click 上（不是 change），手动派发 change 不会触发它。
  await act(async () => {
    box?.click();
  });
}

type ListSpy = MockInstance<typeof api.listOutlineChanges>;
type DecideSpy = MockInstance<typeof api.decideOutlineChange>;
/** 裁决调用的实参元组：从 mock.calls 取出来时要按这个形状看，否则 applied 是 unknown。 */
type DecideCall = readonly [string, 'accept' | 'partial' | 'reject', readonly OutlineChangeChapterView[] | undefined];

let listSpy: ListSpy;
let decideSpy: DecideSpy;

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  listSpy = vi.spyOn(api, 'listOutlineChanges').mockResolvedValue({ items: [PROPOSAL] });
  decideSpy = vi.spyOn(api, 'decideOutlineChange').mockResolvedValue({ ...PROPOSAL, status: 'accepted' });
});

afterEach(() => {
  act(() => {
    root?.unmount();
    root = null;
  });
  vi.restoreAllMocks();
});

describe('OutlineChangePanel', () => {
  it('没有待确认提案时不渲染任何内容', async () => {
    listSpy.mockResolvedValue({ items: [] });
    await render();
    expect(container.textContent ?? '').toBe('');
    expect(listSpy).toHaveBeenCalledWith('w1', 'pending');
  });

  it('渲染「现钩子 → 提案钩子」的逐章对照与三个动作', async () => {
    await render();
    const text = container.textContent ?? '';
    expect(text).toContain('改纲待确认');
    expect(text).toContain('原钩子2');
    expect(text).toContain('新钩子2');
    expect(text).toContain('未确认前章纲不会改动');
    expect(button('采纳全部')).toBeDefined();
    expect(button('驳回')).toBeDefined();
    // 默认全勾 = 没有「部分」可言，此时部分采纳该是灰的。
    expect(button('部分采纳')?.disabled).toBe(true);
  });

  it('采纳全部发出 accept 且不带 applied（由服务端用提案原文）', async () => {
    await render();
    await click(button('采纳全部'));
    expect(decideSpy).toHaveBeenCalledWith('oc-1', 'accept', undefined);
  });

  it('取消一章后部分采纳可用，且 applied 只含留下的那几章', async () => {
    await render();
    await uncheck(1); // 取消第 3 章
    const partial = button('部分采纳');
    expect(partial?.disabled).toBe(false);
    await click(partial);
    const call = (decideSpy.mock.calls as unknown as readonly DecideCall[])[0];
    expect(call?.[0]).toBe('oc-1');
    expect(call?.[1]).toBe('partial');
    expect((call?.[2] ?? []).map((row) => row.chapterNo)).toEqual([2]);
  });

  it('驳回走 reject，不带 applied', async () => {
    await render();
    await click(button('驳回'));
    expect(decideSpy).toHaveBeenCalledWith('oc-1', 'reject', undefined);
  });

  it('裁决成功后重拉列表并通知父级刷新大纲', async () => {
    const onDecided = vi.fn();
    await render(onDecided);
    listSpy.mockClear();
    await click(button('采纳全部'));
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(onDecided).toHaveBeenCalledTimes(1);
  });

  it('基线漂移被服务端拒绝时，把原因显示给作者而不是只说失败', async () => {
    decideSpy.mockRejectedValue(new Error('第 2–3 章的章纲在提案之后被改动过，提案基线已不成立'));
    await render();
    await click(button('采纳全部'));
    expect(container.textContent ?? '').toContain('基线已不成立');
  });

  it('提案含删除章时显示「提案删除」，并排除在可勾选之外', async () => {
    listSpy.mockResolvedValue({
      items: [{ ...PROPOSAL, proposed: [chapter(2, '合并后的2')] }],
    });
    await render();
    expect(container.textContent ?? '').toContain('（提案删除）');
    // 只剩第 2 章可勾，全勾状态下部分采纳仍是灰的。
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(button('部分采纳')?.disabled).toBe(true);
  });
});
