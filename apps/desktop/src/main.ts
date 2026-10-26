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
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import {
  classifyStartupError,
  ensureDatabase,
  startRuntime,
  type RuntimeHandles,
} from '@novel/desktop-runtime';
import { startService, type ServiceHandles } from './service-host';
import { BrowserWindow, app, dialog, ipcMain, safeStorage } from 'electron';
import { readDesktopState, shouldBackupBeforeUpgrade, writeDesktopState } from './desktop-state';
import {
  isUsableDataRoot,
  readDesktopConfig,
  resolveDataRoot,
  writeDataRootMarker,
  writeDesktopConfig,
} from './desktop-config';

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
  readonly tWindowLoadedMs: number | null;
  readonly coldStartMs: number | null;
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
  readonly startupPhases: readonly { phase: string; atMs: number }[];
  readonly startupPageReady: boolean;
  readonly uiApiChecks: readonly { readonly path: string; readonly status: number; readonly body: string }[];
  readonly spike: boolean;
}

const execFileAsync = promisify(execFile);
const spike = process.argv.includes('--spike');
const withRuntime = process.argv.includes('--with-runtime');
const startedAt = Date.now();

let tAppReadyMs = -1;
let tWindowLoadedMs: number | null = null;
let tRuntimeReadyMs: number | null = null;
let runtime: RuntimeHandles | null = null;
let runtimeStatus: RuntimeStatus | null = null;
let service: ServiceHandles | null = null;
let mainWindow: BrowserWindow | null = null;
let serviceStatus: ServiceStatus | null = null;
let tServiceReadyMs: number | null = null;
let tUiLoadedMs: number | null = null;
let dbCreated = false;
let startupPageReady = false;
let uiApiChecks: { path: string; status: number; body: string }[] = [];

type StepKey = 'data' | 'database' | 'service' | 'ui';
type StepStatus = 'pending' | 'active' | 'done' | 'failed';
interface StartupStep {
  key: StepKey;
  status: StepStatus;
  detail: string;
}
interface StartupState {
  phase: 'boot' | 'runtime' | 'service' | 'ready' | 'failed';
  steps: StartupStep[];
  degraded: { service: 'pg' | 'redis'; from: number; to: number }[];
  error: string | null;
  /** ④：三类首启故障各有文案与可恢复路径；未归类时为 null（只显示原始报错）。 */
  fault: { kind: string; title: string; recovery: string } | null;
  /** 首启选择数据目录时给启动页展示的路径。 */
  dataRoot: string;
  /** 首次启动（无配置、无已有库）时先让用户选择数据目录，不立即 initdb。 */
  needsDataRootChoice: boolean;
}

/** 首启向导的状态（渲染进程只读；每 300ms 推一次，终止于 UI 载入）。 */
const startup: StartupState = {
  phase: 'boot',
  steps: [
    { key: 'data', status: 'active', detail: '' },
    { key: 'database', status: 'pending', detail: '' },
    { key: 'service', status: 'pending', detail: '' },
    { key: 'ui', status: 'pending', detail: '' },
  ],
  degraded: [],
  error: null,
  fault: null,
  dataRoot: '',
  needsDataRootChoice: false,
};
/** 相位迁移时间线（spike 报告与排障用）。 */
const startupPhases: { phase: string; atMs: number }[] = [{ phase: 'boot', atMs: 0 }];

function setPhase(phase: StartupState['phase']): void {
  if (startup.phase === phase) return;
  startup.phase = phase;
  startupPhases.push({ phase, atMs: Date.now() - startedAt });
}

function setStep(key: StepKey, status: StepStatus, detail = ''): void {
  const step = startup.steps.find((item) => item.key === key);
  if (step === undefined) return;
  step.status = status;
  step.detail = detail;
}

function pushStartup(): void {
  if (mainWindow === null || mainWindow.isDestroyed()) return;
  mainWindow.webContents
    .executeJavaScript(`window.renderStartup(${JSON.stringify(startup)})`)
    .catch(() => undefined);
}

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

