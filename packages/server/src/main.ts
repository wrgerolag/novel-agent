/**
 * 服务入口 —— 启动序（架构 §11 / 任务分解 §11.2，严格顺序，不可调换）：
 *
 *   1. 读配置（.env 13 键；缺失即拒绝启动）
 *   2. 建数据目录（data/{backups,logs,tmp,refs,exports}）
 *   3. 探测 PG（≤10 次 × 500ms 重试；每次 2s 超时）
 *        - 可达 → 继续；不可达 → **进程不退出**，进入降级只读模式（EX-22），db:fail
 *   4. 迁移（PG 可达时；含 checksum 校验）
 *        - 篡改/执行失败 → **拒绝启动**（EX-14）
 *   5. 探测 Redis（不阻塞；500ms 超时；不可用只报 redis:degraded，EX-23）
 *   6. **启动期对账 reconcileOnBoot**（ADR-07：listen 之前；PG 可达才做）
 *   7. 任务引擎（骨架期占位；引擎循环归 S1-AI-08）
 *   8. listen 127.0.0.1:7801 → 打印 /doctor 摘要
 */
'use strict';

import { join } from 'node:path';

import { EncryptedFileVault, createRepositories } from '@novel/storage';

import { createApp } from './app';
import { applyMigrations, createDoctorRuntime, ensureDataDirs } from './doctor';
import { ConfigError, loadConfig } from './config';
import { createLogger } from './logger';
import { createOpsRuntime } from './ops/runtime';
import { startReconcileLoop } from './ops/reconcile-loop';
import { createAuthoringRuntime } from './authoring/runtime';
import { createChapterRuntime } from './chapter/runtime';
import { createTransferRuntime } from './transfer/runtime';
import { createBackupRuntime } from './backup/runtime';
import { startDailyBackupScheduler } from './backup/scheduler';
import { resolveChatModel } from './models/resolver';
import { createRequeueDispatcher } from './tasks/requeue-dispatcher';
import { taskResumers } from './tasks/task-resumers';

