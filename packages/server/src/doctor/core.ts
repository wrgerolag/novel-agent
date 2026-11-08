/**
 * /doctor 六项检查的**纯逻辑**（架构 §11 第 1755 行口径）。
 *
 * 与 ops/healthcheck 同源：两者都经 doctor/runtime.ts 装配探针数据后
 * 调用本文件，保证「同一份 JSON、同一判据」。
 *
 * 六项：db / vector / redis / disk / key / migrations_checksum
 * 告警子项（不计入六项、不阻塞启动）：db_listen_scope（非 loopback 黄灯，§6.1）
 * v1.5：key 项含角色能力子项（记忆官 file_reference / 巡检 json_schema / 主笔
 * stream；缺能力报黄、不阻塞启动）。
 */
'use strict';

import type { DbPingResult, KeyVaultStatus, RedisPingResult } from '@novel/storage';

/** 检查状态（§11 注入口径：db:fail / redis:degraded / disk:degraded / key:missing / vector:fail）。 */
export type CheckStatus = 'ok' | 'degraded' | 'missing' | 'fail';

/** 告警子项（永不阻塞启动，不影响 overall）。 */
export interface DoctorSubItem {
  readonly name: string;
  readonly status: CheckStatus;
  readonly blocking: false;
  readonly message: string;
  readonly detail?: Record<string, unknown>;
}

/** 六项之一。 */
export interface DoctorItem {
  readonly name: 'db' | 'vector' | 'redis' | 'disk' | 'key' | 'migrations_checksum';
  readonly status: CheckStatus;
  readonly message: string;
  readonly detail: Record<string, unknown>;
  readonly subItems?: readonly DoctorSubItem[];
}

/** /doctor 响应体（ops/healthcheck 打印同一份 JSON）。 */
export interface DoctorReport {
  readonly items: readonly DoctorItem[];
  readonly overall: CheckStatus;
  readonly degraded: boolean;
  readonly generatedAt: string;
  readonly version: string;
  readonly probeMode: boolean;
}

/** 磁盘告警线（§11 / 任务分解 §11.2：任一目录剩余 <1GB → disk degraded）。 */
export const DISK_WARN_THRESHOLD_BYTES = 1024 * 1024 * 1024;

/**
 * loopback 地址集合（§6.1：不能用 inet_server_addr() 判定，必须 SHOW listen_addresses）。
 * 注意：**0.0.0.0 不在集合内**——它表示监听全部网卡（局域网可达，§6.1 实测风险），
 * 必须报黄；`*`（listen_addresses 通配）同样非 loopback。
 */
const LOOPBACK_ADDRESSES = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1']);
export function classifyListenScope(addresses: readonly string[]): {
  status: CheckStatus;
  message: string;
} {
  if (addresses.length === 0) {
    return { status: 'degraded', message: '未能获取 listen_addresses' };
  }
  const exposed = addresses.filter((a) => !LOOPBACK_ADDRESSES.has(a));
  if (exposed.length === 0) {
    return { status: 'ok', message: `仅监听回环（${addresses.join(', ')}）` };
  }
  return {
    status: 'degraded',
    message: `PostgreSQL 监听非回环地址（${exposed.join(', ')}），局域网可达；口令与数据暴露风险，建议 listen_addresses='localhost'（当前不改用户配置，见架构 §6.1）`,
  };
}

/** vector 扩展最低版本（AR-01：低于 0.8.0 缺 hnsw.iterative_scan，不允许静默降级）。 */
export const VECTOR_MIN_VERSION = '0.8.0';

/** 简易语义化版本比较（仅比 主.次.修订 数字段）。 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .split('.')
      .map((part) => Number.parseInt(part, 10))
      .map((n) => (Number.isFinite(n) ? n : 0));
  const [a1 = 0, a2 = 0, a3 = 0] = parse(a);
  const [b1 = 0, b2 = 0, b3 = 0] = parse(b);
  return a1 - b1 || a2 - b2 || a3 - b3;
}

/** overall 判定（§11：任一项 fail → fail；有 degraded/missing 无 fail → degraded；全 ok → ok）。 */
export function overallOf(items: readonly DoctorItem[]): CheckStatus {
  if (items.some((i) => i.status === 'fail')) return 'fail';
  if (items.some((i) => i.status === 'degraded' || i.status === 'missing')) return 'degraded';
  return 'ok';
}

