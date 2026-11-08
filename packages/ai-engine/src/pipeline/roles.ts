/**
 * 角色能力位校验（S2-AI-06；PRD FR-22）。
 *
 * 规则（ADR-22 / 架构 §5.2 `model_configs.capabilities_json`）：
 * - 记忆官必须有 `file_reference`（file-id 读全书）与 `json_schema`（约束包是结构化 JSON）；
 * - 主笔必须有 `stream`（逐字上屏）；
 * - 巡检必须有 `json_schema`（结构化 issues）。
 *
 * 校验只回答「缺什么」，HTTP 409 `E_PIPELINE_ROLE_MISSING` 由 API 层组装（S2-API-03）。
 */
'use strict';

import { PIPELINE_ROLES, PIPELINE_ROLE_LABELS, REQUIRED_CAPABILITIES, type PipelineRole } from './types';

export interface RoleCapabilityInput {
  readonly modelId: string | null;
  readonly modelName: string | null;
  readonly capabilities: Record<string, unknown> | null;
}

export interface RoleCapabilityResult {
  readonly ok: boolean;
  readonly missing: readonly string[];
}

/** 能力位判定：显式 `false` 或缺失都算「缺」（不假设默认支持）。 */
export function capabilityEnabled(capabilities: Record<string, unknown> | null, name: string): boolean {
  if (capabilities === null) return false;
  return capabilities[name] === true;
}

export function checkRoleCapabilities(role: PipelineRole, input: RoleCapabilityInput): RoleCapabilityResult {
  const required = REQUIRED_CAPABILITIES[role];
  const missing = required.filter((name) => !capabilityEnabled(input.capabilities, name));
  return { ok: missing.length === 0, missing };
}

/**
 * 角色没显式绑定模型时，从该任务类型的路由候选里挑第一个**能力位齐全**的（PRD FR-22 自动触发）。
 *
 * 不按能力位挑就会这样：记忆官缺 `file_reference` 读不到全书、巡检官缺 `json_schema`
 * 产不出结构化 issues——每次都在后台失败降级，作者却以为「自动巡检过了」。
 * 宁可不跑，也不跑一次假的动作；返回 null 时调用方按「未配置」静默跳过。
 */
export function pickCapableRoleModel<T extends { readonly capabilities?: Record<string, unknown> | null }>(
  candidates: readonly T[],
  role: PipelineRole,
): T | null {
  const required = REQUIRED_CAPABILITIES[role];
  for (const candidate of candidates) {
    const capabilities = candidate.capabilities ?? null;
    if (required.every((name) => capabilityEnabled(capabilities, name))) return candidate;
  }
  return null;
}

export interface PipelineRolesInput {
  readonly memory?: RoleCapabilityInput | null;
  readonly writer?: RoleCapabilityInput | null;
  readonly auditor?: RoleCapabilityInput | null;
}

export interface PipelineRolesValidation {
  readonly ok: boolean;
  /** 角色 → 缺失能力（不含未绑定的角色）。 */
  readonly missing: Partial<Record<PipelineRole, readonly string[]>>;
  /** 人类可读的问题清单（直接进 409 detail）。 */
  readonly messages: readonly string[];
}

/**
 * 校验三角色绑定。
 * - **未绑定（null/undefined）不算错**：允许只用主笔（单模型模式）；
 * - 绑定了但能力不足 → 报错并列出 `missingCapabilities`。
 */
export function validatePipelineRoles(input: PipelineRolesInput): PipelineRolesValidation {
  const missing: Partial<Record<PipelineRole, readonly string[]>> = {};
  const messages: string[] = [];
  for (const role of PIPELINE_ROLES) {
    const bound = input[role];
    if (bound === undefined || bound === null) continue;
    const result = checkRoleCapabilities(role, bound);
    if (!result.ok) {
      missing[role] = result.missing;
      messages.push(
        `${PIPELINE_ROLE_LABELS[role]}「${bound.modelName ?? bound.modelId ?? '未命名'}」缺少能力：${result.missing.join('、')}`,
      );
    }
  }
  return { ok: messages.length === 0, missing, messages };
}
