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
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

import {
  LOCAL_EMBEDDING_DEFAULTS,
  LOCAL_RERANK_DEFAULTS,
  classifyStartupError,
  ensureDatabase,
  ensureLocalRerankService,
  ensureLocalVectorService,
  ensureLocalWriterService,
  localEmbeddingBaseUrl,
  localRerankBaseUrl,
  type LocalWriterStatus,
  probeTcpOpen,
  startRuntime,
  type LocalVectorStatus,
  type RuntimeHandles,
} from '@novel/desktop-runtime';
import { ensureLocalVectorConfigs } from './local-vector';
import { startService, type ServiceHandles } from './service-host';
import { BrowserWindow, Menu, Tray, app, dialog, globalShortcut, ipcMain, nativeImage, safeStorage } from 'electron';
import { readDesktopState, shouldBackupBeforeUpgrade, writeDesktopState } from './desktop-state';
import {
  isUsableDataRoot,
  normalizeDatabaseConfig,
  readDesktopConfig,
  resolveDataRoot,
  writeDataRootMarker,
  writeDesktopConfig,
} from './desktop-config';
import { DEFAULT_TARGET, planDatabaseSource, withAttachedPassword, type DatabasePlan } from './database-plan';
import { loadDatabasePassword, saveDatabasePassword, type StorageCipher } from './db-credential';
import { prunePreUpgradeBackups } from './desktop-backups';
import { attachDesktopConsole, desktopLogPath } from './desktop-log';
import { shouldAskForDataRoot as shouldAskForDataRootMode, shouldStartBackend } from './startup-mode';
import type {
  DesktopCloseAction,
  DesktopDatabaseSource,
  DesktopInfo,
  DesktopRerankStatus,
  DesktopVectorStatus,
  DesktopWriterStatus,
} from '@shared';

interface RuntimeStatus {
  readonly ok: boolean;
  readonly ports: { readonly pg: number; readonly redis: number } | null;
  readonly initdbRan: boolean;
  readonly initdbMs: number | null;
  readonly degraded: readonly { readonly service: 'pg' | 'redis'; readonly from: number; readonly to: number }[];
  /** 库来源要进 spike 报告：随包集群与附着实例的冷启动、体积、退出语义都不同。 */
  readonly pgSource: 'bundled' | 'external';
  /** 附着时是自证回来的库名；随包时是本地集群路径。 */
  readonly database: string | null;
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
  /**
   * 服务子进程的日志尾部。
   *
   * 放在报告里是因为缺了它就只能对着 `E_INTERNAL` 干瞪眼：同源探针在窗口里跑，
   * 真错误打在子进程 stdout 上，而 stdout 被 service-host 收在内存里从不打印。
   * 桌面版与开发态的差异（cwd、环境变量、用 Electron 的 Node）全靠这一条才查得动。
   */
  readonly serviceLogTail: string | null;
  readonly spike: boolean;
}

const execFileAsync = promisify(execFile);
const spike = process.argv.includes('--spike');
/**
 * 本次启动是否起后端。判定与理由抽到 `startup-mode.ts` 并有测试钉住——
 * 这里曾经只认 `--with-runtime`，导致双击启动的安装版根本不跑后端。
 */
const withRuntime = shouldStartBackend(process.argv, app.isPackaged);
/** 快捷启动的全局热键（Win/Linux 为 Ctrl+Alt+N，macOS 为 Cmd+Alt+N）。 */
const GLOBAL_SHORTCUT = 'CommandOrControl+Alt+N';
const startedAt = Date.now();

let tAppReadyMs = -1;
let tWindowLoadedMs: number | null = null;
let tRuntimeReadyMs: number | null = null;
let runtime: RuntimeHandles | null = null;
let runtimeStatus: RuntimeStatus | null = null;
let service: ServiceHandles | null = null;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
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
  /** 库来源还没定：启动页据此显示「随包 / 本机已有」的选择表单。 */
  needsDatabaseChoice: boolean;
  /** 库来源：随包集群还是附着本机已有实例（ADR-21 改向）。 */
  databaseSource: 'undecided' | 'bundled' | 'external';
  /** 给启动页的一行说明：附着到了哪个实例，或为什么只能走随包。 */
  databaseNote: string;
  /** 壳日志的绝对路径；失败页要把它印出来——原本文案只写「查看数据目录下的日志文件」，
   * 而那目录是服务端的，启动失败时经常是空的。 */
  logPath: string;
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
  needsDatabaseChoice: false,
  databaseSource: 'undecided',
  databaseNote: '',
  logPath: '',
};
/** 相位迁移时间线（spike 报告与排障用）。 */
const startupPhases: { phase: string; atMs: number }[] = [{ phase: 'boot', atMs: 0 }];