/** v1.5 角色 → 必需能力（ADR-22）。 */
export const ROLE_REQUIREMENTS = [
  { role: 'memory', label: '记忆官', capability: 'file_reference' },
  { role: 'audit', label: '巡检', capability: 'json_schema' },
  { role: 'writer', label: '主笔', capability: 'stream' },
] as const;

export type RoleName = (typeof ROLE_REQUIREMENTS)[number]['role'];

export interface RoleCapabilityStatus {
  readonly role: RoleName;
  readonly label: string;
  readonly capability: string;
  readonly ok: boolean;
  readonly reason: string;
}

// ── 六项构造器（纯函数；探针采集在 runtime.ts） ──

export interface DbCheckInput {
  readonly ping: DbPingResult;
  readonly serverVersion?: string | undefined;
  readonly connectionCount?: number | undefined;
  readonly listenAddresses?: string[] | undefined;
}

export function buildDbItem(input: DbCheckInput): DoctorItem {
  const { ping } = input;
  if (!ping.ok) {
    return {
      name: 'db',
      status: 'fail',
      message: `PostgreSQL 不可用（${ping.cause ?? 'unknown'}）：${ping.message ?? ''}`,
      detail: {
        cause: ping.cause ?? 'unknown',
        retryAfter: 2,
        hint: '确认 PostgreSQL 服务已启动后 /doctor 自动重试（EX-22）',
      },
    };
  }
  const scope = input.listenAddresses
    ? classifyListenScope(input.listenAddresses)
    : { status: 'degraded' as CheckStatus, message: '未能获取 listen_addresses' };
  const connections = input.connectionCount ?? 0;
  const subItems: DoctorSubItem[] = [
    {
      name: 'db_listen_scope',
      status: scope.status,
      blocking: false,
      message: scope.message,
      detail: { listen_addresses: input.listenAddresses ?? [] },
    },
  ];
  if (connections > 20) {
    subItems.push({
      name: 'db_connection_count',
      status: 'degraded',
      blocking: false,
      message: `本项目连接数 ${connections} > 20，疑似泄漏（AR-11）`,
      detail: { connections },
    });
  }
  return {
    name: 'db',
    status: 'ok',
    message: `PostgreSQL 可达（${input.serverVersion ?? 'unknown'}，往返 ${ping.roundTripMs ?? 0}ms）`,
    detail: {
      serverVersion: input.serverVersion ?? 'unknown',
      roundTripMs: ping.roundTripMs ?? 0,
      connections,
    },
    subItems,
  };
}

export interface VectorCheckInput {
  readonly dbOk: boolean;
  readonly extensions: readonly { name: string; version: string }[];
  readonly schemaPresent: boolean;
}

export function buildVectorItem(input: VectorCheckInput): DoctorItem {
  if (!input.dbOk) {
    return {
      name: 'vector',
      status: 'fail',
      message: 'PostgreSQL 不可用，无法校验 vector 扩展（AR-01：不允许静默降级）',
      detail: { cause: 'db_unavailable' },
    };
  }
  const vector = input.extensions.find((e) => e.name === 'vector');
  if (vector === undefined) {
    return {
      name: 'vector',
      status: 'fail',
      message: 'vector 扩展未安装：请执行 CREATE EXTENSION vector（需 ≥0.8.0，见 ops/db-init）',
      detail: { extensions: input.extensions.map((e) => e.name) },
    };
  }
  if (compareVersions(vector.version, VECTOR_MIN_VERSION) < 0) {
    return {
      name: 'vector',
      status: 'fail',
      message: `vector 扩展版本 ${vector.version} < ${VECTOR_MIN_VERSION}：缺 hnsw.iterative_scan，带过滤检索会静默塌召回（AR-01）`,
      detail: { installed: vector.version, required: VECTOR_MIN_VERSION },
    };
  }
  return {
    name: 'vector',
    status: input.schemaPresent ? 'ok' : 'degraded',
    message: input.schemaPresent
      ? `vector 扩展 ${vector.version}，schema 已就绪`
      : `vector 扩展 ${vector.version}；schema 尚未迁移（vector_dim/HNSW 检查待 S1-DATA-01 激活）`,
    detail: {
      version: vector.version,
      checks: input.schemaPresent ? ['extversion', 'vector_dim', 'hnsw_index'] : ['extversion'],
      skipped: input.schemaPresent ? [] : ['vector_dim', 'hnsw_index'],
    },
  };
}

