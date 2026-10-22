/**
 * AI 文风风险打分入口（S3-AI-01/S3-AI-02；ADR-23）。
 *
 * 只做「样本 → 分数」，统计指标（AUC / TPR / ECE）在 `@novel/eval` 侧计算，
 * 避免同一指标出现两套实现。按作品留一重算基线，防止样本被自己的基线打分。
 */
'use strict';

import { AI_STYLE_BAND_VERSION } from './types';
import type { AiStyleCalibration, AiStyleSample, AiStyleScoredSample } from './types';
import { buildAiStyleBaseline, computeAiStyleReport } from './band';
import type { AiStyleComputeOptions } from './band';

export interface AiStyleScoreInput {
  readonly calibration: AiStyleCalibration;
  readonly compute?: AiStyleComputeOptions;
  /** true 且语料含 ≥2 个作品时，逐作品用「排除自身作品」的人类基线打分。 */
  readonly crossValidation?: boolean;
}

function toScored(
  sample: AiStyleSample,
  calibration: AiStyleCalibration,
  compute: AiStyleComputeOptions,
): AiStyleScoredSample {
  const report = computeAiStyleReport(sample.text, calibration, compute);
  return {
    id: sample.id,
    label: sample.label,
    workId: sample.workId,
    chars: sample.text.length,
    score: report.score,
    band: report.band,
    method: report.calibration.method,
    ...(sample.model === undefined ? {} : { model: sample.model }),
    ...(sample.genre === undefined ? {} : { genre: sample.genre }),
    ...(sample.promptVersion === undefined ? {} : { promptVersion: sample.promptVersion }),
  };
}

/** 用同口径打分：`crossValidation` 为真时按作品留一，否则共用传入校准。 */
export function scoreAiStyleSamples(
  samples: readonly AiStyleSample[],
  input: AiStyleScoreInput,
): readonly AiStyleScoredSample[] {
  const compute = input.compute ?? {};
  const works = [...new Set(samples.map((sample) => sample.workId))];
  if (input.crossValidation !== true || works.length < 2) {
    return samples.map((sample) => toScored(sample, input.calibration, compute));
  }

  const humans = samples.filter((sample) => sample.label === 'human');
  const out: AiStyleScoredSample[] = [];
  for (const work of works) {
    const trainingHumans = humans.filter((sample) => sample.workId !== work);
    if (trainingHumans.length === 0) {
      throw new Error(`留一交叉验证失败：作品 ${work} 之外没有人类基线样本`);
    }
    const fold: AiStyleCalibration = {
      ...input.calibration,
      band: buildAiStyleBaseline(trainingHumans, { corpusHash: `loo:${work}`, compute }),
      activeMethod: input.calibration.model === null ? AI_STYLE_BAND_VERSION : input.calibration.activeMethod,
    };
    for (const sample of samples.filter((item) => item.workId === work)) {
      out.push(toScored(sample, fold, compute));
    }
  }
  return out;
}
