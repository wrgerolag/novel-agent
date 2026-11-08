/**
 * 发送清单视图的纯函数测试（#68 上下文页）。
 *
 * 覆盖两类真实风险：①历史 jsonb 缺字段/类型脏不能抛（否则智能体面板整块空白）；
 * ②「没发送的段」不能把 output_reserve 算进去——那是预留额度，不是漏发。
 */
'use strict';

import { describe, expect, it } from 'vitest';
import { buildContextView, formatRatio, ratioLevel, segmentLabel } from './context-manifest';

const fullManifest = (): Record<string, unknown> => ({
  version: 1,
  segments: [
    { kind: 'bible', sourceId: 'bible-hash', tokens: 900, originalTokens: 900, count: 6, originalCount: 6, trimmed: false, priority: 100, cacheable: true },
    { kind: 'recall', sourceId: null, tokens: 480, originalTokens: 1200, count: 4, originalCount: 8, trimmed: true, priority: 40, cacheable: false },
    { kind: 'prompt', sourceId: 'prompt-bundle', tokens: 700, originalTokens: 700, count: 1, originalCount: 1, trimmed: false, priority: 90, cacheable: true },
    { kind: 'output_reserve', sourceId: null, tokens: 2000, originalTokens: 2000, count: 0, originalCount: 0, trimmed: false, priority: 0, cacheable: false },
  ],
  totalTokens: 4080,
  inputTokens: 2080,
  usableTokens: 24576,
  reservedOutputTokens: 2000,
  ratio: 0.166,
  modelWindow: 32768,
  calibratedK: 1.4,
  constraintBundleHash: 'constraint-hash-1',
  memoryDegraded: true,
  memoryModel: 'qwen-long',
  trimmed: true,
  budget: {
    modelWindow: 32768,
    usableTokens: 24576,
    reservedOutputTokens: 2000,
    inputBudget: 22576,
    inputTokens: 2080,
    totalTokens: 4080,
    ratio: 0.166,
    lines: [
      { kind: 'bible', priority: 100, targetTokens: 1000, minTokens: 800, actualTokens: 900, ratio: 0.027, count: 6, maxCount: null, trimmed: false },
      { kind: 'recall', priority: 40, targetTokens: 1500, minTokens: 300, actualTokens: 480, ratio: 0.015, count: 4, maxCount: 8, trimmed: true },
    ],
  },
  trimLog: [{ kind: 'recall', reason: 'ladder', fromCount: 8, toCount: 4, freedTokens: 720 }],
  materialReceipts: [
    { kind: 'recall', itemId: 'chunk-aaaaaaaa', units: 120, admitted: true },
    { kind: 'reference', itemId: 'chunk-bbbbbbbb', units: 90, admitted: false, omissionReason: 'max-count' },
    { kind: 'material', itemId: 'm-1', units: 30, admitted: false, omissionReason: 'budget' },
  ],
  requiredKinds: ['bible', 'prompt'],
});

