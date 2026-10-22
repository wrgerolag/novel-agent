/**
 * 流水线角色能力位（S2-UI-04 / FR-22）。
 *
 * 与后端 `packages/server/src/chapter/pipeline.ts` 的 `REQUIRED_CAPABILITIES` **同一口径**；
 * 前端只用它做「置灰 + 原因」，最终保存仍由后端 409 `E_PIPELINE_ROLE_MISSING` 把关。
 */
'use strict';

export type PipelineRole = 'memory' | 'writer' | 'auditor';

export const ROLE_LABELS: Readonly<Record<PipelineRole, string>> = {
  memory: '记忆官',
  writer: '主笔',
  auditor: '巡检官',
};

/** 各角色必需能力位（与后端一致）。 */
export const REQUIRED_CAPABILITIES: Readonly<Record<PipelineRole, readonly string[]>> = {
  memory: ['file_reference', 'json_schema'],
  writer: ['stream'],
  auditor: ['json_schema'],
};

/** 能力徽标（展示顺序固定）。 */
export const CAPABILITY_BADGES = [
  { key: 'file_reference', label: 'file-id' },
  { key: 'json_schema', label: 'JSON Schema' },
  { key: 'prefix_cache', label: '前缀缓存' },
  { key: 'stream', label: '流式' },
] as const;

export type CapabilityKey = (typeof CAPABILITY_BADGES)[number]['key'];

export function capabilityLabel(key: string): string {
  return CAPABILITY_BADGES.find((badge) => badge.key === key)?.label ?? key;
}

/** 缺失的必需能力（能力位为 true 才算具备）。 */
export function missingCapabilities(
  role: PipelineRole,
  capabilities: Record<string, unknown> | null | undefined,
): string[] {
  return REQUIRED_CAPABILITIES[role].filter((key) => capabilities?.[key] !== true);
}

/** 该模型能否绑定到该角色。 */
export function canBindRole(
  role: PipelineRole,
  capabilities: Record<string, unknown> | null | undefined,
): boolean {
  return missingCapabilities(role, capabilities).length === 0;
}
