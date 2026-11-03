import { describe, expect, it } from 'vitest';

import { assessLocalModel, compareLocalModels } from './local-model-quality';

function model(displayName: string, score: number, censorship: 'censored' | 'uncensored', compatible = true) {
  return { displayName, qualityScore: score, censorship, compatible };
}

describe('本机模型质量与审查评估', () => {
  it('Qwen3.6-35B-A3B 排在本机质量档首位，9B 为轻量档', () => {
    const big = assessLocalModel('Qwen3.6-35B-A3B-UD-Q3_K_XL.gguf');
    const small = assessLocalModel('Qwen3.5-9B-Bradbury-F451-Pro-Writer-Uncensored-Heretic-Q4_K_M.gguf');
    expect(big.qualityScore).toBe(95);
    expect(big.qualityLabel).toBe('旗舰');
    expect(small.qualityScore).toBe(72);
    expect(small.qualityLabel).toBe('均衡');
    expect(big.qualityScore).toBeGreaterThan(small.qualityScore);
  });

  it('文件名识别有审查/无审查；未知模型返回 unknown', () => {
    expect(assessLocalModel('Qwen3.8-27B-UD-Q4_K_XL.gguf').censorship).toBe('censored');
    expect(assessLocalModel('Huihui-Qwen3.6-35B-A3B-abliterated-Q3_K.gguf').censorship).toBe('uncensored');
    expect(assessLocalModel('Qwen3.5-9B-Bradbury-Uncensored-Heretic.gguf').censorship).toBe('uncensored');
    expect(assessLocalModel('custom-model.gguf').censorship).toBe('unknown');
  });

  it('GLM-4.7-Flash 质量分仍在，但标记当前 Vulkan 不可用', () => {
    const glm = assessLocalModel('GLM-4.7-Flash-UD-Q4_K_XL.gguf');
    expect(glm.qualityScore).toBe(88);
    expect(glm.compatible).toBe(false);
    expect(glm.compatibilityNote).toContain('Vulkan');
  });

  it('排序：质量降序；同分无审查优先；同状态可用项优先；最后按名称', () => {
    const rows = [
      model('27B censored', 90, 'censored'),
      model('35B censored', 95, 'censored'),
      model('35B uncensored', 95, 'uncensored'),
      model('GLM disabled', 88, 'censored', false),
      model('9B uncensored', 72, 'uncensored'),
    ];
    rows.sort(compareLocalModels);
    expect(rows.map((row) => row.displayName)).toEqual([
      '35B uncensored',
      '35B censored',
      '27B censored',
      'GLM disabled',
      '9B uncensored',
    ]);
  });

  it('未知参数按规模粗排并给出“未知基座”说明', () => {
    const unknown = assessLocalModel('some-14b-model.gguf');
    expect(unknown.qualityScore).toBeGreaterThan(50);
    expect(unknown.qualityNote).toContain('未知基座');
    expect(unknown.censorship).toBe('unknown');
  });
});