/**
 * 壳自己的日志（`userData/desktop.log`）。
 *
 * 打包后的 Electron 是 GUI 子系统进程，**双击启动时它的 stdout 没人接**：现场故障只出现在
 * 界面上、关掉就没了。落点用 userData 而不是数据目录——数据目录本身可能正是失败原因，
 * 而且它要等首启表单答完才定，早期故障就没地方写。
 */
const shellLog = attachDesktopConsole(desktopLogPath(app.getPath('userData')));
startup.logPath = shellLog.path;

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
  return shouldAskForDataRootMode({
    argv: process.argv,
    isPackaged: app.isPackaged,
    envRoot: process.env.NOVEL_DATA_ROOT ?? null,
    savedRoot: readDesktopConfig(desktopConfigPath()).dataRoot ?? null,
    defaultClusterExists: existsSync(join(defaultDataRoot(), 'pgdata')),
  });
}

/** 附着模式下的库密码；只在本进程内存活，交给服务子进程与 pg_dump，不落任何明文文件。 */
let externalPassword = '';
/** 附着模式下配置里的身份：pg_dump 与建库判断都要用它，不能假设超级用户叫 postgres。 */
let externalDatabaseUser = 'postgres';
let externalDatabaseName = 'novel_agent';
/**
 * 启动后确定的库事实快照（设置页只读展示用）。
 *
 * 不现从 config 拼：config 是「意图」，`runtime.externalIdentity` 才是「连上的确实是它」，
 * 两者不一致时设置页显示的应该是后者。
 */
let databaseSnapshot: {
  source: 'bundled' | 'external';
  host: string | null;
  port: number;
  user: string;
  database: string | null;
  serverVersion: string | null;
  dataDirectory: string | null;
} | null = null;
/** 关闭行为偏好，设置页改完立刻生效（不用重启）。 */
let closeAction: DesktopCloseAction = 'tray';
/** 本机向量服务这一步的最新结论（设置页「桌面」分栏读它；未跑过时为 null）。 */
let vectorSnapshot: DesktopVectorStatus | null = null;
/** 本机重排服务的结论；与嵌入分两条，因为缺席的后果不同（重排只降精排，嵌入是没语义召回）。 */
let rerankSnapshot: DesktopRerankStatus | null = null;
/** 本应用亲手起的重排子进程——只有自己起的才允许自己停（别人的照旧不动）。 */
let rerankChild: ChildProcess | null = null;
/** 本应用亲手起的 llama-server——同上，只有自己起的才允许自己停。 */
let writerChild: ChildProcess | null = null;
/** 本机主笔的结论（设置页「桌面」分栏读它；未跑过时为 null）。 */
let writerSnapshot: DesktopWriterStatus | null = null;

/** 随包重排脚本：打包态在 `resources/models/`，开发态直接用仓库里的 `ops/`。 */
function rerankScriptPath(): string {
  if (app.isPackaged) return join(process.resourcesPath, 'models', 'rerank-server.py');
  return join(__dirname, '..', '..', '..', 'ops', 'rerank-server.py');
}

async function probeHealth(url: string): Promise<{ ok: boolean; body?: string }> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    const body = await response.text();
    return { ok: response.ok, body };
  } catch (error) {
    return { ok: false, body: (error as Error).message };
  }
}

/**
 * 启动即接上本机向量模型：确认 Ollama 在跑且模型已装，就绪且库里一条嵌入配置都没有时
 * 经服务自己的接口补一条**无 Key** 的配置；再看本机重排服务（`rerank-server.py`）——
 * 不在跑就用自己的 python 起一个。
 *
 * 放在服务就绪之后、且**不排在启动链上等它**：`ollama list` 在 server 没跑时会顺手把
 * server 带起来（本机实测约 4s，冷机器更久），拦在启动链上等于让用户多盯几秒进度条。
 * 失败只记状态——向量缺席时检索按既有口径降级到词法，写作不受影响。
 */
