/**
 * PurityGuard：模板保存前的同步闸门（FR-15 / ADR-19）。
 *
 * `violations[].span` 是原文的 UTF-16 字符偏移（左闭右开），`excerpt` 与
 * `content.slice(span[0], span[1])` 必须逐字一致；调用方据此高亮命中片段。
 */
'use strict';

import type { PromptSegmentKey } from '../layers';
import { PURITY_RULES, type PurityRuleId } from './rules';

export interface PurityViolation {
  readonly ruleId: PurityRuleId;
  readonly span: readonly [number, number];
  readonly excerpt: string;
  readonly message: string;
}

export interface PurityResult {
  readonly ok: boolean;
  readonly violations: readonly PurityViolation[];
}

export class PromptPurityError extends Error {
  readonly code = 'E_PROMPT_IMPURE' as const;
  readonly httpStatus = 422;
  readonly violations: readonly PurityViolation[];

  constructor(violations: readonly PurityViolation[]) {
    super(`提示词违反纯净原则：命中 ${String(violations.length)} 处审核/合规类指令`);
    this.name = 'PromptPurityError';
    this.violations = violations;
  }
}

/** L5 的禁用词表豁免②③；①动作类仍拦。 */
const L5_EXEMPT_RULES: ReadonlySet<PurityRuleId> = new Set([
  'PURITY_COMPLIANCE',
  'PURITY_REFUSAL',
]);

export function checkPurity(content: string, layer: PromptSegmentKey): PurityResult {
  const violations: PurityViolation[] = [];

  for (const rule of PURITY_RULES) {
    if (layer === 'L5' && L5_EXEMPT_RULES.has(rule.id)) continue;
    // 每条规则独立克隆，避免 g 正则的 lastIndex 在多次调用间泄漏
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      violations.push({
        ruleId: rule.id,
        span: [match.index, match.index + match[0].length],
        excerpt: match[0],
        message: rule.message,
      });
    }
  }

  const unique = new Map<string, PurityViolation>();
  for (const violation of violations) {
    unique.set(
      `${violation.ruleId}:${String(violation.span[0])}:${String(violation.span[1])}`,
      violation,
    );
  }
  const sorted = [...unique.values()].sort(
    (a, b) => a.span[0] - b.span[0] || a.span[1] - b.span[1],
  );
  return { ok: sorted.length === 0, violations: sorted };
}

/** 保存模板时调用；失败抛 422 E_PROMPT_IMPURE。 */
export function assertPromptPure(content: string, layer: PromptSegmentKey): void {
  const result = checkPurity(content, layer);
  if (!result.ok) throw new PromptPurityError(result.violations);
}
