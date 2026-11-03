/**
 * 本机 GGUF 对话模型目录。
 *
 * 这里只做“发现 + 描述”，不启动进程；真正拉起 llama-server 由 local-models.ts 负责。
 * 纪律：不猜权重路径、不静默下载、不把绝对路径写进服务端数据库——
 * 服务端只拿 artifactId，桌面壳再用目录映射回文件。
 *
 * 目录项可以由 sidecar JSON 覆盖默认值：
 *   `<model>.gguf.json`（或 `<model>.json`）
 *   { displayName, contextWindow, estimatedRamMb, jsonSchema, cpuMoe, note }
 */
'use strict';

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { readdir, stat } from 'node:fs/promises';

import {
  assessLocalModel,
  compareLocalModels,
  type ModelCensorship,
} from './local-model-quality';

export interface LocalChatModel {
  /** 稳定选择键：文件名 + 路径短哈希；写进 model_configs.model_name。 */
  readonly artifactId: string;
  readonly displayName: string;
  readonly path: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly contextWindow: number;
  readonly estimatedRamMb: number;
  /** 是否声明支持 JSON Schema；未验证时 false，检察官槽位不得选它。 */
  readonly jsonSchema: boolean;
  readonly cpuMoe: boolean;
  /** 选型排序用的质量分（0–100）与等级；来源见 local-model-quality.ts。 */
  readonly qualityScore: number;
  readonly qualityLabel: string;
  readonly qualityNote: string;
  readonly censorship: ModelCensorship;
  /** 当前 llama.cpp/Vulkan 组合是否实测可用；false 时 UI 禁用该选项。 */
  readonly compatible: boolean;
  readonly compatibilityNote: string;
  readonly note: string;
}

interface DirentLike {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

export interface DiscoverLocalChatDeps {
  readonly dirs: readonly string[];
  readonly maxDepth?: number;
  readonly readdir?: (path: string) => Promise<readonly DirentLike[]>;
  readonly stat?: (path: string) => Promise<{ readonly size: number }>;
  readonly exists?: (path: string) => boolean;
  readonly readText?: (path: string) => string;
}

const DEFAULT_CONTEXT_WINDOW = 24_576;
const MIN_CONTEXT_WINDOW = 4_096;
const MAX_CONTEXT_WINDOW = 2_000_000;

function defaultReadText(path: string): string {
  return readFileSync(path, 'utf8');
}

function sanitizeId(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80);
}

function shortHash(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 8);
}

function inferQuant(fileName: string): string {
  const match = /\.(?:ud-)?(?:iq|q)\d(?:_[a-z0-9]+)*/iu.exec(fileName);
  return match === null ? '' : match[0].replace(/^\./u, '').toUpperCase();
}

/** MoE 文件名（如 `35B-A3B`）默认加 `--cpu-moe`；dense 模型不加。 */
function inferCpuMoe(fileName: string): boolean {
  return /\d+b-a\d+b/iu.test(fileName);
}

