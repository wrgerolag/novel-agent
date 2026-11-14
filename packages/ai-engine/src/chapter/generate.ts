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
import { WORD_COUNT_UNIT_VERSION, type ChatSampling } from '@novel/shared-types';
import { assemblePrompt } from '@novel/prompt-kit';
import type { PromptAssembleInput, PromptBundle } from '@novel/prompt-kit';
import { buildContext, CONTEXT_SECTION_LABELS, ContextAssemblerError } from '../context/assembler';
import { estimateTokens, DEFAULT_TOKEN_RATIO } from '../context/token-estimator';
import type {
  ContextManifest,
  ContextPart,
  ContextSources,
  ContextWarning,
} from '../context/types';
import { checkChapterRules } from '../check/rule-checker';
import type { ChapterRuleContext, RuleReport } from '../check/types';
import type { ChatGateway, ChatMessage, ChunkHandler } from '../gateway/types';
import { computeStyleMetrics, type StyleReport } from '../style/metrics';
import { computeCostMicro, type PriceRule } from '../meter/pricing';

export interface GenerationReadyInfo {
  readonly generationId: string;
  readonly contextManifest: ContextManifest;
  readonly contextWarnings: readonly ContextWarning[];
  readonly promptBundle: PromptBundle;
}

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
  /** S1-API-02：由调用方先建 generation（幂等键/SSE meta 需要），本链路不再新建。 */
  readonly generationId?: string;
  /**
   * 源稿冻结（PRD FR-09 v1.3）：发起生成时的 current_version_id。
   * 完成时若章节当前版本已变 → 结果落 pending 版本，不覆盖当前正文。
   */
  readonly baseVersionId?: string | null;
  /** 上下文/提示词装配完成后、调用模型前触发（用于 SSE meta 与落元数据）。 */
  readonly onGenerationReady?: (info: GenerationReadyInfo) => void | Promise<void>;
  readonly modelId?: string | null;
  readonly mode?: 'byok' | 'platform' | null;
  readonly role?: 'memory' | 'writer' | 'auditor' | null;
  readonly costMicro?: bigint;
  /**
   * 价目（S2-API-02）：传了就按 `tokens × 单价 × 峰谷倍率` 计费；
   * 不传则沿用 `costMicro`（无价目表时只记 token，PRD 13.2）。
   */
  readonly price?: PriceRule | null;
  /** 计价时点（决定峰谷窗口）；缺省 now。 */
  readonly pricedAt?: Date;
  /**
   * 实际使用的模型（故障切换后由网关回填）：在 `streamChat` 返回后调用。
   * 不传则用静态 `modelId`（S1 行为）。
   */
  readonly currentModelId?: () => string | null;
  readonly currentMode?: () => 'byok' | 'platform' | null;
  /** 按模型取价（切换后价格可能不同）；优先于 `price`。 */
  readonly priceResolver?: (modelId: string | null) => PriceRule | null;
  /** 采样温度（S2-AI-02 按模型校准；不传用网关默认）。 */
  readonly temperature?: number;
  /** 采样旋钮（来自「主笔」路由参数）：本机模型的复读与思考开关全靠这里。 */
  readonly sampling?: ChatSampling;
  /**
   * 输出预算（token），直接作为请求的 `max_tokens`。
   * 与上下文 `outputReserveTokens` 同值：不显式发的话，模型的输出只受服务端窗口约束，
   * 而预留只是「算账」不是「限流」，超出的部分会被服务端硬切（`finish_reason=length`）。
   */
  readonly maxTokens?: number;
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
  /** 实际使用的模型（EX-04 切换后与发起时不同）。 */
  readonly usedModelId: string | null;
  readonly usedMode: 'byok' | 'platform' | null;
  /** 源稿在生成期间被修改：版本落 pending，未覆盖当前正文。 */
  readonly stale: boolean;
  readonly staleReason: string | null;
  /** 上游给的结束原因（`stop` 写完 / `length` 被输出上限切断 / 厂商标差异）。 */
  readonly finishReason: string | null;
  /** `finish_reason=length`：正文是半章，照提交但不能当完稿。 */
  readonly truncated: boolean;
  /** 思考块字符数（正文为空时用于区分「没答」与「答案躲在思考块里」）。 */
  readonly reasoningChars: number;
}

/**
 * 上下文段 → 发送正文。
 *
 * `output_reserve` 是预留位不是内容，跳过；`prompt` 段与 `output_reserve` 同类——
 * 它只是为了让预算表看见「提示词占了窗口的多少」而登记的计量段，
 * 正文由 `messagesFromBundle` 按 prompt-kit 的分层拼进 messages；
 * 这里再拼一次就是整份提示词重复发送。
 */
