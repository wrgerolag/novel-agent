/**
 * 大纲生成的单一执行内核（候选 / 修订 / 展开三条链共用）。
 *
 * 为什么要收：这三条链此前各写各的——同一段「渲染 system → streamChat → 解析 JSON →
 * 校验 → 落候选」抄了三遍，差异只有模板变量、温度、`minL2Chapters`。后果不是难看：
 * 校验口径、重试纪律、计费、取消、失效判定每改一次都要在三处各改一边，
 * 漏一处就是「候选会重试而修订不会」「主笔计费而大纲不计费」这类分裂。
 *
 * 分工边界：
 * - 本模块只管**一次大纲产出**（含重试与 JSON 纪律提示）；
 * - 批次/任务的记账（`createOutlineCandidateBatch`、`tasks.create`、`expireOutlineCandidateBatches`）
 *   留在运行时，因为三种模式的 `source` 溯源字段本来就不一样；
 * - 「说什么话」（用户消息的措辞）由各模式自己给（`userContentForAttempt`），
 *   内核只负责「第几次、上次错在哪」这两个信息传进去。
 *
 * 重试纪律此前只有候选路径有（本地小模型漏字段 / 坏 JSON 重问一次通常就对了），
 * 现在修订与展开也走同一条：它们面对的是同一个模型、同一类失误，没有理由只让一条链受益。
 */
'use strict';

import type { ChatGateway, ChatResult } from '@novel/ai-engine';
import type { ChatSampling } from '@novel/shared-types';
import { renderDataBlock, renderTemplate, wrapDataVars } from '@novel/prompt-kit';
import {
  candidateMaxTokens,
  parseOutlineCandidateOutput,
  validateOutlineCandidate,
  type OutlineLevel,
} from './outline-candidates';
import type { OutlineChapterInput } from '@novel/storage';
import { callModel } from '../ai/model-call';

/** 上下文段的产出物（由运行时的 `buildOutlineCandidateContext` 准备好再传进来）。 */
export interface OutlineContextParts {
  readonly referenceDigest: string;
  readonly referenceExcerpts: string;
  readonly parentOutline: string;
  readonly chapterCount: number;
  readonly archiveIds: readonly string[];
  readonly passageRefIds: readonly string[];
  /** 续写硬约束块；非续写作品为空串。 */
  readonly sequelBlock: string;
  /** 仿写方案块；没选过方案时为空串。 */
  readonly fusionBlock: string;
  /**
   * 查资料简报块（FR-24）：作品开关开且存在已采纳批时由运行时产出，否则空串。
   * 与 sequel/fusion 块同模式追加在 system 末尾——不走模板变量：
   * `strict:false` 下旧模板没有 `{{researchBrief}}` 占位符时会原样回显，追加则任何模板版本都稳定。
   */
  readonly researchBrief?: string;
  /** 本次输出的最小合法章号（= 已有正文最大章号 + 1）。 */
  readonly minChapterNo: number;
  /**
   * 范围硬约束块（2026-11-06）：告诉模型「本批是全书第几到第几章、全书规划多少章」。
   * 追加在 system 末尾，模板改不掉——否则 10 章纲会在第 10 章写大结局，字数目标落空。
   */
  readonly rangeBlock?: string;
  /** 全书规划章数（L1 卷界优先，缺失时按目标字数折算）；未知为 null。 */
  readonly totalChapters?: number | null;
  /** 全书目标字数（works.target_length）；未知为 null。 */
  readonly lengthTarget?: number | null;
}

export interface GeneratedOutline {
  readonly payload: Record<string, unknown> | null;
  readonly chapters: readonly OutlineChapterInput[];
  readonly warnings: readonly string[];
}

/**
 * 值得重问一次的失误：漏字段、截断、坏 JSON——都是「这次没听话」，不是服务不通。
 *
 * 两种 JSON 失败要分开看，解析器给的是两句话：
 * · `模型输出不是合法 JSON：…` —— 语法错了；
 * · `模型输出不是 JSON 对象` —— 输出里根本没有闭合的对象（模型写一半就停 / 只有散文），
 *   这一句原来不在重试名单里，等于「模型半途而废」这种最常见的失误反而不再问一次。
 */