function clampContext(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CONTEXT_WINDOW;
  const rounded = Math.round(value);
  return rounded >= MIN_CONTEXT_WINDOW && rounded <= MAX_CONTEXT_WINDOW
    ? rounded
    : DEFAULT_CONTEXT_WINDOW;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

interface Sidecar {
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly estimatedRamMb?: number;
  readonly jsonSchema?: boolean;
  readonly cpuMoe?: boolean;
  readonly qualityScore?: number;
  readonly qualityLabel?: string;
  readonly qualityNote?: string;
  readonly censorship?: ModelCensorship;
  readonly compatible?: boolean;
  readonly compatibilityNote?: string;
  readonly note?: string;
}

function readSidecar(filePath: string, deps: DiscoverLocalChatDeps): Sidecar | null {
  const exists = deps.exists ?? existsSync;
  const readText = deps.readText ?? defaultReadText;
  for (const candidate of [`${filePath}.json`, `${filePath.slice(0, -extname(filePath).length)}.json`]) {
    if (!exists(candidate)) continue;
    try {
      const raw = JSON.parse(readText(candidate)) as Record<string, unknown>;
      return {
        ...(typeof raw['displayName'] === 'string' ? { displayName: raw['displayName'] } : {}),
        ...(typeof raw['contextWindow'] === 'number' ? { contextWindow: raw['contextWindow'] } : {}),
        ...(typeof raw['estimatedRamMb'] === 'number' ? { estimatedRamMb: raw['estimatedRamMb'] } : {}),
        ...(typeof raw['jsonSchema'] === 'boolean' ? { jsonSchema: raw['jsonSchema'] } : {}),
        ...(typeof raw['cpuMoe'] === 'boolean' ? { cpuMoe: raw['cpuMoe'] } : {}),
        ...(typeof raw['qualityScore'] === 'number'
          && Number.isFinite(raw['qualityScore'])
          && raw['qualityScore'] >= 0
          && raw['qualityScore'] <= 100
          ? { qualityScore: Math.round(raw['qualityScore']) }
          : {}),
        ...(typeof raw['qualityLabel'] === 'string' && raw['qualityLabel'].trim() !== ''
          ? { qualityLabel: raw['qualityLabel'].trim() }
          : {}),
        ...(typeof raw['qualityNote'] === 'string' ? { qualityNote: raw['qualityNote'] } : {}),
        ...(raw['censorship'] === 'censored'
          || raw['censorship'] === 'uncensored'
          || raw['censorship'] === 'unknown'
          ? { censorship: raw['censorship'] }
          : {}),
        ...(typeof raw['compatible'] === 'boolean' ? { compatible: raw['compatible'] } : {}),
        ...(typeof raw['compatibilityNote'] === 'string'
          ? { compatibilityNote: raw['compatibilityNote'] }
          : {}),
        ...(typeof raw['note'] === 'string' ? { note: raw['note'] } : {}),
      };
    } catch {
      // sidecar 坏掉只回落默认值；一个坏 JSON 不该让整份模型目录消失。
    }
  }
  return null;
}

function modelFromFile(
  filePath: string,
  sizeBytes: number,
  deps: DiscoverLocalChatDeps,
): LocalChatModel {
  const fileName = basename(filePath);
  const sidecar = readSidecar(filePath, deps);
  const assessment = assessLocalModel(fileName);
  const stem = fileName.replace(/\.gguf$/iu, '');
  const displayName = sidecar?.displayName ?? stem;
  const quant = inferQuant(fileName);
  const estimatedRamMb =
    positiveInt(sidecar?.estimatedRamMb) ??
    Math.ceil((sizeBytes / (1024 * 1024)) * 1.25) + 1024;
  const qualityScore = sidecar?.qualityScore ?? assessment.qualityScore;
  const qualityLabel = sidecar?.qualityLabel ?? assessment.qualityLabel;
  const qualityNote = sidecar?.qualityNote ?? assessment.qualityNote;
  const censorship = sidecar?.censorship ?? assessment.censorship;
  const compatible = sidecar?.compatible ?? assessment.compatible;
  const compatibilityNote = sidecar?.compatibilityNote ?? assessment.compatibilityNote;
  const censorshipLabel =
    censorship === 'uncensored'
      ? '无审查'
      : censorship === 'censored'
        ? '有审查'
        : '审查状态未知';
  const noteParts = [
    quant === '' ? '未识别量化档' : quant,
    `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`,
    `质量 ${String(qualityScore)} · ${qualityLabel} · ${censorshipLabel}`,
    sidecar?.jsonSchema === true ? '已声明 JSON Schema' : '未验证 JSON Schema（不可用于检察官）',
  ];
  if (!compatible && compatibilityNote.trim() !== '') noteParts.push(compatibilityNote);
  if (sidecar?.note !== undefined && sidecar.note.trim() !== '') noteParts.push(sidecar.note.trim());
  return {
    artifactId: `${sanitizeId(stem)}-${shortHash(filePath.toLowerCase())}`,
    displayName,
    path: filePath,
    fileName,
    sizeBytes,
    contextWindow: clampContext(sidecar?.contextWindow),
    estimatedRamMb,
    jsonSchema: sidecar?.jsonSchema === true,
    cpuMoe: sidecar?.cpuMoe ?? inferCpuMoe(fileName),
    qualityScore,
    qualityLabel,
    qualityNote,
    censorship,
    compatible,
    compatibilityNote,
    note: noteParts.join(' · '),
  };
}

/**
 * 扫目录找 `.gguf`。默认最多下钻 3 层；同一文件被多个目录覆盖时按小写路径去重。
 * 目录不存在、无权限都当成空目录，不抛错（启动流程不该被一个坏目录卡住）。
 */
export async function discoverLocalChatModels(
  deps: DiscoverLocalChatDeps,
): Promise<LocalChatModel[]> {
  const readdirFn = deps.readdir ?? (async (path: string) => readdir(path, { withFileTypes: true }));
  const statFn = deps.stat ?? ((path: string) => stat(path));
  const exists = deps.exists ?? existsSync;
  const maxDepth = deps.maxDepth ?? 3;
  const seen = new Set<string>();
  const out: LocalChatModel[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: readonly DirentLike[];
    try {
      entries = await readdirFn(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.gguf')) continue;
      const key = full.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (!exists(full)) continue;
      try {
        const info = await statFn(full);
        out.push(modelFromFile(full, info.size, deps));
      } catch {
        // 文件在扫描后被删/被占用：跳过，不编造条目。
      }
    }
  };

  for (const dir of deps.dirs) {
    if (dir.trim() !== '') await walk(dir.trim(), 0);
  }
  return out.sort(compareLocalModels);
}

export interface FindLlamaServerInput {
  readonly explicitExe: string | null;
  readonly localAppData: string | null;
  readonly programFiles: string | null;
  readonly pathEntries: readonly string[];
  readonly extraPaths?: readonly string[];
}

/** llama-server 的候选位置；只认显式配置、随包目录与 PATH，不猜用户源码树。 */
export function llamaServerCandidatePaths(input: FindLlamaServerInput): string[] {
  const out: string[] = [];
  const push = (value: string | null | undefined): void => {
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim());
  };
  push(input.explicitExe);
  for (const path of input.extraPaths ?? []) push(path);
  if (input.localAppData !== null && input.localAppData !== '') {
    push(join(input.localAppData, 'novel-agent', 'llama', 'llama-server.exe'));
    push(join(input.localAppData, 'Programs', 'llama.cpp', 'llama-server.exe'));
  }
  if (input.programFiles !== null && input.programFiles !== '') {
    push(join(input.programFiles, 'llama.cpp', 'llama-server.exe'));
  }
  for (const dir of input.pathEntries) {
    if (dir.trim() !== '') push(join(dir, 'llama-server.exe'));
  }
  return [...new Set(out)];
}

export function findLlamaServerExecutable(
  input: FindLlamaServerInput,
  exists: (path: string) => boolean = existsSync,
): string | null {
  for (const candidate of llamaServerCandidatePaths(input)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}
