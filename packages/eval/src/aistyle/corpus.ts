/**
 * S3-AI-01：文风风险评测语料 manifest（FR-23）。
 *
 * manifest 是**可公开提交**的派生信息；原文路径可指向本机 `data/`，不要求入库。
 */
'use strict';

export interface CorpusSampleManifest {
  readonly id: string;
  readonly label: 'human' | 'ai' | 'mixed' | 'humanized' | 'polished';
  readonly workId: string;
  readonly textFile: string;
  readonly genre?: string | undefined;
  readonly model?: string | undefined;
  readonly promptVersion?: string | undefined;
  readonly chars?: number | undefined;
}

export interface CorpusManifest {
  readonly version: 1;
  readonly hash: string;
  readonly createdAt?: string | undefined;
  readonly samples: readonly CorpusSampleManifest[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string, index: number): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`样本 ${String(index)} 缺少 ${field}`);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function parseCorpusManifest(raw: unknown): CorpusManifest {
  if (!isRecord(raw)) throw new Error('manifest 根节点必须是对象');
  if (raw.version !== 1) throw new Error('manifest version 必须为 1');
  if (!Array.isArray(raw.samples)) throw new Error('manifest.samples 必须是数组');
  const hash = requiredString(raw.hash, 'hash', 0);
  const labels = new Set(['human', 'ai', 'mixed', 'humanized', 'polished']);
  const ids = new Set<string>();
  const samples = raw.samples.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`样本 ${String(index)} 必须是对象`);
    const id = requiredString(entry.id, 'id', index);
    if (ids.has(id)) throw new Error(`样本 id 重复：${id}`);
    ids.add(id);
    const label = requiredString(entry.label, 'label', index);
    if (!labels.has(label)) throw new Error(`样本 ${id} label 非法：${label}`);
    return {
      id,
      label: label as CorpusSampleManifest['label'],
      workId: requiredString(entry.workId, 'workId', index),
      textFile: requiredString(entry.textFile, 'textFile', index),
      ...(optionalString(entry.genre) === undefined ? {} : { genre: optionalString(entry.genre) }),
      ...(optionalString(entry.model) === undefined ? {} : { model: optionalString(entry.model) }),
      ...(optionalString(entry.promptVersion) === undefined ? {} : { promptVersion: optionalString(entry.promptVersion) }),
      ...(typeof entry.chars === 'number' ? { chars: entry.chars } : {}),
    };
  });
  if (samples.length < 2) throw new Error('语料至少需要 2 个样本');
  const human = samples.filter((sample) => sample.label === 'human').length;
  const ai = samples.filter((sample) => sample.label === 'ai').length;
  if (human === 0) throw new Error('语料缺少 human 样本');
  if (ai === 0) throw new Error('语料缺少 ai 样本');
  return {
    version: 1,
    hash,
    ...(optionalString(raw.createdAt) === undefined ? {} : { createdAt: optionalString(raw.createdAt) }),
    samples,
  };
}

/** 按 work 做留一交叉验证分组；单 work 只能 observe。 */
export function corpusWorks(manifest: CorpusManifest): readonly string[] {
  return [...new Set(manifest.samples.map((sample) => sample.workId))].sort((a, b) => a.localeCompare(b));
}
