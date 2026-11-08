/**
 * 真实服务宿主（S3-APP-01）：把 esbuild 打好的 Fastify 单文件拉起来并等它就绪。
 *
 * 与 `@novel/desktop-runtime` 的分工：那个包只管 PG/Redis 的生命周期；这里管
 * 「服务进程 + 端口 + 环境变量 + /doctor 探活」。主进程不直接承载业务（ADR-15）。
 *
 * 环境变量按 `packages/server/src/config.ts` 的必填键逐项给全：
 * 桌面版没有 `.env`，数据库/Redis 地址只能来自运行时分配的实际端口。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { request } from 'node:http';
import { createServer } from 'node:net';

export interface ServiceHostOptions {
  /** 可变数据根（与 PG/Redis 同根，备份/导出都落在它下面）。 */
  readonly dataRoot: string;
  /** 服务入口文件（打包后为 resources/app.asar/dist/service/server.mjs）。 */
  readonly entry: string;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  /** 桌面版 UI 目录；提供后由服务自己托管静态资源。 */
  readonly uiDir?: string;
  /** 迁移文件目录；桌面版指向随服务打包的副本。 */
  readonly migrationsDir?: string;
  readonly portCandidates?: readonly number[];
  readonly log?: (line: string) => void;
  readonly readyTimeoutMs?: number;
  readonly extraEnv?: NodeJS.ProcessEnv;
}

export interface ServiceHandles {
  readonly port: number;
  readonly origin: string;
  readonly readyMs: number;
  /**
   * 就绪时的 /doctor 快照。
   *
   * 「服务起来了」和「服务连得上库」是两件事：PG 不可达时服务按 EX-22 进只读降级并且
   * 照常监听（设计上不退出），只看 HTTP 就绪就把窗口翻成界面，用户看到的是
   * 「书全没了」而不是「库没连上」。所以这里把 db 那一项单独带出去给主进程判。
   */
  readonly doctor: { readonly overall: string; readonly failingItems: readonly string[] };
  readonly stop: () => Promise<void>;
  readonly readLog: () => string;
}

const DEFAULT_PORTS = [7801, 7802, 7803, 7804, 7805];

/**
 * 解析 /doctor 响应体。
 *
 * 坏响应（非 JSON、没有 items）一律返回 `doctor:unparsable` 而不是空数组——
 * 空数组会被主进程判成「一切正常」，一个读不懂的健康检查绝不能变成绿灯。
 */
export function parseDoctorSnapshot(body: string): { overall: string; failingItems: string[] } {
  try {
    const parsed = JSON.parse(body) as {
      overall?: string;
      items?: readonly { name?: string; status?: string }[];
    };
    if (!Array.isArray(parsed.items)) {
      return { overall: 'unknown', failingItems: ['doctor:unparsable'] };
    }
    const failing = parsed.items
      .filter((item) => item.status !== undefined && item.status !== 'ok')
      .map((item) => `${String(item.name)}:${String(item.status)}`);
    return { overall: parsed.overall ?? 'unknown', failingItems: failing };
  } catch {
    return { overall: 'unknown', failingItems: ['doctor:unparsable'] };
  }
}

function fetchDoctor(port: number): Promise<{ overall: string; failingItems: string[] }> {
  return new Promise((resolveDoctor) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/doctor', method: 'GET', timeout: 3_000 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolveDoctor(parseDoctorSnapshot(body)));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolveDoctor({ overall: 'unknown', failingItems: ['doctor:timeout'] });
    });
    req.on('error', () => resolveDoctor({ overall: 'unknown', failingItems: ['doctor:error'] }));
    req.end();
  });
}

function probeHttp(port: number, timeoutMs = 1_500): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    const req = request({ host: '127.0.0.1', port, path: '/doctor', method: 'GET', timeout: timeoutMs }, (res) => {
      res.resume();
      resolveProbe(res.statusCode !== undefined && res.statusCode < 500);
    });
    req.on('timeout', () => {
      req.destroy();
      resolveProbe(false);
    });
    req.on('error', () => resolveProbe(false));
    req.end();
  });
}

/**
 * 把子进程输出按行切开：末尾没有换行的那一段是**半行**，要留在缓冲区等下一个 chunk。
 * 一条 JSON 日志被拆成两个 chunk 时，若不这么处理就会印成两行看不懂的垃圾。
 * 空行丢掉（uvicorn/tqdm 之类的刷新会连发空行，原先把日志冲成一屏空白）。
 */
export function splitLogLines(buffer: string): { readonly lines: readonly string[]; readonly rest: string } {
  const parts = buffer.split(/\r?\n/u);
  const rest = parts.pop() ?? '';
  return { lines: parts.map((line) => line.trim()).filter((line) => line !== ''), rest };
}