function desktopConfigPath(): string {
  return join(app.getPath('userData'), 'desktop-config.json');
}

/** 卸载器读取的纯文本路径（`%APPDATA%/NovelAgent/data-root.txt`）。 */
function dataRootMarkerPath(): string {
  return join(app.getPath('appData'), 'NovelAgent', 'data-root.txt');
}

/** ADR-21 的默认数据根：`%LOCALAPPDATA%/novel-agent`。 */
function defaultDataRoot(): string {
  const localAppData = process.env.LOCALAPPDATA;
  return localAppData === undefined || localAppData === ''
    ? app.getPath('userData')
    : join(localAppData, 'novel-agent');
}

/** 数据根优先级：NOVEL_DATA_ROOT（测试/开发）> 用户在向导里保存的目录 > %LOCALAPPDATA%。 */
function dataRoot(): string {
  return resolveDataRoot({
    envRoot: process.env.NOVEL_DATA_ROOT ?? null,
    savedRoot: readDesktopConfig(desktopConfigPath()).dataRoot ?? null,
    localAppData: process.env.LOCALAPPDATA ?? null,
    fallback: app.getPath('userData'),
  });
}

function persistDataRoot(path: string): void {
  if (!isUsableDataRoot(path)) throw new Error('数据目录必须是绝对路径，且不能是盘符根目录');
  writeDesktopConfig(desktopConfigPath(), { dataRoot: path });
  writeDataRootMarker(dataRootMarkerPath(), path);
  startup.dataRoot = path;
}

/** 首次启动且没有已有库时才停下来让用户选目录；spike / 环境变量 / 已保存配置均直接启动。 */
function shouldAskForDataRoot(): boolean {
  if (spike || !withRuntime) return false;
  if ((process.env.NOVEL_DATA_ROOT ?? '') !== '') return false;
  if (readDesktopConfig(desktopConfigPath()).dataRoot !== undefined) return false;
  return !existsSync(join(defaultDataRoot(), 'pgdata'));
}

let runtimeStartRequested = false;

function beginRuntime(): void {
  if (runtimeStartRequested) return;
  runtimeStartRequested = true;
  startup.needsDataRootChoice = false;
  setStep('data', 'active', dataRoot());
  pushStartup();
  void startBundledRuntime();
}

/** 升级前备份：版本变化且已有库时先 pg_dump，失败则中止本次升级（不写新版本状态）。 */
async function backupBeforeUpgrade(handles: RuntimeHandles): Promise<string | null> {
  const statePath = join(dataRoot(), 'desktop-state.json');
  const previousVersion = readDesktopState(statePath).appVersion ?? null;
  const pgdataExists = existsSync(join(dataRoot(), 'pgdata', 'PG_VERSION'));
  if (
    !shouldBackupBeforeUpgrade({
      previousVersion,
      currentVersion: app.getVersion(),
      pgdataExists,
      freshlyInitialized: handles.initdbRan,
    })
  ) {
    return null;
  }
  const backupDir = join(dataRoot(), 'backups');
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(backupDir, `pre_upgrade-${stamp}.dump`);
  const pgDump = join(handles.pgRoot, 'bin', process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump');
  await execFileAsync(
    pgDump,
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(handles.ports.pg),
      '-U',
      'postgres',
      '-Fc',
      '-f',
      file,
      'novel_agent',
    ],
    { env: { ...process.env, PGPASSWORD: process.env.PGPASSWORD ?? '' } },
  );
  console.log(`[desktop] 升级前备份 → ${file}`);
  return file;
}

