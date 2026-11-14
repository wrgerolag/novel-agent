/**
 * 参考书入库流水线（P1-C C3：从 `authoring/runtime.ts` 的 ref_parse 任务体搬出）。
 *
 * 一本书从「已上传文件」到「可检索」要过四道关，每道的失败语义**故意不同**：
 * 1. 解析失败 → markFailed + 任务失败（书不可用，必须重试解析）；
 * 2. 字数超限 → markFailed(E_REF_TOO_LARGE) + 任务失败（明确告诉作者差多少）；
 * 3. 无可用嵌入提供者 → **只告警不失败**——书本身解析成功，只是没有向量；
 *    检索会静默降级成词法+实体，UI 靠「已解析 · 未向量化」状态把这件事摆出来（P0-B），
 *    这里若也标 failed 反而会把一本能用的书整个藏掉；
 * 4. 向量生成失败 → markFailed(E_REF_EMBED_FAILED) + 重抛——**绝不能把书留在 ready**：
 *    UI 显示可用、检索却拿不到它的向量，比明着失败更糟；
 * 5. 画像失败 → 只告警（推荐层降级，不影响主链路）。
 *
 * 依赖全部显式传入，上述分支语义可逐条单测。
 */
'use strict';

import type { EmbeddingProvider } from '@novel/ai-engine';

/** 单本参考书的字数上限（超限明确拒绝，不做静默截断）。 */
export const MAX_REF_WORDS = 1_000_000;

export interface RefIngestContext {
  readonly workId: string;
  readonly refId: string;
  readonly filePath: string;
  readonly title: string;
}

/** 与 `importReferenceBook` 的 ImportOutcome 同形状（ok=false 时 code/message 必有）。 */
export type RefImportOutcome =
  | { readonly ok: true; readonly wordCount: number }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface RefIngestDeps {
  readonly importBook: (input: {
    readonly workId: string;
    readonly filePath: string;
    readonly refId: string;
    readonly title?: string;
  }) => Promise<RefImportOutcome>;
  readonly markFailed: (refId: string, code: string, message: string) => Promise<unknown>;
  readonly resolveProvider: () => Promise<EmbeddingProvider | null>;
  readonly embedChunks: (refId: string, provider: EmbeddingProvider) => Promise<{ readonly tokensIn: number }>;
  readonly recordUsage: (workId: string, tokensIn: number) => Promise<unknown>;
  readonly buildProfile: (refId: string, provider: EmbeddingProvider) => Promise<{ readonly status: string }>;
  readonly warn: (message: string, meta?: Record<string, unknown>) => void;
}

export async function runRefIngest(context: RefIngestContext, deps: RefIngestDeps): Promise<void> {
  const { workId, refId, filePath } = context;
  const outcome = await deps.importBook({
    workId,
    filePath,
    refId,
    ...(context.title === '' ? {} : { title: context.title }),
  });
  if (!outcome.ok) {
    await deps.markFailed(refId, outcome.code, outcome.message);
    throw new Error(`${outcome.code}: ${outcome.message}`);
  }
  if (outcome.wordCount > MAX_REF_WORDS) {
    await deps.markFailed(
      refId,
      'E_REF_TOO_LARGE',
      `单本超过 ${String(MAX_REF_WORDS)} 字（当前 ${String(outcome.wordCount)} 字）`,
    );
    throw new Error(`E_LIMIT_EXCEEDED: 单本超过 ${String(MAX_REF_WORDS)} 字`);
  }
  const provider = await deps.resolveProvider();
  if (provider === null) {
    // 不静默：书标成 ready 但库里没有它的向量，后续检索只能走词法+实体
    deps.warn(`参考书 ${refId} 解析完成但未生成向量（无可用嵌入模型或维度不符）`);
    return;
  }
  try {
    const embedded = await deps.embedChunks(refId, provider);
    if (embedded.tokensIn > 0) {
      await deps.recordUsage(workId, embedded.tokensIn).catch(() => undefined);
    }
  } catch (error) {
    // 解析本身成功但向量失败：不能把书留在 ready —— 否则 UI 显示可用，
    // 检索却静默降级成词法+实体。标 failed 让人能看见并重试解析。
    await deps
      .markFailed(refId, 'E_REF_EMBED_FAILED', `解析完成但向量生成失败：${(error as Error).message}`)
      .catch(() => undefined);
    throw error;
  }
  // 画像：分块向量生成成功后顺手建（一条 ~3000 字文本的嵌入，相对整本书可忽略）。
  // 失败只降级：画像缺失只影响推荐层，绝不能让解析任务标 failed。
  try {
    const profileOutcome = await deps.buildProfile(refId, provider);
    if (profileOutcome.status !== 'built' && profileOutcome.status !== 'unchanged') {
      deps.warn(`参考书 ${refId} 画像未建立：${profileOutcome.status}`);
    }
  } catch (profileError) {
    deps.warn(`参考书 ${refId} 画像构建失败（推荐层降级）`, {
      err: profileError instanceof Error ? profileError.message : String(profileError),
    });
  }
}