async function pickPort(candidates: readonly number[]): Promise<number> {
  for (const port of candidates) {
    // 能探测到 HTTP 说明被占；探测不通再看 TCP 是否可绑（用 server 会与 probeHttp 重叠，简化：绑一次）
    const free = await new Promise<boolean>((resolveFree) => {
      const server = createServer();
      server.once('error', () => resolveFree(false));
      server.once('listening', () => {
        server.close(() => resolveFree(true));
      });
      server.listen({ port, host: '127.0.0.1', exclusive: true });
    });
    if (free) return port;
  }
  throw new Error(`服务端口候选已用尽：${candidates.join('、')}`);
}

export async function startService(options: ServiceHostOptions): Promise<ServiceHandles> {
  const log = options.log ?? (() => undefined);
  /**
   * 就绪超时：默认 10 分钟，而不是 2 分钟。
   *
   * 带迁移启动时，迁移器会先做一次**整库 pg_dump 升级前备份**再执行迁移——
   * 本机实测 584MB 的库这一次备份就要两分钟以上，2 分钟超时会先于迁移完成触发
   * `init_timeout`，服务被杀掉、迁移根本没跑（作者看到的是「数据库没启动完成」，
   * 实际是备份还没结束）。就绪探测本身是轻量 HTTP 轮询，放宽超时不会掩盖真正的启动失败：
   * 进程退出与致命错误仍然立即失败。
   */
  const readyTimeoutMs = options.readyTimeoutMs ?? 600_000;
  const port = await pickPort(options.portCandidates ?? DEFAULT_PORTS);

  let output = '';
  /**
   * 服务子进程的输出**以前只攒在内存里**（`readLog` 只在启动失败页露一次），
   * 于是运行期那些要紧的说明——比如「抽取开始前把嵌入模型让开显存」——作者永远看不到。
   * 现在按行转出去；攒内存的行为原样保留，失败页还要靠它拼最后 600 字。
   */
  const emitLines = (buffer: string): string => {
    const { lines, rest } = splitLogLines(buffer);
    for (const line of lines) log(`[service] ${line}`);
    return rest;
  };
  let stdoutPending = '';
  let stderrPending = '';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // 桌面版没有 .env：config.ts 的必填键在这里逐项给全（测试/端到端地址与主库同源）。
    NOVEL_PORT: String(port),
    NOVEL_DATA_DIR: options.dataRoot,
    NOVEL_LOG_LEVEL: 'info',
    NOVEL_STORAGE_MODE: 'pg',
    NOVEL_SYNC_MODE: 'on',
    DATABASE_URL: options.databaseUrl,
    DATABASE_URL_TEST: options.databaseUrl,
    DATABASE_URL_E2E: options.databaseUrl,
    REDIS_URL: options.redisUrl,
    TEST_REDIS_URL: options.redisUrl,
    E2E_REDIS_URL: options.redisUrl,
    ...(options.uiDir === undefined ? {} : { NOVEL_UI_DIR: options.uiDir }),
    ...(options.migrationsDir === undefined ? {} : { NOVEL_MIGRATIONS_DIR: options.migrationsDir }),
    ...options.extraEnv,
  };
  // 用 Electron 自带的 Node 跑单文件服务：fork 等价物是 spawn + ELECTRON_RUN_AS_NODE。
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  const child: ChildProcess = spawn(process.execPath, [options.entry], {
    cwd: options.dataRoot,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    output += text;
    stdoutPending = emitLines(stdoutPending + text);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    output += text;
    stderrPending = emitLines(stderrPending + text);
  });

  const startedAt = Date.now();
  const deadline = startedAt + readyTimeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`服务进程提前退出（code=${String(child.exitCode)}）｜${output.slice(-600)}`);
    }
    if (await probeHttp(port)) {
      log(`服务就绪：http://127.0.0.1:${String(port)}（${String(Date.now() - startedAt)}ms）`);
      return {
        port,
        origin: `http://127.0.0.1:${String(port)}`,
        readyMs: Date.now() - startedAt,
        doctor: await fetchDoctor(port),
        stop: async () => {
          if (child.exitCode === null) child.kill();
          await new Promise<void>((done) => {
            if (child.exitCode !== null) return done();
            child.once('exit', () => done());
            setTimeout(done, 5_000);
          });
        },
        readLog: () => output,
      };
    }
    await new Promise((sleep) => setTimeout(sleep, 300));
  }
  child.kill();
  throw new Error(
    `服务在 ${String(readyTimeoutMs)}ms 内未就绪｜若刚更新过版本，可能是升级前的整库备份仍在进行：` +
      `先退出应用，在仓库根执行 pnpm db:migrate 完成迁移后再启动｜${output.slice(-600)}`,
  );
}
