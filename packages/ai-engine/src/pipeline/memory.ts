/**
 * 记忆官（S2-AI-06；FR-22 / ADR-22）。
 *
 * 职责：读全书（file-id）→ 产出 `ChapterConstraintBundle`。
 * **失败一律降级，绝不抛给主笔**：
 * - 频率未到 → `called:false`（复用上次约束包，不调模型）；
 * - 文件上传失败 / 模型超时 / 429 / 5xx / JSON 非法（修复 1 次后仍失败）/ 超成本上限
 *   → `degraded:true` + `reason`（上层转 SSE `warning{E_MEMORY_DEGRADED}`，主笔用本地上下文继续）。
 *
 * 本模块不写库：文件登记（`works.memory_file_json`）与约束包落库由 server 完成。
 */
'use strict';

import { createHash } from 'node:crypto';

import type { ChatGateway, ChatMessage, ChatRequest } from '../gateway/types';
import { resolveTaskPrompt } from '../prompts/task-prompt';
import { shouldCallMemory } from './frequency';
import {
  CONSTRAINT_BUNDLE_VERSION,
  ConstraintBundleError,
  parseConstraintBundleText,
  type ConstraintBundle,
} from './constraint-bundle';
import { DEFAULT_MEMORY_COST_CAP_MICRO, type PipelineConfig } from './types';

export interface MemoryFileRef {
  readonly fileId: string;
  readonly contentHash: string;
  readonly uploadedAt: string;
  readonly status: 'active' | 'stale';
  readonly lastError?: string | null;
  readonly orphanFileIds?: readonly string[];
}

export interface MemoryFileAdapter {
  uploadFile(input: {
    readonly name: string;
    readonly content: string;
    readonly contentHash: string;
  }): Promise<{ readonly fileId: string }>;
  deleteFile(fileId: string): Promise<void>;
}

export type MemoryDegradeReason =
  | 'file_missing'
  | 'file_upload_failed'
  | 'cost_cap'
  | 'model_error'
  | 'json_invalid'
  | 'invalid_bundle'
  | 'oversize';

export interface MemoryStageInput {
  readonly gateway: ChatGateway;
  readonly chapterNo: number;
  /** 当前作品累计字数（决定频率）。 */
  readonly wordCount: number;
  readonly lastMemoryChapterNo: number | null;
  readonly config: PipelineConfig;
  readonly file: MemoryFileRef | null;
  /** 全书正文（用于首次上传 / 内容变化后重传）；不传则无法上传。 */
  readonly memoryContent?: string | null;
  readonly adapter?: MemoryFileAdapter;
  /** 设定圣经 + 近章摘要（本地上下文；也是降级时主笔的替代输入）。 */
  readonly digest: string;
  /** 记忆官单次成本上限（缺省用 pipeline 配置）。 */
  readonly costCapMicro?: bigint;
  /** 本次预估成本（上层按价目表估算；超上限则不发请求）。 */
  readonly estimatedCostMicro?: bigint;
  /** 手动刷新：跳过频率策略（PRD FR-22「手动刷新永远可用」）。 */
  readonly force?: boolean;
}

export interface MemoryStageResult {
  readonly called: boolean;
  readonly degraded: boolean;
  readonly reason?: MemoryDegradeReason;
  readonly detail?: string;
  readonly bundle?: ConstraintBundle;
  readonly hash?: string;
  readonly tokens?: number;
  readonly trimmed?: boolean;
  readonly usage: { readonly tokensIn: number; readonly tokensOut: number };
  readonly durationMs: number;
  readonly file: MemoryFileRef | null;
  readonly uploadAttempted: boolean;
  readonly jsonRetried: boolean;
  /** 需要删除但失败的旧文件（合并进 `works.memory_file_json.orphanFileIds`）。 */
  readonly orphanFileIds: readonly string[];
}

/** 记忆官 system 提示词的内置兜底（模板库缺失时用它；与迁移 0070 的播种内容逐字一致）。 */
export const MEMORY_SYSTEM_PROMPT = [
  '你是长篇小说的记忆官。阅读提供的全书文件与本地摘要，为本章输出一份**交接约束包**，供主笔写作时遵守。',
  '只输出一个 JSON 对象，不要 markdown 围栏、不要解释。结构：',
  '{"schemaVersion":1,"chapterNo":N,"mustKeep":[{"kind":"character|world|timeline|relation","subject":"","fact":"","evidence":{"chapterNo":N,"quote":"原文短句"}}],',
  '"mustNot":[{"kind":"ooc|contradiction|early_payoff","subject":"","rule":"","evidence":{"chapterNo":N,"quote":""}}],',
  '"timeline":[{"chapterNo":N,"event":"","evidence":{"chapterNo":N,"quote":""}}],',
  '"openForeshadows":[{"label":"","setChapterNo":N,"plannedPayoffChapterNo":N或null,"evidence":{"chapterNo":N,"quote":""}}],',
  '"recentEvents":[{"chapterNo":N,"summary":"","evidence":{"chapterNo":N,"quote":""}}],',
  '"voice":{"pov":"","tone":"","samples":[""]},"confidence":0.0,"warnings":[]}',
  '硬性要求：① 只能使用**当前章及以前**的信息，禁止写出之后章节的剧情；② 每条必须带 evidence（章号 + 原文短句）；',
  '③ mustNot 写清「主角不会做什么 / 不能提前揭晓什么」；④ 总长度不超过 3000 token（约 5000 字）；⑤ 没有把握的条目不写，confidence 如实给分。',
].join('\n');

function contentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function buildUserPrompt(input: MemoryStageInput): string {
  return [
    `当前章：第 ${String(input.chapterNo)} 章`,
    `作品累计字数：${String(input.wordCount)}`,
    '',
    '【本地摘要（可作为定位线索，但不能替代全书）】',
    input.digest,
  ].join('\n');
}

function requestOf(input: MemoryStageInput, fileId: string | null, systemContent: string): ChatRequest {
  const messages: ChatMessage[] = [
    { role: 'system', content: systemContent },
    { role: 'user', content: buildUserPrompt(input) },
  ];
  return {
    messages,
    temperature: 0.1,
    ...(fileId === null ? {} : { fileIds: [fileId] }),
  };
}

/** 保证旧文件被清理：失败进 orphanFileIds（不阻断主链路）。 */
async function retireOldFiles(
  adapter: MemoryFileAdapter | undefined,
  oldFile: MemoryFileRef | null,
): Promise<{ orphans: string[] }> {
  if (adapter === undefined || oldFile === null) return { orphans: [] };
  try {
    await adapter.deleteFile(oldFile.fileId);
    return { orphans: [] };
  } catch {
    return { orphans: [...(oldFile.orphanFileIds ?? []), oldFile.fileId] };
  }
}

/**
 * 确保有可用 file-id：内容变化或状态 stale 时重传。
 *
 * **没有文件也能跑**（第 1 章没有前文、或厂商 file 能力未接）：此时只送本地摘要，
 * 由 `file: null` 表达；这不是失败，不降级。
 */
async function ensureFile(
  input: MemoryStageInput,
): Promise<
  | { readonly ok: true; readonly file: MemoryFileRef | null; readonly uploadAttempted: boolean; readonly orphans: string[] }
  | { readonly ok: false; readonly reason: MemoryDegradeReason; readonly detail: string; readonly uploadAttempted: boolean }
> {
  const content = input.memoryContent ?? null;
  const adapter = input.adapter;
  const current = input.file;

  const needsUpload =
    content !== null &&
    adapter !== undefined &&
    (current === null || current.status === 'stale' || current.contentHash !== contentHash(content));

  if (!needsUpload) {
    return { ok: true, file: current, uploadAttempted: false, orphans: [] };
  }

  const hash = contentHash(content);
  const retired = await retireOldFiles(adapter, current);
  try {
    const uploaded = await adapter.uploadFile({
      name: `memory-ch${String(input.chapterNo)}.txt`,
      content,
      contentHash: hash,
    });
    return {
      ok: true,
      file: {
        fileId: uploaded.fileId,
        contentHash: hash,
        uploadedAt: new Date().toISOString(),
        status: 'active',
        lastError: null,
        orphanFileIds: retired.orphans,
      },
      uploadAttempted: true,
      orphans: retired.orphans,
    };
  } catch (error) {
    return {
      ok: false,
      reason: 'file_upload_failed',
      detail: error instanceof Error ? error.message : String(error),
      uploadAttempted: true,
    };
  }
}

