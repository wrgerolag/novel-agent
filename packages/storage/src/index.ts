import type { DomainId, TransitionResult } from '@novel/core-domain';
import type { NovelId } from '@novel/shared-types';

/**
 * 存储与基础设施层（架构 §3.2）。
 *
 * 骨架期占位：PG schema / 仓储接口与 PG 实现 / UnitOfWork / 向量与全文检索 /
 * Redis 适配器 / 备份 / KeyVault / 测试注入点在 S1-DATA-* 与 S1-INF-03 展开。
 *
 * 纪律：基础设施驱动（pg / drizzle-orm / ioredis / better-sqlite3）只允许出现在
 * src/drivers/**（ADR-21；见 src/drivers/pg/README.md），业务层一律面向仓储接口编程。
 */

/** 仓储层主键（与领域层同口径，避免跨层转换）。 */
export type RepoId = NovelId;

/** 仓储操作结果（复用领域层结果形状，保持错误码一致）。 */
export type RepoResult<T> = TransitionResult<T>;

export type { DomainId };
