/**
 * 全书巡检（S2-AI-06；FR-22 / 架构 §8.4）。
 *
 * 与单章校验的区别：巡检读**全书 file-id + 当前稿**，找跨章语义矛盾（人物/时间线/伏笔/大纲），
 * 输出 `detector='fullbook_llm'` 的 issues；**不改变章节状态**。
 *
 * 失败策略：超时（默认 45s，可按该模型 `capabilities.timeout_ms` 放宽）/ JSON 非法 / 模型报错
 * → `skipped`（上层 warning `E_AUDIT_SKIPPED`），绝不阻塞采纳、绝不抛错。
 */
'use strict';

import { z } from 'zod';

import type { ChatGateway } from '../gateway/types';

export const AUDIT_DETECTOR_VERSION = 'fullbook-llm-v1';
export const DEFAULT_AUDIT_TIMEOUT_MS = 45_000;
/** 巡检超时下界：低于这个值基本等于没跑（连首字都等不到）。 */
export const AUDIT_TIMEOUT_MIN_MS = 10_000;
/** 上界 10 分钟：模型侧 `timeout_ms` 可以给到 1 小时（本机主笔共用同一条路由），但巡检不该吊一个后台任务那么久。 */
export const AUDIT_TIMEOUT_MAX_MS = 600_000;

/**
 * 巡检超时读该模型的 `capabilities.timeout_ms`（与 chat 网关、嵌入、重排同一把尺子）。
 * 之前 45s 是写死的：慢模型或长输入的巡检必然被掐，而超时分支把 usage 记成 0，
 * 账面上"这次没花钱"，云端却可能已经按输入计费——成本看板于是系统性少记巡检。
 * 没显式配置时仍用 45s 默认，云端快模型的行为不变。
 */
export function resolveAuditTimeoutMs(capabilities: unknown): number {
  const raw =
    typeof capabilities === 'object' && capabilities !== null
      ? (capabilities as Record<string, unknown>)['timeout_ms']
      : undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return DEFAULT_AUDIT_TIMEOUT_MS;
  return Math.min(AUDIT_TIMEOUT_MAX_MS, Math.max(AUDIT_TIMEOUT_MIN_MS, Math.floor(raw)));
}

export const auditIssueSchema = z
  .strictObject({
    dimension: z.enum(['char', 'timeline', 'foreshadow', 'outline']),
    severity: z.enum(['hint', 'warn']),
    chapterNo: z.number().int().positive().nullable(),
    quote: z.string().max(300),
    evidence: z
      .strictObject({
        left: z.string().min(1).max(300),
        right: z.string().min(1).max(300),
      }),
  });

export const auditResultSchema = z
  .strictObject({
    issues: z.array(auditIssueSchema).max(30),
    summary: z.string().max(500).optional(),
  });

export type AuditIssue = z.infer<typeof auditIssueSchema>;

export interface FullbookAuditInput {
  readonly gateway: ChatGateway;
  /** 全书 file-id（记忆官产出；没有也能巡检，只是少一层上下文）。 */
  readonly fileId: string | null;
  readonly fromChapter: number;
  readonly toChapter: number;
  /** 当前稿（只送范围内的章节，避免超长）。 */
  readonly chapters: readonly { readonly chapterNo: number; readonly text: string }[];
  readonly constraintBundleHash?: string | null;
  readonly timeoutMs?: number;
}

export interface FullbookAuditResult {
  readonly status: 'completed' | 'skipped';
  readonly issues: readonly AuditIssue[];
  readonly summary?: string;
  readonly usage: { readonly tokensIn: number; readonly tokensOut: number };
  readonly durationMs: number;
  readonly errorCode?: 'E_AUDIT_SKIPPED' | 'E_AUDIT_INVALID';
  readonly detail?: string;
}

const AUDIT_SYSTEM_PROMPT = [
  '你是长篇小说的巡检官。阅读全书文件与给出的当前稿，找出**跨章**的人物、时间线、伏笔、大纲矛盾。',
  '只输出一个 JSON 对象：{"issues":[{"dimension":"char|timeline|foreshadow|outline","severity":"hint|warn","chapterNo":N或null,',
  '"quote":"当前稿中的原文短句","evidence":{"left":"一方的原文依据","right":"另一方的原文依据"}}],"summary":"一句话总览"}',
  '硬性要求：① 每条必须给出双方依据（left/right），没有依据就不要报；② 只报实质矛盾，不报文风/措辞偏好；',
  '③ 不修改正文、不建议改写整章；④ 最多 30 条；⑤ 没有问题时输出 {"issues":[]}。',
].join('\n');

function buildUserPrompt(input: FullbookAuditInput): string {
  const chapters = input.chapters
    .slice()
    .sort((a, b) => a.chapterNo - b.chapterNo)
    .map((chapter) => `【第 ${String(chapter.chapterNo)} 章】\n${chapter.text}`)
    .join('\n\n');
  return [
    `巡检范围：第 ${String(input.fromChapter)}–${String(input.toChapter)} 章`,
    input.constraintBundleHash === null || input.constraintBundleHash === undefined
      ? '约束包哈希：无'
      : `约束包哈希：${input.constraintBundleHash}`,
    '',
    '【当前稿】',
    chapters,
  ].join('\n');
}

function extractJson(text: string): unknown {
  let body = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(body);
  if (fenced !== null && fenced[1] !== undefined) body = fenced[1].trim();
  const start = body.indexOf('{');
  if (start === -1) throw new Error('输出中没有 JSON 对象');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < body.length; index += 1) {
    const char = body[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(body.slice(start, index + 1)) as unknown;
    }
  }
  throw new Error('JSON 对象不完整');
}

export async function runFullbookAudit(input: FullbookAuditInput): Promise<FullbookAuditResult> {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS;
  let timedOut = false;
  let timer: NodeJS.Timeout | null = null;

  const request = input.gateway.streamChat({
    messages: [
      { role: 'system', content: AUDIT_SYSTEM_PROMPT },
      { role: 'user', content: buildUserPrompt(input) },
    ],
    temperature: 0.1,
    ...(input.fileId === null ? {} : { fileIds: [input.fileId] }),
  });

  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve('timeout');
    }, timeoutMs);
  });

  try {
    const raced = await Promise.race([request.then((result) => ({ kind: 'result' as const, result })), timeout]);
    if (raced === 'timeout' || timedOut) {
      return {
        status: 'skipped',
        issues: [],
        usage: { tokensIn: 0, tokensOut: 0 },
        durationMs: Date.now() - startedAt,
        errorCode: 'E_AUDIT_SKIPPED',
        detail: `巡检超时（>${String(timeoutMs)}ms）`,
      };
    }
    const { result } = raced;
    let parsed: z.infer<typeof auditResultSchema>;
    try {
      parsed = auditResultSchema.parse(extractJson(result.text));
    } catch (error) {
      return {
        status: 'skipped',
        issues: [],
        usage: result.usage,
        durationMs: Date.now() - startedAt,
        errorCode: 'E_AUDIT_INVALID',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      status: 'completed',
      issues: parsed.issues,
      ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
      usage: result.usage,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      status: 'skipped',
      issues: [],
      usage: { tokensIn: 0, tokensOut: 0 },
      durationMs: Date.now() - startedAt,
      errorCode: 'E_AUDIT_SKIPPED',
      detail: (error as Error).message,
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
