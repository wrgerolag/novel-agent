/**
 * 仿写强度与任务类型的展示口径（D/F 项）。
 *
 * 强度三处（融合面板、采用通知、设置页）必须同一句话；任务类型认不出时原样返回，
 * 不编一个像中文的假名字。
 */
import { describe, expect, it } from 'vitest';

import { imitationStrengthLabel, imitationStrengthShort } from './imitation-strength';
import { taskTypeLabel } from './task-type-label';

describe('仿写强度文案', () => {
  it('三档带样本段数，与设置页同一口径', () => {
    expect(imitationStrengthLabel('light')).toBe('轻（样本 2 段）');
    expect(imitationStrengthLabel('medium')).toBe('中（样本 3 段）');
    expect(imitationStrengthLabel('heavy')).toBe('重（样本 5 段）');
  });

  it('短名不带括号，认不出的值原样返回', () => {
    expect(imitationStrengthShort('medium')).toBe('中');
    expect(imitationStrengthLabel('extreme')).toBe('extreme');
    expect(imitationStrengthShort('')).toBe('');
  });
});

describe('任务类型中文名', () => {
  it('长任务有可读名字', () => {
    expect(taskTypeLabel('sequel_analyze')).toBe('续写分析');
    expect(taskTypeLabel('fusion_plan_generate')).toBe('融合方案生成');
    expect(taskTypeLabel('chapter_write_batch')).toBe('批量写章');
  });

  it('未知类型裸露原词，不编假名字', () => {
    expect(taskTypeLabel('some_new_task')).toBe('some_new_task');
  });
});
