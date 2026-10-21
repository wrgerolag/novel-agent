/**
 * PgProbe —— PG 测试集群控制探针（S1-QA-06 的第 8 个替身位；架构 §3.4）。
 *
 * 职责：对 **5433 独立测试实例**执行 start / stop / stop-immediate /
 * setMaxConnections / terminateBackends。**绝不操作 5432**（用户的
 * postgresql-x64-16 上跑着 llm_helper / ashare_fund，停它等于搞挂别的主机）。
 *
 * 护栏：
 * - 构造时断言 port === 5433（5432 / 6379 一律拒绝）
 * - 断言数据目录不是系统 PG 数据目录
 * - 所有 exec 都带 `-D <测试目录>` 或不带 -D（psql 走 -p 5433），不会误伤系统实例
 *
 * 可注入 Runner 便于单测断言命令构造（不真执行）。
 */
'use strict';

import { execFileSync } from 'node:child_process';

/** 唯一允许被「真停」的端口（C1/C2 纪律：只停 5433 测试实例）。 */
export const TEST_CLUSTER_PORT = 5433;

/** 系统 PG 数据目录（禁止作为测试集群目录）。 */
const FORBIDDEN_DATA_DIRS = [
  'C:/Program Files/PostgreSQL/16/data',
  'C:\\Program Files\\PostgreSQL\\16\\data',
];

/** 命令执行器（默认 execFileSync；单测注入假实现）。 */
export type ClusterRunner = (exe: string, args: readonly string[]) => { readonly stdout: string };

export const defaultClusterRunner: ClusterRunner = (exe, args) => {
  // `pg_ctl start` 启动的 postmaster 会继承 stdout/stderr；若用 pipe，execFileSync
  // 会等管道 EOF（postmaster 不退出）→ 60s 超时并杀掉 pg_ctl。start 的日志由
  // `-l` 写文件，因此这里用 ignore；调用方用 pg_isready 轮询就绪。
  const isStart = args.includes('start');
  const stdout = execFileSync(exe, [...args], {
    encoding: 'utf8',
    stdio: isStart ? 'ignore' : ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    // pg_ctl -w 的就绪探测走 libpq：默认会用 OS 用户 ASUS 连接（角色不存在）而一直等待。
    // 显式 PGUSER=postgres 让「启动完成」判定与测试集群的 superuser 一致。
    env: { ...process.env, PGUSER: 'postgres', PGPASSWORD: '' },
  });
  return { stdout: typeof stdout === 'string' ? stdout : '' };
};

export interface PgClusterConfig {
  /** 测试集群数据目录（initdb -D 的产物；项目外临时目录）。 */
  readonly dataDir: string;
  /** 端口：**只允许 5433**。 */
  readonly port: number;
  /** PG bin 目录（默认 PG16 安装目录）。 */
  readonly binDir?: string;
  /** 日志文件（pg_ctl -l）。 */
  readonly logFile?: string;
}

/** 端口护栏（导出供测试与其他脚本复用）。 */
export function assertTestClusterPort(port: number): void {
  if (port !== TEST_CLUSTER_PORT) {
    throw new Error(
      `拒绝操作端口 ${port}：PgProbe 只允许 ${TEST_CLUSTER_PORT}（独立测试实例）。5432 是用户服务 postgresql-x64-16，任何脚本/测试都不得停止或修改它`,
    );
  }
}

export class PgProbe {
  private readonly config: Required<PgClusterConfig>;
  private readonly run: ClusterRunner;

  constructor(config: PgClusterConfig, runner: ClusterRunner = defaultClusterRunner) {
    assertTestClusterPort(config.port);
    if (FORBIDDEN_DATA_DIRS.some((dir) => config.dataDir.toLowerCase() === dir.toLowerCase())) {
      throw new Error(`拒绝把系统 PG 数据目录当作测试集群：${config.dataDir}`);
    }
    if (config.dataDir.trim() === '') {
      throw new Error('PgProbe：dataDir 不能为空');
    }
    this.config = {
      dataDir: config.dataDir,
      port: config.port,
      binDir: config.binDir ?? 'C:/Program Files/PostgreSQL/16/bin',
      // 日志必须放在数据目录**外**：Windows 崩溃恢复会 fsync 数据目录，
      // 数据目录内的日志文件被 pg_ctl 持有 → sharing violation → 恢复卡 30s+。
      logFile: config.logFile ?? `${config.dataDir}.log`,
    };
    this.run = runner;
  }

  /** pg_ctl status（running=false 时 pg_ctl 退出码非 0 → 视为未运行）。 */
  status(): boolean {
    try {
      const out = this.run(`${this.config.binDir}/pg_ctl.exe`, ['-D', this.config.dataDir, 'status']);
      return /server is running/i.test(out.stdout);
    } catch {
      return false;
    }
  }

  /**
   * 启动测试集群（不等待就绪）。
   *
   * Windows 上 `pg_ctl -w start` 可能永久等待（就绪探测走 libpq，与 cygwin
   * postmaster 的 ready 信号不同步）；调用方必须用 pg_isready 轮询
   * （test-pg-init / ai08-crash 已做）。
   */
  start(): void {
    this.run(`${this.config.binDir}/pg_ctl.exe`, [
      '-D',
      this.config.dataDir,
      '-l',
      this.config.logFile,
      'start',
    ]);
  }

  /** 轮询 pg_isready 直到 5433 接受连接（start 不等待就绪，调用方用本方法）。 */
  waitReady(timeoutMs = 60_000): void {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        this.run(`${this.config.binDir}/pg_isready.exe`, [
          '-h',
          '127.0.0.1',
          '-p',
          String(this.config.port),
          '-U',
          'postgres',
        ]);
        return;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
    }
    throw new Error(`5433 测试集群 ${String(timeoutMs)}ms 内未就绪`);
  }

  /** 正常停止（fast）。 */
  stop(): void {
    this.run(`${this.config.binDir}/pg_ctl.exe`, ['-D', this.config.dataDir, 'stop', '-m', 'fast']);
  }

  /** 数据库崩溃档：immediate 停止（C1 子档②的载体）。 */
  stopImmediate(): void {
    this.run(`${this.config.binDir}/pg_ctl.exe`, [
      '-D',
      this.config.dataDir,
      'stop',
      '-m',
      'immediate',
    ]);
  }

  /**
   * 注入 max_connections（ALTER SYSTEM 需重启生效，调用方负责重启）。
   * 只对 5433 测试实例执行。
   */
  setMaxConnections(max: number): void {
    if (!Number.isInteger(max) || max < 1) throw new Error(`PgProbe：max_connections 非法：${max}`);
    this.psql('postgres', `ALTER SYSTEM SET max_connections = ${max}`);
  }

  /**
   * 踢掉指定库的全部连接（EX-25 恢复时连接占用用例）。
   * 条件用 `datname = current_database()`，避免硬编码库名在 _test 库命中 0 行。
   */
  terminateBackends(database: string): void {
    this.psql(
      database,
      `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`,
    );
  }

  /** 通过 psql 执行 SQL（只连本测试实例的端口）。 */
  private psql(database: string, sql: string): void {
    this.run(`${this.config.binDir}/psql.exe`, [
      '-h',
      '127.0.0.1',
      '-p',
      String(this.config.port),
      '-U',
      'postgres',
      '-d',
      database,
      '-tAc',
      sql,
    ]);
  }
}
