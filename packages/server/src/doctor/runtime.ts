/**
 * /doctor 运行时（探针装配）。
 *
 * server/main.ts（启动序第 7 步打印摘要 + GET /doctor 路由）与
 * ops/healthcheck.ts（命令行壳）都通过本工厂取数 → 经 doctor/core.ts 汇总，
 * 保证「同一份 JSON、同一判据」（§11 / 架构 §4 ops/healthcheck.ts 注释）。
 *
 * NOVEL_TEST_PROBE=1 时，db/redis/disk/keyvault 等 seam 可被替身替换
 * （§3.4；替身由 S1-QA-06 提供）。
 */
'use strict';

import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPgPool,
  createPgProbe,
  createRedisProbe,
  dumpDatabase,
  getOverride,
  loadMigrationFiles,
  realDiskProbe,
  runMigrations,
  seam,
  unconfiguredKeyVault,
  type DbProbe,
  type KeyVault,
  type PgPool,
  type RedisProbe,
} from '@novel/storage';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import {
  assembleDoctorReport,
  buildDbItem,
  buildDiskItem,
  buildKeyItem,
  buildMigrationsItem,
  buildRedisItem,
  buildVectorItem,
  ROLE_REQUIREMENTS,
  type DoctorReport,
  type RoleCapabilityStatus,
} from './core';

import type { DbPingResult, RedisPingResult } from '@novel/storage';

export interface DoctorRuntime {
  runDoctor(): Promise<DoctorReport>;
  /** 启动序第 3 步：PG 探测（seam 感知；替身注入时不经真实连接）。 */
  probePg(timeoutMs: number): Promise<DbPingResult>;
  /** 启动序第 5 步：Redis 探测（seam 感知）。 */
  probeRedis(timeoutMs: number): Promise<RedisPingResult>;
  /** 真实连接池（db seam 被替身替换时为 null）。 */
  readonly pool: PgPool | null;
  dispose(): Promise<void>;
}

