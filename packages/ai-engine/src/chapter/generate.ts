/**
 * 单章生成链路 v1（S1-AI-07）。
 *
 * 顺序固定：
 * ContextAssembler（预算/裁剪/manifest）→ PromptAssembler（bundleHash/prefix）
 * → ModelGateway（流式）→ 文风检测 + 四维规则 → 章边界事务落 chapter_versions
 * （同时写 task_steps / tasks / usage_ledger）。
 *
 * 注意：
 * - 上下文超限或提示词装配失败发生在调用模型之前，不会产生计费；
 * - 生成记录先落 queued，成功后置 completed，失败置 failed；
 * - context_manifest / prompt_bundle_hash 目前由本链路**返回**，落库字段待
 *   S1-API-02/生成用例接入（`generations` 仓储尚无更新元数据的方法）。
 */
'use strict';

import type { ChapterRecord, RepositorySet } from '@novel/storage';
import { assemblePrompt } from '@novel/prompt-kit';
import type { PromptAssembleInput, PromptBundle } from '@novel/prompt-kit';
import { buildContext } from '../context/assembler';
import type { ContextManifest, ContextSources, ContextWarning } from '../context/types';
import { checkChapterRules } from '../check/rule-checker';
import type { ChapterRuleContext, RuleReport } from '../check/types';
import type { ChatGateway, ChatMessage, ChunkHandler } from '../gateway/types';
import { computeStyleMetrics, type StyleReport } from '../style/metrics';

export interface ChapterGenerationInput {
  readonly workId: string;
  readonly chapterId: string;
  readonly taskId: string;
  readonly unitKey: string;
  readonly context: ContextSources;
  readonly prompt: PromptAssembleInput;
  readonly gateway: ChatGateway;
  readonly ruleContext: ChapterRuleContext;
  readonly negativePhrases?: readonly string[];
  readonly onToken?: ChunkHandler;
  readonly modelId?: string | null;
  readonly mode?: 'byok' | 'platform' | null;
  readonly role?: 'memory' | 'writer' | 'auditor' | null;
  readonly costMicro?: bigint;
}

export interface ChapterGenerationResult {
  readonly generationId: string;
  readonly versionId: string;
  readonly versionNo: number;
  readonly chapter: ChapterRecord;
  readonly text: string;
  readonly contextManifest: ContextManifest;
  readonly contextWarnings: readonly ContextWarning[];
  readonly promptBundle: PromptBundle;
  readonly style: StyleReport;
  readonly rules: RuleReport;
  readonly durationMs: number;
}

function messagesFromBundle(bundle: PromptBundle): ChatMessage[] {
  const stable = bundle.segments
    .filter((segment) => segment.stable)
    .map((segment) => bundle.text.slice(segment.textStart, segment.textEnd))
    .join('\n\n');
  const dynamic = bundle.segments
    .filter((segment) => !segment.stable)
    .map((segment) => bundle.text.slice(segment.textStart, segment.textEnd))
    .join('\n\n');

  const messages: ChatMessage[] = [];
  if (stable !== '') messages.push({ role: 'system', content: stable });
  if (dynamic !== '') messages.push({ role: 'user', content: dynamic });
  if (messages.length === 0) messages.push({ role: 'user', content: bundle.text });
  return messages;
}

/**
 * 生成一章并落库。上下文/提示词/模型/校验任一步失败都会抛错；
 * 章边界事务保证不会留下半成品版本。
 */
export async function generateChapter(
  storage: RepositorySet,
  input: ChapterGenerationInput,
): Promise<ChapterGenerationResult> {
  const startedAt = Date.now();
  const context = buildContext(input.context);
  const promptBundle = assemblePrompt(input.prompt);

  const generation = await storage.generations.create({
    workId: input.workId,
    chapterId: input.chapterId,
    kind: 'chapter',
    role: input.role ?? 'writer',
    taskId: input.taskId,
    mode: input.mode ?? null,
  });

  let committed = false;
  try {
    const chat = await input.gateway.streamChat(
      { messages: messagesFromBundle(promptBundle) },
      input.onToken,
    );

    const style = computeStyleMetrics(chat.text, {
      negativePhrases: input.negativePhrases ?? [],
    });
    const rules = checkChapterRules(chat.text, input.ruleContext);

    const chapter = await storage.chapters.getById(input.chapterId);
    if (chapter === null) throw new Error(`章节不存在：${input.chapterId}`);

    const commit = await storage.uow.run((tx) =>
      storage.chapters.commitChapter(tx, {
        workId: input.workId,
        chapterId: input.chapterId,
        expectedChapterRowVersion: chapter.rowVersion,
        body: chat.text,
        origin: 'ai',
        generationId: generation.id,
        taskId: input.taskId,
        unitKey: input.unitKey,
        usage: {
          modelId: input.modelId ?? null,
          mode: input.mode ?? null,
          role: input.role ?? 'writer',
          tokensIn: chat.usage.tokensIn > 0 ? chat.usage.tokensIn : promptBundle.tokens,
          tokensOut: chat.usage.tokensOut,
          costMicro: input.costMicro ?? 0n,
        },
      }),
    );
    committed = true;
    await storage.generations.finish(generation.id, 'completed');

    return {
      generationId: generation.id,
      versionId: commit.versionId,
      versionNo: commit.versionNo,
      chapter: commit.chapter,
      text: chat.text,
      contextManifest: context.manifest,
      contextWarnings: context.warnings,
      promptBundle,
      style,
      rules,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    if (!committed) {
      await storage.generations.finish(generation.id, 'failed').catch(() => undefined);
    }
    throw error;
  }
}

export class ChapterGenerator {
  constructor(private readonly storage: RepositorySet) {}

  generate(input: ChapterGenerationInput): Promise<ChapterGenerationResult> {
    return generateChapter(this.storage, input);
  }
}