export interface RedisCheckInput {
  readonly ping: RedisPingResult;
  readonly aofEnabled: boolean | null;
}

export function buildRedisItem(input: RedisCheckInput): DoctorItem {
  const { ping } = input;
  if (!ping.ok) {
    return {
      name: 'redis',
      status: 'degraded', // EX-23：Redis 不可用只降级延迟，绝不阻塞、绝不拒绝请求
      message: `Redis 不可用（${ping.cause ?? 'unknown'}）：不影响写作，任务进度刷新变慢`,
      detail: {
        cause: ping.cause ?? 'unknown',
        hint: 'EX-23：绝不因 Redis 不可用拒绝任何请求；恢复后自动 reconcile',
      },
    };
  }
  if (input.aofEnabled === false) {
    return {
      name: 'redis',
      status: 'degraded',
      message: 'Redis 可达但 AOF 未开启（AR-08）：崩溃/误关将丢队列数据',
      detail: { aofEnabled: false },
    };
  }
  return {
    name: 'redis',
    status: 'ok',
    message: `Redis 可达（PING ${ping.roundTripMs ?? 0}ms，AOF ${input.aofEnabled ? 'on' : 'unknown'}）`,
    detail: { roundTripMs: ping.roundTripMs ?? 0, aofEnabled: input.aofEnabled },
  };
}

export interface DiskCheckInput {
  readonly paths: ReadonlyArray<{ path: string; freeBytes: number | null; error?: string }>;
}

export function buildDiskItem(input: DiskCheckInput): DoctorItem {
  const unreadable = input.paths.filter((p) => p.freeBytes === null);
  const low = input.paths.filter(
    (p) => p.freeBytes !== null && p.freeBytes < DISK_WARN_THRESHOLD_BYTES,
  );
  if (unreadable.length > 0) {
    return {
      name: 'disk',
      status: 'degraded',
      message: `无法读取目录余量：${unreadable.map((p) => p.path).join(', ')}`,
      detail: { paths: input.paths.map((p) => ({ path: p.path, error: p.error ?? null })) },
    };
  }
  if (low.length > 0) {
    return {
      name: 'disk',
      status: 'degraded',
      message: `目录剩余空间不足 1GB：${low.map((p) => p.path).join(', ')}`,
      detail: {
        thresholdBytes: DISK_WARN_THRESHOLD_BYTES,
        paths: input.paths.map((p) => ({ path: p.path, freeBytes: p.freeBytes })),
      },
    };
  }
  const min = Math.min(...input.paths.map((p) => p.freeBytes ?? Number.MAX_SAFE_INTEGER));
  return {
    name: 'disk',
    status: 'ok',
    message: `目录余量充足（最小 ${(min / 1024 ** 3).toFixed(1)}GB）`,
    detail: {
      thresholdBytes: DISK_WARN_THRESHOLD_BYTES,
      paths: input.paths.map((p) => ({ path: p.path, freeBytes: p.freeBytes })),
    },
  };
}

export interface KeyCheckInput {
  readonly vault: KeyVaultStatus;
  readonly roles: readonly RoleCapabilityStatus[];
}

