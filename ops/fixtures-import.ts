/**
 * QA-04 ⑤：生成半成品导入数据集（20 章 / 约 15 万字 / 12 处人工植入矛盾）。
 *
 * 固定 seed 的模板生成，可重复哈希；大文件不入库，gold.json 入库。
 * 运行：`pnpm fixtures:import`
 */
'use strict';

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { generateManuscriptFixture } from '@novel/ai-engine';

async function main(): Promise<void> {
  const outDir = resolve('fixtures/imports');
  await mkdir(outDir, { recursive: true });

  const withHeadings = generateManuscriptFixture();
  const withoutHeadings = generateManuscriptFixture({ withHeadings: false });
  await writeFile(resolve(outDir, 'manuscript-20ch.txt'), withHeadings.text, 'utf8');
  await writeFile(resolve(outDir, 'manuscript-no-headings.txt'), withoutHeadings.text, 'utf8');
  await writeFile(
    resolve(outDir, 'gold.json'),
    `${JSON.stringify(
      {
        generator: 'packages/ai-engine/src/import/fixture.ts',
        seed: 'fixed-template-v1',
        withHeadings: {
          file: 'manuscript-20ch.txt',
          chapterCount: withHeadings.gold.chapterCount,
          wordCount: withHeadings.gold.wordCount,
        },
        withoutHeadings: {
          file: 'manuscript-no-headings.txt',
          wordCount: withoutHeadings.gold.wordCount,
          expectedStrategy: 'char_count',
          expectedChapters: Math.ceil(withoutHeadings.text.length / 3000),
        },
        contradictions: withHeadings.gold.contradictions,
        note: '12 处矛盾均可用 detectManuscriptContradictions 确定性检出；文本为原创模板生成，不含版权语料。',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  console.log(
    `fixtures/imports: ${String(withHeadings.gold.chapterCount)} 章 / ${String(withHeadings.gold.wordCount)} 字 / ${String(withHeadings.gold.contradictions.length)} 处矛盾`,
  );
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
