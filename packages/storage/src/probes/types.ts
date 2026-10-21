/**
 * 七个测试注入点（seam）的接口契约（架构 §3.4）。
 *
 * 归属：S1-INF-02 定义接口与注册机制；S1-QA-06 提供 8 个替身实现
 * （FakeDiskProbe / FakeClock / MemoryVault / FetchStub / SseRecorder /
 *  FakeDbProbe / RedisStub / FailoverRedis 等）。
 *
 * 纪律：生产模式（未设置 NOVEL_TEST_PROBE=1）下替身注册会直接抛错，
 * 替身代码路径不可达；由 probes/registry.ts 在启动即校验。
 */

/** 磁盘探针（EX-13：磁盘满）。 */
export interface DiskProbe {
  /** 路径所在卷的剩余字节数。 */
  freeBytes(path: string): Promise<number>;
  /** 写入（真实实现委托 fs；FakeDiskProbe 可抛 ENOSPC）。 */
  write(path: string, data: Uint8Array): Promise<void>;
}

/** 时钟（备份每日 1 次、预算窗口、ETA）。 */
export interface Clock {
  now(): Date;
  /** 本地日期 YYYY-MM-DD。 */
  today(): string;
  /** 仅测试替身可推进。 */
  advance(ms: number): void;
}

/** Key 保险箱状态（ADR-13；模型 Key 不入 .env，走 KeyVault）。 */
export interface KeyVaultStatus {
  /** 保险箱是否已初始化（存在主密钥/密文文件）。 */
  initialized: boolean;
  /** 已存 Key 的 provider 列表（不返回值本身）。 */
  providers: string[];
  /** 密文能否解密（抽样自检）。 */
  decryptable: boolean;
}

/** Key 保险箱最小接口（ADR-13：模型 Key 不入 .env，加密存 keys.enc）。 */
export interface KeyVault {
  status(): Promise<KeyVaultStatus>;
  has(provider: string): Promise<boolean>;
  /** 按模型配置 id 取明文 Key（仅进程内使用，禁止落日志/响应）。 */
  get(keyId: string): Promise<string | null>;
  /** 写入/覆盖 Key（provider 仅用于 status 展示与 has 判断）。 */
  set(keyId: string, secret: string, provider?: string): Promise<void>;
  /** 删除 Key（模型配置删除或用户主动清除）。 */
  delete(keyId: string): Promise<void>;
}

/** 网络（EX-04/06：502/超时/429/中途截断剧本化响应）。 */
export interface FetchStub {
  fetch(input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response>;
}

/** 单帧 SSE 记录（帧序快照、Last-Event-ID 重放）。 */
export interface SseFrame {
  readonly id: string;
  readonly event: string;
  readonly data: string;
}

/** 流式记录器（服务器侧与客户端侧各一）。 */
export interface SseRecorder {
  record(frame: SseFrame): void;
  frames(): readonly SseFrame[];
  replay(afterId?: string): readonly SseFrame[];
}

/** 数据库探针（§3.4：SELECT 1，2s 超时 + 真实 pg.Pool）。 */
export interface DbPingResult {
  ok: boolean;
  /** 往返延迟毫秒（ok 时）。 */
  roundTripMs?: number;
  /** 失败原因（映射后的 cause，非原始堆栈）。 */
  cause?: DbFailCause;
  message?: string;
}

/** PG 失败原因分类（EX-22 的 detail.cause 口径）。 */
export type DbFailCause =
  | 'connect_failed'
  | 'auth_failed'
  | 'database_missing'
  | 'pool_exhausted'
  | 'admin_shutdown'
  | 'timeout'
  | 'unknown';

/** PgProbe（§3.4 数据库 seam；S1-QA-06 的 FakeDbProbe 实现同一接口）。 */
export interface DbProbe {
  ping(timeoutMs: number): Promise<DbPingResult>;
  /** PG 版本（SHOW server_version）。 */
  serverVersion(): Promise<string>;
  /** SHOW listen_addresses（db_listen_scope 告警子项判定用）。 */
  listenAddresses(): Promise<string[]>;
  /** 已安装扩展及版本（vector/pg_trgm/pgcrypto）。 */
  extensions(): Promise<Array<{ name: string; version: string }>>;
  /** 本项目连接数（AR-11 泄漏告警）。 */
  connectionCount(): Promise<number>;
}

/** Redis 探针（§3.4：PING，500ms 超时 + ioredis）。 */
export interface RedisPingResult {
  ok: boolean;
  roundTripMs?: number;
  cause?: 'connect_failed' | 'timeout' | 'auth_failed' | 'unknown';
  message?: string;
}

/** RedisProbe（§3.4 Redis seam；S1-QA-06 的 RedisStub 实现同一接口）。 */
export interface RedisProbe {
  ping(timeoutMs: number): Promise<RedisPingResult>;
  /** AOF 是否开启（INFO persistence → aof_enabled）。 */
  aofEnabled(): Promise<boolean>;
}

/** 七个 seam 名（与上表一一对应）。 */
export type SeamName =
  | 'disk'
  | 'clock'
  | 'keyvault'
  | 'fetch'
  | 'sse'
  | 'db'
  | 'redis';