export function buildKeyItem(input: KeyCheckInput): DoctorItem {
  const { vault } = input;
  const missingRoles = input.roles.filter((r) => !r.ok);
  const subItems: DoctorSubItem[] = input.roles.map((r) => ({
    name: `role:${r.role}:${r.capability}`,
    status: r.ok ? ('ok' as CheckStatus) : ('degraded' as CheckStatus),
    blocking: false,
    message: r.ok
      ? `${r.label}（${r.role}）具备 ${r.capability} 能力`
      : `${r.label}（${r.role}）缺少 ${r.capability} 能力：${r.reason}`,
    detail: { role: r.role, capability: r.capability },
  }));

  if (!vault.initialized || vault.providers.length === 0) {
    return {
      name: 'key',
      status: 'missing',
      message: 'KeyVault 未初始化（无模型 Key）：请在设置页写入（模型 Key 不入 .env，v1.5）',
      detail: { initialized: false, providers: [], roles: missingRoles.map((r) => r.role) },
      subItems,
    };
  }
  if (!vault.decryptable) {
    return {
      name: 'key',
      status: 'fail',
      message: 'KeyVault 密文无法解密（主密钥丢失或损坏）：请重新写入模型 Key',
      detail: { providers: vault.providers },
      subItems,
    };
  }
  return {
    name: 'key',
    status: missingRoles.length > 0 ? 'degraded' : 'ok',
    message:
      missingRoles.length > 0
        ? `模型 Key 可解密，但 ${missingRoles.map((r) => `${r.label}缺 ${r.capability}`).join('、')}（不阻塞启动）`
        : '模型 Key 可解密，角色能力齐备',
    detail: { providers: vault.providers, roles: missingRoles.map((r) => r.role) },
    subItems,
  };
}

export interface MigrationsCheckInput {
  readonly dbReachable: boolean;
  readonly ledgerPresent: boolean;
  readonly applied: ReadonlyArray<{ id: string; checksum: string }>;
  readonly expected: ReadonlyArray<{ id: string; checksum: string }>;
}

export function buildMigrationsItem(input: MigrationsCheckInput): DoctorItem {
  if (!input.dbReachable) {
    return {
      name: 'migrations_checksum',
      status: 'degraded',
      message: 'PostgreSQL 不可用，无法校验迁移 checksum',
      detail: { cause: 'db_unavailable' },
    };
  }
  const appliedMap = new Map(input.applied.map((a) => [a.id, a.checksum]));
  const tampered = input.expected.filter((e) => {
    const recorded = appliedMap.get(e.id);
    return recorded !== undefined && recorded !== e.checksum;
  });
  if (tampered.length > 0) {
    return {
      name: 'migrations_checksum',
      status: 'fail',
      message: `已应用迁移被篡改：${tampered.map((t) => t.id).join(', ')}（EX-14：拒绝启动）`,
      detail: { tampered: tampered.map((t) => t.id) },
    };
  }
  if (!input.ledgerPresent) {
    return {
      name: 'migrations_checksum',
      status: 'ok',
      message: 'schema_migrations 账本不存在（尚未执行首次迁移，骨架期正常）',
      detail: { applied: 0, expected: input.expected.length, ledgerPresent: false },
    };
  }
  const pending = input.expected.filter((e) => !appliedMap.has(e.id));
  // 反向差集：账本里有、仓库里已无文件的孤儿行。启动时的 runMigrations 会直接
  // 抛 MigrationLedgerError，这里让 /doctor 也能独立看到原因（不再只报 ok）。
  const expectedIds = new Set(input.expected.map((e) => e.id));
  const orphans = input.applied.filter((a) => !expectedIds.has(a.id)).map((a) => a.id);
  const status: CheckStatus = pending.length > 0 || orphans.length > 0 ? 'degraded' : 'ok';
  return {
    name: 'migrations_checksum',
    status,
    message:
      orphans.length > 0
        ? `账本有 ${orphans.length} 条仓库里已不存在的迁移：${orphans.join(', ')}（迁移文件可能未提交或被误删）`
        : pending.length > 0
          ? `有 ${pending.length} 个迁移待应用：${pending.map((p) => p.id).join(', ')}`
          : `已应用 ${input.applied.length} 个迁移，checksum 全部一致`,
    detail: {
      applied: input.applied.length,
      expected: input.expected.length,
      pending: pending.map((p) => p.id),
      orphans,
    },
  };
}

/** 汇总（六项 + overall + 降级标记）。 */
export function assembleDoctorReport(
  items: readonly DoctorItem[],
  meta: { version: string; degraded: boolean; probeMode: boolean; now?: Date },
): DoctorReport {
  return {
    items,
    overall: overallOf(items),
    degraded: meta.degraded,
    generatedAt: (meta.now ?? new Date()).toISOString(),
    version: meta.version,
    probeMode: meta.probeMode,
  };
}
