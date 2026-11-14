/**
 * 实验开关白名单（S-12）。
 *
 * 背景：`work_settings.experiments` 是 jsonb 自由列，任何键都能写进去。于是
 * 「测试用的一个开关」会悄悄变成生产行为的一部分：没人知道它存在、改了没人记录、
 * 关不掉也没人敢删——比不给开关更糟。
 *
 * 这里把「允许哪些开关、每个开关允许哪些取值」变成一张表：
 * - 未登记的键 → 400（拼写错误不会静默生效）；
 * - 登记了但取值不在枚举里 → 400（`'true'` 与 `true` 的歧义在这里被挡住）；
 * - 空值/`null` → 视为「回到默认」，不写进库。
 *
 * 只做校验，不读环境、不碰库：调用点在 authoring 的 `updateWorkSettings`。
 */
'use strict';

import { validationError } from '../api/errors';

export interface ExperimentSpec {
  readonly key: string;
  /** 允许的取值；第一个是默认值。 */
  readonly values: readonly string[];
  /** 一行说明（写进错误信息与文档，别再靠猜）。 */
  readonly description: string;
}

/**
 * 登记表。**新开关必须先进这里**，否则写不进去。
 *
 * 取值统一用字符串而不是 boolean：实验常常是「关 / 影子跑 / 全开」三档，
 * 布尔迟早要扩成枚举，届时旧数据得迁移。
 */
export const EXPERIMENT_SPECS: readonly ExperimentSpec[] = [
  {
    key: 'styleWindowRevise',
    values: ['off', 'shadow', 'on'],
    description: '窗口级文风修订（D5）：shadow 只算不改，on 才落盘',
  },
  {
    key: 'chapterBeatRefine',
    values: ['off', 'on'],
    description: '节拍两段式生成（C1）：先出 beat 再扩写，只在精修档启用',
  },
  {
    key: 'sampleSceneRecall',
    values: ['off', 'on'],
    description: '样本按本章场景召回（C2）：开着会把「声线锚点」换成「同场景样本」',
  },
  {
    key: 'voiceFingerprint',
    values: ['off', 'shadow', 'on'],
    description: '人物声音指纹注入（D4）：shadow 只计算 dialogueVoiceSeparation，不改提示词',
  },
  {
    key: 'diversityGate',
    values: ['off', 'warn', 'block'],
    description: '候选/章纲多样性闸门（C5/D7）：warn 只提示，block 拒绝重复候选',
  },
];

const SPEC_BY_KEY = new Map(EXPERIMENT_SPECS.map((spec) => [spec.key, spec]));

export interface ParsedExperiments {
  /** 校验通过后的开关（只含显式给出的键）。 */
  readonly value: Record<string, string>;
  /** 因显式关闭而被清掉的键（供日志/回执说明）。 */
  readonly cleared: readonly string[];
}

/**
 * 校验并规整实验开关。
 *
 * @throws ApiError 400 `E_VALIDATION` —— 含未登记键或非法取值，错误里列出全部问题
 *         （不是遇到第一个就返回：作者一次填错三个键，应该一次看全）。
 */
export function parseExperiments(input: unknown): ParsedExperiments {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw validationError('experiments 必须是对象（键为已登记的实验名）', {
      allowed: EXPERIMENT_SPECS.map((spec) => spec.key),
    });
  }
  const value: Record<string, string> = {};
  const cleared: string[] = [];
  const errors: string[] = [];
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    const spec = SPEC_BY_KEY.get(key);
    if (spec === undefined) {
      errors.push(`${key} 不是已登记的实验开关（可用：${[...SPEC_BY_KEY.keys()].join('/')}）`);
      continue;
    }
    // null / 空串 = 回到默认（等于删掉这个键），不写进库
    if (raw === null || raw === undefined || raw === '') {
      cleared.push(key);
      continue;
    }
    if (typeof raw !== 'string' || !spec.values.includes(raw)) {
      errors.push(`${key} 的取值必须是 ${spec.values.join('/')}（收到 ${JSON.stringify(raw)}）`);
      continue;
    }
    const fallback = spec.values[0];
    if (fallback !== undefined && raw === fallback) {
      // 存默认值没有信息量，留着只会让「开关表」看起来一直在用
      cleared.push(key);
      continue;
    }
    value[key] = raw;
  }
  if (errors.length > 0) {
    throw validationError(`实验开关不合法：${errors.join('；')}`, { errors });
  }
  return { value, cleared };
}

/** 读一个开关的当前值（缺省/未登记 → 默认值；未登记返回 null）。 */
export function experimentValue(
  experiments: Readonly<Record<string, string>> | null | undefined,
  key: string,
): string | null {
  const spec = SPEC_BY_KEY.get(key);
  if (spec === undefined) return null;
  const raw = experiments?.[key];
  if (typeof raw === 'string' && spec.values.includes(raw)) return raw;
  return spec.values[0] ?? null;
}

/** 开关是否「开启」（= 取到非默认值且不是 off）。 */
export function experimentEnabled(
  experiments: Readonly<Record<string, string>> | null | undefined,
  key: string,
): boolean {
  const value = experimentValue(experiments, key);
  return value !== null && value !== 'off';
}
