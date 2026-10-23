/**
 * Electron 桌面壳（S3-INF-01 ① / S3-APP-01 地基）。
 *
 * 主进程不承载业务：`fork` 一个 Node 子进程跑服务，子进程回报就绪后再把状态交给窗口。
 * `--with-runtime` 时先起随包运行时（initdb → PG → Redis，见 @novel/desktop-runtime），
 * 服务子进程接入真实 Fastify 宿主归 S3-APP-01 的下一步。
 *
 * `--spike` 模式：开窗、采样、写 JSON、自动退出（含停止运行时），便于无人值守测量；
 * 手动运行则常驻，窗口里显示服务子进程与运行时状态。
 */
import { fork, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureDatabase, startRuntime, type RuntimeHandles } from '@novel/desktop-runtime';
import { startService, type ServiceHandles } from './service-host';
import { BrowserWindow, app, safeStorage } from 'electron';

interface RuntimeStatus {
  readonly ok: boolean;
  readonly ports: { readonly pg: number; readonly redis: number } | null;
  readonly initdbRan: boolean;
  readonly initdbMs: number | null;
  readonly degraded: readonly { readonly service: 'pg' | 'redis'; readonly from: number; readonly to: number }[];
  readonly error: string | null;
}

interface ServiceStatus {
  readonly ok: boolean;
  readonly origin: string | null;
  readonly readyMs: number | null;
  readonly dbCreated: boolean;
  readonly error: string | null;
}

interface SpikeReport {
  readonly electron: string;
  readonly node: string;
  readonly chrome: string;
  readonly platform: string;
  readonly tAppReadyMs: number;
  readonly tChildReadyMs: number | null;
  readonly tWindowLoadedMs: number | null;
  readonly coldStartMs: number | null;
  readonly childExitCode: number | null;
  readonly childError: string | null;
  readonly residentMb: number | null;
  readonly processCount: number;
  readonly safeStorageAvailable: boolean;
  readonly safeStorageRoundTrip: boolean;
  readonly safeStorageError: string | null;
  readonly safeStorageApi: 'async' | 'sync' | 'none';
  readonly runtime: RuntimeStatus | null;
  readonly tRuntimeReadyMs: number | null;
  readonly service: ServiceStatus | null;
  readonly tServiceReadyMs: number | null;
  readonly tUiLoadedMs: number | null;
  readonly spike: boolean;
}

const spike = process.argv.includes('--spike');
const withRuntime = process.argv.includes('--with-runtime');
const startedAt = Date.now();
const childPath = join(__dirname, 'service', 'health-server.js');

let tAppReadyMs = -1;
let tChildReadyMs: number | null = null;
let tWindowLoadedMs: number | null = null;
let tRuntimeReadyMs: number | null = null;
let childPort: number | null = null;
let child: ChildProcess | null = null;
let childExitCode: number | null = null;
let childError: string | null = null;
let encryptionAvailable: boolean | null = null;
let runtime: RuntimeHandles | null = null;
let runtimeStatus: RuntimeStatus | null = null;
let service: ServiceHandles | null = null;
let mainWindow: BrowserWindow | null = null;
let serviceStatus: ServiceStatus | null = null;
let tServiceReadyMs: number | null = null;
let tUiLoadedMs: number | null = null;
let dbCreated = false;

/** 解包后的运行时目录：打包态在 resources/runtime；开发态由 NOVEL_RUNTIME_ROOT 指定。 */
function runtimeRoot(): string {
  const fromEnv = process.env.NOVEL_RUNTIME_ROOT;
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  if (app.isPackaged) return join(process.resourcesPath, 'runtime');
  return join(__dirname, '..', '..', '..', 'build', 'runtime');
}

/** UI 静态目录：打包态在 resources/ui；开发态优先 NOVEL_UI_DIR，否则用仓库内 ui/dist。 */
function uiDir(): string {
  const fromEnv = process.env.NOVEL_UI_DIR;
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  if (app.isPackaged) return join(process.resourcesPath, 'ui');
  return join(__dirname, '..', '..', '..', 'packages', 'ui', 'dist');
}

/** 数据根：ADR-21 定的是 %LOCALAPPDATA%，Electron 默认的 userData 在 %APPDATA%，故显式取前者。 */
function dataRoot(): string {
  const fromEnv = process.env.NOVEL_DATA_ROOT;
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const localAppData = process.env.LOCALAPPDATA;
  return localAppData === undefined || localAppData === ''
    ? app.getPath('userData')
    : join(localAppData, 'novel-agent');
}