export async function runMemoryStage(input: MemoryStageInput): Promise<MemoryStageResult> {
  const startedAt = Date.now();
  const decision = shouldCallMemory({
    chapterNo: input.chapterNo,
    lastMemoryChapterNo: input.lastMemoryChapterNo,
    wordCount: input.wordCount,
    mode: input.config.mode,
    checkpointEvery: input.config.checkpointEvery,
  });
  if (!decision.call && input.force !== true) {
    return {
      called: false,
      degraded: false,
      usage: { tokensIn: 0, tokensOut: 0 },
      durationMs: Date.now() - startedAt,
      file: input.file,
      uploadAttempted: false,
      jsonRetried: false,
      orphanFileIds: [],
    };
  }

  const cap = input.costCapMicro ?? input.config.memoryCostCapMicro ?? DEFAULT_MEMORY_COST_CAP_MICRO;
  if (cap > 0n && input.estimatedCostMicro !== undefined && input.estimatedCostMicro > cap) {
    return {
      called: false,
      degraded: true,
      reason: 'cost_cap',
      detail: `预估 ${(Number(input.estimatedCostMicro) / 1e6).toFixed(2)} 元超过单次上限 ${(Number(cap) / 1e6).toFixed(2)} 元`,
      usage: { tokensIn: 0, tokensOut: 0 },
      durationMs: Date.now() - startedAt,
      file: input.file,
      uploadAttempted: false,
      jsonRetried: false,
      orphanFileIds: [],
    };
  }

  const ensured = await ensureFile(input);
  if (!ensured.ok) {
    return {
      called: false,
      degraded: true,
      reason: ensured.reason,
      detail: ensured.detail,
      usage: { tokensIn: 0, tokensOut: 0 },
      durationMs: Date.now() - startedAt,
      file: input.file,
      uploadAttempted: ensured.uploadAttempted,
      jsonRetried: false,
      orphanFileIds: [],
    };
  }

  const file = ensured.file;
  const fileId = file === null ? null : file.fileId;
  // P1-5：先取库里的当前版本（可回滚/可 A/B），库缺失才用模块内常量。
  const memorySystem = (await resolveTaskPrompt('T.memory_extract', MEMORY_SYSTEM_PROMPT)).content;
  let tokensIn = 0;
  let tokensOut = 0;
  let text = '';
  let jsonRetried = false;
  try {
    const first = await input.gateway.streamChat(requestOf(input, fileId, memorySystem));
    text = first.text;
    tokensIn += first.usage.tokensIn;
    tokensOut += first.usage.tokensOut;
  } catch (error) {
    return {
      called: true,
      degraded: true,
      reason: 'model_error',
      detail: `${(error as { code?: string }).code ?? 'E_MEMORY_MODEL'}: ${(error as Error).message}`,
      usage: { tokensIn, tokensOut },
      durationMs: Date.now() - startedAt,
      file,
      uploadAttempted: ensured.uploadAttempted,
      jsonRetried,
      orphanFileIds: ensured.orphans,
    };
  }

  const parse = (candidate: string): ReturnType<typeof parseConstraintBundleText> =>
    parseConstraintBundleText(candidate, {
      chapterNo: input.chapterNo,
    });

  let parsed: ReturnType<typeof parseConstraintBundleText>;
  try {
    parsed = parse(text);
  } catch (firstError) {
    // 修复 1 次：把非法输出回灌，明确要求「只输出 JSON」。
    jsonRetried = true;
    try {
      const repair = await input.gateway.streamChat({
        messages: [
          { role: 'system', content: memorySystem },
          { role: 'user', content: buildUserPrompt(input) },
          { role: 'assistant', content: text.slice(0, 6_000) },
          {
            role: 'user',
            content:
              '上面的输出不是合法约束包 JSON（或字段不符合 schema）。请只输出一个符合 schema 的 JSON 对象，不要解释、不要 markdown 围栏。',
          },
        ],
        temperature: 0,
        ...(fileId === null ? {} : { fileIds: [fileId] }),
      });
      text = repair.text;
      tokensIn += repair.usage.tokensIn;
      tokensOut += repair.usage.tokensOut;
      parsed = parse(text);
    } catch (secondError) {
      const reason: MemoryDegradeReason =
        secondError instanceof ConstraintBundleError && secondError.code === 'E_CONSTRAINT_OVERSIZE'
          ? 'oversize'
          : firstError instanceof ConstraintBundleError && firstError.code === 'E_CONSTRAINT_OVERSIZE'
            ? 'oversize'
            : 'json_invalid';
      return {
        called: true,
        degraded: true,
        reason,
        detail: secondError instanceof Error ? secondError.message : String(secondError),
        usage: { tokensIn, tokensOut },
        durationMs: Date.now() - startedAt,
        file,
        uploadAttempted: ensured.uploadAttempted,
        jsonRetried,
        orphanFileIds: ensured.orphans,
      };
    }
  }

  return {
    called: true,
    degraded: false,
    bundle: parsed.bundle,
    hash: parsed.hash,
    tokens: parsed.tokens,
    trimmed: parsed.trimmed,
    usage: { tokensIn, tokensOut },
    durationMs: Date.now() - startedAt,
    file,
    uploadAttempted: ensured.uploadAttempted,
    jsonRetried,
    orphanFileIds: ensured.orphans,
  };
}

/** 供 server 估算记忆官成本（上下文 ≈ file token + digest token，输出按 2K token 上限）。 */
export function estimateMemoryTokens(input: {
  readonly memoryContentChars: number;
  readonly digestChars: number;
  readonly outputTokens?: number;
}): { readonly tokensIn: number; readonly tokensOut: number } {
  const chars = Math.max(0, input.memoryContentChars) + Math.max(0, input.digestChars);
  return {
    tokensIn: Math.max(1, Math.ceil(chars / 1.7)),
    tokensOut: Math.max(1, input.outputTokens ?? 2_000),
  };
}

export { CONSTRAINT_BUNDLE_VERSION };