function contextBlock(parts: readonly ContextPart[]): string {
  return parts
    .filter((part) => part.kind !== 'output_reserve' && part.kind !== 'prompt' && part.content.trim() !== '')
    .slice()
    .sort((a, b) => a.priority - b.priority)
    .map((part) => `【${CONTEXT_SECTION_LABELS[part.kind] ?? part.kind}】\n${part.content}`)
    .join('\n\n');
}

function messagesFromBundle(bundle: PromptBundle, parts: readonly ContextPart[]): ChatMessage[] {
  const stable = bundle.segments
    .filter((segment) => segment.stable)
    .map((segment) => bundle.text.slice(segment.textStart, segment.textEnd))
    .join('\n\n');
  const dynamic = bundle.segments
    .filter((segment) => !segment.stable)
    .map((segment) => bundle.text.slice(segment.textStart, segment.textEnd))
    .join('\n\n');
  // 上下文接在稳定层之后、任务层之前：稳定前缀不变，前缀缓存命中率不受影响。
  const context = contextBlock(parts);
  const userContent = context === '' ? dynamic : dynamic === '' ? context : `${context}\n\n${dynamic}`;

  const messages: ChatMessage[] = [];
  if (stable !== '') messages.push({ role: 'system', content: stable });
  if (userContent !== '') messages.push({ role: 'user', content: userContent });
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

  let context: ReturnType<typeof buildContext>;
  let promptBundle: PromptBundle;
  let displayManifest: ContextManifest;
  try {
    /**
     * 提示词必须先进预算表，再算上下文。
     *
     * 此前生产链路固定传 `promptCore: []`，提示词（L1/L2/L4/L5，实测量级 2–4K token）
     * 完全在预算之外：组装器把可用额度几乎全分给上下文段，输出预留只剩 9%，
     * 24K 窗口下「上下文 + 提示词 + 输出上限」还会直接超窗。
     * 现在把装配好的提示词正文作为 prompt 段交给组装器——预算表本来就有这一档
     * （`BUDGET_SPECS.prompt`，受保护、不参与裁剪），只是从来没人喂它。
     * `messagesFromBundle` 会把 prompt 段从上下文里排除，提示词仍只经 bundle 发送一次。
     */
    promptBundle = assemblePrompt({
      ...input.prompt,
      // S-03：提示词与上下文必须用**同一把尺子**量 token（k 可来自模型能力表），
      // 否则同一份 bundle 在两份报告里数不一样，预算判断就成了各说各话。
      estimate: (text) => estimateTokens(text, input.context.k ?? DEFAULT_TOKEN_RATIO),
    });
    context = buildContext({
      ...input.context,
      promptCore: [{ id: 'prompt-bundle', content: promptBundle.text }],
    });
    // 兜底硬上限（modelWindow，不是 80% 软目标）：预算表之外还有调用方的输出上限，
    // 加上它仍超窗时宁可抛错也不让上游 400 或静默截断。
    const realInputTokens = context.manifest.inputTokens;
    const outputCap = input.maxTokens ?? 0;
    const realTotalTokens = realInputTokens + outputCap;
    const hardWindow = context.manifest.modelWindow;
    if (realTotalTokens > hardWindow) {
      throw new ContextAssemblerError(
        `真实发送量超窗：提示词与上下文 ${String(realInputTokens)} + 输出上限 ${String(outputCap)} = ${String(realTotalTokens)} > 模型窗口 ${String(hardWindow)}`,
        {
          requiredTokens: realTotalTokens,
          usableTokens: hardWindow,
          inputBudget: realInputTokens,
          protectedTokens: realInputTokens,
          trimmableTokens: 0,
          hints: [
            '提示词层不进上下文预算：缩短 L1/L2/L4/L5 模板，或换更大窗口的模型',
            '下调参考书/召回/摘要段条数，给提示词与输出腾出空间',
          ],
        },
      );
    }
    // 提示词已作为 prompt 段进预算表，manifest 就是最终口径——不再需要「展示补丁」。
    displayManifest = context.manifest;
  } catch (error) {
    // 新生成在装配失败时不建 generation（AI-07 验收）；调用方预建的 generation 必须收敛为 failed。
    if (input.generationId !== undefined) {
      await storage.generations.finish(input.generationId, 'failed').catch(() => undefined);
    }
    throw error;
  }

  const generationId =
    input.generationId ??
    (
      await storage.generations.create({
        workId: input.workId,
        chapterId: input.chapterId,
        kind: 'chapter',
        role: input.role ?? 'writer',
        taskId: input.taskId,
        mode: input.mode ?? null,
      })
    ).id;

  let committed = false;
  try {
    await input.onGenerationReady?.({
      generationId,
      contextManifest: displayManifest,
      contextWarnings: context.warnings,
      promptBundle,
    });
    const chat = await input.gateway.streamChat(
      {
        messages: messagesFromBundle(promptBundle, context.parts),
        ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        ...(input.sampling === undefined ? {} : { sampling: input.sampling }),
        ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
      },
      input.onToken,
    );

    const style = computeStyleMetrics(chat.text, {
      negativePhrases: input.negativePhrases ?? [],
    });
    const rules = checkChapterRules(chat.text, input.ruleContext);

    // 兜底估算必须含上下文段：上下文已进 messages，只算 promptBundle 会低估输入 token 与成本。
    const contextTokens = context.parts.reduce((sum, part) => sum + part.tokens, 0);
    const tokensIn = chat.usage.tokensIn > 0 ? chat.usage.tokensIn : promptBundle.tokens + contextTokens;
    // 不少 OpenAI 兼容端点（本机 Ollama/llama.cpp、部分代理）流式响应不带 usage 帧，
    // tokensOut 会是 0；直接写进 usage_ledger 就成了「这章免费」，成本看板与预算告警
    // 系统性偏小。输入侧早有估算兜底，输出侧对齐同一口径。
    const tokensOut =
      chat.usage.tokensOut > 0
        ? chat.usage.tokensOut
        : estimateTokens(chat.text, context.manifest.calibratedK);
    const usedModelId = input.currentModelId?.() ?? input.modelId ?? null;
    const usedMode = input.currentMode?.() ?? input.mode ?? null;
    const rule =
      input.priceResolver !== undefined
        ? input.priceResolver(usedModelId)
        : (input.price ?? null);
    const costMicro =
      rule === null
        ? (input.costMicro ?? 0n)
        : computeCostMicro({
            tokensIn,
            tokensOut,
            cacheHitInputTokens: chat.usage.cacheHitInputTokens ?? 0,
            rule,
            ...(input.pricedAt === undefined ? {} : { at: input.pricedAt }),
          });

    const chapter = await storage.chapters.getById(input.chapterId);
    if (chapter === null) throw new Error(`章节不存在：${input.chapterId}`);

    // 源稿冻结校验（PRD FR-09）：生成开始时的版本 ≠ 当前版本 → 结果只落 pending。
    const baseVersionId = input.baseVersionId ?? null;
    const stale = baseVersionId !== null && chapter.currentVersionId !== baseVersionId;
    const staleReason = stale ? 'E_SOURCE_CHANGED' : null;

    const commit = await storage.uow.run((tx) =>
      storage.chapters.commitChapter(tx, {
        workId: input.workId,
        chapterId: input.chapterId,
        expectedChapterRowVersion: chapter.rowVersion,
        body: chat.text,
        origin: 'ai',
        generationId,
        taskId: input.taskId,
        unitKey: input.unitKey,
        pending: stale,
        wordCountUnit: WORD_COUNT_UNIT_VERSION,
        usage: {
          modelId: usedModelId,
          mode: usedMode,
          role: input.role ?? 'writer',
          tokensIn,
          tokensOut,
          cacheHitInputTokens: chat.usage.cacheHitInputTokens ?? 0,
          cacheMissInputTokens: Math.max(0, tokensIn - (chat.usage.cacheHitInputTokens ?? 0)),
          costMicro,
        },
      }),
    );
    committed = true;
    await storage.generations.finish(generationId, 'completed');

    return {
      generationId,
      versionId: commit.versionId,
      versionNo: commit.versionNo,
      chapter: commit.chapter,
      text: chat.text,
      contextManifest: displayManifest,
      contextWarnings: context.warnings,
      promptBundle,
      style,
      rules,
      durationMs: Date.now() - startedAt,
      finishReason: chat.finishReason,
      // 输出上限耗尽（finish_reason=length）的章是「半章」：正文照提交（丢掉更贵），
      // 但不能当完整稿蒙混过去，所以带出 truncated 让调用方留痕并提示返修。
      truncated: chat.finishReason === 'length',
      reasoningChars: chat.reasoningChars ?? 0,
      usedModelId,
      usedMode,
      stale,
      staleReason,
    };
  } catch (error) {
    if (!committed) {
      await storage.generations.finish(generationId, 'failed').catch(() => undefined);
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