describe('buildContextView', () => {
  it('完整清单：段、预算、裁剪、准入与未发送都摊平', () => {
    const view = buildContextView(fullManifest());
    expect(view).not.toBeNull();

    const segments = view?.segments ?? [];
    expect(segments.map((row) => row.kind)).toEqual(['bible', 'recall', 'prompt', 'output_reserve']);
    expect(segments[1]?.count).toBe(4);
    expect(segments[1]?.originalCount).toBe(8);
    expect(segments[1]?.trimmed).toBe(true);
    expect(segments[1]?.sourceId).toBeNull();
    // manifest 自带 requiredKinds 时以它为准：recall 不在清单里，bible/prompt 在
    expect(segments.find((row) => row.kind === 'bible')?.required).toBe(true);
    expect(segments.find((row) => row.kind === 'recall')?.required).toBe(false);
    expect(segments.find((row) => row.kind === 'prompt')?.cacheable).toBe(true);

    expect(view?.budget).toHaveLength(2);
    expect(view?.budget[1]?.maxCount).toBe(8);
    expect(view?.budget[1]?.label).toContain('召回片段');

    expect(view?.trims).toHaveLength(1);
    expect(view?.trims[0]?.label).toContain('召回片段');

    expect(view?.admittedReceipts).toBe(1);
    expect(view?.omissions.map((row) => row.reason)).toEqual(['max-count', 'budget']);
    expect(view?.hasReceipts).toBe(true);

    expect(view?.memoryDegraded).toBe(true);
    expect(view?.memoryModel).toBe('qwen-long');
    expect(view?.constraintBundleHash).toBe('constraint-hash-1');
    expect(view?.usableTokens).toBe(24576);
    expect(view?.calibratedK).toBe(1.4);
  });

  it('未发送的段排除 output_reserve（那是预留额度，不是漏发）', () => {
    const view = buildContextView(fullManifest());
    const notSent = view?.notSent ?? [];
    expect(notSent.some((label) => label.includes('输出预留'))).toBe(false);
    // 这份清单里没有参考书段，就该被点名
    expect(notSent.some((label) => label.includes('参考书片段'))).toBe(true);
  });

  it('老库清单（无 requiredKinds / 无 materialReceipts）走兜底且不崩', () => {
    const legacy = fullManifest();
    delete legacy.requiredKinds;
    delete legacy.materialReceipts;
    const view = buildContextView(legacy);
    expect(view?.hasReceipts).toBe(false);
    expect(view?.omissions).toHaveLength(0);
    // 兜底来自 ai-engine 的 REQUIRED_SEGMENT_KINDS
    expect(view?.segments.find((row) => row.kind === 'recall')?.required).toBe(false);
    expect(view?.segments.find((row) => row.kind === 'bible')?.required).toBe(true);
    expect(view?.segments.find((row) => row.kind === 'prompt')?.required).toBe(true);
  });

  it('组装器的 none 哨兵不当成来源显示', () => {
    const raw = fullManifest();
    const segments = raw.segments as Record<string, unknown>[];
    const bible = segments[0];
    if (bible !== undefined) bible.sourceId = 'none';
    const view = buildContextView(raw);
    expect(view?.segments[0]?.sourceId).toBeNull();
    // 真来源仍然留着
    expect(view?.segments[2]?.sourceId).toBe('prompt-bundle');
  });

  it('读不出段清单就返回 null，界面才不会把空表当成「什么都没发」', () => {
    expect(buildContextView(null)).toBeNull();
    expect(buildContextView({})).toBeNull();
    expect(buildContextView({ segments: [] })).toBeNull();
    expect(buildContextView({ segments: 'not-an-array' })).toBeNull();
  });

  it('脏字段容错：字符串数字照收，空 sourceId 归 null，非法比例归 0', () => {
    const view = buildContextView({
      segments: [{ kind: 'summary', count: '3', tokens: '210', sourceId: '', priority: null }],
      ratio: 'oops',
      modelWindow: undefined,
      budget: { lines: [{ kind: 'summary', targetTokens: '1000' }] },
      trimLog: [{ kind: 'summary' }],
      materialReceipts: [{ kind: 'summary', itemId: 'x', admitted: false }],
    });
    expect(view?.segments[0]?.count).toBe(3);
    expect(view?.segments[0]?.tokens).toBe(210);
    expect(view?.segments[0]?.sourceId).toBeNull();
    expect(view?.segments[0]?.originalCount).toBe(0);
    expect(view?.ratio).toBe(0);
    expect(view?.modelWindow).toBe(0);
    expect(view?.budget[0]?.targetTokens).toBe(1000);
    expect(view?.trims[0]?.reason).toBe('unknown');
    // 没写 omissionReason 的收据不能显示成空白
    expect(view?.omissions[0]?.reason).toBe('unknown');
  });

  it('预算未知的中文标签走同一份白名单，不设未知段的空标签', () => {
    expect(segmentLabel('reference')).toContain('参考书片段');
    expect(segmentLabel('mystery_kind')).toBe('mystery_kind');
  });
});

describe('ratioLevel / formatRatio', () => {
  it('80% 起算「高」，超过整窗算「超」，与 S1-AI-05 的 ≤80% 门槛一致', () => {
    expect(ratioLevel(0.166)).toBe('ok');
    expect(ratioLevel(0.79)).toBe('ok');
    expect(ratioLevel(0.8)).toBe('high');
    expect(ratioLevel(0.95)).toBe('high');
    expect(ratioLevel(1.01)).toBe('over');
    expect(formatRatio(0.166)).toBe('17%');
    // 128k 窗口下小段占比会四舍五入成 0%，那是「发了但很少」，不是「没发」
    expect(formatRatio(0.0002)).toBe('<1%');
    expect(formatRatio(0)).toBe('0%');
  });
});
