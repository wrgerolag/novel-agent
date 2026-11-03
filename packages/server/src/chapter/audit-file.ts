/**
 * 巡检带不带记忆 file-id 的判据（纯函数，便于把边界钉死）。
 *
 * 背景：`works.memory_file_json` 里的 file-id 是**上传方账号内**的标识。
 * 记忆官在阿里、检察官配到智谱时（正是 §调研 v1 第三轮推荐的厂商隔离组合），
 * 把 A 家的 file-id 塞进 B 家的请求，每次巡检都会失败并记成 `E_AUDIT_SKIPPED`——
 * 花了钱、还一条问题都拿不到。所以这里按端点原点判同源，不同源就退回"只看窗口"。
 */
'use strict';

import { sameBaseUrlOrigin } from '@novel/shared-types';

export interface AuditFileCandidate {
  readonly fileId: string;
  /** 上传该文件的模型 provider（老数据可能没有）。 */
  readonly provider?: string;
  /** 上传该文件的模型 baseUrl（老数据可能没有）。 */
  readonly baseUrl?: string;
}

/**
 * 返回本次巡检应当携带的 file-id；`null` = 不带。
 *
 * 三种"不知道"都按**保留原行为**处理（宁可不削弱功能，也不因信息缺失把全书能力关掉）：
 * - 登记里没写 baseUrl（本次改动之前的老数据）；
 * - 检察官走的是注入网关（测试替身，没有 baseUrl）；
 * - fileId 本身为空串（已被标 stale/删除中）。
 */
export function resolveAuditFileId(
  file: AuditFileCandidate | null,
  auditorBaseUrl: string | null,
): string | null {
  if (file === null) return null;
  const fileId = file.fileId.trim();
  if (fileId === '') return null;
  return sameBaseUrlOrigin(file.baseUrl ?? null, auditorBaseUrl) ? fileId : null;
}
