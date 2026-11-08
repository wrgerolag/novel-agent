/**
 * 多模型流水线的公共类型（S2-AI-06；PRD FR-22 / ADR-22）。
 *
 * 三个角色：
 * - `memory` 记忆官（Qwen-Long 类，file-id 读全书）→ 产出 `ChapterConstraintBundle`；
 * - `writer` 主笔（DeepSeek 类，流式）→ 用约束包 + 稳定前缀写本章；
 * - `auditor` 巡检（长上下文 + JSON Schema）→ 低频全书语义巡检。
 *
 * 原则：**任何角色失败都不让章节 failed**（记忆/巡检降级为 warning），只有主笔失败才走
 * 既有的三级切换与任务失败路径。
 */
'use strict';

import { z } from 'zod';

import { DEFAULT_MEMORY_COST_CAP_MICRO } from '../policies/budget';

export { DEFAULT_MEMORY_COST_CAP_MICRO };

export const PIPELINE_ROLES = ['memory', 'writer', 'auditor'] as const;
export type PipelineRole = (typeof PIPELINE_ROLES)[number];

export const PIPELINE_ROLE_LABELS: Readonly<Record<PipelineRole, string>> = {
  memory: '记忆官',
  writer: '主笔',
  auditor: '巡检官',
};

/**
 * 各角色必需能力位（`model_configs.capabilities_json`）。
 * - 记忆官：file_reference（file-id 读全书）+ json_schema（约束包必须合法 JSON）；
 * - 主笔：stream（逐字上屏）；
 * - 巡检：json_schema（结构化 issues）。
 */
export const REQUIRED_CAPABILITIES: Readonly<Record<PipelineRole, readonly string[]>> = {
  memory: ['file_reference', 'json_schema'],
  writer: ['stream'],
  auditor: ['json_schema'],
};

/** 记忆频率档位（PRD：≤20 万逐章；20–100 万每 5 章；>100 万每 10 章）。 */
export type MemoryMode = 'per_chapter' | 'checkpoint';

export const pipelineConfigSchema = z
  .object({
    roles: z
      .object({
        memory: z.string().uuid().nullable(),
        writer: z.string().uuid().nullable(),
        auditor: z.string().uuid().nullable(),
      })
      .strict(),
    mode: z.enum(['per_chapter', 'checkpoint']),
    /** checkpoint 模式每 N 章调用一次（5/10；≤20 万字时默认逐章）。 */
    checkpointEvery: z.number().int().min(2).max(50),
    /** 全书巡检间隔（5–10 章）。 */
    auditEvery: z.number().int().min(1).max(50),
    /** 每章采纳后是否自动巡检。 */
    postAudit: z.boolean(),
    /** 记忆官单次成本上限（微元，默认 0.30 元）。 */
    memoryCostCapMicro: z.bigint().nonnegative(),
    /**
     * 生成前「检索规划」（A+B 的 B 层）：模型先看一眼参考书目录，再说这一章该翻哪几处。
     * - `off`：不调规划模型，只有章纲词项那一条确定性检索；
     * - `auto`（默认）：仅「重」仿写档开——那一档本来就要 3–5 段原句样本，多一次轻量调用的
     *   收益最大；轻/中档保持零额外调用；
     * - `always`：只要书有章节目录就规划。
     */
    referencePlanning: z.enum(['off', 'auto', 'always']).default('auto'),
  })
  .strict();

export type PipelineConfig = z.infer<typeof pipelineConfigSchema>;


export function defaultPipelineConfig(): PipelineConfig {
  return {
    // 三个角色都不预填模型：路由里有能力齐全的就自动用它（见 pipeline/gatewayForRole），
    // 未绑定时不该判死，否则作者在本机配好模型也永远不会自动巡检。
    roles: { memory: null, writer: null, auditor: null },
    mode: 'checkpoint',
    // 记忆官每 5 章一次、巡检官每 10 章一次（PRD 的频率分档；>20 万字与 >100 万字再切档）。
    checkpointEvery: 5,
    auditEvery: 10,
    // 默认开：这里曾经是 false，于是「全书巡检」出厂就永不触发，作者写完几十章一次也没巡检过。
    // 没有可用巡检模型时按未配置静默跳过，不会因为打开而多花一次钱。
    postAudit: true,
    memoryCostCapMicro: DEFAULT_MEMORY_COST_CAP_MICRO,
    referencePlanning: 'auto',
  };
}

/** 宽松读取库里的 pipeline_json（坏数据不炸启动，回落默认值）。 */
export function normalizePipelineConfig(raw: unknown): PipelineConfig {
  const parsed = pipelineConfigSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const defaults = defaultPipelineConfig();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return defaults;
  const record = raw as Record<string, unknown>;
  const rolesRaw = record.roles;
  const roles =
    typeof rolesRaw === 'object' && rolesRaw !== null
      ? {
          memory: typeof (rolesRaw as Record<string, unknown>).memory === 'string'
            ? ((rolesRaw as Record<string, unknown>).memory as string)
            : null,
          writer: typeof (rolesRaw as Record<string, unknown>).writer === 'string'
            ? ((rolesRaw as Record<string, unknown>).writer as string)
            : null,
          auditor: typeof (rolesRaw as Record<string, unknown>).auditor === 'string'
            ? ((rolesRaw as Record<string, unknown>).auditor as string)
            : null,
        }
      : defaults.roles;
  const mode = record.mode === 'per_chapter' ? 'per_chapter' : 'checkpoint';
  const checkpointEvery =
    typeof record.checkpointEvery === 'number' && Number.isInteger(record.checkpointEvery)
      ? Math.min(50, Math.max(2, record.checkpointEvery))
      : defaults.checkpointEvery;
  const auditEvery =
    typeof record.auditEvery === 'number' && Number.isInteger(record.auditEvery)
      ? Math.min(50, Math.max(1, record.auditEvery))
      : defaults.auditEvery;
  const capRaw = record.memoryCostCapMicro;
  let memoryCostCapMicro = defaults.memoryCostCapMicro;
  if (typeof capRaw === 'string' && /^\d+$/u.test(capRaw)) {
    memoryCostCapMicro = BigInt(capRaw);
  } else if (typeof capRaw === 'number' && Number.isFinite(capRaw) && capRaw >= 0) {
    memoryCostCapMicro = BigInt(Math.round(capRaw));
  }
  const referencePlanning =
    record.referencePlanning === 'off' || record.referencePlanning === 'always'
      ? record.referencePlanning
      : defaults.referencePlanning;
  return {
    roles,
    mode,
    checkpointEvery,
    auditEvery,
    postAudit: record.postAudit === true,
    memoryCostCapMicro,
    referencePlanning,
  };
}
