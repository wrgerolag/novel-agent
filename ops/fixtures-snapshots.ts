/**
 * S1-QA-04 ⑥：manifest / PromptBundle 基线快照（确定的 3+3 场景）。
 *
 * 这些快照是**回归基线**（由当前装配器生成后冻结），不是文风黄金值；
 * 文风黄金值由 `ops/fixtures-style.ts` 独立实现产出（不复用被测 StyleChecker）。
 *
 * 用法：`pnpm fixtures:snapshots`
 */
'use strict';

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { buildContext } from '../packages/ai-engine/src/context/assembler';
import type { ContextItem, ContextSources } from '../packages/ai-engine/src/context/types';
import { assemblePrompt } from '../packages/prompt-kit/src/assembler/assembler';
import type { PromptAssembleInput } from '../packages/prompt-kit/src/assembler/assembler';

function item(id: string, tokens: number, content = id): ContextItem {
  return { id, content, tokens };
}

function items(prefix: string, count: number, tokens: number): ContextItem[] {
  return Array.from({ length: count }, (_, index) => item(`${prefix}-${String(index)}`, tokens));
}

function baseContext(overrides: Partial<ContextSources> = {}): ContextSources {
  return {
    modelWindow: 128_000,
    bible: items('bible', 4, 5_000),
    outline: items('outline', 2, 4_000),
    constraint: { hash: 'cb_snapshot_1', items: items('constraint', 3, 1_000) },
    summaryDetail: items('summary', 5, 3_000),
    summaryVolume: item('volume', 5_000),
    recall: items('recall', 8, 1_500),
    reference: items('reference', 12, 800),
    samples: items('sample', 3, 1_500),
    promptCore: items('prompt', 2, 2_000),
    sourceIds: {
      bible: 'bible-v1',
      outline: 'outline-v1',
      summary: 'summary-v1',
      reference: 'ref-v1',
      prompt: 'prompt-v1',
      sample: 'sample-v1',
    },
    ...overrides,
  };
}

const CHAPTER_LAYERS = (chapterNo: number) =>
  ({
    L1: { versionId: 'builtin-l1-v1', content: '你是小说主笔，只写当前章节。' },
    L2: { versionId: 'builtin-l2-v1', content: '风格：短句为主，少用抽象词。' },
    L5: { versionId: 'builtin-l5-v1', content: '负面清单：避免套话、总结句与模板比喻。' },
    L3: { versionId: 'sample-v1', content: '样本：雨落在瓦上，他把信收进袖中。' },
    L4: {
      versionId: 'builtin-l4-chapter-v1',
      content: `任务：写第 ${String(chapterNo)} 章，目标 3000 字。`,
    },
  }) satisfies PromptAssembleInput['layers'];

const PROMPT_BUNDLES: readonly { id: string; input: PromptAssembleInput }[] = [
  {
    id: 'prompt-chapter-01',
    input: {
      taskKind: 'chapter_draft',
      layers: CHAPTER_LAYERS(1),
      vars: { chapterNo: 1, wordTarget: 3000 },
      budget: { window: 128_000, reservedTokens: 10_000 },
    },
  },
  {
    id: 'prompt-chapter-02',
    input: {
      taskKind: 'chapter_draft',
      layers: CHAPTER_LAYERS(2),
      vars: { chapterNo: 2, wordTarget: 3000 },
      budget: { window: 128_000, reservedTokens: 10_000 },
    },
  },
  {
    id: 'prompt-outline-01',
    input: {
      taskKind: 'outline',
      layers: {
        ...CHAPTER_LAYERS(1),
        L4: {
          versionId: 'builtin-l4-outline-v1',
          content: '任务：生成第 1 章章纲，六字段齐全。',
        },
      },
      vars: { chapterNo: 1 },
      budget: { window: 128_000, reservedTokens: 10_000 },
    },
  },
];

async function main(): Promise<void> {
  const dir = resolve('fixtures/snapshots');
  await mkdir(dir, { recursive: true });

  const manifests = [
    { id: 'manifest-normal', sources: baseContext() },
    {
      id: 'manifest-trimmed',
      sources: baseContext({
        reference: items('reference', 12, 3_000),
        samples: items('sample', 3, 3_000),
        recall: items('recall', 8, 3_000),
        summaryDetail: items('summary', 5, 6_000),
      }),
    },
    {
      id: 'manifest-memory-degraded',
      sources: baseContext({
        constraint: { items: [], memoryDegraded: true, memoryModel: 'qwen-long' },
      }),
    },
  ];

  for (const entry of manifests) {
    const result = buildContext(entry.sources);
    await writeFile(
      resolve(dir, `${entry.id}.json`),
      `${JSON.stringify({ id: entry.id, manifest: result.manifest, warnings: result.warnings }, null, 2)}\n`,
      'utf8',
    );
  }

  for (const entry of PROMPT_BUNDLES) {
    const bundle = assemblePrompt(entry.input);
    await writeFile(
      resolve(dir, `${entry.id}.json`),
      `${JSON.stringify({ id: entry.id, bundle }, null, 2)}\n`,
      'utf8',
    );
  }

  console.log(`写入 ${String(manifests.length)} 份 manifest + ${String(PROMPT_BUNDLES.length)} 份 PromptBundle 到 ${dir}`);
  console.log('提示：prompt-chapter-01/02 的 cachePrefixHash 应相同（稳定前缀未变）。');
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
