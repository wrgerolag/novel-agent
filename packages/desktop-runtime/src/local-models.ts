/**
 * 本机向量服务（Ollama 嵌入）的发现与拉起——桌面版「开机就能用，不用填 Key」的那一半。
 *
 * 为什么放在 desktop-runtime：这是「操作本机进程与二进制」的层，与 PG/Redis 的
 * `supervisor` 同源；depcruise 规则⑥禁止本包 import 其它 workspace 包，所以这里只依赖 `node:*`。
 *
 * 用 `ollama list` 当「确保在服务」这一步，而不是自己 `ollama serve` 起子进程：
 * Ollama 的 CLI 在 server 没跑时会自己把 server 带起来并等它可用（本机实测约 4s），
 * 一次调用同时拿到「在不在服务」和「模型有没有装」。自己 spawn 反而多出一份没人管的常驻进程。
 *
 * 纪律与 ADR-21 对 PG 的那条一致：**发现并复用已有服务，绝不杀掉别人起的进程**。
 * 因此这里没有 stop 路径——Ollama 是机器级服务，可能正被其它程序用着。
 */
'use strict';

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 与 `chunk_vec` 列类型同口径（2560），以及本机一批 32 块的实测超时。 */
export const LOCAL_EMBEDDING_DEFAULTS = Object.freeze({
  provider: 'ollama',
  model: 'qwen3-embedding:4b',
  host: '127.0.0.1',
  port: 11434,
  basePath: '/v1',
  dim: 2560,
  timeoutMs: 300_000,
} as const);

export function localEmbeddingBaseUrl(port: number = LOCAL_EMBEDDING_DEFAULTS.port): string {
  return `http://${LOCAL_EMBEDDING_DEFAULTS.host}:${String(port)}${LOCAL_EMBEDDING_DEFAULTS.basePath}`;
}

export function localEmbeddingNativeBaseUrl(port: number = LOCAL_EMBEDDING_DEFAULTS.port): string {
  return `http://${LOCAL_EMBEDDING_DEFAULTS.host}:${String(port)}`;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface OllamaModelControlDeps {
  readonly model: string;
  readonly exe: string | null;
  readonly port?: number;
  readonly runStop?: (exe: string, args: readonly string[]) => Promise<void>;
  readonly fetchImpl?: FetchLike;
}

/**
 * 把本机嵌入模型从 Ollama 内存里卸掉。
 *
 * **不杀 Ollama 服务**：它是机器级 daemon，可能正被其它程序使用。
 * 有 CLI 时优先 `ollama stop`；没有 CLI 时退回 native API 的 `keep_alive: 0`。
 */
export async function unloadOllamaModel(
  deps: OllamaModelControlDeps,
): Promise<{ readonly ok: boolean; readonly note: string }> {
  if (deps.exe !== null && deps.exe.trim() !== '') {
    try {
      const run =
        deps.runStop ??
        ((exe, args) =>
          execFileAsync(exe, [...args], {
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          }).then(() => undefined));
      await run(deps.exe, ['stop', deps.model]);
      return { ok: true, note: `已让 Ollama 卸载模型 ${deps.model}（Ollama 服务未停）。` };
    } catch (error) {
      return {
        ok: false,
        note: `Ollama 卸载 ${deps.model} 失败：${(error as Error).message.slice(0, 160)}`,
      };
    }
  }
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  try {
    const response = await fetchImpl(
      `${localEmbeddingNativeBaseUrl(deps.port ?? LOCAL_EMBEDDING_DEFAULTS.port)}/api/embed`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: deps.model, input: ['unload'], keep_alive: 0 }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    return response.ok
      ? { ok: true, note: `已让 Ollama 卸载模型 ${deps.model}（Ollama 服务未停）。` }
      : { ok: false, note: `Ollama 卸载 ${deps.model} 返回 HTTP ${String(response.status)}。` };
  } catch (error) {
    return { ok: false, note: `Ollama 卸载 ${deps.model} 失败：${(error as Error).message.slice(0, 160)}` };
  }
}

/**
 * Ollama 此刻真正载着的模型名（`/api/ps`）。拿不到就返回空列表——宁可不卸，也不猜。
 */
export async function listLoadedOllamaModels(deps: {
  readonly port?: number;
  readonly fetchImpl?: FetchLike;
}): Promise<readonly string[]> {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  try {
    const response = await fetchImpl(
      `${localEmbeddingNativeBaseUrl(deps.port ?? LOCAL_EMBEDDING_DEFAULTS.port)}/api/ps`,
      { method: 'GET', signal: AbortSignal.timeout(5_000) },
    );
    if (!response.ok) return [];
    const body = (await response.json()) as { models?: { name?: unknown }[] };
    return (body.models ?? [])
      .map((item) => (typeof item.name === 'string' ? item.name : ''))
      .filter((name) => name !== '');
  } catch {
    return [];
  }
}

/**
 * 退出程序时把本机嵌入模型从显存/内存里放掉。
 *
 * 为什么不能只依赖「预热过」这个标记：`currentEmbeddingModel` 只在设置页预热时赋值，
 * 而服务端的任何一次嵌入（档案重新向量化、检索的查询向量）都会让 Ollama 把模型再载回来，
 * 桌面端对此一无所知 —— 作者关了程序，4.37GB 还占着（2026-11-03 实测：退出后显存空闲
 * 仍只有 3003 MiB，手动 `ollama stop` 后回到 7359 MiB）。
 *
 * 只卸**本应用会用到的那些名字**（候选含配置里的模型与默认值），别的程序载着的模型不碰。
 */
export async function releaseOllamaEmbeddingOnQuit(deps: {
  readonly exe: string | null;
  readonly candidates: readonly (string | null | undefined)[];
  readonly port?: number;
  readonly fetchImpl?: FetchLike;
  readonly runStop?: (exe: string, args: readonly string[]) => Promise<void>;
}): Promise<{ readonly unloaded: readonly string[]; readonly notes: readonly string[] }> {
  const wanted = new Set(
    deps.candidates.filter((item): item is string => typeof item === 'string' && item.trim() !== ''),
  );
  if (wanted.size === 0) return { unloaded: [], notes: [] };
  const loaded = await listLoadedOllamaModels({ ...(deps.port === undefined ? {} : { port: deps.port }), ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }) });
  // 名字带不带 tag 都算同一个模型：`qwen3-embedding:4b` 与 `qwen3-embedding` 视作一致。
  const bare = (name: string): string => name.split(':')[0] ?? name;
  const wantedBare = new Set([...wanted].map(bare));
  const targets = loaded.filter((name) => wantedBare.has(bare(name)));
  const unloaded: string[] = [];
  const notes: string[] = [];
  for (const model of targets) {
    const result = await unloadOllamaModel({
      model,
      exe: deps.exe,
      ...(deps.port === undefined ? {} : { port: deps.port }),
      ...(deps.runStop === undefined ? {} : { runStop: deps.runStop }),
      ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    });
    if (result.ok) unloaded.push(model);
    notes.push(result.note);
  }
  return { unloaded, notes };
}