/** 日志节流（EX-22：db 不可用只记一次/30s，防日志洪水）。 */
function createThrottledLog(logger: Logger, windowMs = 30_000) {
  const last = new Map<string, number>();
  return (key: string, level: 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => {
    const now = Date.now();
    const prev = last.get(key) ?? 0;
    if (now - prev < windowMs) return;
    last.set(key, now);
    logger[level](msg, fields);
  };
}

async function pathFreeBytes(
  probe: typeof realDiskProbe,
  path: string,
): Promise<{ path: string; freeBytes: number | null; error?: string }> {
  try {
    return { path, freeBytes: await probe.freeBytes(path) };
  } catch (error) {
    return { path, freeBytes: null, error: (error as Error).message };
  }
}

/** 建运行时（默认用真实探针；probe 模式下已注册替身优先）。 */
export function createDoctorRuntime(config: AppConfig, logger: Logger): DoctorRuntime {
  const throttled = createThrottledLog(logger);
  const dbOverride = getOverride<DbProbe>('db');
  const pool: PgPool | null = dbOverride
    ? null
    : createPgPool(config.databaseUrl, 10, (error: Error) => {
        // EX-22：空闲连接被杀只记一条（30s 内不重复，防日志洪水），可用性判定仍归 DbProbe.ping()。
        throttled('pool-idle-error', 'warn', 'PG 池空闲连接异常（已由 pool 监听吞掉，进程不退出）', {
          err: error.message,
        });
      });
  const dbProbe: DbProbe = dbOverride ?? createPgProbe(pool as PgPool);
  const redisProbe: RedisProbe = seam('redis', createRedisProbe(config.redisUrl));
  const diskProbe = seam('disk', realDiskProbe);
  const keyVault: KeyVault = seam('keyvault', unconfiguredKeyVault);
  // 桌面版把迁移随服务一起打包，路径由 NOVEL_MIGRATIONS_DIR 指定；Web 版仍用仓库路径。
  const migrationsDir = config.migrationsDir ?? join(config.repoRoot, 'packages/storage/src/migrations');

  /** 角色能力（v1.5）：model_configs.capabilities_json；schema 未就绪 → 全部缺（黄）。 */
  async function checkRoleCapabilities(dbOk: boolean): Promise<RoleCapabilityStatus[]> {
    const base: RoleCapabilityStatus[] = ROLE_REQUIREMENTS.map((r) => ({
      role: r.role,
      label: r.label,
      capability: r.capability,
      ok: false,
      reason: '未配置具备该能力的模型（model_configs 为空或 schema 未迁移）',
    }));
    if (!dbOk || pool === null) return base;
    try {
      const rows = await pool.query<{ capabilities_json: Record<string, unknown> | null }>(
        'SELECT capabilities_json FROM model_configs',
      );
      const has = (cap: string): boolean =>
        rows.rows.some((r) => {
          const caps = r.capabilities_json ?? {};
          const value = caps[cap];
          return value === true || (typeof value === 'object' && value !== null);
        });
      return ROLE_REQUIREMENTS.map((r, i) => ({
        ...(base[i] as RoleCapabilityStatus),
        ok: has(r.capability),
        reason: has(r.capability) ? '' : `没有模型声明 ${r.capability} 能力（角色绑定前查能力位，ADR-22）`,
      }));
    } catch {
      return base; // model_configs 不存在（schema 未迁移）
    }
  }

  async function collectLedger(): Promise<{
    ledgerPresent: boolean;
    applied: Array<{ id: string; checksum: string }>;
  }> {
    if (pool === null) return { ledgerPresent: false, applied: [] };
    try {
      const check = await pool.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'schema_migrations') AS exists`,
      );
      if (!check.rows[0]?.exists) return { ledgerPresent: false, applied: [] };
      const rows = await pool.query<{ id: string; checksum: string }>(
        'SELECT id, checksum FROM schema_migrations ORDER BY id',
      );
      return { ledgerPresent: true, applied: rows.rows };
    } catch {
      return { ledgerPresent: false, applied: [] };
    }
  }

  return {
    pool,
    async probePg(timeoutMs: number): Promise<DbPingResult> {
      return dbProbe.ping(timeoutMs);
    },
    async probeRedis(timeoutMs: number): Promise<RedisPingResult> {
      return redisProbe.ping(timeoutMs);
    },
    async runDoctor(): Promise<DoctorReport> {
      // ① db
      const dbPing = await dbProbe.ping(2000);
      let serverVersion: string | undefined;
      let connectionCount: number | undefined;
      let listenAddresses: string[] | undefined;
      let extensions: Array<{ name: string; version: string }> = [];
      if (dbPing.ok) {
        const settled = await Promise.allSettled([
          dbProbe.serverVersion(),
          dbProbe.connectionCount(),
          dbProbe.listenAddresses(),
          dbProbe.extensions(),
        ]);
        if (settled[0]?.status === 'fulfilled') serverVersion = settled[0].value;
        if (settled[1]?.status === 'fulfilled') connectionCount = settled[1].value;
        if (settled[2]?.status === 'fulfilled') listenAddresses = settled[2].value;
        if (settled[3]?.status === 'fulfilled') extensions = settled[3].value;
      } else {
        throttled('db-down', 'error', 'PostgreSQL 不可用（EX-22 降级只读）', {
          cause: dbPing.cause,
        });
      }

      // ② vector（schema 是否就绪：chunk_vec 表存在性代理）
      let schemaPresent = false;
      if (dbPing.ok && pool !== null) {
        try {
          const r = await pool.query<{ exists: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'chunk_vec') AS exists`,
          );
          schemaPresent = r.rows[0]?.exists === true;
        } catch {
          schemaPresent = false;
        }
      }

      // ③ redis（500ms，不阻塞）
      const redisPing = await redisProbe.ping(500);
      let aofEnabled: boolean | null = null;
      if (redisPing.ok) {
        try {
          aofEnabled = await redisProbe.aofEnabled();
        } catch {
          aofEnabled = null;
        }
      } else {
        throttled('redis-down', 'warn', 'Redis 不可用（EX-23：不影响写作）', {
          cause: redisPing.cause,
        });
      }

      // ④ disk（数据/备份目录余量，1GB 告警线）
      const backupsDir = join(config.dataDir, 'backups');
      const diskPaths = await Promise.all([
        pathFreeBytes(diskProbe, config.dataDir),
        pathFreeBytes(diskProbe, backupsDir),
      ]);

      // ⑤ key（KeyVault + v1.5 角色能力子项）
      const vault = await keyVault.status();
      const roles = await checkRoleCapabilities(dbPing.ok);

      // ⑥ migrations_checksum
      const expectedFiles = await loadMigrationFiles(migrationsDir);
      const ledger = dbPing.ok ? await collectLedger() : { ledgerPresent: false, applied: [] };

      const items = [
        buildDbItem({
          ping: dbPing,
          serverVersion,
          connectionCount,
          listenAddresses,
        }),
        buildVectorItem({ dbOk: dbPing.ok, extensions, schemaPresent }),
        buildRedisItem({ ping: redisPing, aofEnabled }),
        buildDiskItem({ paths: diskPaths }),
        buildKeyItem({ vault, roles }),
        buildMigrationsItem({
          dbReachable: dbPing.ok,
          ledgerPresent: ledger.ledgerPresent,
          applied: ledger.applied,
          expected: expectedFiles,
        }),
      ];

      return assembleDoctorReport(items, {
        version: config.version,
        degraded: !dbPing.ok,
        probeMode: config.testProbe,
      });
    },

    async dispose(): Promise<void> {
      await pool?.end().catch(() => undefined);
    },
  };
}

