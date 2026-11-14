/**
 * 工作台生成链路的共享件（P1-C C5）：失败结构与 UI 文案。
 *
 * 从 WorkspacePage 搬出——失败结构同时被页面（failureFrom）与生成面板（failureActionLabel）
 * 使用，放页面会被面板反向导入造成环；放这里，两边各取所需。
 */
'use strict';

import { ApiError } from '../api/client';

/** 生成失败的结构化信息：服务端 409 前置门禁会把 actionUrl/nextAction 放在 detail 里。 */
export interface GenerationFailure {
  readonly message: string;
  readonly code?: string;
  readonly actionUrl?: string;
  readonly nextAction?: string;
}

export function failureFrom(error: unknown, fallback: string): GenerationFailure {
  if (!(error instanceof ApiError)) return { message: fallback };
  const detail = typeof error.detail === 'object' && error.detail !== null ? (error.detail as Record<string, unknown>) : {};
  return {
    message: error.message,
    code: error.code,
    ...(typeof detail.actionUrl === 'string' && detail.actionUrl !== '' ? { actionUrl: detail.actionUrl } : {}),
    ...(typeof detail.nextAction === 'string' && detail.nextAction !== '' ? { nextAction: detail.nextAction } : {}),
  };
}

export function failureActionLabel(failure: GenerationFailure): string {
  if (failure.actionUrl !== undefined && failure.actionUrl.endsWith('/outline')) return '去大纲页确认章纲';
  if (failure.actionUrl === '/settings/data') return '去设置确认出域';
  if (failure.actionUrl === '/settings/params') return '去调整预算';
  if (failure.actionUrl === '/settings/models') return '去配置修订模型';
  return failure.nextAction ?? '去处理';
}

/** 巡检 issue 的稳定 key：优先服务端 id，缺失时用序号兜底（列表渲染用）。 */
export function issueKey(issue: Record<string, unknown>, index: number): string {
  return typeof issue.id === 'string' && issue.id !== '' ? issue.id : `issue-${String(index)}`;
}