/** 选中本机嵌入后先做一次真实嵌入，把模型载入内存；失败只报状态，不阻断其余槽位。 */
export async function warmOllamaModel(deps: {
  readonly model: string;
  readonly port?: number;
  readonly fetchImpl?: FetchLike;
}): Promise<{ readonly ok: boolean; readonly note: string }> {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  try {
    const response = await fetchImpl(
      `${localEmbeddingNativeBaseUrl(deps.port ?? LOCAL_EMBEDDING_DEFAULTS.port)}/api/embed`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: deps.model, input: ['ping'], keep_alive: -1 }),
        signal: AbortSignal.timeout(120_000),
      },
    );
    if (!response.ok) {
      return { ok: false, note: `本机嵌入预热失败：HTTP ${String(response.status)}` };
    }
    return { ok: true, note: `本机嵌入已预热：${deps.model}` };
  } catch (error) {
    return { ok: false, note: `本机嵌入预热失败：${(error as Error).message.slice(0, 160)}` };
  }
}

export type VectorServiceState =
  /** 服务在跑且模型已装：设置页什么都不用填 */
  | 'ready'
  /** 服务在跑但没有那个模型：要用户自己 `ollama pull`（2.5 GB，不静默下载） */
  | 'model_missing'
  /** 机器上找不到 ollama.exe */
  | 'not_installed'
  /** 找到了但跑不动/连不上（报错原文进 note） */
  | 'failed'
  /** 槽位没选本机向量：本应用主动卸载模型 */
  | 'stopped'
  /** 槽位选的是云端向量 */
  | 'cloud';

export interface LocalVectorStatus {
  readonly state: VectorServiceState;
  readonly provider: 'ollama';
  readonly model: string;
  readonly baseUrl: string;
  readonly exe: string | null;
  readonly models: readonly string[];
  /** 一句人话，直接进日志与设置页；不给裸异常。 */
  readonly note: string;
}

/**
 * ollama.exe 的候选位置（顺序即优先级）。
 *
 * 本机实测在 `%LOCALAPPDATA%\Programs\Ollama`（用户级安装，不需要管理员），
 * 官方也支持 `%ProgramFiles%\Ollama` 的系统级安装；最后才认 PATH 上的 `ollama`。
 */
export function ollamaCandidatePaths(input: {
  readonly explicitExe: string | null;
  readonly localAppData: string | null;
  readonly programFiles: string | null;
  readonly pathEntries: readonly string[];
}): string[] {
  const out: string[] = [];
  const push = (value: string | null | undefined): void => {
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim());
  };
  push(input.explicitExe);
  push(input.localAppData === null ? null : join(input.localAppData, 'Programs', 'Ollama', 'ollama.exe'));
  push(input.programFiles === null ? null : join(input.programFiles, 'Ollama', 'ollama.exe'));
  for (const dir of input.pathEntries) {
    if (dir.trim() === '') continue;
    push(join(dir, 'ollama.exe'));
  }
  return [...new Set(out)];
}

