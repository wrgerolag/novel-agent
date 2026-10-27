/**
 * 桌面版自己产的升级前备份的轮转。
 *
 * 为什么单独一份逻辑：升级前备份必须发生在**迁移之前**，而服务在启动时就跑迁移，
 * 所以这一份 `pg_dump` 只能由壳来打（见 `main.ts` 的 `backupBeforeUpgrade`）。
 * 代价是它不进服务端的 `backups` 账本，`pruneDaily(7)` 那套完全看不见它——
 * 附着本机已有实例之后每次版本变化都会 dump 整个库（实测单库 1215 MB），
 * 没有上限就是磁盘只进不出。
 *
 * 用户拍板（2026-10-27）：**只轮转 `pre_upgrade-*` 这一类，保留最近 2 份**；
 * 手动 / 每日 / 删除前的备份一律不碰（它们归服务端账本管，且是用户主动留的）。
 */
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 保留份数：留 2 份是为了「这次 dump 是坏的」时还有一份可回退，只留 1 份等于没留。 */
export const PRE_UPGRADE_KEEP = 2;

/**
 * 只认 `main.ts` 写出来的那个形状（ISO 时间戳把 `:` 与 `.` 换成 `-`）。
 *
 * 判得这么窄是刻意的：文件名里带 `pre_upgrade` 前缀但形状不符的（用户自己改的名、
 * 或将来别的实现写的别的格式）一律不动——轮转逻辑误删的代价远大于少删一份。
 */
const PRE_UPGRADE_FILE = /^pre_upgrade-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.dump$/u;

/**
 * 返回该删掉的文件名。
 *
 * 时间戳是定宽 ISO，字典序即时间序，所以「倒序取前 keep 份」不需要解析日期。
 * 但**不假设**数组已排序，也不假设调用方只传了合法名——这里自己再过滤一遍。
 */
export function planPreUpgradePrune(names: readonly string[], keep: number = PRE_UPGRADE_KEEP): string[] {
  const mine = names.filter((name) => PRE_UPGRADE_FILE.test(name)).sort().reverse();
  return keep >= 0 ? mine.slice(keep) : [];
}

export interface PruneResult {
  readonly removed: readonly string[];
  readonly freedBytes: number;
  readonly kept: readonly string[];
}

/**
 * 就地轮转。目录不存在（首次启动前）按「无事发生」返回，不抛错——
 * 调用点在启动路径上，备份目录还没建是正常状态。
 */
export function prunePreUpgradeBackups(dir: string, keep: number = PRE_UPGRADE_KEEP): PruneResult {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { removed: [], freedBytes: 0, kept: [] };
  }
  const doomed = new Set(planPreUpgradePrune(names, keep));
  const removed: string[] = [];
  const kept: string[] = [];
  let freedBytes = 0;
  for (const name of names.filter((item) => PRE_UPGRADE_FILE.test(item)).sort()) {
    if (!doomed.has(name)) {
      kept.push(name);
      continue;
    }
    const path = join(dir, name);
    try {
      const stats = statSync(path);
      // 只删普通文件：目录/链接即便名字撞上也留着。
      if (!stats.isFile()) {
        kept.push(name);
        continue;
      }
      rmSync(path, { force: true });
      removed.push(name);
      freedBytes += stats.size;
    } catch {
      // 被占用或权限不足：留着，下次启动再试。轮转失败绝不能变成启动失败。
      kept.push(name);
    }
  }
  return { removed, freedBytes, kept };
}