/** PG 探测重试参数（§11：≤10 次 × 500ms；单次 2s 超时）。 */
const PG_PROBE_ATTEMPTS = 10;
const PG_PROBE_INTERVAL_MS = 500;
const PG_PROBE_TIMEOUT_MS = 2000;
const REDIS_PROBE_TIMEOUT_MS = 500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  // 1) 配置
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(
        `${JSON.stringify({ level: 'error', scope: 'startup', msg: error.message })}\n`,
      );
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  const logger = createLogger('startup', config.logLevel);
  logger.info('配置就绪', {
    version: config.version,
    envFile: config.envFile,
    port: config.port,
    dataDir: config.dataDir,
    syncMode: config.syncMode,
    testProbe: config.testProbe,
    fakeModel: config.fakeModel,
  });
  if (config.testProbe) {
    logger.warn('NOVEL_TEST_PROBE=1：7 个注入点可注入替身（S1-QA-06）；生产模式不可达');
  }

  // 2) 数据目录
  await ensureDataDirs(config);

  const doctor = createDoctorRuntime(config, logger);

  // 3) 探测 PG（≤10×500ms；seam 感知——probe 模式下 FakeDbProbe 可替换真实连接）
  let dbAvailable = false;
  for (let attempt = 1; attempt <= PG_PROBE_ATTEMPTS; attempt += 1) {
    const result = await doctor.probePg(PG_PROBE_TIMEOUT_MS);
    if (result.ok) {
      dbAvailable = true;
      logger.info(`PostgreSQL 可达（第 ${attempt} 次探测，往返 ${result.roundTripMs ?? 0}ms）`);
      break;
    }
    logger.warn(`PostgreSQL 探测失败（${attempt}/${PG_PROBE_ATTEMPTS}）`, {
      cause: result.cause,
      err: result.message,
    });
    if (attempt < PG_PROBE_ATTEMPTS) await sleep(PG_PROBE_INTERVAL_MS);
  }

  // 4) 迁移（PG 可达才做；篡改/执行失败拒绝启动）
  if (dbAvailable) {
    if (doctor.pool === null) {
      logger.warn('probe 模式（db seam 被替身替换）：跳过真实迁移执行');
    } else {
      try {
        const report = await applyMigrations(config, doctor.pool, logger);
        logger.info('迁移完成', {
          applied: report.applied,
          alreadyApplied: report.alreadyApplied.length,
          expected: report.expected.length,
        });
      } catch (error) {
        logger.error('迁移失败，拒绝启动（EX-14）', { err: (error as Error).message });
        await doctor.dispose();
        process.exitCode = 1;
        return;
      }
    }
  } else {
    logger.error('PostgreSQL 不可用：进入降级只读模式（EX-22），进程不退出', {
      hint: '启动 PostgreSQL 服务后 /doctor 会自动变绿；写操作暂不可用',
    });
  }

  // 5) 探测 Redis（不阻塞；不可用只告警）
  const redisResult = await doctor.probeRedis(REDIS_PROBE_TIMEOUT_MS);
  if (redisResult.ok) {
    logger.info(`Redis 可达（PING ${redisResult.roundTripMs ?? 0}ms）`);
  } else {
    logger.warn('Redis 不可用（EX-23：不影响写作，仅队列/扇出降级）', {
      cause: redisResult.cause,
    });
  }

  // 6) 启动期对账（ADR-07：listen 之前，PG 为准暴力复位；Redis 降级也要跑）
  const ops = createOpsRuntime(config, { logger, pool: doctor.pool });
  if (dbAvailable) {
    try {
      const report = await ops.reconcile({ mode: 'boot' });
      logger.info('启动期对账完成', {
        repaired: report.repaired,
        drifted: report.drifted,
        queueBackend: report.queueBackend,
        invariantsPass: report.invariants.pass,
      });
      if (!report.invariants.pass) {
        logger.warn('启动期对账后不变式仍未全过（I1–I5）', {
          failed: report.invariants.checks.filter((c) => !c.pass).map((c) => c.id),
        });
      }
    } catch (error) {
      // 对账失败不阻塞启动（PG 已可达 → 只是修复没做成），但必须留痕
      logger.error('启动期对账失败（不阻塞启动）', { err: (error as Error).message });
    }
  } else {
    logger.warn('PG 不可达：跳过启动期对账（EX-22 降级只读）');
  }

  /**
   * 运行期对账循环（ADR-07：每 30s 修偏）。
   * 此前 `reconcileTick` 只有 `POST /ops/reconcile` 手动能触发，注释写的「每 30s 由任务引擎跑」
   * 在运行期并不存在——崩溃后的心跳失联、租约丢失、活跃生成卡死都不会自动修。
   * 与任务心跳同批上线：没有心跳就启用它会把 30–90s 的长调用误判成失联。
   */
  const reconcileLoop = dbAvailable
    ? startReconcileLoop({
        run: () => ops.reconcile({ mode: 'tick' }),
        logger,
      })
    : null;

  // 7) 创作域运行时（API-01；PG 不可用时写路由返回 503，读路由也不假装成功）
  // KeyVault：模型 Key 加密存 data/keys/keys.enc（Windows 主密钥走 DPAPI）。
  const vault = new EncryptedFileVault({
    dir: join(config.dataDir, 'keys'),
    warn: (message) => logger.warn(message),
  });
  const chapter = createChapterRuntime({
    config,
    logger,
    pool: doctor.pool,
    vault,
    // S2-AI-03：单章语义校验走独立任务路由（consistency_check）；无可用模型时自动跳过。
    llmCheckerGatewayFactory: async () => {
      if (doctor.pool === null) return null;
      const repos = createRepositories(doctor.pool, { dataDir: config.dataDir });
      const resolved = await resolveChatModel(repos, vault, {
        taskType: 'consistency_check',
        platformKeys: config.platformKeys,
      }).catch(() => null);
      return resolved?.gateway ?? null;
    },
    // S2-AI-04：文风修订走独立 `revise` 任务路由；无可用模型时接口返回 503。
    reviserGatewayFactory: async () => {
      if (doctor.pool === null) return null;
      const repos = createRepositories(doctor.pool, { dataDir: config.dataDir });
      const resolved = await resolveChatModel(repos, vault, {
        taskType: 'revise',
        platformKeys: config.platformKeys,
      }).catch(() => null);
      return resolved?.gateway ?? null;
    },
    // 3.3 消费端：续写走写作任务路由（chapter_write），与章正文同一模型档。
    continuationGatewayFactory: async () => {
      if (doctor.pool === null) return null;
      const repos = createRepositories(doctor.pool, { dataDir: config.dataDir });
      const resolved = await resolveChatModel(repos, vault, {
        taskType: 'chapter_write',
        platformKeys: config.platformKeys,
      }).catch(() => null);
      return resolved?.gateway ?? null;
    },
  });
  const authoring = createAuthoringRuntime({
    config,
    logger,
    pool: doctor.pool,
    vault,
    // S2-API-03 ④：真删除作品后按删除事务给出的快照清理远端记忆文件（失败不阻断删除）。
    onWorkDeleted: (workId, snapshot) => chapter.cleanupWorkMemory(workId, snapshot),
  });
  const transfer = createTransferRuntime({ config, logger, pool: doctor.pool });
  const backup = createBackupRuntime({ config, logger, pool: doctor.pool });

  // 8) listen + /doctor 摘要
  const app = await createApp({ config, logger, doctor, ops, authoring, chapter, transfer, backup });
  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    logger.error('listen 失败', { err: (error as Error).message, port: config.port });
    await doctor.dispose();
    process.exitCode = 1;
    return;
  }
  logger.info(`服务已监听 http://${config.host}:${config.port}`, { doctor: '/doctor' });

  /**
   * S-01 续跑派发器：`resume` 只把任务改回 queued，执行体活在发起它的进程里，
   * 没人消费就会 60s 后被对账按 `E_QUEUE_LOST` 按回去。这里是**唯一**的消费方
   * （启动期对账退回来的 running 任务、以及作者点「继续」的任务都从这走）。
   * listen 之后再起：`archive_extract` 的恢复入口要调服务端自己的编排逻辑。
   */
  const requeueDispatcher =
    dbAvailable && doctor.pool !== null
      ? createRequeueDispatcher({
          tasks: createRepositories(doctor.pool, { dataDir: config.dataDir }).tasks,
          resumers: taskResumers,
          logger,
          runnerId: `pid-${process.pid}`,
        })
      : null;
  requeueDispatcher?.start();
  if (requeueDispatcher === null) logger.warn('数据库不可用：续跑派发器未启动');

  // 批次 7.3：每日备份调度（listen 之后才起，避免与启动迁移的 pre_upgrade 备份撞车）
  const backupScheduler = dbAvailable ? startDailyBackupScheduler({ runtime: backup, logger }) : null;
  if (backupScheduler === null) logger.warn('数据库不可用：每日备份调度未启动');

  /**
   * S-11：启动时看一眼「上次备份是多久以前」。
   * 只有调度器能跑（PG 可达）时才检查：不可达时 daily 备份本来就跑不了，
   * 再报「很久没备份」只会把数据库不可用的问题搅浑。
   */
  if (dbAvailable) {
    const health = await backup.health().catch(() => null);
    if (health?.due === true) {
      logger.warn('备份已过期：建议在设置页点一次「立即备份」', {
        lastBackupAt: health.lastBackupAt,
        ageHours: health.ageHours,
        dueAfterDays: health.dueAfterDays,
      });
    } else if (health !== null && health.lastBackupAt === null) {
      logger.warn('还没有任何备份：建议在设置页点一次「立即备份」（首页也会提示）');
    }
    if (health?.lastDrill !== null && health?.lastDrill !== undefined && !health.lastDrill.ok) {
      logger.warn('上次恢复演练失败：备份可能不可用，请查看备份页报告', {
        at: health.lastDrill.at,
      });
    }
  }

  const summary = await doctor.runDoctor();
  logger.info('/doctor 摘要', {
    overall: summary.overall,
    items: summary.items.map((i) => `${i.name}:${i.status}`),
  });
  const listenScope = summary.items[0]?.subItems?.find((s) => s.name === 'db_listen_scope');
  if (listenScope?.status === 'degraded') {
    logger.warn('db_listen_scope 告警：PG 监听非回环地址（§6.1，不阻塞启动）');
  }

  // 优雅退出
  const shutdown = async (signal: string): Promise<void> => {
    logger.info('收到退出信号，正在关闭', { signal });
    reconcileLoop?.stop();
    requeueDispatcher?.stop();
    backupScheduler?.stop();
    await app.close().catch(() => undefined);
    await ops.dispose().catch(() => undefined);
    await doctor.dispose();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({
      level: 'error',
      scope: 'startup',
      msg: '启动失败',
      err: (error as Error).message,
    })}\n`,
  );
  process.exit(1);
});