async function attachLocalModelServices(apiBase: string): Promise<void> {
  vectorSnapshot = {
    state: 'probing',
    model: LOCAL_EMBEDDING_DEFAULTS.model,
    baseUrl: localEmbeddingBaseUrl(),
    note: '正在确认本机向量服务…',
    seeded: false,
  };
  rerankSnapshot = {
    state: 'failed',
    model: LOCAL_RERANK_DEFAULTS.model,
    baseUrl: localRerankBaseUrl(),
    note: '正在确认本机重排服务…',
    startedByUs: false,
  };
  const status: LocalVectorStatus = await ensureLocalVectorService();
  vectorSnapshot = {
    state: status.state,
    model: status.model,
    baseUrl: status.baseUrl,
    note: status.note,
    seeded: false,
  };
  console.log(`[desktop] 本机向量服务：${status.note}`);
  // 两条状态都拿到之后才对齐库：重排要先知道服务在不在，才能决定「补写 rerank 行」还是什么都不写。
  // 8090 上已经有东西就复用（可能是用户自己起的，绝不接管、更不停它）；没有就用自己的 python
  // 把随包的 `rerank-server.py` 起起来——只有本应用起的那个才记在 rerankChild 里，退出时才允许停。
  const rerank = await ensureLocalRerankService({
    scriptPath: rerankScriptPath(),
    tcpOpen: probeTcpOpen,
    health: probeHealth,
    // 先探依赖再起服务：少了包的话服务永远起不来，与其等 180 秒不如当场说清装什么。
    runChecked: (exe, args) =>
      execFileAsync(exe, [...args], { encoding: 'utf8', timeout: 60_000, windowsHide: true }).then(
        () => undefined,
      ),
    spawnService: (pythonExe, scriptPath, port) => {
      const child = spawn(pythonExe, [scriptPath, '--port', String(port)], {
        cwd: dirname(scriptPath),
        detached: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // 中文 Windows 上 python 默认按 GBK 写管道，而我们按 UTF-8 解码 ⇒ 日志里全是乱码。
        // 显式要 UTF-8，设置页与 desktop.log 才读得懂重排服务在说什么。
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      });
      rerankChild = child;
      // 子进程输出按行落日志：uvicorn/tqdm 会连发空行与进度刷新，整块原样写会把 desktop.log
      // 冲成一屏空行；python 在中文 Windows 上写的是 GBK，解码后是乱码，也只能保留原文不做猜测。
      const pipeRerank = (level: 'log' | 'warn'): (chunk: Buffer) => void => {
        let pending = '';
        return (chunk: Buffer): void => {
          pending += chunk.toString('utf8');
          const lines = pending.split(/\r?\n/u);
          pending = lines.pop() ?? '';
          for (const line of lines) {
            const text = line.trim();
            if (text !== '') console[level](`[rerank] ${text}`);
          }
        };
      };
      child.stdout?.on('data', pipeRerank('log'));
      child.stderr?.on('data', pipeRerank('warn'));
      return child.pid ?? null;
    },
  });
  rerankSnapshot = {
    state: rerank.state,
    model: rerank.model,
    baseUrl: rerank.baseUrl,
    note: rerank.note,
    startedByUs: rerank.startedByUs,
  };
  console.log(`[desktop] 本机重排服务：${rerank.note}`);

  // 本机主笔：与嵌入/重排同一条纪律（复用/不接管/只停自己的），
  // 额外两条前提——没有 NOVEL_LLAMA_SERVER + NOVEL_LLAMA_MODEL 就什么都不做（不猜路径、不下权重），
  // 拉起时必须带 --reasoning off，否则思考型模型正文全进 reasoning_content，章节会拿到空正文。
  const writer: LocalWriterStatus = await ensureLocalWriterService({
    tcpOpen: probeTcpOpen,
    health: probeHealth,
    exists: (path) => existsSync(path),
    spawnService: (exePath, args) => {
      const child = spawn(exePath, [...args], {
        detached: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      writerChild = child;
      // llama.cpp 的日志是 UTF-8；按行落盘，避免一次大刷屏把 desktop.log 冲成空行。
      const pipe = (level: 'log' | 'warn') => (chunk: Buffer) => {
        let pending = '';
        pending += chunk.toString('utf8');
        for (const line of pending.split(/\r?\n/u)) {
          const text = line.trim();
          if (text !== '') console[level](`[llama] ${text}`);
        }
      };
      child.stdout?.on('data', pipe('log'));
      child.stderr?.on('data', pipe('warn'));
      return child.pid ?? null;
    },
  });
  writerSnapshot = {
    state: writer.state,
    model: writer.model,
    baseUrl: writer.baseUrl,
    note: writer.note,
    startedByUs: writer.startedByUs,
  };
  console.log(`[desktop] 本机主笔：${writer.note}`);

  const report = await ensureLocalVectorConfigs({ apiBase, status, rerank, writer });
  vectorSnapshot = { ...vectorSnapshot, seeded: report.action === 'seed' && report.modelId !== null };
  if (report.rerankNote !== undefined && report.rerankModelId != null) {
    rerankSnapshot = { ...rerankSnapshot, note: report.rerankNote };
  }
  if (report.writerNote !== undefined) {
    console.log(`[desktop] 本机主笔落库：${report.writerNote}`);
  }
}

/** DPAPI 密文与 config 同目录（`%APPDATA%\NovelAgent`）：数据目录是用户自己挑的，凭证不该落那儿。 */
function dbCredentialPath(): string {
  return join(app.getPath('userData'), 'db-credential.bin');
}

/** Electron 45 的异步 safeStorage 正好是凭证存储需要的形状。 */
const cipher: StorageCipher = safeStorage;

/**
 * 托盘与窗口唤起（快捷启动）。
 *
 * 为什么进程要留着：冷启一次 Electron 壳是 447 ms、UI 9.3 s（安装态实测），
 * 而拆掉后端后常驻只剩壳。快捷键负责「立刻有窗口」，后端在背后补起来。
 */
function rendererFile(name: string): string {
  return join(__dirname, '..', 'src', 'renderer', name);
}

function showWindow(): void {
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  }
  beginRuntime();
}

function hideWindow(): void {
  if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.hide();
}

/** 关闭按钮与窗口 X 都走这里：先藏窗口，再拆后端；外部 PG 全程不动。 */
async function closeToTray(): Promise<void> {
  hideWindow();
  await stopBackend();
}

function buildTrayMenu(): Electron.Menu {
  return Menu.buildFromTemplate([
    { label: '打开主窗口', click: () => showWindow() },
    {
      label: backendRunning ? '停止后台服务（释放内存）' : '启动后台服务',
      click: () => {
        if (backendRunning) void stopBackend();
        else beginRuntime();
      },
    },
    { type: 'separator' },
    {
      label: '完全退出',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
}

function setupTray(): void {
  const icon = nativeImage.createFromPath(rendererFile('tray.png'));
  if (icon.isEmpty()) {
    console.warn('[desktop] 托盘图标缺失或解不出来，跳过托盘（窗口与快捷键不受影响）');
    return;
  }
  tray = new Tray(icon);
  tray.setToolTip('Novel Agent');
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', () => showWindow());
  // 菜单项的可用态取决于后端在不在跑，所以右键时现建一份而不是复用启动时那份。
  tray.on('right-click', () => tray?.popUpContextMenu(buildTrayMenu()));
}

/** 快捷键注册失败不算故障（多半是被别的程序占了），但要说出来——静默失效最难查。 */
function setupGlobalShortcut(): void {
  const registered = globalShortcut.register(GLOBAL_SHORTCUT, () => {
    if (mainWindow !== null && !mainWindow.isDestroyed() && mainWindow.isVisible()) hideWindow();
    else showWindow();
  });
  if (!registered) console.warn(`[desktop] 全局快捷键 ${GLOBAL_SHORTCUT} 注册失败（可能已被其他程序占用）`);
}

/**
 * 决定这次启动用哪个库，附着模式下把保存的密码取出来。
 *
 * 拿不到密文按「无密码」试连而不是拦下来：trust 实例本来就没有密码，真需要时 PG 会报
 * `password authentication failed`，那条已分类成 `db_connect` 并写着「重填密码」——
 * 比在这里多拦一道更准。
 */
async function resolveDatabasePlan(): Promise<{ plan: DatabasePlan; password?: string }> {
  const plan = planDatabaseSource({
    saved: readDesktopConfig(desktopConfigPath()).database,
    envUrl: process.env.NOVEL_DATABASE_URL ?? null,
    bundledClusterExists: existsSync(join(dataRoot(), 'pgdata', 'PG_VERSION')),
    defaultPortReachable: await probeTcpOpen(DEFAULT_TARGET.host, DEFAULT_TARGET.port, 1_200),
  });
  if (plan.kind !== 'external') {
    // spike/冒烟是无人值守的：停在表单等于把 180s 超时变成一次红灯。此时按「随包」走。
    if (plan.kind === 'ask' && spike) return { plan: { kind: 'bundled' } };
    return { plan };
  }
  const loaded = await loadDatabasePassword(dbCredentialPath(), cipher);
  if ('kind' in loaded) return { plan };
  if (!loaded.ok) {
    throw Object.assign(new Error(`保存的数据库密码解不开：${loaded.reason}`), { code: 'E_PG_AUTH' });
  }
  return { plan, password: loaded.password };
}

/**
 * 后端（服务子进程 + 本应用起的运行时）是否在跑。
 *
 * 「关闭」不再等于「退进程」：窗口收回托盘、后端拆掉，下次唤起再拉起来。
 * 这样常驻的只有 Electron 壳，而不是实测 353.7 MB 的全套（服务 + Redis + 壳）。
 */
let backendRunning = false;
/** 用户从托盘/菜单选的「完全退出」——只有它为真时窗口关闭才真的让进程结束。 */
let quitting = false;
/** 同一次唤起里只允许排一次启动（托盘连点、快捷键与菜单可能同时喊起）。 */
let backendPromise: Promise<void> | null = null;

function beginRuntime(): void {
  if (backendRunning || backendPromise !== null) return;
  startup.needsDataRootChoice = false;
  startup.needsDatabaseChoice = false;
  // 走到这里数据目录已经定了（配置里、环境变量里、或刚在向导里选的），所以直接标 done。
  // 早先是在 startRuntime 返回后才标，于是 initdb 那 8 秒全程挂在「准备数据目录」这一行上，
  // 看起来就是卡在第 1 步。
  setStep('data', 'done', dataRoot());
  setStep('database', 'active', '正在确定数据库来源…');
  pushStartup();
  void startBackend();
}

/** 幂等的后端启动入口：`startBundledRuntime` 会走到 ready 或 failed，两条都要释放闸门。 */
function startBackend(): Promise<void> {
  backendPromise ??= (async () => {
    try {
      await startBundledRuntime();
    } finally {
      backendPromise = null;
    }
  })();
  return backendPromise;
}

/**
 * 拆掉后端。附着模式下 `runtime.stop()` 只停本应用起的 Redis，**不会**停用户自己的 postmaster
 * （那条保证在 `supervisor` 的收尾断言里，有集成测试兜）。
 *
 * 与 `before-quit` 共用同一个函数：两处各写一遍停止顺序，历史上就出过
 * 「一处停了 PG、另一处没等它退出就 app.exit」留下孤儿 postmaster 的事故。
 */
async function stopBackend(): Promise<void> {
  const stoppingService = service;
  const stoppingRuntime = runtime;
  const stoppingRerank = rerankChild;
  const stoppingWriter = writerChild;
  service = null;
  runtime = null;
  rerankChild = null;
  writerChild = null;
  backendRunning = false;
  await Promise.allSettled([
    stoppingService?.stop() ?? Promise.resolve(),
    stoppingRuntime?.stop() ?? Promise.resolve(),
    // 只停自己起的那一个：8090 上若是用户自己起的重排服务，收进托盘时不能替他把服务关了。
    stoppingRerank !== null ? stopOwnedRerank(stoppingRerank) : Promise.resolve(),
    // 主笔同理：8137 上若是用户自己起的 llama-server，绝不替他把服务关掉。
    stoppingWriter !== null ? stopOwnedWriter(stoppingWriter) : Promise.resolve(),
  ]);
}

/** python 子进程收尾：先好声好气 kill，5 秒没走再强杀（与 PG 的分步容错同一思路）。 */
async function stopOwnedWriter(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve();
    }, 5_000);
  });
  child.kill();
  await exited;
  console.log('[desktop] 已停掉本应用起的本机主笔服务');
}

