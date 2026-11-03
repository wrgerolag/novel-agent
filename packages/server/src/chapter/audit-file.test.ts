/**
 * 巡检 file-id 判据（纯函数）。
 *
 * 要钉住的是「记忆官与检察官不同厂商时不要带 file-id」这条，以及三种信息缺失时
 * 必须**保留原行为**（不能因为没登记端点就把全书能力关掉）。
 */
import { describe, expect, it } from 'vitest';

import { resolveAuditFileId } from './audit-file';

const QWEN = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const ZHIPU = 'https://open.bigmodel.cn/api/paas/v4';

describe('resolveAuditFileId', () => {
  it('同一端点（含同主机不同路径）→ 带 file-id', () => {
    expect(resolveAuditFileId({ fileId: 'file-1', baseUrl: QWEN }, QWEN)).toBe('file-1');
    expect(resolveAuditFileId({ fileId: 'file-1', baseUrl: `${QWEN}/` }, QWEN)).toBe('file-1');
    expect(
      resolveAuditFileId(
        { fileId: 'file-1', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
        'https://dashscope.aliyuncs.com/api/v1',
      ),
    ).toBe('file-1');
  });

  it('跨厂商 → 不带（这正是记忆官阿里 + 检察官智谱的推荐组合）', () => {
    expect(resolveAuditFileId({ fileId: 'file-1', baseUrl: QWEN }, ZHIPU)).toBeNull();
    // 本机服务同理：端口不同就不是同一个进程，file-id 无从解析
    expect(
      resolveAuditFileId({ fileId: 'file-1', baseUrl: 'http://127.0.0.1:8080/v1' }, 'http://127.0.0.1:11434/v1'),
    ).toBeNull();
  });

  it('信息缺失 → 保留原行为：老数据没登记端点、注入网关无 baseUrl 都照常带', () => {
    expect(resolveAuditFileId({ fileId: 'file-1' }, ZHIPU)).toBe('file-1');
    expect(resolveAuditFileId({ fileId: 'file-1', baseUrl: '' }, ZHIPU)).toBe('file-1');
    expect(resolveAuditFileId({ fileId: 'file-1', baseUrl: QWEN }, null)).toBe('file-1');
  });

  it('没有文件 / 空 fileId → 不带', () => {
    expect(resolveAuditFileId(null, QWEN)).toBeNull();
    expect(resolveAuditFileId({ fileId: '   ', baseUrl: QWEN }, QWEN)).toBeNull();
  });
});
