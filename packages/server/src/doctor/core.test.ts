/**
 * /doctor 判据单测（§11 六项 + db_listen_scope + v1.5 角色能力）。
 * 探针采集（真实 PG/Redis）归 S1-QA-01/02；此处锁定纯判据。
 */
import { describe, expect, it } from 'vitest';
import {
  buildDbItem,
  buildDiskItem,
  buildKeyItem,
  buildMigrationsItem,
  buildRedisItem,
  buildVectorItem,
  classifyListenScope,
  compareVersions,
  DISK_WARN_THRESHOLD_BYTES,
  overallOf,
  ROLE_REQUIREMENTS,
} from './core';

const rolesAllMissing = ROLE_REQUIREMENTS.map((r) => ({
  role: r.role,
  label: r.label,
  capability: r.capability,
  ok: false,
  reason: '未配置',
}));

describe('classifyListenScope（db_listen_scope 判据，§6.1）', () => {
  it('回环地址 → ok', () => {
    expect(classifyListenScope(['localhost']).status).toBe('ok');
    expect(classifyListenScope(['127.0.0.1']).status).toBe('ok');
    expect(classifyListenScope(['127.0.0.1', '::1']).status).toBe('ok');
  });

  it('0.0.0.0 与 * → degraded（非 loopback：监听全部网卡）', () => {
    expect(classifyListenScope(['0.0.0.0']).status).toBe('degraded');
    expect(classifyListenScope(['*']).status).toBe('degraded');
    expect(classifyListenScope(['0.0.0.0']).message).toContain('局域网可达');
  });

  it('混合（回环 + 局域网 IP）→ degraded 且指明暴露地址', () => {
    const r = classifyListenScope(['127.0.0.1', '192.168.31.104']);
    expect(r.status).toBe('degraded');
    expect(r.message).toContain('192.168.31.104');
  });
});

describe('db 项（EX-22）', () => {
  it('ping 失败 → fail + cause + retryAfter', () => {
    const item = buildDbItem({ ping: { ok: false, cause: 'connect_failed' } });
    expect(item.status).toBe('fail');
    expect(item.detail.cause).toBe('connect_failed');
    expect(item.detail.retryAfter).toBe(2);
  });

  it('ping 成功 → ok + 生成 db_listen_scope 子项', () => {
    const item = buildDbItem({
      ping: { ok: true, roundTripMs: 4 },
      serverVersion: '16.10',
      connectionCount: 1,
      listenAddresses: ['0.0.0.0'],
    });
    expect(item.status).toBe('ok');
    const scope = item.subItems?.find((s) => s.name === 'db_listen_scope');
    expect(scope?.status).toBe('degraded');
    expect(scope?.blocking).toBe(false);
  });
});

describe('vector 项（AR-01：低于 0.8.0 不得静默降级）', () => {
  it('扩展缺失/低于 0.8.0 → fail', () => {
    expect(buildVectorItem({ dbOk: true, extensions: [], schemaPresent: true }).status).toBe('fail');
    expect(
      buildVectorItem({
        dbOk: true,
        extensions: [{ name: 'vector', version: '0.7.4' }],
        schemaPresent: true,
      }).status,
    ).toBe('fail');
  });
  it('0.8.0 → schema 未就绪时 degraded，就绪后 ok', () => {
    const ext = [{ name: 'vector', version: '0.8.0' }];
    expect(buildVectorItem({ dbOk: true, extensions: ext, schemaPresent: false }).status).toBe('degraded');
    expect(buildVectorItem({ dbOk: true, extensions: ext, schemaPresent: true }).status).toBe('ok');
  });
  it('db 不可达 → fail', () => {
    expect(buildVectorItem({ dbOk: false, extensions: [], schemaPresent: false }).status).toBe('fail');
  });
  it('compareVersions 语义', () => {
    expect(compareVersions('0.8.0', '0.8.0')).toBe(0);
    expect(compareVersions('0.10.0', '0.8.0')).toBeGreaterThan(0);
    expect(compareVersions('0.7.4', '0.8.0')).toBeLessThan(0);
  });
});

describe('redis 项（EX-23：不可用只 degraded）', () => {
  it('ping 失败 → degraded（绝不 fail）', () => {
    const item = buildRedisItem({ ping: { ok: false, cause: 'connect_failed' }, aofEnabled: null });
    expect(item.status).toBe('degraded');
    expect(item.detail.cause).toBe('connect_failed');
  });
  it('AOF 未开 → degraded（AR-08）', () => {
    expect(buildRedisItem({ ping: { ok: true }, aofEnabled: false }).status).toBe('degraded');
  });
  it('正常 → ok', () => {
    expect(buildRedisItem({ ping: { ok: true }, aofEnabled: true }).status).toBe('ok');
  });
});

