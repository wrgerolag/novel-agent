// @vitest-environment jsdom
/**
 * S2-UI-04：流水线设置（能力位置灰）+ 工作台约束/巡检视图（三态文案、不阻塞采纳）。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

let root: Root | null = null;
let scenario: 'normal' | 'degraded' | 'stale' = 'normal';
const requested: string[] = [];
const now = new Date().toISOString();

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sse(frames: readonly { event: string; data: unknown }[]): Response {
  const text = frames
    .map((frame, index) => `id: ${String(index + 1)}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`)
    .join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function chapter(no: number): Record<string, unknown> {
  return {
    id: `c${String(no)}`,
    workId: 'w1',
    chapterNo: no,
    volumeNo: 1,
    title: `第 ${String(no)} 章`,
    orderIndex: no,
    status: 'draft',
    currentVersionId: `v${String(no)}`,
    adoptedVersionId: null,
    wordCount: 1200,
    rowVersion: 0,
    updatedAt: now,
  };
}

function bundleMeta(chapterNo: number): Record<string, unknown> {
  return {
    constraint_bundle_hash: 'abcdef1234567890'.repeat(4),
    constraint_bundle_json: {
      schemaVersion: 1,
      chapterNo,
      mustKeep: [{}, {}],
      mustNot: [{}],
    },
  };
}

const issue = {
  id: 'i1',
  workId: 'w1',
  chapterId: 'c2',
  versionId: null,
  dimension: 'timeline',
  severity: 'warn',
  quote: '第二天清晨',
  evidence: { left: '第 1 章：雨夜', right: '第 2 章：清晨却仍是雨季' },
  status: 'open',
  detector: 'fullbook_llm',
  detectorVersion: 'fullbook-llm-v1',
  createdAt: now,
};

const MODELS = [
  { id: 'm-memory', mode: 'byok', provider: 'qwen', kind: 'chat', modelName: 'memory-long', baseUrl: 'https://x', keyLast4: '1111', hasKey: true, capabilities: { file_reference: true, json_schema: true, prefix_cache: true }, status: 'verified', priority: 9 },
  { id: 'm-nofile', mode: 'byok', provider: 'deepseek', kind: 'chat', modelName: 'no-file-model', baseUrl: 'https://x', keyLast4: '2222', hasKey: true, capabilities: { json_schema: true }, status: 'verified', priority: 5 },
  { id: 'm-writer', mode: 'byok', provider: 'deepseek', kind: 'chat', modelName: 'writer-fast', baseUrl: 'https://x', keyLast4: '3333', hasKey: true, capabilities: { stream: true }, status: 'verified', priority: 10 },
  { id: 'm-audit', mode: 'byok', provider: 'qwen', kind: 'chat', modelName: 'auditor-pro', baseUrl: 'https://x', keyLast4: '4444', hasKey: true, capabilities: { json_schema: true }, status: 'verified', priority: 6 },
];

const pipelineView = {
  config: { roles: { memory: null, writer: null, auditor: null }, mode: 'per_chapter', checkpointEvery: 5, auditEvery: 10, postAudit: true, memoryCostCapMicro: '300000' },
  roles: {
    memory: { modelId: null, modelName: null, ready: false, missingCapabilities: [] },
    writer: { modelId: null, modelName: null, ready: false, missingCapabilities: [] },
    auditor: { modelId: null, modelName: null, ready: false, missingCapabilities: [] },
  },
  warnings: [],
  memoryInterval: 1,
  auditInterval: 10,
};

function detail(no: number): Record<string, unknown> {
  const bundleChapterNo = scenario === 'stale' ? 1 : no;
  return {
    chapter: chapter(no),
    currentVersion: { id: `v${String(no)}`, versionNo: 1, body: `第${String(no)}章正文。`, wordCount: 1200, origin: 'ai', createdAt: now },
    meta: scenario === 'degraded' ? null : bundleMeta(bundleChapterNo),
  };
}

function generationFrames(): readonly { event: string; data: unknown }[] {
  const degraded = scenario === 'degraded';
  const frames: { event: string; data: unknown }[] = [
    {
      event: 'meta',
      data: {
        generationId: 'g1',
        chapterId: 'c1',
        model: 'writer-fast',
        pipeline: { memoryModel: degraded ? 'memory-long' : 'memory-long', writerModel: 'writer-fast', auditorModel: 'auditor-pro', constraintBundleHash: degraded ? null : 'abcdef1234567890' },
      },
    },
    { event: 'phase', data: { role: 'memory', status: degraded ? 'degraded' : 'completed' } },
  ];
  if (degraded) frames.push({ event: 'warning', data: { code: 'E_MEMORY_DEGRADED', reason: 'json_invalid', message: '记忆官输出非法 JSON' } });
  frames.push(
    { event: 'phase', data: { role: 'writer', status: 'started' } },
    { event: 'token', data: { i: 0, text: '生成文本' } },
    { event: 'consistency', data: { open: 0, issues: [] } },
    {
      event: 'cost',
      data: {
        costMicro: '2860000',
        tokensIn: 100,
        tokensOut: 50,
        byRole: {
          memory: { costMicro: '40000', tokensIn: 20, tokensOut: 10 },
          writer: { costMicro: '2800000', tokensIn: 70, tokensOut: 35 },
          auditor: { costMicro: '20000', tokensIn: 10, tokensOut: 5 },
        },
        cache: { hitTokens: 10, missTokens: 90 },
      },
    },
    { event: 'phase', data: { role: 'writer', status: 'completed' } },
    { event: 'phase', data: { role: 'auditor', status: 'completed' } },
    { event: 'audit', data: { count: 1, fromChapter: 1, toChapter: 2, summary: '时间线一处冲突' } },
    { event: 'done', data: { status: 'completed', versionId: 'v9', versionNo: 2, words: 1200 } },
  );
  return frames;
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  requested.push(`${method} ${path}${url.search}`);

  if (method === 'GET' && path === '/settings') return json({ exfiltrationAck: true, models: {} });
  if (method === 'GET' && path === '/models') return json({ items: MODELS });
  if (method === 'GET' && path === '/works/w1/settings') {
    return json({ workId: 'w1', refCount: 3, imitationStrength: 'medium', autonomyMode: 'auto_after_outline', autoRevise: true, embeddingMode: 'local' });
  }
  if (method === 'GET' && path === '/works/w1/pipeline') return json(pipelineView);
  if (method === 'GET' && path === '/works/w1') {
    return json({ id: 'w1', title: '流水线作品', genre: '悬疑', status: 'writing', targetLength: 800000, rowVersion: 0, createdAt: now, updatedAt: now });
  }
  if (method === 'GET' && path === '/works/w1/chapters') {
    return json({ items: [chapter(1), chapter(2)], nextCursor: null });
  }
  if (method === 'GET' && /^\/chapters\/c\d+$/u.test(path)) {
    const no = Number(path.split('/').pop()?.replace(/^c/u, '') ?? '1');
    return json(detail(no));
  }
  if (method === 'GET' && path.endsWith('/revisions')) return json({ items: [] });
  if (method === 'GET' && path.endsWith('/review-snapshots')) return json({ items: [] });
  if (method === 'GET' && path === '/works/w1/recovery-candidates') return json({ items: [] });
  if (method === 'GET' && path === '/tasks') return json({ items: [], nextCursor: null });
  if (method === 'GET' && path === '/works/w1/memory') {
    return json({ fileId: 'file****abcd', contentHash: 'h1', uploadedAt: now, stale: false, lastError: null, orphanFileIds: [] });
  }
  if (method === 'GET' && path === '/works/w1/consistency-issues') return json({ items: [issue] });
  if (method === 'GET' && path === '/works/w1/usage') {
    return json({
      totals: { tokensIn: 100, tokensOut: 50, cacheHitTokens: 10, cacheMissTokens: 90, costMicro: '2860000', calls: 3 },
      byRole: [
        { role: 'memory', tokensIn: 20, tokensOut: 10, cacheHitTokens: 0, cacheMissTokens: 20, costMicro: '40000', calls: 1 },
        { role: 'writer', tokensIn: 70, tokensOut: 35, cacheHitTokens: 10, cacheMissTokens: 60, costMicro: '2800000', calls: 1 },
        { role: 'auditor', tokensIn: 10, tokensOut: 5, cacheHitTokens: 0, cacheMissTokens: 10, costMicro: '20000', calls: 1 },
      ],
      byModel: [],
      budget: { hasBudget: false, limitMicro: '0', usedMicro: '0', pct: 0, level: 'ok', action: 'warn', blockNew: false, alert80Sent: false, alert100Sent: false },
      cacheSavingsMicro: '1000',
    });
  }
  if (method === 'POST' && /^\/chapters\/c\d+\/generations$/u.test(path)) {
    return json({ generationId: 'g1', taskId: 't1', deduped: false });
  }
  if (method === 'GET' && path === '/generations/g1/stream') return sse(generationFrames());
  if (method === 'GET' && path === '/generations/g1') {
    return json({ id: 'g1', workId: 'w1', chapterId: 'c1', taskId: 't1', status: 'completed', tokensIn: 100, tokensOut: 50, costMicro: '2860000', durationMs: 1000, ttftMs: 100, errorCode: null, usage: { tokensIn: 100, tokensOut: 50, costMicro: '2860000', calls: 3 }, version: { id: 'v9', versionNo: 2, wordCount: 1200 } });
  }
  return json({}, 404);
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor 超时');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function renderAt(hash: string): Promise<void> {
  window.location.hash = hash;
  document.body.innerHTML = '<div id="root"></div>';
  const container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function tabButton(text: string): HTMLButtonElement {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
  const hit = buttons.find((button) => button.textContent?.trim() === text);
  if (hit === undefined) throw new Error(`找不到页签：${text}`);
  return hit;
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  localStorage.setItem('novel:lastWorkId', 'w1');
  requested.length = 0;
  scenario = 'normal';
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('S2-UI-04 流水线视图', () => {
  it('工作台：phase/约束摘要/巡检问题/本章角色成本，采纳不被阻塞', async () => {
    await renderAt('#/works/w1/workspace');
    await waitFor(() => document.body.textContent?.includes('第1章正文') === true);
    await act(async () => {
      tabButton('流水线').click();
      await Promise.resolve();
    });
    // 已有约束包（来自 chapter_meta）
    expect(document.querySelector('[data-testid="bundle-summary"]')?.textContent).toContain('abcdef12');
    expect(document.querySelector('[data-testid="bundle-summary"]')?.textContent).toContain('mustKeep 2 条');
    expect(document.querySelector('[data-testid="bundle-summary"]')?.textContent).toContain('mustNot 1 条');
    // 巡检问题：位置 + 双方依据
    expect(document.querySelector('[data-testid="audit-issue"]')?.textContent).toContain('第 2 章');
    expect(document.querySelector('[data-testid="audit-issue"]')?.textContent).toContain('第 1 章：雨夜');
    expect(document.querySelector('[data-testid="audit-issue"]')?.textContent).toContain('清晨却仍是雨季');
    // 记忆文件脱敏展示
    expect(document.body.textContent).toContain('file****abcd');

    // 生成：phase 可见 + 完成后不阻塞采纳
    const generate = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('生成当前章'));
    expect(generate).toBeDefined();
    await act(async () => {
      generate?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => document.querySelector('[data-testid="phase-auditor"]')?.textContent?.includes('完成') === true, 8000);
    expect(document.querySelector('[data-testid="phase-memory"]')?.textContent).toContain('完成');
    expect(document.querySelector('[data-testid="phase-writer"]')?.textContent).toContain('完成');
    expect(document.querySelector('[data-testid="phase-auditor"]')?.textContent).toContain('完成');
    await act(async () => {
      tabButton('检查点').click();
      await Promise.resolve();
    });
    const adopt = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('采纳并继续'));
    expect(adopt?.disabled).toBe(false);

    // 成本页签：本章记忆成本 + 作品累计 + 缓存节省
    await act(async () => {
      tabButton('成本').click();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="chapter-cost-memory"]')?.textContent).toContain('¥ 0.0400');
    expect(document.body.textContent).toContain('缓存命中节省');
    expect(document.body.textContent).toContain('¥ 0.0010');
  }, 20000);

  it('记忆官降级：warning + 约束包降级文案，采纳仍可用', async () => {
    scenario = 'degraded';
    await renderAt('#/works/w1/workspace');
    await waitFor(() => document.body.textContent?.includes('第1章正文') === true);
    await act(async () => {
      tabButton('流水线').click();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="bundle-empty"]')?.textContent).toContain('还没有约束包');

    const generate = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('生成当前章'));
    await act(async () => {
      generate?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => document.querySelector('[data-testid="bundle-degraded"]') !== null, 8000);
    expect(document.querySelector('[data-testid="warning-notice"]')?.textContent).toContain('记忆官降级');
    expect(document.querySelector('[data-testid="bundle-degraded"]')?.textContent).toContain('记忆官已降级');
    await act(async () => {
      tabButton('检查点').click();
      await Promise.resolve();
    });
    const adopt = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('采纳并继续'));
    expect(adopt?.disabled).toBe(false);
  }, 20000);

  it('约束包过期：stale 徽标与刷新建议', async () => {
    scenario = 'stale';
    await renderAt('#/works/w1/workspace/2');
    await waitFor(() => document.body.textContent?.includes('第2章正文') === true);
    await act(async () => {
      tabButton('流水线').click();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="bundle-stale"]')?.textContent).toContain('约束包来自第 1 章');
    expect(document.querySelector('[data-testid="bundle-stale"]')?.textContent).toContain('当前是第 2 章');
  }, 20000);

  it('设置-流水线：缺 file-id 的模型置灰并给出原因；数据页含服务商与发送范围', async () => {
    await renderAt('#/settings');
    await waitFor(() => document.body.textContent?.includes('流水线') === true);
    await act(async () => {
      tabButton('流水线').click();
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="role-card-memory"]') !== null);

    const memorySelect = document.querySelector<HTMLSelectElement>('select#pipeline-memory');
    expect(memorySelect).not.toBeNull();
    const options = [...(memorySelect?.querySelectorAll('option') ?? [])];
    const noFile = options.find((option) => option.textContent?.includes('no-file-model'));
    expect(noFile?.disabled).toBe(true);
    expect(noFile?.textContent).toContain('缺 file-id');
    const memoryLong = options.find((option) => option.textContent?.includes('memory-long'));
    expect(memoryLong?.disabled).toBe(false);

    // 能力徽标
    const card = document.querySelector('[data-testid="role-card-memory"]');
    expect(card?.textContent).toContain('file-id');
    expect(card?.textContent).toContain('JSON Schema');
    expect(card?.textContent).toContain('前缀缓存');

    await act(async () => {
      tabButton('数据').click();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="exfil-providers"]')?.textContent).toContain('qwen');
    expect(document.querySelector('[data-testid="exfil-providers"]')?.textContent).toContain('deepseek');
    expect(document.body.textContent).toContain('记忆官');
    expect(document.body.textContent).toContain('全书正文文件');
  }, 20000);
});
