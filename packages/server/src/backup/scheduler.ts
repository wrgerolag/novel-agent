/**
 * 每日备份调度（批次 7.3）。
 *
 * 开工前的 supply check（决定实现口径的三条）：
 * 1) **应用没启动**：不做补跑。启动/唤醒时最多补一次「当天还没有 daily」的备份，
 *    不按天数追补——否则离线一周后一启动就连做七次全库 dump，比不备份更糟。
 * 2) **挂起/休眠**：定时器可能被系统节流，所以判定不看「距上次多久」单一条件，
 *    而是「换了本地日期 + 距上次 ≥6 小时」。睡一晚醒来只会补一次。
 * 3) **与 beforeUpgrade 冲突**：迁移在启动序里先跑完（且它自己会 dump `pre_upgrade`），
 *    调度器在 listen 之后才启动；保留策略按 kind 分别设上限（daily 7 / manual 10 /
 *    pre_upgrade 3 / pre_delete 3），每类至少留 1 份，所以刚做的快照不会被清掉。
 *    此前只清 daily，其余类别与每次导出只进不出，单份全库 dump 约 1.2GB。
 *
 * 失败只记日志、绝不阻断服务：备份是保险，不是启动前置条件。
 */
'use strict';

import type { Logger } from '../logger';
import type { BackupRuntime } from './runtime';

/** 两次自动备份的最小间隔：把「跨零点但才过半小时」的情况挡掉。 */
export const DAILY_BACKUP_MIN_GAP_MS = 6 * 60 * 60 * 1000;
/** 检查频率：每小时看一次，命中判定才真正 dump。 */
export const DAILY_BACKUP_INTERVAL_MS = 60 * 60 * 1000;

function localDayKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${String(date.getFullYear())}-${month}-${day}`;
}

export function shouldRunDailyBackup(input: {
  readonly lastDailyAt: Date | null;
  readonly now: Date;
  readonly minGapMs?: number;
}): boolean {
  const minGap = input.minGapMs ?? DAILY_BACKUP_MIN_GAP_MS;
  if (input.lastDailyAt === null) return true;
  const gap = input.now.getTime() - input.lastDailyAt.getTime();
  // 时钟回拨：当作需要补一次；写完就有新记录，不会连续触发。
  if (gap < 0) return true;
  if (gap < minGap) return false;
  return localDayKey(input.lastDailyAt) !== localDayKey(input.now);
}

export interface DailyBackupScheduler {
  /** 立即判定一次（测试与启动时手动触发都用它）。 */
  tick(): Promise<'created' | 'skipped' | 'failed'>;
  stop(): void;
}

export function startDailyBackupScheduler(options: {
  readonly runtime: Pick<BackupRuntime, 'create' | 'list'>;
  readonly logger: Logger;
  readonly intervalMs?: number;
  readonly minGapMs?: number;
  readonly now?: () => Date;
  /** 默认立即判定一次（启动补跑）；测试可关掉以便手动 tick。 */
  readonly immediate?: boolean;
}): DailyBackupScheduler {
  const intervalMs = options.intervalMs ?? DAILY_BACKUP_INTERVAL_MS;
  const now = options.now ?? (() => new Date());
  let running = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tick = async (): Promise<'created' | 'skipped' | 'failed'> => {
    if (running) return 'skipped';
    running = true;
    try {
      const { items } = await options.runtime.list();
      const lastDailyAt = items
        .filter((item) => item.kind === 'daily' && typeof item.createdAt === 'string')
        .map((item) => new Date(String(item.createdAt)))
        .filter((date) => !Number.isNaN(date.getTime()))
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
      if (!shouldRunDailyBackup({ lastDailyAt, now: now(), ...(options.minGapMs === undefined ? {} : { minGapMs: options.minGapMs }) })) {
        return 'skipped';
      }
      await options.runtime.create({ kind: 'daily', label: '每日自动备份' });
      return 'created';
    } catch (error) {
      // 备份失败只降级：不退出、不影响写作
      options.logger.warn('每日备份失败（不影响使用）', { err: (error as Error).message });
      return 'failed';
    } finally {
      running = false;
    }
  };

  if (options.immediate !== false) void tick();
  timer = setInterval(() => void tick(), intervalMs);
  // 桌面端退出时不拖住进程
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref: () => void }).unref();
  }

  return {
    tick,
    stop(): void {
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  };
}