const RETRYABLE_FAILURE =
  /截断|缺少字段|不是合法 JSON|不是 JSON 对象|必须十个字段齐全|只填 volumes|规模不足|当成了全书结尾/u;

/** 重问时把「上一次缺了哪几个字段」单独点名（小模型重问容易再漏同一批）。 */
export function missingFieldsHint(lastFailure: string): string {
  return /缺少字段：([a-zA-Z][a-zA-Z0-9, ]*)/u.exec(lastFailure)?.[1]?.trim() ?? '';
}

/** 各层级的 JSON 纪律一句话；候选/修订/展开重问时共用，不再各写一份。 */
export function levelShapeHint(level: OutlineLevel): string {
  if (level === 'L0') {
    return 'payload 必须十个字段齐全（genre/theme/centralConflict/ending/pov/pacing/lengthTarget/mainCharacters/worldHook/sellingPoint），缺一不可，chapters 必须是 []；';
  }
  if (level === 'L1') {
    return 'payload 只填 volumes（每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal），chapters 必须是 []；';
  }
  return 'payload 按本级字段填写，chapters 只允许 L2 有内容；';
}

/**
 * 本批是不是「全书最后一段」——只有最后一段才允许写结局。
 *
 * 全书章数未知时按「不是最后一段」处理：宁可让模型按段写、留钩子，
 * 也不要它拿 10 章就把 80 万字的书收掉（那正是字数目标落空的直接原因）。
 */
export function forbidFinaleOf(
  level: OutlineLevel,
  context: Pick<OutlineContextParts, 'minChapterNo' | 'chapterCount' | 'totalChapters'>,
): boolean {
  if (level !== 'L2') return false;
  const endNo = context.minChapterNo + context.chapterCount - 1;
  const total = context.totalChapters ?? null;
  if (total === null || total <= 0) return true;
  return endNo < total;
}

/**
 * system 正文 = 模板渲染 + 续写块 + 仿写块 + 范围硬约束块。`strict:false` 的语义是「缺的变量原样留着」。
 *
 * P1-4：模板变量里的数据类变量（用户提示词 / 参考书档案 / 片段 / 上级大纲）先套围栏再渲染——
 * 大纲链是**唯一**把参考资料放进 system 的路径，参考书原句里的祈使句在这里最容易被当规则执行。
 * `rangeBlock` 不打围栏：它是范围硬约束（规则），不是资料。
 */
export function renderOutlineSystem(  templateContent: string,
  vars: Readonly<Record<string, string | number | boolean | null>>,
  context: OutlineContextParts,
): string {
  // 空简报不产出任何字符（连空行都不加）：缺省时追加序列必须与改动前逐字一致。
  const researchBlock =
    context.researchBrief === undefined ? '' : renderDataBlock('研究简报', context.researchBrief);
  return (
    renderTemplate(templateContent, wrapDataVars(vars), { strict: false }) +
    context.sequelBlock +
    context.fusionBlock +
    (researchBlock === '' ? '' : `\n\n${researchBlock}`) +
    // 范围硬约束保持在最末尾：它是「本批是全书哪一段」的边界，不能被其他块挤开
    (context.rangeBlock ?? '')
  );
}

