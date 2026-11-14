/** P1-C C3：参考书入库流水线的四道关——每道失败语义都不同，此前埋在 runtime 任务体里测不到。 */
import { describe, expect, it, vi } from 'vitest';
import type { EmbeddingProvider } from '@novel/ai-engine';
import { MAX_REF_WORDS, runRefIngest, type RefIngestDeps } from './ref-ingest';

function outcomeOk(wordCount = 100_000) {
  return { ok: true as const, wordCount };
}

function depsOf(over?: Partial<RefIngestDeps>): {
  deps: RefIngestDeps;
  failed: Array<{ code: string; message: string }>;
  events: never[];
  warns: string[];
  usage: number[];
} {
  const failed: Array<{ code: string; message: string }> = [];
  const warns: string[] = [];
  const usage: number[] = [];
  const deps: RefIngestDeps = {
    importBook: async () => outcomeOk(),
    markFailed: async (_refId, code, message) => {
      failed.push({ code, message });
      return null;
    },
    resolveProvider: async () =>
      ({ dim: 2560, modelId: 'bge-m3' }) as EmbeddingProvider,
    embedChunks: async () => ({ tokensIn: 12_345 }),
    recordUsage: async (_workId, tokensIn) => {
      usage.push(tokensIn);
      return null;
    },
    buildProfile: async () => ({ status: 'built' }),
    warn: (message) => warns.push(message),
    ...over,
  };
  return { deps, failed, events: [] as never[], warns, usage };
}

const context = { workId: 'w1', refId: 'r1', filePath: '/tmp/a.epub', title: '某书' };

describe('runRefIngest · 四道关', () => {
  it('解析失败 → markFailed(库内错误码) + 重抛（任务失败）', async () => {
    const { deps, failed } = depsOf({
      importBook: async () => ({ ok: false as const, code: 'E_REF_PARSE', message: '章节解析不出' }),
    });
    await expect(runRefIngest(context, deps)).rejects.toThrowError(/E_REF_PARSE/);
    expect(failed).toEqual([{ code: 'E_REF_PARSE', message: '章节解析不出' }]);
  });

  it('字数超限 → E_REF_TOO_LARGE 并写明当前字数', async () => {
    const { deps, failed } = depsOf({ importBook: async () => outcomeOk(MAX_REF_WORDS + 1) });
    await expect(runRefIngest(context, deps)).rejects.toThrowError(/E_LIMIT_EXCEEDED/);
    expect(failed[0]?.code).toBe('E_REF_TOO_LARGE');
    expect(failed[0]?.message).toContain(String(MAX_REF_WORDS));
  });

  it('无可用嵌入提供者 → 只告警不失败（书可用，检索降级；UI 靠状态行摆出来）', async () => {
    const { deps, failed, warns } = depsOf({ resolveProvider: async () => null });
    await expect(runRefIngest(context, deps)).resolves.toBeUndefined();
    expect(failed).toEqual([]);
    expect(warns.join('|')).toContain('未生成向量');
  });

  it('向量生成失败 → markFailed(E_REF_EMBED_FAILED) 并重抛（绝不能留在 ready）', async () => {
    const { deps, failed } = depsOf({
      embedChunks: async () => {
        throw new Error('维度不符');
      },
    });
    await expect(runRefIngest(context, deps)).rejects.toThrowError(/维度不符/);
    expect(failed[0]?.code).toBe('E_REF_EMBED_FAILED');
    expect(failed[0]?.message).toContain('维度不符');
  });

  it('嵌入成功 → 记用量；画像失败只告警（推荐层降级，不影响主链路）', async () => {
    const { deps, failed, warns, usage } = depsOf({
      buildProfile: async () => {
        throw new Error('embedding 超时');
      },
    });
    await expect(runRefIngest(context, deps)).resolves.toBeUndefined();
    expect(usage).toEqual([12_345]);
    expect(failed).toEqual([]);
    expect(warns.join('|')).toContain('画像构建失败');
    expect(warns.join('|')).not.toContain('E_REF');
  });

  it('画像状态异常（非 built/unchanged）也只告警', async () => {
    const { deps, warns } = depsOf({ buildProfile: async () => ({ status: 'dim_mismatch' }) });
    await expect(runRefIngest(context, deps)).resolves.toBeUndefined();
    expect(warns.join('|')).toContain('dim_mismatch');
  });

  it('书名为空时不把空串传给导入器（保持原 title 为空即不传的口径）', async () => {
    const importBook = vi.fn(async () => outcomeOk());
    const { deps } = depsOf({ importBook });
    await runRefIngest({ ...context, title: '' }, deps);
    expect(importBook).toHaveBeenCalledWith({ workId: 'w1', filePath: '/tmp/a.epub', refId: 'r1' });
  });
});
