/**
 * 记忆官降级矩阵（S2-AI-06 / S2-QA-07 ②）：
 * 成功 / 频率跳过 / 上传失败 / JSON 非法（修复 1 次）/ 超成本上限 / 模型错误 / stale 重传。
 */
import { describe, expect, it } from 'vitest';

import { createFakeGateway } from '../gateway/fake-provider';
import { runMemoryStage, type MemoryFileAdapter, type MemoryFileRef } from './memory';
import { defaultPipelineConfig } from './types';

const BUNDLE = {
  schemaVersion: 1,
  chapterNo: 3,
  mustKeep: [
    {
      kind: 'character',
      subject: '林晚',
      fact: '左手旧伤',
      evidence: { chapterNo: 1, quote: '左手那道疤' },
    },
  ],
  mustNot: [
    {
      kind: 'early_payoff',
      subject: '寄件人',
      rule: '不得揭晓',
      evidence: { chapterNo: 2, quote: '寄件人一栏是空的' },
    },
  ],
  timeline: [],
  openForeshadows: [],
  recentEvents: [],
  voice: { pov: '第三人称限知' },
  confidence: 0.8,
  warnings: [],
};

const DIGEST = '第 1 章：林晚收到第一封信。\n第 2 章：档案缺页。';

function config(overrides: Partial<ReturnType<typeof defaultPipelineConfig>> = {}) {
  return { ...defaultPipelineConfig(), mode: 'per_chapter' as const, ...overrides };
}

function adapterOf(outcome: 'ok' | 'fail' = 'ok'): MemoryFileAdapter & {
  uploads: number;
  deletes: string[];
} {
  const state = { uploads: 0, deletes: [] as string[] };
  return {
    uploads: 0,
    deletes: state.deletes,
    async uploadFile() {
      state.uploads += 1;
      this.uploads = state.uploads;
      if (outcome === 'fail') throw new Error('upload 500');
      return { fileId: `file-${String(state.uploads)}` };
    },
    async deleteFile(fileId: string) {
      state.deletes.push(fileId);
    },
  };
}

const FILE: MemoryFileRef = {
  fileId: 'file-old',
  contentHash: 'old-hash',
  uploadedAt: '2026-10-01T00:00:00.000Z',
  status: 'active',
};