export interface GenerateOutlineInput {
  readonly gateway: ChatGateway;
  readonly sampling?: ChatSampling;
  readonly level: OutlineLevel;
  readonly context: OutlineContextParts;
  readonly systemContent: string;
  /** 由调用方按「第几次尝试 + 上一次的失败原因」措辞；内核只负责传这两个信息。 */
  readonly userContentForAttempt: (attempt: number, lastFailure: string) => string;
  /** 重问时通常要压温度：JSON 纪律比文采重要。 */
  readonly temperatureForAttempt?: (attempt: number) => number;
  readonly maxTokensCeiling?: number;
  /** L2 章数下限：候选允许 1 章（局部修订），展开要求至少 3 章。 */
  readonly minL2Chapters?: number;
  /** L2 分批的章号上界：越界说明模型在提前写下一批（分批生成时由调用方给）。 */
  readonly maxChapterNo?: number;
  /**
   * 明确指定本批是否禁止写结局。
   *
   * 默认由 `forbidFinaleOf(level, context)` 推：`context.minChapterNo + chapterCount - 1` 是不是全书末章。
   * 分批改纲（S-05）不能这么推——它把**整段基线**当上下文（`minChapterNo` 仍是全书起点），
   * 按「起点+章数」算出来的末尾永远是全书末尾，每一批都会被放行写结局。
   * 所以分批时由调用方按本批的 endNo 直接判定。
   */
  readonly forbidFinale?: boolean;
  /** 最多尝试次数（默认 2：一次正常 + 一次重问）。 */
  readonly attempts?: number;
  /**
   * 调用侧挂钩：场景名（进事件）、取消判定与计量。
   * 三条大纲链此前都不写 `usage_ledger`、都不看取消——成本看板对它们是瞎的，
   * 任务取消后它们照样把这一轮烧完。统一从 `callModel` 走。
   */
  readonly scene?: string;
  readonly timeoutMs?: number;
  readonly isCancelled?: () => Promise<boolean>;
  readonly recordUsage?: (usage: {
    readonly tokensIn: number;
    readonly tokensOut: number;
    readonly cacheHitInputTokens: number;
  }) => Promise<void>;
  readonly onEvent?: (event: {
    readonly level: 'info' | 'warn' | 'error';
    readonly message: string;
    readonly detail?: Record<string, unknown>;
  }) => void;
}

/**
 * 一次大纲产出：渲染好的 system + 调用方措辞的 user → 解析 → 校验 → 合格为止。
 * 全部尝试都失败时抛出最后一次的失败原因（由调用方决定是整批失败还是记进 failures）。
 */
export async function generateOutline(input: GenerateOutlineInput): Promise<GeneratedOutline> {
  const baseTokens = candidateMaxTokens(input.level, input.maxTokensCeiling ?? 32_000);
  const attempts = input.attempts ?? 2;
  let lastFailure = '';

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // 截断后重试自动加预算（×2，硬顶 24k）：同参数重试必然在同一处截断（2026-11-09）。
    const maxTokens = attempt === 0 ? baseTokens : Math.min(baseTokens * 2, 24_000);
    try {
      const result: ChatResult = await callModel(
        input.gateway,
        {
          messages: [
            { role: 'system', content: input.systemContent },
            { role: 'user', content: input.userContentForAttempt(attempt, lastFailure) },
          ],
          temperature:
            input.temperatureForAttempt === undefined ? 0.5 : input.temperatureForAttempt(attempt),
          maxTokens,
          ...(input.sampling === undefined ? {} : { sampling: input.sampling }),
        },
        {
          scene: input.scene ?? `outline_generate_${input.level}`,
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...(input.isCancelled === undefined ? {} : { isCancelled: input.isCancelled }),
          ...(input.recordUsage === undefined ? {} : { recordUsage: input.recordUsage }),
          ...(input.onEvent === undefined ? {} : { onEvent: input.onEvent }),
        },
      );
      const parsed = parseOutlineCandidateOutput(result.text, {
        finishReason: result.finishReason,
        maxTokens,
      });
      const invalid = validateOutlineCandidate(input.level, parsed.payload, parsed.chapters, {
        ...(input.minL2Chapters === undefined ? {} : { minL2Chapters: input.minL2Chapters }),
        minChapterNo: input.context.minChapterNo,
        // 只有「这一批不是全书最后一段」时才禁止结局；最后一批当然要收得干净。
        forbidFinale: input.forbidFinale ?? forbidFinaleOf(input.level, input.context),
        lengthTarget: input.context.lengthTarget ?? null,
        ...(input.maxChapterNo === undefined ? {} : { maxChapterNo: input.maxChapterNo }),
      });
      if (invalid !== null) throw new Error(invalid);
      return {
        payload: parsed.payload,
        chapters: parsed.chapters,
        warnings: parsed.warnings,
      };
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
      // 网络/超时类的失败重问只会更慢，不值得再来一次
      if (attempt + 1 >= attempts || !RETRYABLE_FAILURE.test(lastFailure)) break;
    }
  }
  throw new Error(lastFailure === '' ? '大纲生成失败（未产出候选）' : lastFailure);
}
