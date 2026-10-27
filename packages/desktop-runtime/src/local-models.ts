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

export type VectorServiceState =
  /** 服务在跑且模型已装：设置页什么都不用填 */
  | 'ready'
  /** 服务在跑但没有那个模型：要用户自己 `ollama pull`（2.5 GB，不静默下载） */
  | 'model_missing'
  /** 机器上找不到 ollama.exe */
  | 'not_installed'
  /** 找到了但跑不动/连不上（报错原文进 note） */
  | 'failed';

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
