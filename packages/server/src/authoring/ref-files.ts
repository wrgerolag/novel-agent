/**
 * 参考书文件名的可读化（内容寻址 + 书名）。
 *
 * 事实前提：书一直就存在本项目的数据目录里（`createRef` 会把上传的文件
 * 复制进 `<数据目录>/refs/library/`），问题是那份副本当初叫
 * `803760d5-….txt`——74 本 58 MB 的书在磁盘上互相认不出来，作者只能去查库。
 *
 * 这一层把「磁盘上的文件名」和「`refs.file_path`」一起改成
 * `书名-<内容哈希前8位>.<ext>`，并且：
 * - 默认 dry-run，只出计划不动文件；
 * - 改名前后都校哈希与字节数：对不上就改回原名并记账，宁可留下 UUID 名，
 *   也不能让 `file_path` 指向一个内容已经不是这本书的文件（重解析会读出别人的正文）；
 * - 目标名已被别的文件占着 → 不动，报冲突（同内容的重复导入会被 planRefTidy 归成同一目标，
 *   那属于「两本书要人看一眼」，不是脚本该猜的事）；
 * - 幂等：跑第二次时所有书都落在 `alreadyTidy`。
 */
'use strict';

import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { rename, stat } from 'node:fs/promises';
import { basename } from 'node:path';

import { planRefTidy, type RefTidyRow } from '@novel/shared-types';
import type { RefFileRecord } from '@novel/storage';

export async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });
  return hash.digest('hex');
}

export interface RefTidyStore {
  listRefFiles(): Promise<readonly RefFileRecord[]>;
  setRefFilePath(id: string, filePath: string): Promise<boolean>;
}

export interface RefTidyFs {
  rename(from: string, to: string): Promise<void>;
  stat(path: string): Promise<{ sizeBytes: number }>;
  exists(path: string): boolean;
  hash(path: string): Promise<string>;
}

const defaultFs: RefTidyFs = {
  rename: (from, to) => rename(from, to),
  stat: async (path) => ({ sizeBytes: (await stat(path)).size }),
  exists: (path) => existsSync(path),
  hash: (path) => hashFile(path),
};

export interface RefTidyReport {
  readonly apply: boolean;
  /** 计划要改/已改动的行（dry-run 时只给计划）。 */
  readonly renames: readonly RefTidyItem[];
  readonly alreadyTidy: readonly string[];
  /** 目标名撞车或格式不认识：一行都不动，等人处理。 */
  readonly conflicts: readonly { id: string; to: string; reason: string }[];
  /** 磁盘上找不到原文件（书只剩库里的记录）。 */
  readonly missing: readonly { id: string; path: string; reason: string }[];
  /** 执行期失败且已回滚到原名的行。 */
  readonly failed: readonly (RefTidyItem & { reason: string })[];
}

export interface RefTidyItem {
  readonly id: string;
  readonly from: string;
  readonly to: string;
}

function toPlanRows(rows: readonly RefFileRecord[]): readonly RefTidyRow[] {
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    filePath: row.filePath,
    fileHash: row.fileHash,
    format: row.format,
  }));
}

/** 新导入的书落在库目录里该叫什么名，见 `@novel/shared-types` 的 `refFileNameFor`（`createRef` 与这里同一条规则）。 */
export async function tidyRefFiles(
  store: RefTidyStore,
  input: { apply?: boolean; fs?: RefTidyFs } = {},
): Promise<RefTidyReport> {
  const apply = input.apply === true;
  const fs = input.fs ?? defaultFs;
  const rows = await store.listRefFiles();
  const plan = planRefTidy(toPlanRows(rows));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const missing: { id: string; path: string; reason: string }[] = [];
  const failed: (RefTidyItem & { reason: string })[] = [];
  const done: RefTidyItem[] = [];

  for (const item of plan.renames) {
    const row = byId.get(item.id);
    if (row === undefined) continue;
    if (!fs.exists(item.from)) {
      missing.push({ id: item.id, path: item.from, reason: '磁盘上找不到这本书的文件' });
      continue;
    }
    if (!apply) {
      done.push(item);
      continue;
    }
    if (fs.exists(item.to)) {
      failed.push({ ...item, reason: `目标文件名已被占用：${basename(item.to)}` });
      continue;
    }
    try {
      await fs.rename(item.from, item.to);
    } catch (error) {
      failed.push({ ...item, reason: `改名失败：${(error as Error).message}` });
      continue;
    }
    // 挪完必须还是同一本书：哈希或字节数对不上就退回去
    const [size, hash] = await Promise.all([fs.stat(item.to).then((s) => s.sizeBytes), fs.hash(item.to)]);
    if (hash !== row.fileHash || size !== row.sizeBytes) {
      await fs.rename(item.to, item.from).catch(() => undefined);
      failed.push({
        ...item,
        reason: `改名后内容校验不过（哈希 ${hash.slice(0, 8)} 对 ${row.fileHash.slice(0, 8)}，字节 ${String(size)} 对 ${String(row.sizeBytes)}）`,
      });
      continue;
    }
    if (!(await store.setRefFilePath(item.id, item.to))) {
      await fs.rename(item.to, item.from).catch(() => undefined);
      failed.push({ ...item, reason: '库里已没有这本书的记录，已把文件改回原名' });
      continue;
    }
    done.push(item);
  }

  return {
    apply,
    renames: done,
    alreadyTidy: plan.alreadyTidy,
    conflicts: plan.conflicts,
    missing,
    failed,
  };
}