async function startBundledRuntime(): Promise<void> {
  setPhase('runtime');
  try {
    const handles = await startRuntime({ runtimeRoot: runtimeRoot(), dataRoot: dataRoot() });
    runtime = handles;
    tRuntimeReadyMs = Date.now() - startedAt;
    startup.degraded = [...handles.degraded];
    setStep('data', 'done', dataRoot());
    setStep(
      'database',
      'done',
      handles.initdbRan ? `${String(handles.initdbMs ?? 0)} ms（首次初始化）` : '复用已有数据目录',
    );
    setStep('service', 'active');
    setPhase('service');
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
    const upgradeBackup = await backupBeforeUpgrade(handles);
    if (upgradeBackup !== null) {
      setStep('database', 'done', `升级前备份：${basename(upgradeBackup)}`);
    }
    const started = await startService({
      dataRoot: dataRoot(),
      entry: join(__dirname, "service", "server.mjs"),
      databaseUrl: `postgres://postgres@127.0.0.1:${String(handles.ports.pg)}/novel_agent`,
      redisUrl: handles.redisUrl,
      uiDir: uiDir(),
      migrationsDir: join(__dirname, 'service', 'migrations'),
      log: (line) => console.log(`[desktop] ${line}`),
    });
    service = started;
    tServiceReadyMs = Date.now() - startedAt;
    setStep('service', 'done', `${String(started.readyMs)} ms`);
    // 服务已就绪（迁移成功）才记版本；迁移失败不写，下次启动会重新备份再试。
    try {
      writeDesktopState(join(dataRoot(), 'desktop-state.json'), { appVersion: app.getVersion() });
    } catch (error) {
      console.warn(`[desktop] 写 desktop-state.json 失败（不影响启动）：${(error as Error).message}`);
    }
    setStep('ui', 'active');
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
    const fault = classifyStartupError(error);
    const active = startup.steps.find((item) => item.status === 'active');
    if (active !== undefined) active.status = 'failed';
    startup.error = message;
    startup.fault = { kind: fault.kind, title: fault.title, recovery: fault.recovery };
    setPhase('failed');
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
    tWindowLoadedMs,
    // 冷启动口径 = 进程启动到首帧（did-finish-load），不是「采样结束」；采样等待不计入。
    coldStartMs: windowLoaded ? tWindowLoadedMs : null,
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
    startupPhases: [...startupPhases],
    startupPageReady,
    uiApiChecks,
    spike,
  };
}

/**
 * spike 收尾**只允许一次**：`did-finish-load` 会因「状态页 → 真实 UI」触发两次，
 * 若两次都走收尾，第二次会在第一次的 `pg_ctl stop` 还在飞行中时 `app.quit()`，
 * Electron 进程带着 spawn 的子进程一起结束 → postmaster 成孤儿（实测 5434 残留）。
 */
let finishPromise: Promise<void> | null = null;
/** 同一窗口只允许排一次就绪轮询（第二个 `did-finish-load` 不得再排）。 */
let spikeArmed = false;

async function finish(window: BrowserWindow | null, memory: { residentMb: number; processCount: number }): Promise<void> {
  if (finishPromise !== null) return finishPromise;
  finishPromise = (async () => {
  const payload = await report(tWindowLoadedMs !== null, memory);
  const out = process.env.NOVEL_SPIKE_OUT ?? join(tmpdir(), 'novel-desktop-spike.json');
  writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`[desktop] spike report → ${out}`);
  console.log(JSON.stringify(payload, null, 2));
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
  })();
  return finishPromise;
}

