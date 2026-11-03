/**
 * /doctor 快照解析测试。
 *
 * 这一条判定决定桌面版启动失败还是把用户放进一个只读的空界面：
 * 服务在 PG 不可达时按 EX-22 降级但**照常监听**，HTTP 探活是绿的，
 * 只有 db 那一项说真话。所以坏响应必须落到「不健康」而不是「没问题」。
 */
import { describe, expect, it } from 'vitest';

import { parseDoctorSnapshot, splitLogLines } from './service-host';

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

describe('splitLogLines（服务输出按行转发）', () => {
  it('整行全部转出，缓冲区不残留', () => {
    const r = splitLogLines('{"level":"info","msg":"配置就绪"}\n第二行\n');
    expect(r.lines).toEqual(['{"level":"info","msg":"配置就绪"}', '第二行']);
    expect(r.rest).toBe('');
  });

  it('一条日志被拆成两个 chunk：半行留在缓冲区，拼完才成行', () => {
    const first = splitLogLines('{"level":"info","ms');
    expect(first.lines).toEqual([]);
    expect(first.rest).toBe('{"level":"info","ms');
    const second = splitLogLines(`${first.rest}g":"让嵌入让位"}\n`);
    expect(second.lines).toEqual(['{"level":"info","msg":"让嵌入让位"}']);
    expect(second.rest).toBe('');
  });

  it('空行与纯空白行丢掉（uvicorn/tqdm 的刷新会把日志冲成空白）', () => {
    const r = splitLogLines('第一行\n\n   \n\r\n第二行\n');
    expect(r.lines).toEqual(['第一行', '第二行']);
  });

  it('完全没有换行时整段都是半行，不抢跑印出半截', () => {
    const r = splitLogLines('还没写完的一行');
    expect(r.lines).toEqual([]);
    expect(r.rest).toBe('还没写完的一行');
  });
});