/** 找到第一个真实存在的候选；都不存在返回 null（调用方按 `not_installed` 降级，不报错）。 */
export function findOllamaExecutable(
  input: Parameters<typeof ollamaCandidatePaths>[0],
  exists: (path: string) => boolean = existsSync,
): string | null {
  for (const candidate of ollamaCandidatePaths(input)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * 解析 `ollama list` 的表头输出（NAME/ID/SIZE/MODIFIED）。
 *
 * 只取第一列并丢掉表头与空行；模型名保留 `:tag`，因为配置里写的就是 `qwen3-embedding:4b`，
 * 而 Ollama 的默认 tag 会被补成 `:latest`——比较时两边都按「无 tag 视作 :latest」处理。
 */
export function parseOllamaModelNames(stdout: string): string[] {
  return stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^NAME\b/u.test(line) && !/^-\*$/u.test(line))
    .map((line) => line.split(/\s+/u)[0] as string);
}

function normalizeModelName(name: string): string {
  return name.includes(':') ? name : `${name}:latest`;
}

export function ollamaHasModel(models: readonly string[], model: string): boolean {
  const want = normalizeModelName(model);
  return models.some((name) => normalizeModelName(name) === want);
}

/** CLI 跑失败时的分类：认不认是「没装」还是「装了但没起来」，两者的可恢复路径完全不同。 */
export function classifyOllamaFailure(error: unknown): { state: 'failed'; note: string } {
  const err = error as { stderr?: string; message?: string; code?: string | number };
  const raw = [err.stderr, err.message].filter((part) => typeof part === 'string' && part.trim() !== '').join(' / ');
  const tail = raw.slice(-240);
  if (OLLAMA_CONNECT_FAIL_PATTERN.test(raw)) {
    return { state: 'failed', note: `Ollama 服务起不来（多半是刚装完还没运行过，或显存/磁盘不足）：${tail}` };
  }
  return { state: 'failed', note: `调用 ollama 失败：${tail}` };
}

/**
 * 「连不上服务」的说法集合。
 *
 * 本机 Ollama 0.32 实测拿的是这条：`OLLAMA_HOST` 指到死端口时报 **`Error: timed out waiting for server to start`**
 * （CLI 会顺手去拉 server，拉不起来才报这句）；`could not connect` / `connection refused` 是常见变体。
 * 只认 `cannot connect` 会把真实现场漏成「其它失败」。
 */
const OLLAMA_CONNECT_FAIL_PATTERN =
  /(cannot|could not|failed to) connect|connection refused|timed out waiting for server|dial tcp/iu;

/** `ollama` 有时把错误写在 stdout 并以 0 退出（本机实测过），这类输出不是模型清单。 */
export function ollamaStdoutError(stdout: string): string | null {
  const hit = /^\s*(Error|error):(.*)$/mu.exec(stdout);
  return hit === null ? null : hit[0].trim();
}

export interface EnsureLocalVectorDeps {
  /** 注入点：跑 `ollama list` 并返回 stdout（测试里给假实现，真机走 execFile）。 */
  readonly runList?: (exe: string) => Promise<string>;
  readonly findExe?: (input: Parameters<typeof findOllamaExecutable>[0]) => string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly model?: string;
}

function defaultRunList(exe: string): Promise<string> {
  // PATH 带上 exe 自己所在目录：与随包 psql 同一条教训，别让「开发机 PATH 恰好有」冒充可复现。
  const dir = dirname(exe);
  return execFileAsync(exe, ['list'], {
    encoding: 'utf8',
    timeout: 90_000,
    windowsHide: true,
    env: { ...process.env, PATH: `${dir};${process.env.PATH ?? ''}` },
  }).then(({ stdout }) => stdout);
}

/**
 * 确保本机嵌入服务可用，并把结论压成一条状态。
 *
 * 这一步**永不抛错**：向量服务没起来时，写作与检索都要继续（检索按既有降级走词法），
 * 所以调用方拿到的是状态而不是异常。
 */
export async function ensureLocalVectorService(deps: EnsureLocalVectorDeps = {}): Promise<LocalVectorStatus> {
  const env = deps.env ?? process.env;
  const model = deps.model ?? LOCAL_EMBEDDING_DEFAULTS.model;
  const baseUrl = localEmbeddingBaseUrl();
  const find = deps.findExe ?? findOllamaExecutable;
  const runList = deps.runList ?? defaultRunList;

  const exe = find({
    explicitExe: env.NOVEL_OLLAMA_EXE ?? null,
    localAppData: env.LOCALAPPDATA ?? null,
    programFiles: env['ProgramFiles'] ?? null,
    pathEntries: (env.PATH ?? '').split(';'),
  });
  if (exe === null) {
    return {
      state: 'not_installed',
      provider: 'ollama',
      model,
      baseUrl,
      exe: null,
      models: [],
      note: '没找到 ollama.exe：装了 Ollama 后重启本应用即可自动接上（也可以设 NOVEL_OLLAMA_EXE 指路）。',
    };
  }

  let stdout: string;
  try {
    stdout = await runList(exe);
  } catch (error) {
    const failure = classifyOllamaFailure(error);
    return { state: failure.state, provider: 'ollama', model, baseUrl, exe, models: [], note: failure.note };
  }

  const models = parseOllamaModelNames(stdout);
  const stdoutError = ollamaStdoutError(stdout);
  if (stdoutError !== null) {
    const failure = classifyOllamaFailure({ stderr: stdoutError });
    return { state: failure.state, provider: 'ollama', model, baseUrl, exe, models: [], note: failure.note };
  }
  if (!ollamaHasModel(models, model)) {
    return {
      state: 'model_missing',
      provider: 'ollama',
      model,
      baseUrl,
      exe,
      models,
      note: `Ollama 在跑，但没有 ${model}（本机命令：ollama pull ${model}，约 2.5 GB，不替你静默下载）。`,
    };
  }

  return {
    state: 'ready',
    provider: 'ollama',
    model,
    baseUrl,
    exe,
    models,
    note: `本机嵌入服务就绪：${model} @ ${baseUrl}（不收钱、无需 Key）。`,
  };
}

/**
 * 本机重排服务（TEI 兼容 `POST /rerank`）。
 *
 * 为什么单独起一个 python 服务而不是复用 Ollama：Ollama 没有 cross-encoder 端点，
 * 用 chat 模型冒充既慢又不准（`ops/rerank-server.py` 的模块注释记着这条选型）。
 * 权重约 2.2 GB（fp32），CPU 即可，本机实测载入 7.7s、50 块候选约 49s/查询。
 */
export const LOCAL_RERANK_DEFAULTS = Object.freeze({
  provider: 'tei',
  model: 'BAAI/bge-reranker-v2-m3',
  host: '127.0.0.1',
  port: 8090,
  /** 送进 cross-encoder 的候选块数 */
  candidateLimit: 50,
  /** 单次重排超时：CPU 实测 50 块 ≈49s，留 120s（与 server 侧上限同口径） */
  timeoutMs: 120_000,
  /** 权重载入实测 7.7s，冷机器/机械盘按 180s 等 */
  readyTimeoutMs: 180_000,
} as const);

export function localRerankBaseUrl(port: number = LOCAL_RERANK_DEFAULTS.port): string {
  return `http://${LOCAL_RERANK_DEFAULTS.host}:${String(port)}`;
}

/**
 * 本机重排子进程的环境变量：**默认离线**。
 *
 * 走到 spawn 这一步之前，调用方已经确认权重在 HF 缓存里（不在就报 `weights_missing`），
 * 此时再让 `huggingface_hub` 去探测 `huggingface.co`，国内网络下每次约 21 秒超时 ×5 次重试，
 * 服务在 180 秒就绪窗口内绑不上端口，界面表现是「选了向量/重排 → 一直未启动」，
 * 槽位还会因 apply 回滚被写回 null（2026-10-29 真机就是这样）。
 *
 * 两种情况不注入：`NOVEL_HF_ONLINE=1`（用户要联网首次下载）、或用户自己设过
 * `HF_HUB_OFFLINE`（尊重现值，不覆盖）。
 */
export function rerankChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if ((env.NOVEL_HF_ONLINE ?? '') === '1' || (env.HF_HUB_OFFLINE ?? '') !== '') return { ...env };
  return { ...env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' };
}

/** HF 权重缓存目录名（`BAAI/x` → `models--BAAI--x`）。 */
export function huggingFaceWeightsPath(userProfile: string, model: string): string {
  return join(userProfile, '.cache', 'huggingface', 'hub', `models--${model.split('/').join('--')}`);
}

/** 依赖存在性检查用的最小 import 语句（一次跑完，避免起服务后才发现少装包）。 */
export const RERANK_DEPENDENCY_CHECK =
  'import fastapi, uvicorn, sentence_transformers; print("ok")';

export type RerankServiceState =
  | 'ready'
  /** 找不到能用的 python */
  | 'not_installed'
  /** python 找到了，但 fastapi/uvicorn/sentence-transformers 没装 */
  | 'deps_missing'
  /** 依赖齐了，但 2.2 GB 权重不在缓存里（不静默下载） */
  | 'weights_missing'
  | 'failed'
  /** 槽位没选本机重排：本应用主动停掉自己起的进程 */
  | 'stopped'
  /** 槽位选的是云端重排 */
  | 'cloud';

export interface LocalRerankStatus {
  readonly state: RerankServiceState;
  readonly provider: 'tei';
  readonly model: string;
  readonly baseUrl: string;
  readonly pythonExe: string | null;
  /** 本次是不是本应用起来的——只有自己起的才允许自己停。 */
  readonly startedByUs: boolean;
  readonly pid: number | null;
  readonly note: string;
}

export interface PythonPathInput {
  readonly explicitExe: string | null;
  readonly localAppData: string | null;
  readonly windowsRoot: string | null;
  readonly pathEntries: readonly string[];
}

/**
 * python 候选位置（顺序即优先级）。
 *
 * 不把「PATH 里恰好有」当第一依据——随包 psql 那条教训就是开发机 PATH 与双击时的 PATH 不一样。
 * `py.exe` 启动器排在 PATH 之前：它会查注册表里已安装的发行版，比 PATH 上可能撞见的
 * `%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe`（那是打开应用商店的桩）可靠。
 */
export function pythonCandidatePaths(input: PythonPathInput): string[] {
  const out: string[] = [];
  const push = (value: string | null | undefined): void => {
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim());
  };
  push(input.explicitExe);
  if (input.localAppData !== null && input.localAppData !== undefined && input.localAppData !== '') {
    for (const version of ['Python313', 'Python312', 'Python311', 'Python310']) {
      push(join(input.localAppData, 'Programs', 'Python', version, 'python.exe'));
    }
  }
  if (input.windowsRoot !== null && input.windowsRoot !== undefined && input.windowsRoot !== '') {
    push(join(input.windowsRoot, 'py.exe'));
  }
  for (const dir of input.pathEntries) {
    if (dir.trim() === '') continue;
    push(join(dir, 'python.exe'));
  }
  return [...new Set(out)];
}

