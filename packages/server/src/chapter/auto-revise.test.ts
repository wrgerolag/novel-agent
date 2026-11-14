/** P1-C C2：自动修订闭环的三条硬约束（停止线 / 高原期 / 采纳条件），此前埋在 runtime 里测不到。 */
import { describe, expect, it, vi } from 'vitest';
import { autoStyleRevise, type AutoReviseDeps, type AutoStyleReviseInput } from './auto-revise';

const SOURCE_BODY = '一'.repeat(1_000);

function outcome(over?: Record<string, unknown>): Record<string, unknown> {
  return {
    pendingVersionId: 'pending-1',
    revisedText: SOURCE_BODY.slice(0, 1_020),
    sourceVersionId: 'src-1',
    pattern: 'full',
    style: { gate: { level: 'clear', reasons: [], skipped: false }, zeroPhrasesAfter: [] },
    ...over,
  };
}

function depsOf(over?: Partial<AutoReviseDeps>): {
  deps: AutoReviseDeps;
  merged: string[];
  events: string[];
} {
  const merged: string[] = [];
  const events: string[] = [];
  const deps: AutoReviseDeps = {
    revise: async () => outcome(),
    bodyOf: async () => SOURCE_BODY,
    mergeRevision: async (entry) => {
      merged.push(entry.sourceVersionId);
      return null;
    },
    events: {
      record: async (input) => {
        events.push(input.name);
        return { id: 'e' };
      },
    },
    scoreOf: () => null,
    warn: () => undefined,
    ...over,
  };
  return { deps, merged, events };
}

function inputOf(over?: Partial<AutoStyleReviseInput>): AutoStyleReviseInput {
  return {
    workId: 'w1',
    chapterId: 'c1',
    styleHints: ['短句优先'],
    initialLevel: 'watch',
    evidence: [],
    autoAdopt: true,
    ...over,
  };
}

describe('autoStyleRevise · 改动幅度停止线', () => {
  it('整章改了 40%（>25%）→ 截停，pending 稿保留给作者看', async () => {
    const { deps, merged, events } = depsOf({
      revise: async () => outcome({ revisedText: '一'.repeat(1_400) }),
    });
    const result = await autoStyleRevise(inputOf(), deps);
    expect(result).toMatchObject({ rounds: 0, adopted: false, abortReason: 'overchanged' });
    expect(result.pendingVersionId).toBe('pending-1');
    expect(merged).toEqual([]);
    expect(events).toContain('style_revise_overchanged');
  });

  it('窗口级修订阈值只有 12%：改 15% 也截停', async () => {
    const { deps } = depsOf({
      revise: async () => outcome({ pattern: 'windowed', revisedText: '一'.repeat(1_150) }),
    });
    const result = await autoStyleRevise(inputOf(), deps);
    expect(result.abortReason).toBe('overchanged');
  });
});

describe('autoStyleRevise · 采纳条件', () => {
  it('收敛 + autoAdopt + 改动 2%（≤8%）→ 自动采纳并记事件', async () => {
    const { deps, merged, events } = depsOf();
    const result = await autoStyleRevise(inputOf(), deps);
    expect(result).toMatchObject({ rounds: 1, adopted: true, abortReason: null });
    expect(merged).toEqual(['pending-1']);
    expect(events).toContain('style_auto_adopted');
  });

  it('收敛但改动 10%（>8%）→ 不自动采纳，交作者看', async () => {
    const { deps, merged } = depsOf({
      revise: async () => outcome({ revisedText: '一'.repeat(1_100) }),
    });
    const result = await autoStyleRevise(inputOf(), deps);
    expect(result).toMatchObject({ rounds: 1, adopted: false, abortReason: null });
    expect(merged).toEqual([]);
  });

  it('step 档（autoAdopt=false）即使收敛也不采纳', async () => {
    const { deps, merged } = depsOf();
    const result = await autoStyleRevise(inputOf({ autoAdopt: false }), deps);
    expect(result.adopted).toBe(false);
    expect(merged).toEqual([]);
  });

  it('采纳失败（merge 抛错）→ 保留待合并稿，abortReason=merge_failed', async () => {
    const { deps, events } = depsOf({
      mergeRevision: async () => {
        throw new Error('row conflict');
      },
    });
    const result = await autoStyleRevise(inputOf(), deps);
    expect(result).toMatchObject({ rounds: 1, adopted: false, abortReason: 'merge_failed' });
    expect(result.pendingVersionId).toBe('pending-1');
    expect(events).not.toContain('style_auto_adopted');
  });
});

describe('autoStyleRevise · 高原期与轮数', () => {
  it('连续两轮 gate=high 且分数不降 → 判 plateau 截停，不再烧钱', async () => {
    const { deps, events } = depsOf({
      revise: async () =>
        outcome({
          style: { gate: { level: 'high', reasons: ['命中 3 条'], skipped: false }, zeroPhrasesAfter: [] },
        }),
      scoreOf: () => 0.5,
    });
    const result = await autoStyleRevise(inputOf({ initialScore: 0.5 }), deps);
    expect(result.abortReason).toBe('plateau');
    expect(result.rounds).toBe(2);
    expect(events).toContain('style_revise_plateau');
  });

  it('不收敛也不 plateau → 跑满 2 轮记 exhausted', async () => {
    let call = 0;
    const requests: string[] = [];
    const { deps } = depsOf({
      revise: async (_chapterId, request) => {
        call += 1;
        requests.push(JSON.stringify(request));
        return outcome({
          style: {
            gate: { level: 'warn', reasons: [`第 ${String(call)} 轮命中`], skipped: false },
            zeroPhrasesAfter: [`套话${String(call)}`],
          },
        });
      },
    });
    const result = await autoStyleRevise(inputOf(), deps);
    expect(result).toMatchObject({ rounds: 2, adopted: false, abortReason: 'exhausted' });
    // 第二轮的 hints 要带上第一轮的反馈（收敛式重试的口径）
    expect(requests[1]).toContain('上一轮修订后仍未收敛');
    expect(requests[1]).toContain('sourceVersionId');
  });

  it('修订器抛错 → 记 style_auto_revise_stopped 并带错误码', async () => {
    const { deps, events } = depsOf({
      revise: async () => {
        const error = new Error('模型超时') as Error & { code: string };
        error.code = 'E_MODEL_TIMEOUT';
        throw error;
      },
    });
    const result = await autoStyleRevise(inputOf(), deps);
    expect(result).toMatchObject({ rounds: 0, adopted: false, abortReason: 'E_MODEL_TIMEOUT' });
    expect(events).toContain('style_auto_revise_stopped');
  });

  it('返回体没有 gate → no_gate（不猜级别）', async () => {
    const { deps } = depsOf({
      revise: async () => outcome({ style: null }),
    });
    const result = await autoStyleRevise(inputOf(), deps);
    expect(result.abortReason).toBe('no_gate');
  });

  it('maxRounds 收敛到 [1,2]：传 5 也只跑 2 轮（第 3 轮边际收益≈0）', async () => {
    const revise = vi.fn(async () =>
      outcome({ style: { gate: { level: 'warn', reasons: ['未收敛'], skipped: false }, zeroPhrasesAfter: ['x'] } }),
    );
    const { deps } = depsOf({ revise });
    const result = await autoStyleRevise(inputOf({ maxRounds: 5 }), deps);
    expect(result.rounds).toBe(2);
    expect(revise).toHaveBeenCalledTimes(2);
  });
});