async function stopOwnedRerank(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve();
    }, 5_000);
  });
  child.kill();
  await exited;
  console.log('[desktop] 已停掉本应用起的重排服务');
}

/** 升级前备份：版本变化且已有库时先 pg_dump，失败则中止本次升级（不写新版本状态）。 */
async function backupBeforeUpgrade(handles: RuntimeHandles): Promise<{
  readonly path: string;
  readonly removed: readonly string[];
  readonly freedBytes: number;
} | null> {
  const statePath = join(dataRoot(), 'desktop-state.json');
  const previousVersion = readDesktopState(statePath).appVersion ?? null;
  // 附着模式下库在远端，本地 `pgdata` 永远不会出现；照原文判会让升级一次备份都不做，
  // 而「升级前先 dump」这条恰恰是冲着用户自己的库才更要紧。
  const pgdataExists =
    handles.pgSource === 'external' ? true : existsSync(join(dataRoot(), 'pgdata', 'PG_VERSION'));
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
      // 附着模式下超级用户未必叫 postgres：照配置里的身份备份，否则 dump 直接认证失败。
      handles.pgSource === 'external' ? externalDatabaseUser : 'postgres',
      '-Fc',
      '-f',
      file,
      handles.pgSource === 'external' ? externalDatabaseName : 'novel_agent',
    ],
    { env: { ...process.env, PGPASSWORD: handles.pgSource === 'external' ? externalPassword : (process.env.PGPASSWORD ?? '') } },
  );
  console.log(`[desktop] 升级前备份 → ${file}`);
  // 新 dump 成功之后才轮转旧的：反过来会在备份失败时把唯一的退路一起删掉。
  const pruned = prunePreUpgradeBackups(backupDir);
  if (pruned.removed.length > 0) {
    console.log(
      `[desktop] 清理旧升级前备份 ${String(pruned.removed.length)} 份，释放 ${(pruned.freedBytes / 1048576).toFixed(1)} MB`,
    );
  }
  return { path: file, removed: pruned.removed, freedBytes: pruned.freedBytes };
}

