/**
 * 单章语义校验（S2-AI-03；FR-07 LLM 层）。
 *
 * 与规则层的分工：规则层抓「人物名 + 禁用说法 / 时间线关键词 / 伏笔状态」这类确定性冲突；
 * 本层让模型对**当前稿 vs 设定圣经 + 上一章结尾**做语义比对，只报实质矛盾，每条必须给双方依据。
 *
 * 失败策略：超时 / 非 JSON / schema 不符 → `skipped`，绝不阻断生成与采纳。
 */
'use strict';

import { z } from 'zod';

import type { ChatGateway } from '../gateway/types';

export const LLM_CHECK_DETECTOR_VERSION = 'llm-semantic-v1';
export const DEFAULT_LLM_CHECK_TIMEOUT_MS = 40_000;

export const llmCheckIssueSchema = z.strictObject({
  dimension: z.enum(['char', 'timeline', 'foreshadow', 'outline']),
  severity: z.enum(['hint', 'warn']),
  quote: z.string().min(1).max(300),
  evidence: z.strictObject({
    left: z.string().min(1).max(300),
    right: z.string().min(1).max(300),
  }),
});

export const llmCheckResultSchema = z.strictObject({
  issues: z.array(llmCheckIssueSchema).max(20),
});

export type LlmCheckIssue = z.infer<typeof llmCheckIssueSchema>;

export interface LlmCheckInput {
  readonly gateway: ChatGateway;
  readonly chapterNo: number;
  readonly chapterText: string;
  /** 设定圣经摘要（人物属性/关系/世界规则）。 */
  readonly bibleDigest: string;
  /** 上一章结尾（可选；用于时间线/连续动作对照）。 */
  readonly previousExcerpt?: string | null;
  readonly timeoutMs?: number;
}

export interface LlmCheckResult {
  readonly status: 'completed' | 'skipped';
  readonly issues: readonly LlmCheckIssue[];
  readonly usage: { readonly tokensIn: number; readonly tokensOut: number };
  readonly durationMs: number;
  readonly errorCode?: 'E_LLM_CHECK_SKIPPED' | 'E_LLM_CHECK_INVALID';
  readonly detail?: string;
}

const SYSTEM_PROMPT = [
  '你是长篇小说的语义校验器。对照「设定圣经」与「上一章结尾」，检查「当前稿」是否存在人物、时间线、伏笔、与章纲的**实质矛盾**。',
  '只输出一个 JSON 对象：{"issues":[{"dimension":"char|timeline|foreshadow|outline","severity":"hint|warn",',
  '"quote":"当前稿中的原文短句","evidence":{"left":"一方的原文依据","right":"另一方的原文依据"}}]}',
  '硬性要求：① 每条必须有双方依据 left/right，缺一不可；② 只报实质矛盾（事实互斥），不报文风、措辞偏好或主观建议；',
  '③ 最多 20 条；④ 没有矛盾输出 {"issues":[]}；⑤ 不要输出解释或 Markdown。',
].join('\n');

function buildUserPrompt(input: LlmCheckInput): string {
  const parts = [
    `当前稿（第 ${String(input.chapterNo)} 章）：\n${input.chapterText}`,
    `设定圣经摘要：\n${input.bibleDigest === '' ? '（无）' : input.bibleDigest}`,
  ];
  if (input.previousExcerpt !== null && input.previousExcerpt !== undefined && input.previousExcerpt !== '') {
    parts.push(`上一章结尾：\n${input.previousExcerpt}`);
  }
  return parts.join('\n\n');
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/u.exec(trimmed);
  return fenced?.[1] ?? trimmed;
}

/** 从模型输出解析（容忍 markdown 围栏与前后解释文字）。 */
export function parseLlmCheckText(text: string): LlmCheckIssue[] {
  const cleaned = stripFence(text);
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('输出中没有 JSON 对象');
  const raw = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
  const parsed = llmCheckResultSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`JSON 不符合 schema：${parsed.error.issues[0]?.message ?? 'unknown'}`);
  return parsed.data.issues;
}

export async function runLlmConsistencyCheck(input: LlmCheckInput): Promise<LlmCheckResult> {
  const startedAt = Date.now();
  try {
    const result = await input.gateway.streamChat({
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt(input) },
      ],
      temperature: 0.1,
    });
    const issues = parseLlmCheckText(result.text);
    return {
      status: 'completed',
      issues,
      usage: { tokensIn: result.usage.tokensIn, tokensOut: result.usage.tokensOut },
      durationMs: result.durationMs ?? Date.now() - startedAt,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const invalid = /JSON|schema|JSON 对象/u.test(message);
    return {
      status: 'skipped',
      issues: [],
      usage: { tokensIn: 0, tokensOut: 0 },
      durationMs: Date.now() - startedAt,
      errorCode: invalid ? 'E_LLM_CHECK_INVALID' : 'E_LLM_CHECK_SKIPPED',
      detail: message,
    };
  }
}
