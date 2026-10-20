/**
 * DB 白名单守卫（架构 §4 / S1-INF-03 验收①）。
 *
 * 纪律（红线）：本机 5432 上跑着用户既有库（postgres / llm_helper / ashare_fund*），
 * 任何脚本**只允许**操作本项目三个库；被点名的库绝不触碰（建/连/改都不行，
 * 连维护库也只做 CREATE DATABASE 与目录查询，不执行任何 DDL/DML）。
 */
'use strict';

/** 本项目管理的三个库（S1-INF-03 验收①）。 */
export const MANAGED_DATABASES = ['novel_agent', 'novel_agent_test', 'novel_agent_e2e'] as const;

export type ManagedDatabase = (typeof MANAGED_DATABASES)[number];

/** 受保护库（显式拒绝名单；ashare_fund* 为前缀匹配）。 */
export const PROTECTED_DATABASE_PATTERNS: readonly RegExp[] = [
  /^postgres$/,
  /^template[01]$/,
  /^llm_helper$/,
  /^ashare_fund/,
];

/** 是否受保护库。 */
export function isProtectedDatabase(name: string): boolean {
  return PROTECTED_DATABASE_PATTERNS.some((re) => re.test(name));
}

/** 是否为本项目管理库（正白名单）。 */
export function isManagedDatabase(name: string): name is ManagedDatabase {
  return (MANAGED_DATABASES as readonly string[]).includes(name);
}

/**
 * 目标库守卫：必须是正白名单成员，否则抛错（错误信息含完整白名单）。
 * 所有会改变数据库状态的调用点必须先过此函数。
 */
export function assertManagedDatabase(name: string): asserts name is ManagedDatabase {
  if (isProtectedDatabase(name)) {
    throw new Error(
      `拒绝操作受保护数据库 "${name}"（postgres/llm_helper/ashare_fund* 为红线，绝不触碰）`,
    );
  }
  if (!isManagedDatabase(name)) {
    throw new Error(
      `拒绝操作未纳管数据库 "${name}"；本项目白名单仅允许：${MANAGED_DATABASES.join(', ')}`,
    );
  }
}

/** 维护库连接说明（db-init 连 postgres 仅用于 CREATE DATABASE + 目录查询）。 */
export const MAINTENANCE_DB = 'postgres';