/** 启动数据目录（data/{backups,logs,tmp,refs,exports}；幂等）。 */
export async function ensureDataDirs(config: AppConfig): Promise<void> {
  for (const sub of ['', 'backups', 'logs', 'tmp', 'refs', 'exports']) {
    const dir = join(config.dataDir, sub);
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true });
    }
  }
}

/**
 * 运行迁移（启动序第 3 步；篡改/执行失败直接抛错，由 main.ts 拒绝启动）。
 *
 * §5.4-2「升级前自动备份」不可跳过：库内已有 schema 且有待执行迁移时，
 * 先 pg_dump -Fc 落到 data/backups/，再执行迁移（空库首建不产生噪声备份）。
 */
export async function applyMigrations(config: AppConfig, pool: PgPool, logger?: Logger) {
  return runMigrations(
    pool,
    config.migrationsDir ?? join(config.repoRoot, 'packages/storage/src/migrations'),
    config.version,
    {
      beforeUpgrade: async (pending) => {
        const label = pending.at(-1)?.replace(/\.sql$/, '');
        const dump = await dumpDatabase({
          databaseUrl: config.databaseUrl,
          outDir: join(config.dataDir, 'backups'),
          kind: 'pre_upgrade',
          ...(label === undefined ? {} : { label }),
        });
        logger?.info('升级前备份完成（§5.4-2）', {
          path: dump.path,
          sizeBytes: dump.sizeBytes,
          sha256: dump.sha256,
        });
        await pool
          .query(
            `INSERT INTO backups (path, size_bytes, kind, schema_version, encrypted, sha256)
             VALUES ($1, $2, 'pre_upgrade', COALESCE(
               (SELECT value::int FROM schema_meta WHERE key = 'schema_version'), 0), false, $3)`,
            [dump.path, dump.sizeBytes, dump.sha256],
          )
          .catch(() => undefined); // 账本/索引表缺失不阻断（备份文件已落盘）
      },
    },
  );
}