async function startBundledRuntime(): Promise<void> {
  try {
    const handles = await startRuntime({ runtimeRoot: runtimeRoot(), dataRoot: dataRoot() });
    runtime = handles;
    tRuntimeReadyMs = Date.now() - startedAt;
    runtimeStatus = {
      ok: true,
      ports: handles.ports,
      initdbRan: handles.initdbRan,
      initdbMs: handles.initdbMs,
      degraded: handles.degraded,
      error: null,
    };

    // 运行时就绪后才有业务库：首次启动建库，再拉真实服务（服务自己跑迁移与对账）。
    dbCreated = await ensureDatabase({ pgRoot: handles.pgRoot, port: handles.ports.pg, name: "novel_agent" });
    const started = await startService({
      dataRoot: dataRoot(),
      entry: join(__dirname, "service", "server.mjs"),
      databaseUrl: `postgres://postgres@127.0.0.1:${String(handles.ports.pg)}/novel_agent`,
      redisUrl: handles.redisUrl,
      uiDir: uiDir(),
      log: (line) => console.log(`[desktop] ${line}`),
    });
    service = started;
    tServiceReadyMs = Date.now() - startedAt;
    serviceStatus = {
      ok: true,
      origin: started.origin,
      readyMs: started.readyMs,
      dbCreated,
      error: null,
    };
    // 服务就绪后把窗口切到真实 UI（状态页只用于启动期与失败兜底）。
    if (mainWindow !== null && !mainWindow.isDestroyed()) void mainWindow.loadURL(started.origin);
  } catch (error) {
    const message = (error as Error).message;
    if (runtimeStatus?.ok === true) {
      serviceStatus = { ok: false, origin: null, readyMs: null, dbCreated, error: message };
    } else {
      runtimeStatus = {
        ok: false,
        ports: null,
        initdbRan: false,
        initdbMs: null,
        degraded: [],
        error: message,
      };
    }
  }
}

function sampleMemory(): { residentMb: number; processCount: number } {
  const metrics = app.getAppMetrics();
  const kb = metrics.reduce((sum, metric) => sum + metric.memory.workingSetSize, 0);
  return { residentMb: Number((kb / 1024).toFixed(1)), processCount: metrics.length };
}

async function safeStorageProbe(): Promise<{
  available: boolean;
  roundTrip: boolean;
  error: string | null;
  api: 'async' | 'sync' | 'none';
}> {
  const probe = 'novel-agent-safe-storage-probe';
  try {
    // Electron 45 起同步 API 废弃，异步版同样走 DPAPI；S3-APP-01 换真实密钥存储时用这一组。
    const available = await safeStorage.isAsyncEncryptionAvailable();
    if (!available) return { available, roundTrip: false, error: 'DPAPI 不可用', api: 'none' };

    const encrypted = await safeStorage.encryptStringAsync(probe);
    // Electron 45 的异步解密返回 { result, shouldReEncrypt }，不是一个裸字符串——
    // 直接 String() 会得到 [object Object] 并把可用的加密通道误判成不可用。
    const decrypted = await safeStorage.decryptStringAsync(encrypted);
    if (decrypted.result === probe) {
      return { available, roundTrip: true, error: null, api: 'async' };
    }
    const text = decrypted.result;

    // 异步 API 往返不一致时退回同步版并记录现象：这条差异要带给 S3-APP-01，
    // 不能因为「换了个 API 就默认等价」把可用的加密通道判死。
    const syncOk = safeStorage.decryptString(safeStorage.encryptString(probe)) === probe;
    return {
      available,
      roundTrip: syncOk,
      error: `async 往返不一致（解密得到 ${JSON.stringify(text.slice(0, 40))}），已用同步 API 复核`,
      api: 'sync',
    };
  } catch (error) {
    return { available: false, roundTrip: false, error: (error as Error).message, api: 'none' };
  }
}

async function report(windowLoaded: boolean, memory: { residentMb: number; processCount: number }): Promise<SpikeReport> {
  const probe = await safeStorageProbe();
  return {
    electron: process.versions.electron ?? 'unknown',
    node: process.versions.node,
    chrome: process.versions.chrome ?? 'unknown',
    platform: `${process.platform}-${process.arch}`,
    tAppReadyMs,
    tChildReadyMs,
    tWindowLoadedMs,
    // 冷启动口径 = 进程启动到首帧（did-finish-load），不是「采样结束」；采样等待不计入。
    coldStartMs: windowLoaded ? tWindowLoadedMs : null,
    childExitCode,
    childError,
    residentMb: memory.residentMb,
    processCount: memory.processCount,
    safeStorageAvailable: probe.available,
    safeStorageRoundTrip: probe.roundTrip,
    safeStorageError: probe.error,
    safeStorageApi: probe.api,
    runtime: runtimeStatus,
    tRuntimeReadyMs,
    service: serviceStatus,
    tServiceReadyMs,
    tUiLoadedMs,
    spike,
  };
}

