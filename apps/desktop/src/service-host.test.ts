/**
 * /doctor 快照解析测试。
 *
 * 这一条判定决定桌面版启动失败还是把用户放进一个只读的空界面：
 * 服务在 PG 不可达时按 EX-22 降级但**照常监听**，HTTP 探活是绿的，
 * 只有 db 那一项说真话。所以坏响应必须落到「不健康」而不是「没问题」。
 */
import { describe, expect, it } from 'vitest';

import { parseDoctorSnapshot } from './service-host';

const item = (name: string, status: string): { name: string; status: string } => ({ name, status });

describe('parseDoctorSnapshot', () => {
  it('六项全 ok → 没有失败项', () => {
    const body = JSON.stringify({
      overall: 'ok',
      items: ['db', 'vector', 'redis', 'disk', 'key', 'migrations_checksum'].map((name) => item(name, 'ok')),
    });
    expect(parseDoctorSnapshot(body)).toEqual({ overall: 'ok', failingItems: [] });
  });

  it('db 不可达 → 点名 db:fail（主进程据此判启动失败）', () => {
    const parsed = parseDoctorSnapshot(
      JSON.stringify({ overall: 'fail', items: [item('db', 'fail'), item('redis', 'ok')] }),
    );
    expect(parsed.failingItems).toEqual(['db:fail']);
    expect(parsed.failingItems.find((entry) => entry.startsWith('db:'))).toBe('db:fail');
  });

  it('只缺平台 Key（degraded）不算 db 失败——那是可以正常用界面的状态', () => {
    const parsed = parseDoctorSnapshot(
      JSON.stringify({ overall: 'degraded', items: [item('db', 'ok'), item('key', 'missing')] }),
    );
    expect(parsed.failingItems).toEqual(['key:missing']);
    expect(parsed.failingItems.some((entry) => entry.startsWith('db:'))).toBe(false);
  });

  it.each([
    ['不是 JSON', '<html>502</html>'],
    ['没有 items', JSON.stringify({ overall: 'ok' })],
    ['items 不是数组', JSON.stringify({ overall: 'ok', items: 3 })],
    ['空字符串', ''],
  ])('坏响应按不健康处理：%s', (_label, body) => {
    const parsed = parseDoctorSnapshot(body);
    expect(parsed.overall).toBe('unknown');
    expect(parsed.failingItems).toEqual(['doctor:unparsable']);
  });

  it('status 缺失的项不误报为失败', () => {
    expect(parseDoctorSnapshot(JSON.stringify({ overall: 'ok', items: [{ name: 'db' }] }))).toEqual({
      overall: 'ok',
      failingItems: [],
    });
  });
});