export function findPythonExecutable(
  input: PythonPathInput,
  exists: (path: string) => boolean = existsSync,
): string | null {
  for (const candidate of pythonCandidatePaths(input)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export interface EnsureRerankDeps {
  /** 随包的重排脚本（打包态 `resources/models/rerank-server.py`）。 */
  readonly scriptPath: string;
  readonly port?: number;
  readonly model?: string;
  readonly tcpOpen: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  readonly health: (url: string) => Promise<{ ok: boolean; body?: string }>;
  /** 起服务子进程，返回 pid（拿不到就返回 null，状态按 failed 报）。 */
  readonly spawnService: (
    pythonExe: string,
    scriptPath: string,
    port: number,
    model: string,
  ) => number | null;
  /** 依赖检查（真机跑 `python -c "import …"`；测试里给假实现）。 */
  readonly runChecked?: (exe: string, args: readonly string[]) => Promise<void>;
  readonly findPython?: (input: PythonPathInput) => string | null;
  readonly scriptExists?: (path: string) => boolean;
  readonly weightsExist?: (path: string) => boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly readyTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * 确保本机重排服务可用。
 *
 * 与嵌入同一套纪律：**已在运行就复用，绝不接管、更不停别人起的进程**；
 * 只有本应用亲手起的（`startedByUs`）才允许在退出时停掉。
 * 永不抛错——重排缺席时检索回落 RRF，写作照常，所以这里给的是状态与恢复动作，不是异常。
 */
export async function ensureLocalRerankService(deps: EnsureRerankDeps): Promise<LocalRerankStatus> {
  const port = deps.port ?? LOCAL_RERANK_DEFAULTS.port;
  const model = deps.model ?? LOCAL_RERANK_DEFAULTS.model;
  const baseUrl = localRerankBaseUrl(port);
  const env = deps.env ?? process.env;
  const base = { provider: 'tei' as const, model, baseUrl };
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const readyTimeoutMs = deps.readyTimeoutMs ?? LOCAL_RERANK_DEFAULTS.readyTimeoutMs;

  if (await deps.tcpOpen('127.0.0.1', port, 1_000)) {
    const probe = await deps.health(`${baseUrl}/health`);
    if (probe.ok) {
      return {
        ...base,
        state: 'ready',
        pythonExe: null,
        startedByUs: false,
        pid: null,
        note: `重排服务已在运行（${baseUrl}），不是本应用起的，本应用不会停它。`,
      };
    }
    return {
      ...base,
      state: 'failed',
      pythonExe: null,
      startedByUs: false,
      pid: null,
      note: `端口 ${String(port)} 上有程序但 ${baseUrl}/health 不应答${
        probe.body === undefined || probe.body === '' ? '' : `：${probe.body.slice(0, 120)}`
      }。`,
    };
  }

  const findPython = deps.findPython ?? findPythonExecutable;
  const pythonExe = findPython({
    explicitExe: env.NOVEL_PYTHON_EXE ?? null,
    localAppData: env.LOCALAPPDATA ?? null,
    windowsRoot: env.SystemRoot ?? env.WINDIR ?? null,
    pathEntries: (env.PATH ?? '').split(';'),
  });
  if (pythonExe === null) {
    return {
      ...base,
      state: 'not_installed',
      pythonExe: null,
      startedByUs: false,
      pid: null,
      note: '没找到可用的 Python，重排层暂时不起（检索按 RRF 顺序回落，不影响写作）。装了 Python 3.10+ 后可设 NOVEL_PYTHON_EXE 指路。',
    };
  }

  const scriptExists = deps.scriptExists ?? existsSync;
  if (!scriptExists(deps.scriptPath)) {
    return {
      ...base,
      state: 'failed',
      pythonExe,
      startedByUs: false,
      pid: null,
      note: `包里缺重排脚本：${deps.scriptPath}`,
    };
  }

  if (deps.runChecked !== undefined) {
    try {
      await deps.runChecked(pythonExe, ['-c', RERANK_DEPENDENCY_CHECK]);
    } catch (error) {
      return {
        ...base,
        state: 'deps_missing',
        pythonExe,
        startedByUs: false,
        pid: null,
        note: `${pythonExe} 缺重排依赖，装一次即可：pip install fastapi uvicorn sentence-transformers（原始报错：${
          (error as Error).message.slice(0, 120)
        }）`,
      };
    }
  }

  const userProfile = env.USERPROFILE ?? env.HomeProfile ?? '';
  const weightsExist = deps.weightsExist ?? existsSync;
  if (userProfile !== '') {
    const weights = huggingFaceWeightsPath(userProfile, model);
    if (!weightsExist(weights)) {
      return {
        ...base,
        state: 'weights_missing',
        pythonExe,
        startedByUs: false,
        pid: null,
        note: `${model} 的权重不在 HF 缓存里（约 2.2 GB，不替你静默下载）。国内先设镜像再拉：` +
          `set HF_ENDPOINT=https://hf-mirror.com && huggingface-cli download ${model}`,
      };
    }
  }

  const pid = deps.spawnService(pythonExe, deps.scriptPath, port, model);
  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    if (await deps.tcpOpen('127.0.0.1', port, 1_000)) {
      const probe = await deps.health(`${baseUrl}/health`);
      if (probe.ok) {
        return {
          ...base,
          state: 'ready',
          pythonExe,
          startedByUs: true,
          pid,
          note: `重排服务已由本应用起好（${baseUrl}，模型 ${model}${pid === null ? '' : `，PID ${String(pid)}`}）。`,
        };
      }
    }
    if (pid === null) break;
    if (Date.now() > deadline) break;
    await sleep(1_000);
  }
  return {
    ...base,
    state: 'failed',
    pythonExe,
    startedByUs: pid !== null,
    pid,
    note: `重排服务在 ${String(Math.round(readyTimeoutMs / 1000))} 秒内没就绪（首次载入约 ${String(
      Math.round(LOCAL_RERANK_DEFAULTS.readyTimeoutMs / 1000,
      ) / 1,
    )} 秒上限）；检索本轮按 RRF 顺序回落。`,
  };
}

/**
 * 本机主笔（llama.cpp）的自动拉起。
 *
 * 与嵌入/重排同一条纪律：**端口上已有服务就复用、绝不接管、也绝不停别人起的进程**；
 * 只有本应用亲手拉起的才允许在退出时停。区别在于它比前两者多两个前提：
 * ① 必须有 llama-server 可执行文件与一个本地 GGUF——两条都靠环境变量指路，不猜路径、不替你下载
 * （几十 GB 的权重静默下载是灾难）；② 启动参数必须带 `--reasoning off`，
 * 否则思考型模型的正文全进 reasoning_content，网关只取 delta.content，章节会拿到空正文
 * （2026-10-28 真机四选一实测：请求级只有 chat_template_kwargs.enable_thinking 生效，
 * 而服务端这条是保底，两边都不能少）。
 */
export const LOCAL_WRITER_DEFAULTS = Object.freeze({
  provider: 'llamacpp',
  host: '127.0.0.1',
  port: 8137,
  model: 'local-writer',
  /** 与 §8.4 实测一致：8GB 显存 + 32GB 内存下 24K 是能稳跑的档位。 */
  ctx: 24_576,
  /**
   * 服务端默认生成上限（llama.cpp `-n` / `--n-predict`）。
   * 不传则 llama.cpp 用构建默认（本机实测约 1024 token 就停），结构化 JSON 输出会被掐断 →
   * 主笔/大纲/澄清在 1024 token 处 JSON 括号没闭合，前端误报「服务内部出错」。
   * 这里显式抬到 8K：既覆盖请求未带 `max_tokens` 的调用，也给带 `max_tokens` 的调用留足上限。
   */
  maxPredict: 8_192,
  /** 27B 冷载入实测数分钟，给 5 分钟上限。 */
  readyTimeoutMs: 300_000,
  /** 单次调用超时：27B 一章实测 21–28 分钟，60 秒默认值必被掐断。 */
  timeoutMs: 1_800_000,
});

export function localWriterBaseUrl(port: number = LOCAL_WRITER_DEFAULTS.port): string {
  return `http://${LOCAL_WRITER_DEFAULTS.host}:${String(port)}/v1`;
}

export function localWriterHealthUrl(port: number = LOCAL_WRITER_DEFAULTS.port): string {
  return `http://${LOCAL_WRITER_DEFAULTS.host}:${String(port)}/health`;
}

export type LocalWriterState =
  | 'ready'
  | 'starting'
  | 'not_configured'
  | 'exe_missing'
  | 'model_missing'
  | 'failed'
  /** 槽位选了云端或没有选本机：本应用主动停掉/从未启动。 */
  | 'stopped'
  /** 槽位选的是云端模型，本机主笔不参与。 */
  | 'cloud';

export interface LocalWriterStatus {
  readonly provider: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly state: LocalWriterState;
  readonly exePath: string | null;
  readonly modelPath: string | null;
  readonly startedByUs: boolean;
  readonly pid: number | null;
  readonly note: string;
}

export interface EnsureWriterDeps {
  readonly tcpOpen: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  readonly health: (url: string) => Promise<{ ok: boolean; body?: string }>;
  /** 拉起 llama-server，返回 pid（拿不到返回 null，状态按 failed 报）。`env` 用于内存模式禁掉 Vulkan 后端。 */
  readonly spawnService: (
    exePath: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>,
  ) => number | null;
  readonly port?: number;
  readonly model?: string;
  readonly ctx?: number;
  /** 服务端默认生成上限（llama.cpp `-n` / `--n-predict`）；不传用 LOCAL_WRITER_DEFAULTS.maxPredict。 */
  readonly maxPredict?: number;
  /** `memory` = 不碰显卡（慢约 4 倍，但不触发驱动看门狗）。 */
  readonly device?: LocalWriterDevice;
  readonly threads?: number;
  /** 槽位选中的 GGUF 与 llama-server；由本机模型目录给出，优先于环境变量。 */
  readonly exePath?: string;
  readonly modelPath?: string;
  /** 35B-A3B 等 MoE 模型需要把专家留在内存；由目录 sidecar 配置。 */
  readonly cpuMoe?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists: (path: string) => boolean;
  readonly readyTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * 本机主笔跑在哪：
 * - `gpu`（默认）——权重进显存，快；
 * - `memory` ——完全不碰显卡。2026-11-03 真机：Vulkan 长提交会触发 AMD 驱动的看门狗复位，
 *   复位后 `ggml_vulkan: device lost on Vulkan0` → 请求全变 `ErrorDeviceLost` → llama-server
 *   自己 `GGML_ASSERT` 退出（Windows 错误报告记为 BEX64），作者看到的是「驱动超时」弹窗 +
 *   主笔莫名其妙消失。**只加 `-ngl 0` 不算离开显卡**（实测仍加载 Vulkan 并照样报
 *   `ErrorDeviceLost`），必须同时禁掉 Vulkan 后端（`GGML_VK_DISABLE=1`）。
 *   代价实测：解码 7.0 token/秒（显卡健康时 32–34），档案抽取单章 45 秒 → 约 180–220 秒。
 */
export type LocalWriterDevice = 'gpu' | 'memory';

/** `llama-server` 的启动参数：与 2026-10-28 实测配方逐项一致。 */
export function localWriterServerArgs(input: {
  readonly modelPath: string;
  readonly port: number;
  readonly ctx: number;
  /** 服务端默认生成上限（llama.cpp `-n` / `--n-predict`）。默认 8K，覆盖构建默认的 ~1K 截断。 */
  readonly maxPredict?: number;
  readonly cpuMoe?: boolean;
  readonly device?: LocalWriterDevice;
  /** 内存模式下的 CPU 线程数（默认 8；机器还要给人用的话给一半核心）。 */
  readonly threads?: number;
}): readonly string[] {
  const nPredict = String(input.maxPredict ?? LOCAL_WRITER_DEFAULTS.maxPredict);
  if (input.device === 'memory') {
    // 不给 `--device`、不给 `-fa/-ctk/-ctv`（那些是显存侧的省法），并把层数压到 0。
    return [
      '-m',
      input.modelPath,
      '-ngl',
      '0',
      '-t',
      String(input.threads ?? 8),
      '--jinja',
      '-c',
      String(input.ctx),
      '-n',
      nPredict,
      '--host',
      LOCAL_WRITER_DEFAULTS.host,
      '--port',
      String(input.port),
      '--no-webui',
      '--reasoning',
      'off',
    ];
  }
  return [
    '-m',
    input.modelPath,
    '--device',
    'Vulkan0',
    '-fa',
    'on',
    '--jinja',
    '-c',
    String(input.ctx),
    '-ctk',
    'q8_0',
    '-ctv',
    'q8_0',
    '-n',
    nPredict,
    '--host',
    LOCAL_WRITER_DEFAULTS.host,
    '--port',
    String(input.port),
    '--no-webui',
    // 保底关思考：少了它，正文会全进 reasoning_content，章节拿到空正文（E_EMPTY_BODY）。
    '--reasoning',
    'off',
    ...(input.cpuMoe === true ? ['--cpu-moe'] : []),
  ];
}

/**
 * 内存模式必须连 ggml 的 Vulkan 后端一起关掉，否则 llama.cpp 仍会加载它并在复位后崩。
 * 返回要注入子进程的环境变量；显卡模式返回空对象（不改变任何东西）。
 */
export function localWriterDeviceEnv(device: LocalWriterDevice | undefined): Readonly<Record<string, string>> {
  return device === 'memory' ? { GGML_VK_DISABLE: '1' } : {};
}

/**
 * 确保本机主笔服务可用。永不抛错：主笔缺席只是「本机写不了」，远端模型与其它功能照常。
 */
export async function ensureLocalWriterService(deps: EnsureWriterDeps): Promise<LocalWriterStatus> {
  const port = deps.port ?? LOCAL_WRITER_DEFAULTS.port;
  const model = deps.model ?? LOCAL_WRITER_DEFAULTS.model;
  const ctx = deps.ctx ?? LOCAL_WRITER_DEFAULTS.ctx;
  const baseUrl = localWriterBaseUrl(port);
  const env = deps.env ?? process.env;
  const readyTimeoutMs = deps.readyTimeoutMs ?? LOCAL_WRITER_DEFAULTS.readyTimeoutMs;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const base = { provider: LOCAL_WRITER_DEFAULTS.provider, model, baseUrl };
  const healthUrl = localWriterHealthUrl(port);

  if (await deps.tcpOpen(LOCAL_WRITER_DEFAULTS.host, port, 1_000)) {
    const probe = await deps.health(healthUrl);
    if (probe.ok) {
      return {
        ...base,
        state: 'ready',
        exePath: null,
        modelPath: null,
        startedByUs: false,
        pid: null,
        note: `本机主笔服务已在运行（${baseUrl}），不是本应用起的，本应用不会停它。`,
      };
    }
    return {
      ...base,
      state: 'failed',
      exePath: null,
      modelPath: null,
      startedByUs: false,
      pid: null,
      note: `端口 ${String(port)} 上有程序但 ${healthUrl} 不应答${
        probe.body === undefined || probe.body === '' ? '' : `：${probe.body.slice(0, 120)}`
      }（可能不是 llama-server，本应用不接管）。`,
    };
  }

  const exePath = (deps.exePath ?? env.NOVEL_LLAMA_SERVER ?? '').trim();
  const modelPath = (deps.modelPath ?? env.NOVEL_LLAMA_MODEL ?? '').trim();
  if (exePath === '' || modelPath === '') {
    return {
      ...base,
      state: 'not_configured',
      exePath: exePath === '' ? null : exePath,
      modelPath: modelPath === '' ? null : modelPath,
      startedByUs: false,
      pid: null,
      note:
        '本机主笔未配置：需要在模型编制里选择一个本机 GGUF，或同时设 ' +
        'NOVEL_LLAMA_SERVER（llama-server 可执行文件）与 NOVEL_LLAMA_MODEL（本地 GGUF 路径）。' +
        '本应用不猜路径，也不会替你下载几十 GB 权重。',
    };
  }
  if (!deps.exists(exePath)) {
    return {
      ...base,
      state: 'exe_missing',
      exePath,
      modelPath,
      startedByUs: false,
      pid: null,
      note: `llama-server 可执行文件不存在：${exePath}`,
    };
  }
  if (!deps.exists(modelPath)) {
    return {
      ...base,
      state: 'model_missing',
      exePath,
      modelPath,
      startedByUs: false,
      pid: null,
      note: `本机主笔权重不存在：${modelPath}`,
    };
  }

  const pid = deps.spawnService(
    exePath,
    localWriterServerArgs({
      modelPath,
      port,
      ctx,
      ...(deps.maxPredict === undefined ? {} : { maxPredict: deps.maxPredict }),
      ...(deps.cpuMoe === true ? { cpuMoe: true } : {}),
      ...(deps.device === undefined ? {} : { device: deps.device }),
      ...(deps.threads === undefined ? {} : { threads: deps.threads }),
    }),
    localWriterDeviceEnv(deps.device),
  );
  if (pid === null) {
    return {
      ...base,
      state: 'failed',
      exePath,
      modelPath,
      startedByUs: false,
      pid: null,
      note: `没能拉起 llama-server（${exePath}），本机主笔本轮不可用。`,
    };
  }
  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    if (await deps.tcpOpen(LOCAL_WRITER_DEFAULTS.host, port, 1_000)) {
      const probe = await deps.health(healthUrl);
      if (probe.ok) {
        return {
          ...base,
          state: 'ready',
          exePath,
          modelPath,
          startedByUs: true,
          pid,
          note: `本机主笔已由本应用起好（${baseUrl}，${String(
            Math.round(ctx / 1024),
          )}K 上下文，关思考，PID ${String(pid)}）。`,
        };
      }
    }
    if (Date.now() > deadline) break;
    await sleep(1_000);
  }
  return {
    ...base,
    state: 'failed',
    exePath,
    modelPath,
    startedByUs: true,
    pid,
    note: `llama-server 已拉起但 ${String(Math.round(readyTimeoutMs / 1000))} 秒内未就绪（首次载入大模型可能超时），本机主笔本轮不可用。`,
  };
}