async function finish(window: BrowserWindow | null, memory: { residentMb: number; processCount: number }): Promise<void> {
  const payload = await report(tWindowLoadedMs !== null, memory);
  const out = process.env.NOVEL_SPIKE_OUT ?? join(tmpdir(), 'novel-desktop-spike.json');
  writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`[desktop] spike report → ${out}`);
  console.log(JSON.stringify(payload, null, 2));
  child?.kill();
  // 顺序要紧：先停运行时（共享 Promise，before-quit 会等同一个），再销毁窗口。
  // 反过来会触发 window-all-closed → quit → before-quit 提前 app.exit，把 pg_ctl stop 掐断。
  const stoppingService = service;
  const stoppingRuntime = runtime;
  service = null;
  runtime = null;
  await stoppingService?.stop().catch(() => undefined);
  await stoppingRuntime?.stop().catch(() => undefined);
  if (window !== null) window.destroy();
  app.quit();
}

void app.whenReady().then(() => {
  tAppReadyMs = Date.now() - startedAt;
  app.on('window-all-closed', () => {
    app.quit();
  });
  // 退出前必须把运行时停干净：同步阻塞 stop 会让 quit 卡住，直接放行又会留下孤儿 postmaster，
  // 所以 preventDefault → stop → app.exit（stop 幂等，spike 收尾已停过时这里立刻返回）。
  app.on('before-quit', (event) => {
    const stoppingService = service;
    const stoppingRuntime = runtime;
    if (stoppingService === null && stoppingRuntime === null) return;
    event.preventDefault();
    service = null;
    runtime = null;
    void Promise.allSettled([
      stoppingService?.stop() ?? Promise.resolve(),
      stoppingRuntime?.stop() ?? Promise.resolve(),
    ]).then(() => {
      app.exit(0);
    });
  });

  // 运行时与窗口并行起：窗口先显示进度，PG/Redis 就绪后状态页再翻成 ok。
  // 手动模式下退出前也要停，避免留下孤儿 postmaster。
  if (withRuntime) {
    void startBundledRuntime();
  }

  child = fork(childPath, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.on('message', (message: unknown) => {
    const data = message as { type?: string; port?: number };
    if (data.type === 'ready') {
      tChildReadyMs = Date.now() - startedAt;
      childPort = data.port ?? null;
    }
  });
  child.on('error', (error) => {
    childError = error.message;
  });
  child.on('exit', (code) => {
    childExitCode = code;
    if (tChildReadyMs === null && childError === null) childError = `子进程提前退出（code=${String(code)}）`;
  });

  // 窗口不等子进程：先证明壳能起来，再把子进程状态显示出来。
  const window = new BrowserWindow({
    width: 1024,
    height: 720,
    show: !spike,
    title: 'Novel Agent',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });

  mainWindow = window;
  window.webContents.on('did-finish-load', () => {
    if (tWindowLoadedMs === null) tWindowLoadedMs = Date.now() - startedAt;
    else tUiLoadedMs = Date.now() - startedAt;
    const refresh = (): void => {
      if (encryptionAvailable !== null) {
        render();
        return;
      }
      void safeStorage
        .isAsyncEncryptionAvailable()
        .then((value) => {
          encryptionAvailable = value;
          render();
        })
        .catch(() => undefined);
    };
    const render = (): void => {
      const memory = sampleMemory();
      window.webContents
        .executeJavaScript(
          `window.renderStatus(${JSON.stringify({
            electron: process.versions.electron ?? '',
            tAppReadyMs,
            tChildReadyMs,
            tWindowLoadedMs,
            childPort,
            childError,
            residentMb: memory.residentMb,
            processCount: memory.processCount,
            safeStorage: encryptionAvailable ?? false,
            runtime: runtimeStatus,
            tRuntimeReadyMs,
            service: serviceStatus,
            tServiceReadyMs,
          })})`,
        )
        .catch(() => undefined);
    };
    refresh();
    const timer = setInterval(refresh, 1000);
    window.on('closed', () => {
      clearInterval(timer);
    });
    if (spike) {
      // 等子进程就绪或 8s 超时，再留 1.5s 让内存采样稳定（冷启动口径是「到首帧」，已单独记录）。
      // 带运行时的时候要把 initdb（首启 7–8s，干净机器可能 30s+）等进来，
      // 否则 spike 会在运行时还没就绪时退出，把 initdb/pg_ctl 留成孤儿进程。
      const deadline = Date.now() + (withRuntime ? 180_000 : 8_000);
      const waitReady = (): void => {
        const childSettled = tChildReadyMs !== null || Date.now() > deadline;
        // 服务在运行时之后启动：等 serviceStatus 落地才算本轮启动流程结束。
        const runtimeSettled = !withRuntime || serviceStatus !== null || Date.now() > deadline;
        if (childSettled && runtimeSettled) {
          setTimeout(() => {
            void finish(window, sampleMemory());
          }, 1500);
          return;
        }
        setTimeout(waitReady, 100);
      };
      waitReady();
    }
  });

  void window.loadFile(join(__dirname, '..', 'src', 'renderer', 'index.html'));
});