describe('runMemoryStage', () => {
  it('首次：上传文件 → 调模型 → 解析出约束包与 hash', async () => {
    const gateway = createFakeGateway([{ text: JSON.stringify(BUNDLE) }]);
    const adapter = adapterOf();
    const result = await runMemoryStage({
      gateway,
      chapterNo: 3,
      wordCount: 9_000,
      lastMemoryChapterNo: null,
      config: config(),
      file: null,
      memoryContent: '全书正文……',
      adapter,
      digest: DIGEST,
    });
    expect(result.called).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.uploadAttempted).toBe(true);
    expect(result.file?.fileId).toBe('file-1');
    expect(result.hash).toHaveLength(64);
    expect(result.bundle?.chapterNo).toBe(3);
    expect(gateway.calls()).toBe(1);
    expect(gateway.lastRequest()?.fileIds).toEqual(['file-1']);
    expect(adapter.uploads).toBe(1);
  });

  it('频率未到：不调用模型、不返回 bundle（复用上次）', async () => {
    const gateway = createFakeGateway([{ text: JSON.stringify(BUNDLE) }]);
    const result = await runMemoryStage({
      gateway,
      chapterNo: 4,
      wordCount: 300_000,
      lastMemoryChapterNo: 1,
      config: config({ mode: 'checkpoint', checkpointEvery: 5 }),
      file: FILE,
      memoryContent: '全书正文……',
      adapter: adapterOf(),
      digest: DIGEST,
    });
    expect(result.called).toBe(false);
    expect(result.degraded).toBe(false);
    expect(result.bundle).toBeUndefined();
    expect(gateway.calls()).toBe(0);
  });

  it('文件上传失败 → E_MEMORY_DEGRADED（不发模型请求）', async () => {
    const gateway = createFakeGateway([{ text: JSON.stringify(BUNDLE) }]);
    const result = await runMemoryStage({
      gateway,
      chapterNo: 1,
      wordCount: 9_000,
      lastMemoryChapterNo: null,
      config: config(),
      file: null,
      memoryContent: '全书正文……',
      adapter: adapterOf('fail'),
      digest: DIGEST,
    });
    expect(result.degraded).toBe(true);
    expect(result.reason).toBe('file_upload_failed');
    expect(gateway.calls()).toBe(0);
  });

  it('JSON 非法：修复 1 次仍失败 → json_invalid，attempts=2', async () => {
    const gateway = createFakeGateway([{ text: '这不是 JSON' }, { text: '还是不是' }]);
    const result = await runMemoryStage({
      gateway,
      chapterNo: 3,
      wordCount: 9_000,
      lastMemoryChapterNo: null,
      config: config(),
      file: FILE,
      memoryContent: '全书正文……',
      adapter: adapterOf(),
      digest: DIGEST,
    });
    expect(result.degraded).toBe(true);
    expect(result.reason).toBe('json_invalid');
    expect(result.jsonRetried).toBe(true);
    expect(gateway.calls()).toBe(2);
  });

  it('第一次非法、第二次合法 → 成功并标记 jsonRetried', async () => {
    const gateway = createFakeGateway([
      { text: '抱歉，我先解释一下……' },
      { text: `\`\`\`json\n${JSON.stringify(BUNDLE)}\n\`\`\`` },
    ]);
    const result = await runMemoryStage({
      gateway,
      chapterNo: 3,
      wordCount: 9_000,
      lastMemoryChapterNo: null,
      config: config(),
      file: FILE,
      memoryContent: '全书正文……',
      adapter: adapterOf(),
      digest: DIGEST,
    });
    expect(result.degraded).toBe(false);
    expect(result.jsonRetried).toBe(true);
    expect(result.bundle?.chapterNo).toBe(3);
  });

  it('超出记忆官单次成本上限 → 不发请求', async () => {
    const gateway = createFakeGateway([{ text: JSON.stringify(BUNDLE) }]);
    const result = await runMemoryStage({
      gateway,
      chapterNo: 3,
      wordCount: 9_000,
      lastMemoryChapterNo: null,
      config: config(),
      file: FILE,
      memoryContent: '全书正文……',
      adapter: adapterOf(),
      digest: DIGEST,
      estimatedCostMicro: 400_000n,
      costCapMicro: 300_000n,
    });
    expect(result.degraded).toBe(true);
    expect(result.reason).toBe('cost_cap');
    expect(gateway.calls()).toBe(0);
  });

  it('模型报错（超时/429/5xx）→ model_error，不抛错', async () => {
    const gateway = createFakeGateway([{ text: '', error: 'E_MODEL_TIMEOUT' }]);
    const result = await runMemoryStage({
      gateway,
      chapterNo: 3,
      wordCount: 9_000,
      lastMemoryChapterNo: null,
      config: config(),
      file: FILE,
      memoryContent: '全书正文……',
      adapter: adapterOf(),
      digest: DIGEST,
    });
    expect(result.degraded).toBe(true);
    expect(result.reason).toBe('model_error');
    expect(result.detail).toContain('E_MODEL_TIMEOUT');
  });

  it('内容变化 → 重传新文件并删除旧文件；删除失败进 orphanFileIds', async () => {
    const gateway = createFakeGateway([{ text: JSON.stringify(BUNDLE) }]);
    const adapter = adapterOf();
    adapter.deleteFile = async () => {
      throw new Error('delete 500');
    };
    const result = await runMemoryStage({
      gateway,
      chapterNo: 3,
      wordCount: 9_000,
      lastMemoryChapterNo: null,
      config: config(),
      file: FILE,
      memoryContent: '新的全书正文……',
      adapter,
      digest: DIGEST,
    });
    expect(result.file?.fileId).toBe('file-1');
    expect(result.orphanFileIds).toContain('file-old');
    expect(result.degraded).toBe(false);
  });

  it('没有文件也能跑（第 1 章无前文）：只送本地摘要，不算降级', async () => {
    const gateway = createFakeGateway([{ text: JSON.stringify(BUNDLE) }]);
    const result = await runMemoryStage({
      gateway,
      chapterNo: 3,
      wordCount: 0,
      lastMemoryChapterNo: null,
      config: config(),
      file: null,
      digest: DIGEST,
    });
    expect(result.called).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.file).toBeNull();
    expect(result.bundle?.chapterNo).toBe(3);
  });

  it('内容变化但上传失败 → file_upload_failed 降级（不让主笔失败）', async () => {
    const gateway = createFakeGateway([{ text: JSON.stringify(BUNDLE) }]);
    const result = await runMemoryStage({
      gateway,
      chapterNo: 5,
      wordCount: 30_000,
      lastMemoryChapterNo: null,
      config: config(),
      file: null,
      memoryContent: '前文正文'.repeat(20),
      adapter: {
        uploadFile: async () => {
          throw new Error('E_REF_IO: 上传被拒');
        },
        deleteFile: async () => undefined,
      },
      digest: DIGEST,
    });
    expect(result.called).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.reason).toBe('file_upload_failed');
  });
});
