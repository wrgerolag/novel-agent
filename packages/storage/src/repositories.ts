/**
 * 仓储集合装配（业务层的唯一入口：`createRepositories(pool, { dataDir })`）。
 *
 * 业务层只拿到 `RepositorySet`（接口 + 能力 + 事务），拿不到 `pg` 的类型，
 * 也拿不到裸连接——ADR-21 的「缝」在这里合上。
 */
'use strict';

import { createPgCapabilities } from './drivers/pg/capabilities';
import { createExecutor } from './drivers/pg/executor';
import { createPgRepositories } from './drivers/pg/repositories';
import { createPgUnitOfWork } from './drivers/pg/unit-of-work';
import type { PgPool } from './drivers/pg/pool';
import type { Executor, RepositorySet, UnitOfWork } from './repository/ports';

export interface CreateRepositoriesOptions {
  /** 数据目录（磁盘闸门探测 `{dataDir}/tmp`）。 */
  readonly dataDir: string;
  /** 连接池上限（默认 10，与 pool.ts 一致）。 */
  readonly maxConns?: number;
  /** 允许注入现成的事务实现（测试用；默认按同一 pool 构造）。 */
  readonly uow?: UnitOfWork;
}

/** 装配 PG 实现（当前唯一实现；SQLite 位已在 ADR-21 中取消）。 */
export function createRepositories(pool: PgPool, options: CreateRepositoriesOptions): RepositorySet {
  const repos = createPgRepositories(pool);
  const uow = options.uow ?? createPgUnitOfWork(pool, { dataDir: options.dataDir });
  const capabilities = createPgCapabilities(
    options.maxConns === undefined ? {} : { maxConns: options.maxConns },
  );

  return { ...repos, capabilities, uow };
}

/** 把连接池包成 Executor（供 reconcile / 只读查询等不走事务的场景使用）。 */
export function createPoolExecutor(pool: PgPool): Executor {
  return createExecutor(pool);
}