describe('disk 项（1GB 告警线）', () => {
  it('低于阈值 → degraded', () => {
    const item = buildDiskItem({
      paths: [
        { path: 'data', freeBytes: 2 * DISK_WARN_THRESHOLD_BYTES },
        { path: 'data/backups', freeBytes: DISK_WARN_THRESHOLD_BYTES - 1 },
      ],
    });
    expect(item.status).toBe('degraded');
    expect(item.message).toContain('data/backups');
  });
  it('无法读取 → degraded 且记 error', () => {
    const item = buildDiskItem({ paths: [{ path: 'data', freeBytes: null, error: 'EBUSY' }] });
    expect(item.status).toBe('degraded');
    expect(item.detail.paths).toEqual([{ path: 'data', error: 'EBUSY' }]);
  });
});

describe('key 项（v1.5 角色能力子项）', () => {
  it('三个角色子项齐备且 blocking=false', () => {
    const item = buildKeyItem({
      vault: { initialized: true, providers: ['qwen-long', 'deepseek'], decryptable: true },
      roles: ROLE_REQUIREMENTS.map((r) => ({
        role: r.role,
        label: r.label,
        capability: r.capability,
        ok: true,
        reason: '',
      })),
    });
    expect(item.status).toBe('ok');
    expect(item.subItems?.map((s) => s.name)).toEqual([
      'role:memory:file_reference',
      'role:audit:json_schema',
      'role:writer:stream',
    ]);
    expect(item.subItems?.every((s) => s.blocking === false)).toBe(true);
  });

  it('无 Key → missing（黄，不阻塞）', () => {
    const item = buildKeyItem({
      vault: { initialized: false, providers: [], decryptable: false },
      roles: rolesAllMissing,
    });
    expect(item.status).toBe('missing');
    expect(item.subItems?.every((s) => s.blocking === false)).toBe(true);
  });

  it('密文不可解密 → fail；缺角色能力 → degraded 且指明角色', () => {
    expect(
      buildKeyItem({
        vault: { initialized: true, providers: ['qwen'], decryptable: false },
        roles: rolesAllMissing,
      }).status,
    ).toBe('fail');
    const degraded = buildKeyItem({
      vault: { initialized: true, providers: ['qwen'], decryptable: true },
      roles: rolesAllMissing,
    });
    expect(degraded.status).toBe('degraded');
    expect(degraded.detail.roles).toEqual(['memory', 'audit', 'writer']);
    expect(degraded.message).toContain('记忆官');
  });
});

describe('migrations_checksum 项（EX-14）', () => {
  it('db 不可达 → degraded', () => {
    expect(
      buildMigrationsItem({ dbReachable: false, ledgerPresent: false, applied: [], expected: [] }).status,
    ).toBe('degraded');
  });
  it('已应用文件被篡改 → fail', () => {
    const item = buildMigrationsItem({
      dbReachable: true,
      ledgerPresent: true,
      applied: [{ id: '0000_extensions.sql', checksum: 'a'.repeat(64) }],
      expected: [{ id: '0000_extensions.sql', checksum: 'b'.repeat(64) }],
    });
    expect(item.status).toBe('fail');
    expect(item.detail.tampered).toEqual(['0000_extensions.sql']);
  });
  it('骨架期无账本 → ok', () => {
    const item = buildMigrationsItem({
      dbReachable: true,
      ledgerPresent: false,
      applied: [],
      expected: [],
    });
    expect(item.status).toBe('ok');
  });
});

describe('overall 判定（§11）', () => {
  it('任一项 fail → fail；有 degraded/missing 无 fail → degraded；全 ok → ok', () => {
    expect(
      overallOf([
        { name: 'db', status: 'ok', message: '', detail: {} },
        { name: 'vector', status: 'fail', message: '', detail: {} },
      ]),
    ).toBe('fail');
    expect(
      overallOf([
        { name: 'db', status: 'ok', message: '', detail: {} },
        { name: 'redis', status: 'degraded', message: '', detail: {} },
        { name: 'key', status: 'missing', message: '', detail: {} },
      ]),
    ).toBe('degraded');
    expect(overallOf([{ name: 'db', status: 'ok', message: '', detail: {} }])).toBe('ok');
  });
});
