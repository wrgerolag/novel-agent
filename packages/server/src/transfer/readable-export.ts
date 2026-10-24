/**
 * 可读全量导出（批次 7.4）：JSON + Markdown 结构包。
 *
 * 与加密 dump 的分工：
 * - dump 是「恢复用」的二进制快照（含内部 ID、账本、向量）；
 * - 本包是「不打算再用这个工具时」能直接读的版本：作品/档案/大纲/章节/里程碑版本/统计。
 *
 * 纪律：
 * - **不写任何内部 uuid / 生成 id / 模型 id**；
 * - 章节只导当前版本；历史只导里程碑（AI/导入/合并产物、当前版、被采纳版），
 *   不把每次自动保存都塞进包里；
 * - 中文文件名按章号排序，标题只用于可读性。
 */
'use strict';

import JSZip from 'jszip';

import type {
  ManuscriptChapterRecord,
  ManuscriptVersionRecord,
} from '@novel/storage';

export interface ReadableWork {
  readonly title: string;
  readonly genre: string | null;
  readonly status: string;
  readonly targetLength: number | null;
  readonly wordCount: number;
  readonly chapterCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReadableBible {
  readonly version: number;
  readonly characters: readonly Record<string, unknown>[];
  readonly world: readonly Record<string, unknown>[];
  readonly timeline: readonly Record<string, unknown>[];
  readonly foreshadows: readonly Record<string, unknown>[];
}

export interface ReadableArchive {
  readonly version: number;
  readonly sourceKind: string;
  readonly status: string;
  readonly plotSummary: string | null;
  readonly characters: readonly Record<string, unknown>[];
  readonly relations: readonly Record<string, unknown>[];
  readonly world: readonly Record<string, unknown>[];
  readonly style: Record<string, unknown> | null;
}

export interface ReadableOutline {
  readonly level: string;
  readonly version: number;
  readonly status: string;
  readonly payload: Record<string, unknown> | null;
  readonly chapters: readonly Record<string, unknown>[];
}

export interface ReadableExportInput {
  /** true = 导出全部历史版本（体积大）；默认只导里程碑。 */
  readonly allVersions?: boolean;
  readonly work: ReadableWork;
  readonly bible: ReadableBible | null;
  readonly archive: ReadableArchive | null;
  readonly outline: ReadableOutline | null;
  readonly chapters: readonly ManuscriptChapterRecord[];
  readonly versions: readonly ManuscriptVersionRecord[];
}

export interface BuiltReadableExport {
  readonly buffer: Buffer;
  readonly fileName: string;
}

function safeName(text: string, fallback: string): string {
  const cleaned = text.replace(/[\\/:*?"<>|\r\n]/gu, '_').trim();
  return cleaned === '' ? fallback : cleaned.slice(0, 60);
}

function chapterFile(chapter: ManuscriptChapterRecord): string {
  return `chapters/${String(chapter.chapterNo).padStart(4, '0')}-${safeName(chapter.title ?? '未命名', '未命名')}.md`;
}

function chapterMarkdown(chapter: ManuscriptChapterRecord): string {
  const title = `第 ${String(chapter.chapterNo)} 章 ${chapter.title ?? '未命名'}`;
  const meta = [`状态：${chapter.status}`, `字数：${String(chapter.wordCount)}`].join(' · ');
  return `# ${title}\n\n> ${meta}\n\n${chapter.body.trim()}\n`;
}

function versionFile(version: ManuscriptVersionRecord): string {
  return `versions/${String(version.chapterNo).padStart(4, '0')}-v${String(version.versionNo)}.md`;
}

function versionMarkdown(version: ManuscriptVersionRecord): string {
  return [
    `# 第 ${String(version.chapterNo)} 章 · 版本 ${String(version.versionNo)}`,
    '',
    `> 来源：${version.origin} · 状态：${version.state} · 字数：${String(version.wordCount)} · ${version.createdAt.toISOString()}`,
    '',
    version.body.trim(),
    '',
  ].join('\n');
}

function statsOf(chapters: readonly ManuscriptChapterRecord[]): Record<string, unknown> {
  const byVolume = new Map<number, { chapters: number; words: number }>();
  const byStatus: Record<string, number> = {};
  for (const chapter of chapters) {
    const bucket = byVolume.get(chapter.volumeNo) ?? { chapters: 0, words: 0 };
    bucket.chapters += 1;
    bucket.words += chapter.wordCount;
    byVolume.set(chapter.volumeNo, bucket);
    byStatus[chapter.status] = (byStatus[chapter.status] ?? 0) + 1;
  }
  return {
    chapterCount: chapters.length,
    wordCount: chapters.reduce((sum, chapter) => sum + chapter.wordCount, 0),
    byStatus,
    byVolume: [...byVolume.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([volumeNo, bucket]) => ({ volumeNo, ...bucket })),
  };
}

function readme(allVersions: boolean): string {
  return `# 可读全量导出

这是一个**给人读**的备份包，不是数据库快照。

## 目录

| 路径 | 内容 |
|---|---|
| \`work.json\` | 作品基本信息（书名/题材/状态/目标字数） |
| \`bible.json\` | 设定圣经（人物/世界观/时间线/伏笔） |
| \`archive.json\` | 档案（情节摘要/人物/关系/世界观/文风） |
| \`outline.json\` | 最新 L2 章纲（含章功能、信息增量、章末钩、目标字数） |
| \`chapters/0001-标题.md\` | 每章**当前版本**正文 |
| \`versions/index.json\` | 版本索引（${allVersions ? '全部历史版本' : '里程碑版本'}） |
| \`versions/0001-v2.md\` | ${allVersions ? '每个历史版本正文（含自动保存的中间稿）' : '里程碑版本正文（AI 产物 / 导入 / 合并 / 当前版 / 被采纳版）'} |
| \`stats.json\` | 按卷与状态的字数统计 |

## 说明

- 不包含任何内部 ID、数据库账本、向量索引；这些只存在于加密 dump 里。
- **不能**用它恢复到本工具；要完整恢复请使用「加密备份」。
- ${allVersions ? '本次导出**全部历史版本**，包含每次自动保存的中间稿，包体较大。' : '里程碑版本不等于全部历史：每次自动保存的中间稿不在这里，避免包体膨胀。'}
- Markdown 与 JSON 都是 UTF-8，任何编辑器都能打开。

导出时间：${new Date().toISOString()}
`;
}

export async function buildReadableExport(input: ReadableExportInput): Promise<BuiltReadableExport> {
  if (input.chapters.length === 0) throw new Error('没有可导出的章节');
  const zip = new JSZip();
  zip.file('README.md', readme(input.allVersions === true));
  zip.file('work.json', JSON.stringify(input.work, null, 2));
  zip.file('bible.json', JSON.stringify(input.bible, null, 2));
  zip.file('archive.json', JSON.stringify(input.archive, null, 2));
  zip.file('outline.json', JSON.stringify(input.outline, null, 2));
  zip.file('stats.json', JSON.stringify(statsOf(input.chapters), null, 2));
  zip.file(
    'versions/index.json',
    JSON.stringify(
      input.versions.map((version) => ({
        chapterNo: version.chapterNo,
        versionNo: version.versionNo,
        origin: version.origin,
        state: version.state,
        wordCount: version.wordCount,
        createdAt: version.createdAt.toISOString(),
        file: versionFile(version),
      })),
      null,
      2,
    ),
  );
  for (const chapter of input.chapters) zip.file(chapterFile(chapter), chapterMarkdown(chapter));
  for (const version of input.versions) zip.file(versionFile(version), versionMarkdown(version));
  return {
    buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    fileName: `${safeName(input.work.title, 'novel')}-可读备份.zip`,
  };
}