async function startBundledRuntime(): Promise<void> {
  setPhase('runtime');
  try {
    const resolved = await resolveDatabasePlan();
    if (resolved.plan.kind === 'ask') {
      // 库在哪还没定就 initdb，等于在错的地方建一个空集群：停在表单，先让作者答这一题。
      startup.needsDatabaseChoice = true;
      startup.databaseNote =
        resolved.plan.suggested === 'external'
          ? `检测到 ${DEFAULT_TARGET.host}:${String(DEFAULT_TARGET.port)} 上有 PostgreSQL 在听，很可能就是你一直在用的那个库。`
          : '没有检测到可连接的 PostgreSQL 实例，建议用随包数据库。';
      // 卡点在表单上，就得让进度条上那一行自己说出来——否则界面显示「正在确定数据库来源」
      // 而实际在等人，读者只会以为程序卡住了。
      setStep('database', 'active', '等你在下方选择数据库来源');
      pushStartup();
      return;
    }
    if (resolved.plan.kind === 'error') {
      throw Object.assign(new Error(resolved.plan.reason), { code: 'E_PG_TARGET' });
    }

    // 密码必须并进 target：attach 的自证与建 URL 都只认 target 上的字段。
    // 以前这里只取 plan.target，DPAPI 里那份密码从没送到 psql 手上，
    // 于是附着永远卡在「等密码」直到超时，报错还不说原因。
    const target =
      resolved.plan.kind === 'external'
        ? withAttachedPassword(resolved.plan.target, resolved.password)
        : null;
    externalPassword = resolved.password ?? '';
    externalDatabaseUser = target?.user ?? 'postgres';
    externalDatabaseName = target?.database ?? 'novel_agent';
    startup.databaseSource = resolved.plan.kind;
    startup.databaseNote =
      target === null
        ? '使用随包数据库（本应用自己 initdb 的独立集群）'
        : `附着本机已有实例：${target.host}:${String(target.port)}/${target.database}`;

    const handles = await startRuntime({
      runtimeRoot: runtimeRoot(),
      dataRoot: dataRoot(),
      ...(target === null ? {} : { postgres: { mode: 'external' as const, target } }),
    });
    runtime = handles;
    databaseSnapshot = {
      source: handles.pgSource,
      host: target?.host ?? null,
      port: handles.ports.pg,
      user: handles.pgSource === 'external' ? externalDatabaseUser : 'postgres',
      database:
        handles.pgSource === 'external' ? (handles.externalIdentity?.database ?? null) : externalDatabaseName,
      serverVersion: handles.externalIdentity?.version ?? null,
      dataDirectory: handles.pgDataDir === '' ? null : handles.pgDataDir,
    };
    tRuntimeReadyMs = Date.now() - startedAt;
    startup.degraded = [...handles.degraded];
    setStep(
      'database',
      'done',
      handles.pgSource === 'external'
        ? `PostgreSQL ${handles.externalIdentity?.version ?? '?'}（附着，本应用不停它）`
        : handles.initdbRan
          ? `${String(handles.initdbMs ?? 0)} ms（首次初始化）`
          : '复用已有数据目录',
    );
    setStep('service', 'active');
    setPhase('service');
    runtimeStatus = {
      ok: true,
      ports: handles.ports,
      initdbRan: handles.initdbRan,
      initdbMs: handles.initdbMs,
      degraded: handles.degraded,
      pgSource: handles.pgSource,
      database: handles.pgSource === 'external' ? (handles.externalIdentity?.database ?? null) : handles.pgDataDir,
      error: null,
    };

    // 运行时就绪后才有业务库：随包模式首次启动建库；附着模式库必须已存在（附着时已自证），
    // 再建一次会用错身份连 postgres 库、还可能把人家的库名规则带偏。
    dbCreated =
      target === null
        ? await ensureDatabase({ pgRoot: handles.pgRoot, port: handles.ports.pg, name: externalDatabaseName })
        : false;
    const upgradeBackup = await backupBeforeUpgrade(handles);
    if (upgradeBackup !== null) {
      const freedMb = (upgradeBackup.freedBytes / 1048576).toFixed(1);
      setStep(
        'database',
        'done',
        `升级前备份：${basename(upgradeBackup.path)}${
          upgradeBackup.removed.length === 0
            ? ''
            : `（清理 ${String(upgradeBackup.removed.length)} 份旧备份，释放 ${freedMb} MB）`
        }`,
      );
    }
    const started = await startService({
      dataRoot: dataRoot(),
      entry: join(__dirname, "service", "server.mjs"),
      // 必须用运行时给的 URL：这里曾经硬编码 `postgres://postgres@127.0.0.1:端口/novel_agent`，
      // 附着模式下会把库名和密码一起丢掉——服务连不上库却仍算「就绪」，整个界面进只读降级。
      databaseUrl: handles.databaseUrl,
      redisUrl: handles.redisUrl,
      uiDir: uiDir(),
      migrationsDir: join(__dirname, 'service', 'migrations'),
      log: (line) => console.log(`[desktop] ${line}`),
    });
    // 服务在 PG 不可达时按 EX-22 进只读降级并且照常监听（设计上不退出）。桌面版不能把
    // 这当成启动成功：作者打开看到的是「一本书都没有」，而不是「库没连上」。
    const dbFailure = started.doctor.failingItems.find((item) => item.startsWith('db:'));
    if (dbFailure !== undefined) {
      await started.stop();
      throw Object.assign(
        new Error(`本地服务连不上数据库（/doctor db=${dbFailure.slice(3)}），已进入只读降级`),
        { code: 'E_PG_UNREACHABLE' },
      );
    }
    service = started;
    backendRunning = true;
    if (quitting) {
      // 退出和启动撞车：刚拉起来的服务与运行时立刻就地拆掉，别留一个没人管的子进程。
      await stopBackend();
      return;
    }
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
    // spike/冒烟是无人值守的测量：不碰模型配置，更不往被测量的库里写行（写进去会污染下一次基线）。
    if (!spike) {
      void attachLocalModelServices(started.origin).catch((error: unknown) => {
        // ensure* 内部已把失败压成状态，这里只兜「取不到服务/网络异常」这一层，绝不让它冒到启动链
        const note = `本机向量服务检查异常（不影响写作）：${(error as Error).message}`;
        console.warn(`[desktop] ${note}`);
        vectorSnapshot = {
          state: 'failed',
          model: LOCAL_EMBEDDING_DEFAULTS.model,
          baseUrl: localEmbeddingBaseUrl(),
          note,
          seeded: false,
        };
      });
    }
  } catch (error) {
    const message = (error as Error).message;
    const fault = classifyStartupError(error);
    const active = startup.steps.find((item) => item.status === 'active');
    if (active !== undefined) active.status = 'failed';
    startup.error = message;
    startup.fault = { kind: fault.kind, title: fault.title, recovery: fault.recovery };
    // 界面关掉就没了，故障必须有一条落在 desktop.log 里（含分类与原始报错）
    console.error(`启动失败[${fault.kind}] ${fault.title}｜可恢复路径：${fault.recovery}｜原始报错：${message}`);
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
        pgSource: startup.databaseSource === 'external' ? 'external' : 'bundled',
        database: null,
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
    serviceLogTail: service === null ? null : service.readLog().slice(-4_000),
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

/**
 * 设置页「桌面」分栏要看的状态。
 *
 * 只给事实，不给凭证：`passwordSaved` 只报有没有存过，密码本身永不跨这条边界。
 */
function desktopInfo(): DesktopInfo {
  const saved = readDesktopConfig(desktopConfigPath()).database;
  const snapshot = databaseSnapshot;
  const source: DesktopDatabaseSource =
    snapshot?.source ?? saved?.source ?? (startup.needsDatabaseChoice ? 'undecided' : 'bundled');
  const external = source === 'external';
  return {
    appVersion: app.getVersion(),
    databaseSource: source,
    host: external ? (snapshot?.host ?? saved?.host ?? DEFAULT_TARGET.host) : null,
    port: external ? (snapshot?.port ?? saved?.port ?? DEFAULT_TARGET.port) : (snapshot?.port ?? null),
    user: external ? (snapshot?.user ?? saved?.user ?? DEFAULT_TARGET.user) : null,
    database: external ? (snapshot?.database ?? saved?.database ?? null) : (snapshot?.database ?? null),
    serverVersion: snapshot?.serverVersion ?? null,
    dataDirectory: snapshot?.dataDirectory ?? null,
    dataRoot: startup.dataRoot,
    backendRunning,
    closeAction,
    shortcut: GLOBAL_SHORTCUT,
    passwordSaved: existsSync(dbCredentialPath()),
    vector: vectorSnapshot,
    rerank: rerankSnapshot,
    writer: writerSnapshot,
  };
}

void app.whenReady().then(() => {
  tAppReadyMs = Date.now() - startedAt;
  // 启动失败页的「重试」：整进程重启，避免在半初始化状态里重入 initdb/pg_ctl。
  ipcMain.on('novel:retry-startup', () => {
    app.relaunch();
    app.exit(0);
  });
  app.on('window-all-closed', () => {
    // 有托盘且偏好是「收回托盘」时窗口关闭在 'close' 里被拦成隐藏，走不到这里；
    // 偏好是「直接退出」或没有托盘时必须退出，否则进程会带着零个窗口活着。
    if (tray === null || closeAction === 'quit') app.quit();
  });
  // 退出前必须把运行时停干净：同步阻塞 stop 会让 quit 卡住，直接放行又会留下孤儿 postmaster，
  // 所以 preventDefault → stopBackend → app.exit（stop 幂等，spike 收尾已停过时这里立刻返回）。
  app.on('before-quit', (event) => {
    quitting = true;
    if (!backendRunning && service === null && runtime === null) return;
    event.preventDefault();
    void stopBackend().then(() => {
      app.exit(0);
    });
  });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    tray?.destroy();
    tray = null;
  });

  // 页内「关闭」：按偏好决定是拆后端留壳（下次秒开）还是直接退出——按钮语义只有一个，
  // 差别归设置，页面不去猜。
  ipcMain.on('novel:close-window', () => {
    if (closeAction === 'quit') {
      quitting = true;
      app.quit();
      return;
    }
    void closeToTray();
  });
  ipcMain.on('novel:quit-app', () => {
    quitting = true;
    app.quit();
  });
  ipcMain.handle('novel:get-desktop-info', () => desktopInfo());
  ipcMain.handle('novel:set-preferences', (_event, payload: unknown): string | null => {
    const raw = (payload ?? {}) as Record<string, unknown>;
    if (raw.closeAction !== 'tray' && raw.closeAction !== 'quit') {
      return '关闭行为只有「收进托盘」和「直接退出」两种，其余值不写入';
    }
    closeAction = raw.closeAction;
    writeDesktopConfig(desktopConfigPath(), { closeAction });
    return null;
  });

  startup.dataRoot = dataRoot();
  closeAction = readDesktopConfig(desktopConfigPath()).closeAction ?? 'tray';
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

  /**
   * 首启表单保存库来源；返回给用户看的错误文字，成功返回 null。
   *
   * 密码只在表单真填了的时候写 DPAPI 密文——改主机名不该把已存的密码清掉；
   * 表单填了空串则视为「这个实例不要密码」并删除密文。
   */
  ipcMain.handle('novel:save-database', async (_event, payload: unknown): Promise<string | null> => {
    const raw = (payload ?? {}) as Record<string, unknown>;
    const database = normalizeDatabaseConfig({
      source: raw.source === 'bundled' ? 'bundled' : 'external',
      host: raw.host,
      port: raw.port,
      user: raw.user,
      database: raw.database,
    });
    if (database === undefined) return '库来源没能识别，请检查填写';

    const check = planDatabaseSource({
      saved: database,
      // 借这条判定校验字段完整性；此处不让它去猜「该不该问」，所以把「已有集群」当真。
      bundledClusterExists: true,
      defaultPortReachable: false,
    });
    if (check.kind === 'error') return check.reason;
    if (check.kind === 'ask') return '库来源填写不完整';

    writeDesktopConfig(desktopConfigPath(), { database });
    if (database.source === 'external' && typeof raw.password === 'string') {
      try {
        await saveDatabasePassword(dbCredentialPath(), cipher, raw.password);
      } catch (error) {
        // 存不下不阻断启动：连接参数已落盘，真需要密码时 PG 会报认证失败，那条有明确恢复路径。
        console.warn(`[desktop] 数据库密码未保存：${(error as Error).message}`);
      }
    }
    startup.needsDatabaseChoice = false;
    beginRuntime();
    return null;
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
    // 打包态任务栏图标取自 exe；这一份是给开发态与 alt-tab 用的，
    // 用 renderer 下那张是因为它必然进 asar（build/ 目录不在 files 里）。
    icon: nativeImage.createFromPath(rendererFile('tray.png')),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(__dirname, 'preload.js'),
    },
  });

  mainWindow = window;
  // 关闭 = 收回托盘 + 拆后端（偏好为 quit 时放行真关闭）。
  // 没有托盘时一律不拦，否则窗口会关不掉。
  window.on('close', (event) => {
    if (quitting || spike || tray === null || closeAction === 'quit') return;
    event.preventDefault();
    void closeToTray();
  });
  if (!spike) {
    setupTray();
    setupGlobalShortcut();
  }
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