void app.whenReady().then(() => {
  tAppReadyMs = Date.now() - startedAt;
  // 启动失败页的「重试」：整进程重启，避免在半初始化状态里重入 initdb/pg_ctl。
  ipcMain.on('novel:retry-startup', () => {
    app.relaunch();
    app.exit(0);
  });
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

  startup.dataRoot = dataRoot();
  startup.needsDataRootChoice = shouldAskForDataRoot();
  // 卸载器需要知道数据目录；即使本次失败，也先写一份（纯文本，不带换行）。
  try {
    writeDataRootMarker(dataRootMarkerPath(), startup.dataRoot);
  } catch {
    // 写 marker 失败不影响启动；卸载时无法定位数据目录，默认按 %LOCALAPPDATA% 处理。
  }

  ipcMain.handle('novel:choose-data-root', async () => {
    const options = {
      title: '选择数据目录',
      defaultPath: dataRoot(),
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    };
    const result =
      mainWindow === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(mainWindow, options);
    const selected = result.filePaths[0];
    if (result.canceled || selected === undefined) return null;
    persistDataRoot(selected);
    pushStartup();
    return selected;
  });
  ipcMain.on('novel:use-default-data-root', () => {
    startup.dataRoot = defaultDataRoot();
    try {
      writeDataRootMarker(dataRootMarkerPath(), startup.dataRoot);
    } catch {
      // 同上
    }
    beginRuntime();
  });
  ipcMain.on('novel:start-runtime', () => {
    beginRuntime();
  });

  // 运行时与窗口并行起：窗口先显示进度，PG/Redis 就绪后状态页再翻成 ok。
  // 首次启动先让用户确认数据目录；spike/已有库/环境变量直接启动。
  if (withRuntime && !startup.needsDataRootChoice) {
    beginRuntime();
  }


  // 窗口不等子进程：先证明壳能起来，再把子进程状态显示出来。
  const window = new BrowserWindow({
    width: 1024,
    height: 720,
    show: !spike,
    title: 'Novel Agent',
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(__dirname, 'preload.js'),
    },
  });

  mainWindow = window;
  window.webContents.on('did-finish-load', () => {
    if (tWindowLoadedMs === null) {
      // 第一次载入 = 启动页：先画步骤，再按 300ms 节拍推进；UI 载入后停止推送。
      tWindowLoadedMs = Date.now() - startedAt;
      // 自证启动页真的装上了 renderStartup（否则界面是空白，时间线再漂亮也不算数）。
      void window.webContents
        .executeJavaScript('typeof window.renderStartup === "function"')
        .then((value: unknown) => {
          startupPageReady = value === true;
        })
        .catch(() => undefined);
      pushStartup();
      const timer = setInterval(() => {
        if (startup.phase === 'ready' || startup.phase === 'failed' || window.isDestroyed()) {
          clearInterval(timer);
          return;
        }
        pushStartup();
      }, 300);
      window.on('closed', () => {
        clearInterval(timer);
      });
    } else {
      // 第二次载入 = 真实 UI（服务托管 index.html）
      tUiLoadedMs = Date.now() - startedAt;
      setStep('ui', 'done', `${String(tUiLoadedMs)} ms`);
      setPhase('ready');
      // 同源探针：证明「界面 → 本地服务」这条链在真实窗口里通（不是只有 curl 能通）。
      void window.webContents
        .executeJavaScript(
          `Promise.all(
            ['/api/v1/works', '/api/v1/models', '/api/v1/settings'].map((path) =>
              fetch(path)
                .then(async (res) => ({ path, status: res.status, body: (await res.text()).slice(0, 160) }))
                .catch((error) => ({ path, status: 0, body: String(error) })),
            ),
          )`,
        )
        .then((value: unknown) => {
          uiApiChecks = value as { path: string; status: number; body: string }[];
        })
        .catch(() => {
          uiApiChecks = [{ path: 'executeJavaScript', status: 0, body: '调用失败' }];
        });
    }
    if (spike) {
      if (spikeArmed) return;
      spikeArmed = true;
      // 等子进程就绪或 8s 超时，再留 1.5s 让内存采样稳定（冷启动口径是「到首帧」，已单独记录）。
      // 带运行时的时候要把 initdb（首启 7–8s，干净机器可能 30s+）等进来，
      // 否则 spike 会在运行时还没就绪时退出，把 initdb/pg_ctl 留成孤儿进程。
      const deadline = Date.now() + (withRuntime ? 180_000 : 8_000);
      const waitReady = (): void => {
        // 服务在运行时之后启动：等 serviceStatus 落地才算本轮启动流程结束。
        const runtimeSettled = !withRuntime || serviceStatus !== null || Date.now() > deadline;
        if (runtimeSettled) {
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
