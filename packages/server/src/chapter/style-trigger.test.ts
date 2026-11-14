/**
 * D6 三级触发 + 收敛判据的判定逻辑。
 *
 * 这两条纯函数决定「要不要花一次模型调用」和「什么时候停手」，
 * 是自动修订闭环里最该被钉住的两处——写错不会报错，只会白烧钱或越改越差。
 */
import { describe, expect, it } from 'vitest';

import { judgeConvergence, PLATEAU_SCORE_DROP, styleTriggerLevel } from './style-trigger';

describe('触发分级', () => {
  const base = { gateSkipped: false, autoReviseOn: true } as const;

  it('门禁 clear 且风险低 → L0，不调模型', () => {
    const decision = styleTriggerLevel({ ...base, gateLevel: 'clear', band: 'low', evidenceCount: 3 });
    expect(decision.level).toBe('L0');
    expect(decision.revise).toBe(false);
  });

  it('门禁 warn / band=watch → L1，只出提示（以前这一级会整章重写）', () => {
    for (const input of [
      { ...base, gateLevel: 'warn' as const, band: 'low' as const, evidenceCount: 2 },
      { ...base, gateLevel: 'clear' as const, band: 'watch' as const, evidenceCount: 2 },
    ]) {
      const decision = styleTriggerLevel(input);
      expect(decision.level).toBe('L1');
      expect(decision.revise).toBe(false);
    }
  });

  it('门禁 high 且有可指片段 → L2，才允许改稿', () => {
    const decision = styleTriggerLevel({ ...base, gateLevel: 'high', band: 'high', evidenceCount: 3 });
    expect(decision.level).toBe('L2');
    expect(decision.revise).toBe(true);
    expect(decision.autoAdoptEligible).toBe(true);
  });

  it('没有可指片段时不改稿：模型不知道改哪里，只会整章重写', () => {
    const decision = styleTriggerLevel({ ...base, gateLevel: 'high', band: 'very_high', evidenceCount: 0 });
    expect(decision.level).toBe('L1');
    expect(decision.revise).toBe(false);
  });

  it('作者关掉自动修订 → 即使 high 也只到 L1', () => {
    const decision = styleTriggerLevel({
      gateLevel: 'high',
      band: 'very_high',
      evidenceCount: 2,
      gateSkipped: false,
      autoReviseOn: false,
    });
    expect(decision.level).toBe('L1');
    expect(decision.revise).toBe(false);
  });

  it('门禁因文本过短跳过时不当成 clear 也不当触发依据', () => {
    const decision = styleTriggerLevel({ ...base, gateLevel: 'clear', gateSkipped: true, band: null, evidenceCount: 0 });
    expect(decision.level).toBe('L0');
  });
});

describe('收敛判据', () => {
  const base = {
    gateSkipped: false,
    score: 40,
    previousScore: 60,
    zeroPhrases: [] as readonly string[],
    previousZeroPhrases: ['就在这时'] as readonly string[],
    lastScoreDelta: null as number | null,
  };

  it('三条同时满足才算收敛', () => {
    const decision = judgeConvergence({ ...base, gateLevel: 'clear' });
    expect(decision.converged).toBe(true);
    expect(decision.plateau).toBe(false);
  });

  it('门禁仍 warn 不算收敛（以前 warn 就放行）', () => {
    const decision = judgeConvergence({ ...base, gateLevel: 'warn' });
    expect(decision.converged).toBe(false);
    expect(decision.reason).toContain('warn');
  });

  it('分数升高不算收敛', () => {
    const decision = judgeConvergence({ ...base, gateLevel: 'clear', score: 70, previousScore: 60 });
    expect(decision.converged).toBe(false);
    expect(decision.reason).toContain('风险分');
  });

  it('引入新的 zero 套话不算收敛（删两个加两个不是进步）', () => {
    const decision = judgeConvergence({
      ...base,
      gateLevel: 'clear',
      score: 30,
      previousZeroPhrases: ['就在这时'],
      zeroPhrases: ['就在这时', '空气仿佛凝固'],
    });
    expect(decision.converged).toBe(false);
    expect(decision.reason).toContain('空气仿佛凝固');
  });

  it('无校准时跳过分数那条，只用门禁与新套话两条', () => {
    const decision = judgeConvergence({ ...base, gateLevel: 'clear', score: null, previousScore: null });
    expect(decision.converged).toBe(true);
  });

  it('门禁跳过不能算通过', () => {
    const decision = judgeConvergence({ ...base, gateLevel: 'clear', gateSkipped: true });
    expect(decision.converged).toBe(false);
  });

  it('分数几乎不动且仍 high → 高原期（不再烧下一轮）', () => {
    const decision = judgeConvergence({
      ...base,
      gateLevel: 'high',
      score: 58,
      previousScore: 59,
      lastScoreDelta: -1,
    });
    expect(decision.converged).toBe(false);
    expect(decision.plateau).toBe(true);
  });

  it('分数降得够多（≥2 分）就再给一轮，不判高原期', () => {
    const decision = judgeConvergence({
      ...base,
      gateLevel: 'high',
      score: 50,
      previousScore: 55,
      lastScoreDelta: -PLATEAU_SCORE_DROP - 1,
    });
    expect(decision.plateau).toBe(false);
  });
});
