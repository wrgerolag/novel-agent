/**
 * 输出契约注册表（P1-3）——`prompt-kit` 注册表里 `outputSchema` 名字的实现侧。
 *
 * 为什么要有这一层：模板说「只输出 JSON：{"threads":[...]}」，但没有任何一处
 * 声明「这个 key 的输出长什么样才算合格」。于是各调用方自己 `Array.isArray(row.x)`
 * 兜底，缺字段时静默变成空数组——模型少写一个键，作者看到的是「这次没找到线索」。
 *
 * 口径：
 * - `kind:'text'`：契约本身就是纯文本（如续写梗概），不做 JSON 解析；
 * - `kind:'json'`：先走统一抽取 `parseJsonPayload`，再用 zod 校验**顶层形状**
 *   （键是否存在、类型对不对）。嵌套字段的领域归一化仍留给各模块——
 *   那是业务判断（章号越界要夹、人名要归并），不是契约。
 */
'use strict';

import { z } from 'zod';

import { JsonPayloadError, parseJsonPayload } from '../util/json-payload';

export interface OutputContract {
  readonly kind: 'text' | 'json';
  readonly schema: z.ZodType | null;
  readonly note: string;
}

const looseObject = z.looseObject({});

/** 顶层形状校验：只要求「该有的键在、类型对」，多余字段一律放行。 */
export const OUTPUT_CONTRACTS: Readonly<Record<string, OutputContract>> = {
  chapterBeats: {
    kind: 'json',
    schema: z.array(
      z.looseObject({
        scene: z.string().min(1),
        goal: z.string().min(1),
        obstacle: z.string().min(1),
        turn: z.string().min(1),
        gain: z.string().min(1),
      }),
    ),
    note: '拍点数组（3–6 项），每项五个字段齐全',
  },
  outlineChapters: {
    kind: 'json',
    schema: z.looseObject({
      payload: looseObject.optional(),
      chapters: z.array(z.unknown()),
    }),
    note: '大纲：payload 对象 + chapters 数组（L0/L1 时 chapters 为空数组）',
  },
  outlineCandidates: {
    kind: 'json',
    schema: z.looseObject({
      payload: looseObject.optional(),
      chapters: z.array(z.unknown()),
    }),
    note: '候选大纲：与 outlineChapters 同形，另可带 warnings',
  },
  fusionPlan: {
    kind: 'json',
    schema: z.looseObject({
      roles: z.array(z.unknown()),
      name: z.string().min(1),
    }),
    note: '融合方案：roles 至少一项，方案名非空',
  },
  sequelRecap: {
    kind: 'json',
    schema: z.looseObject({
      summary: z.string(),
      facts: z.array(z.unknown()),
      characters: z.array(z.unknown()),
      openQuestions: z.array(z.unknown()),
    }),
    note: '前情账本：summary/facts/characters/openQuestions 四键齐全',
  },
  sequelSummary: {
    kind: 'text',
    schema: null,
    note: '逐章梗概是纯文本（一段话），不解析 JSON',
  },
  sequelThreads: {
    kind: 'json',
    schema: z.looseObject({ threads: z.array(z.unknown()) }),
    note: '未回收线索：threads 数组（可以为空，但键必须在）',
  },
  memoryExtract: {
    kind: 'json',
    schema: z.looseObject({
      mustKeep: z.array(z.unknown()),
      mustNot: z.array(z.unknown()),
    }),
    note: '约束包：mustKeep / mustNot 两个数组是硬要求（其余字段由 constraint-bundle 归一化）',
  },
  fullbookAudit: {
    kind: 'json',
    schema: z.looseObject({ issues: z.array(z.unknown()) }),
    note: '巡检：issues 数组（可以为空）',
  },
  archiveExtract: {
    kind: 'json',
    schema: z.looseObject({
      characters: z.array(z.unknown()),
      world: z.array(z.unknown()),
    }),
    note: '档案抽取：characters / world 数组（缺字段时由 archive/parse 归一化为空）',
  },
  archiveQuickExtract: {
    kind: 'json',
    schema: z.looseObject({ characters: z.array(z.unknown()) }),
    note: '快抽：只要求 characters 数组',
  },
  retrievalPlan: {
    kind: 'json',
    // 兼容三种形状：{queries:[]} / {intents:[]} / 裸数组
    schema: z.union([
      z.looseObject({ queries: z.array(z.unknown()) }),
      z.looseObject({ intents: z.array(z.unknown()) }),
      z.array(z.unknown()),
    ]),
    note: '检索规划：queries / intents / 裸数组三选一',
  },
  llmChecker: {
    kind: 'json',
    schema: z.looseObject({ issues: z.array(z.unknown()) }),
    note: '单章语义校验：issues 数组',
  },
};

export type ParseOutputResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string; readonly reason: string };

/**
 * 按契约名解析模型输出。未知契约名直接抛错——静默放行等于契约失效。
 */
export function parseOutputContract(name: string, text: string): ParseOutputResult {
  const contract = OUTPUT_CONTRACTS[name];
  if (contract === undefined) {
    throw new Error(`未注册的输出契约：${name}（见 ai-engine/contracts/output-contracts.ts）`);
  }
  if (contract.kind === 'text') return { ok: true, value: text.trim() };

  let payload: unknown;
  try {
    payload = parseJsonPayload(text, { expect: 'any' });
  } catch (error) {
    return {
      ok: false,
      code: error instanceof JsonPayloadError ? error.code : 'E_JSON_INVALID',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const parsed = contract.schema?.safeParse(payload);
  if (parsed !== undefined && !parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.join('.') ?? '';
    return {
      ok: false,
      code: 'E_JSON_SHAPE',
      reason: `${contract.note}${path === '' ? '' : `（缺/错字段：${path}）`}：${first?.message ?? '形状不符'}`,
    };
  }
  return { ok: true, value: payload };
}
