/**
 * 参考书导入编排：**解析 → 切块 → 批量落库**（一本一次调用）。
 *
 * 三条决定成败的纪律：
 * 1. **先算 file_hash 再建行**：`UNIQUE(work_id, file_hash)` 是「同一本书重复导入」的唯一依据，
 *    反过来（先 insert 再 hash）会让并发导入撞 unique 而不是幂等返回；
 * 2. **写入用一个事务 + `SET LOCAL synchronous_commit = off`**：50 万字约 2–3 万块，一次 INSERT 一条会跑
 *    几十秒；`SET LOCAL` 只在**这个事务**内生效，事务结束自动还原（这里是在显式事务里，
 *    所以 `SET LOCAL` 是正确工具——与 GUC 在自动提交下的坑无关）；
 * 3. **单本失败必须被隔离**（EX-01）：任何解析错误都被收敛成 `ImportOutcome.ok=false` + code，
 *    绝不向上抛到会把整批作业打挂的地方。
 */

import { createHash } from 'node:crypto';
import { basename } from 'node:path';

import type { RefsRepository, UnitOfWork } from '@novel/storage';

import { asRefParseError, RefParseError, type RefErrorCode } from './errors';
import { parseBook, type RefFormat } from './parse-ref';

export interface ImportStorage {
  readonly refs: RefsRepository;
  readonly uow: UnitOfWork;
}

export interface ImportRefInput {
  readonly workId: string;
  /** 磁盘路径（本地应用，读文件是正常路径）。 */
  readonly filePath: string;
  readonly title?: string;
  readonly refId?: string;
  /** 关闭导入期 `synchronous_commit=off`（测试/排障时用；默认 false=开启优化）。 */
  readonly disableSyncCommitOff?: boolean;
  readonly batchSize?: number;
}

export type ImportOutcome =
  | {
      readonly ok: true;
      readonly refId: string;
      readonly format: RefFormat;
      readonly wordCount: number;
      readonly chapterCount: number;
      readonly chunkCount: number;
      readonly durationMs: number;
      readonly timings: {
        readonly extractMs: number;
        readonly chapterMs: number;
        readonly chunkMs: number;
        readonly writeMs: number;
      };
    }
  | {
      readonly ok: false;
      readonly refId: string | null;
      readonly code: RefErrorCode | 'E_REF_IO';
      readonly message: string;
      readonly durationMs: number;
    };

export function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 从路径推断格式（仅用于填列和内容协商；真正的判定在 parseBook 里按魔数进行）。 */
function guessFormat(filePath: string): RefFormat {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.docx')) return 'docx';
  if (lower.endsWith('.epub')) return 'epub';
  return 'txt';
}

export async function importReferenceBook(
  storage: ImportStorage,
  input: ImportRefInput,
): Promise<ImportOutcome> {
  const startedAt = Date.now();
  const { refs, uow } = storage;

  let bytes: Uint8Array;
  try {
    const { readFile } = await import('node:fs/promises');
    bytes = new Uint8Array(await readFile(input.filePath));
  } catch (error) {
    return {
      ok: false,
      refId: input.refId ?? null,
      code: 'E_REF_IO',
      message: `读取失败：${(error as Error).message}`,
      durationMs: Date.now() - startedAt,
    };
  }

  const fileHash = hashBytes(bytes);
  const title = input.title ?? basename(input.filePath);

  let refId = input.refId;
  try {
    if (refId === undefined) {
      // 书是库级资产：建行不看作品，file_hash 全库唯一 → 同一本书只存一份
      const ref = await refs.create({
        title,
        format: guessFormat(input.filePath),
        filePath: input.filePath,
        fileHash,
        sizeBytes: bytes.length,
      });
      refId = ref.id;
    }
    // 挂到作品上（幂等）：第二部作品导入同一本书时走这条，解析与嵌入都不重跑
    await refs.attach(input.workId, refId);

    const book = await parseBook({ bytes, filePath: input.filePath });

    const finalRefId = refId;
    const writeStart = Date.now();
    await uow.run(async (tx) => {
      if (input.disableSyncCommitOff !== true) {
        // 仅本事务生效，事务结束自动还原（不是「改会话」，故不会波及其它连接）
        await tx.executor.query('SET LOCAL synchronous_commit = off');
      }

      const chapters = await refs.upsertChapters(
        tx,
        finalRefId,
        book.chapters.map((chapter) => ({
          idx: chapter.idx,
          title: chapter.title,
          charStart: chapter.charStart,
          charEnd: chapter.charEnd,
          wordCount: chapter.wordCount,
          role: chapter.role ?? 'content',
        })),
        { batchSize: input.batchSize ?? 500 },
      );
      const chapterIdByIndex = new Map(chapters.map((row) => [row.idx, row.id]));

      await refs.upsertChunks(
        tx,
        finalRefId,
        book.chunks.map((chunk) => ({
          idx: chunk.idx,
          chapterId: chapterIdByIndex.get(chunk.chapterIdx) ?? '',
          body: chunk.body,
          charLen: chunk.charLen,
          tokenEst: chunk.tokenEst,
        })),
        { batchSize: input.batchSize ?? 500 },
      );

      // 旧内容兜底：本次章节数变少时删掉多余的（级联其分块）
      await refs.deleteChaptersFrom(tx, finalRefId, book.chapters.length);

      await refs.markReady(tx, finalRefId, {
        wordCount: book.wordCount,
        chapterCount: book.chapters.length,
      });
    });

    return {
      ok: true,
      refId,
      format: book.format,
      wordCount: book.wordCount,
      chapterCount: book.chapters.length,
      chunkCount: book.chunks.length,
      durationMs: Date.now() - startedAt,
      timings: {
        extractMs: book.timings.extractMs,
        chapterMs: book.timings.chapterMs,
        chunkMs: book.timings.chunkMs,
        writeMs: Date.now() - writeStart,
      },
    };
  } catch (rawError) {
    const error =
      rawError instanceof RefParseError ? rawError : asRefParseError(rawError, 'E_REF_IO');
    if (refId !== undefined) {
      // markFailed 走 pool：此时事务已回滚，不能复用 tx
      await refs.markFailed(refId, error.code, error.message).catch(() => undefined);
    }
    return {
      ok: false,
      refId: refId ?? null,
      code: error.code,
      message: error.message,
      durationMs: Date.now() - startedAt,
    };
  }
}
