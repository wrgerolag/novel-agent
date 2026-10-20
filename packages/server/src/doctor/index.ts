/**
 * /doctor 对外出口（ops/healthcheck.ts 经 `@novel/server/doctor` 子路径引用，
 * 只拉取 doctor 依赖图，不拉 Fastify 应用工厂）。
 */
'use strict';

export {
  assembleDoctorReport,
  buildDbItem,
  buildDiskItem,
  buildKeyItem,
  buildMigrationsItem,
  buildRedisItem,
  buildVectorItem,
  classifyListenScope,
  compareVersions,
  DISK_WARN_THRESHOLD_BYTES,
  overallOf,
  ROLE_REQUIREMENTS,
  VECTOR_MIN_VERSION,
} from './core';
export type {
  CheckStatus,
  DbCheckInput,
  DiskCheckInput,
  DoctorItem,
  DoctorReport,
  DoctorSubItem,
  KeyCheckInput,
  MigrationsCheckInput,
  RedisCheckInput,
  RoleCapabilityStatus,
  RoleName,
  VectorCheckInput,
} from './core';
export { applyMigrations, createDoctorRuntime, ensureDataDirs } from './runtime';
export type { DoctorRuntime } from './runtime';
