/**
 * 角色能力位校验（S2-AI-06 / FR-22）：
 * 记忆官缺 file_reference 或 json_schema、巡检缺 json_schema 都要能被拒；未绑定角色不算错。
 */
import { describe, expect, it } from 'vitest';

import { checkRoleCapabilities, validatePipelineRoles } from './roles';

describe('checkRoleCapabilities', () => {
  it('记忆官需要 file_reference + json_schema', () => {
    expect(
      checkRoleCapabilities('memory', { modelId: 'm1', modelName: 'qwen-long', capabilities: { file_reference: true, json_schema: true } }),
    ).toEqual({ ok: true, missing: [] });
    expect(
      checkRoleCapabilities('memory', { modelId: 'm1', modelName: 'x', capabilities: { file_reference: true } }),
    ).toEqual({ ok: false, missing: ['json_schema'] });
    expect(
      checkRoleCapabilities('memory', { modelId: 'm1', modelName: 'x', capabilities: {} }),
    ).toEqual({ ok: false, missing: ['file_reference', 'json_schema'] });
  });

  it('主笔需要 stream；巡检需要 json_schema', () => {
    expect(
      checkRoleCapabilities('writer', { modelId: 'm', modelName: 'deepseek-flash', capabilities: { stream: true } }).ok,
    ).toBe(true);
    expect(
      checkRoleCapabilities('writer', { modelId: 'm', modelName: 'x', capabilities: { json_schema: true } }).missing,
    ).toEqual(['stream']);
    expect(
      checkRoleCapabilities('auditor', { modelId: 'm', modelName: 'qwen-long', capabilities: { json_schema: true } }).ok,
    ).toBe(true);
  });

  it('能力位必须显式为 true（缺失不假设支持）', () => {
    expect(
      checkRoleCapabilities('writer', { modelId: 'm', modelName: 'x', capabilities: { stream: 'true' } }).ok,
    ).toBe(false);
    expect(checkRoleCapabilities('writer', { modelId: 'm', modelName: 'x', capabilities: null }).ok).toBe(false);
  });
});

describe('validatePipelineRoles', () => {
  it('未绑定角色不算错（允许只用主笔）', () => {
    const result = validatePipelineRoles({});
    expect(result.ok).toBe(true);
    expect(result.messages).toEqual([]);
  });

  it('绑定但缺能力 → 汇总 missing 与人类可读消息', () => {
    const result = validatePipelineRoles({
      memory: { modelId: 'm1', modelName: 'qwen-plus', capabilities: { json_schema: true } },
      writer: { modelId: 'm2', modelName: 'deepseek-flash', capabilities: { stream: true } },
    });
    expect(result.ok).toBe(false);
    expect(result.missing.memory).toEqual(['file_reference']);
    expect(result.missing.writer).toBeUndefined();
    expect(result.messages[0]).toContain('记忆官');
    expect(result.messages[0]).toContain('file_reference');
  });
});
