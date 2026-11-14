// @vitest-environment jsdom
/** P0-C：阶段耗时与本次模板版本必须真的上屏（数据在库里，界面不读等于没采）。 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ContextManifestPanel } from './ContextManifestPanel';
import type { ChapterGenerationMeta } from '../api/client';

let root: Root | null = null;

function generation(over?: Partial<ChapterGenerationMeta>): ChapterGenerationMeta {
  return {
    id: 'gen-1234567890',
    status: 'completed',
    createdAt: '2026-11-14T02:00:00.000Z',
    promptBundleHash: 'hash-bundle',
    cachePrefixHash: 'hash-prefix',
    constraintBundleHash: null,
    tokensIn: 1200,
    tokensOut: 4000,
    costMicro: '12000',
    ...over,
  };
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root') as HTMLElement);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  document.body.innerHTML = '';
});

async function render(meta: ChapterGenerationMeta): Promise<void> {
  await act(async () => {
    root?.render(<ContextManifestPanel generation={meta} view={null} />);
    await Promise.resolve();
  });
}

describe('ContextManifestPanel · 阶段耗时', () => {
  it('按顺序列出各阶段，最慢段带百分比，合计正确', async () => {
    await render(generation({ stageTimings: { memoryMs: 5_000, writerMs: 60_000, auditMs: 5_000 } }));
    const list = document.querySelector('[data-testid="stage-timings"]');
    expect(list).not.toBeNull();
    expect(list?.textContent).toContain('主笔');
    expect(list?.textContent).toContain('60.0s');
    expect(list?.textContent).toContain('86%');
    expect(list?.textContent).toContain('合计');
    expect(list?.textContent).toContain('70.0s');
  });

  it('没有阶段数据时不渲染空表（老生成记录）', async () => {
    await render(generation({ stageTimings: null }));
    expect(document.querySelector('[data-testid="stage-timings"]')).toBeNull();
  });

  it('未登记的阶段键单独提示，不静默丢', async () => {
    await render(generation({ stageTimings: { writerMs: 1_000, mysteryMs: 500 } }));
    expect(document.querySelector('[data-testid="stage-unknown"]')?.textContent).toContain('mysteryMs');
  });
});

describe('ContextManifestPanel · 模板版本', () => {
  it('列出本次各层模板版本', async () => {
    await render(generation({ promptVersions: { L1: 'ver-l1', L2: 'ver-l2', L4: 'ver-l4', L5: 'builtin-l5:basic' } }));
    const row = document.querySelector('[data-testid="prompt-versions"]');
    expect(row?.textContent).toContain('L1=ver-l1');
    expect(row?.textContent).toContain('L5=builtin-l5:basic');
  });

  it('没有版本信息时不显示该行（旧记录）', async () => {
    await render(generation({ promptVersions: null }));
    expect(document.querySelector('[data-testid="prompt-versions"]')).toBeNull();
  });
});
