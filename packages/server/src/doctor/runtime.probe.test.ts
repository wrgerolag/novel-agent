/**
 * NOVEL_TEST_PROBE=1 注入的端到端验证（验收：7 个注入点可注入）。
 *
 * 经真实 doctor/runtime 装配 fake 替身（db/redis/disk/keyvault），断言：
 * - 生产模式下 setSeam 抛错（registry.test.ts 已锁，此处不再重复）
 * - probe 模式下替身经 seam 机制进入 /doctor 判据
 * - db 替身返回 ok → degraded=false（EX-22 的反面：可达时不降级）
 * - disk 替身返回低余量 → disk:degraded（判据随探针输入变化）
 *
 * 8 个替身的完整剧本（RedisStub 四档、FailoverRedis 等）归 S1-QA-06；
 * 此处只验证注入通路与判据联动。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { clearSeams, setSeam, type DbProbe, type DiskProbe, type KeyVault, type RedisProbe } from '@novel/storage';
import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createDoctorRuntime } from './runtime';

const okDbProbe: DbProbe = {
  ping: async () => ({ ok: true, roundTripMs: 2 }),
  serverVersion: async () => '16.10',
  listenAddresses: async () => ['127.0.0.1'], // 回环 → db_listen_scope 子项 ok
  extensions: async () => [{ name: 'vector', version: '0.8.0' }],
  connectionCount: async () => 1,
};

const okRedisProbe: RedisProbe = {
  ping: async () => ({ ok: true, roundTripMs: 1 }),
  aofEnabled: async () => true,
};

const lowDiskProbe: DiskProbe = {
  freeBytes: async () => 100 * 1024 * 1024, // 100MB < 1GB 告警线
  write: async () => undefined,
};

const readyVault: KeyVault = {
  status: async () => ({ initialized: true, providers: ['qwen-long'], decryptable: true }),
  has: async () => true,
  get: async () => 'sk-test',
  set: async () => undefined,
  delete: async () => undefined,
};

afterEach(() => {
  if (process.env.NOVEL_TEST_PROBE === '1') clearSeams();
  delete process.env.NOVEL_TEST_PROBE;
});

describe('probe 模式注入（端到端）', () => {
  it('替身经 seam 进入 /doctor：db/redis ok、disk degraded、degraded=false', async () => {
    process.env.NOVEL_TEST_PROBE = '1';
    setSeam('db', okDbProbe);
    setSeam('redis', okRedisProbe);
    setSeam('disk', lowDiskProbe);
    setSeam('keyvault', readyVault);

    const config = loadConfig(process.env, process.cwd());
    expect(config.testProbe).toBe(true);
    const runtime = createDoctorRuntime(config, createLogger('test', 'error'));
    try {
      const report = await runtime.runDoctor();
      const by = Object.fromEntries(report.items.map((i) => [i.name, i]));
      expect(by.db?.status).toBe('ok');
      expect(by.vector?.status).toBe('degraded'); // schema 未迁移（pool 为 null，无真实库）
      expect(by.redis?.status).toBe('ok');
      expect(by.disk?.status).toBe('degraded'); // fake 100MB < 1GB
      expect(by.key?.status).toBe('degraded'); // vault ok 但角色能力缺（无 model_configs）
      expect(by.migrations_checksum?.status).toBe('ok'); // 骨架期无账本
      expect(report.degraded).toBe(false); // db 可达 → 不降级
      expect(report.probeMode).toBe(true);
      // db_listen_scope 子项随 fake listenAddresses 生成（回环 → ok）
      const scope = by.db?.subItems?.find((s) => s.name === 'db_listen_scope');
      expect(scope?.status).toBe('ok');
      // key 的三个角色子项存在且非阻塞
      expect(by.key?.subItems?.map((s) => s.name)).toEqual([
        'role:memory:file_reference',
        'role:audit:json_schema',
        'role:writer:stream',
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it('db 替身失败 → db:fail 且 degraded=true（EX-22 判据）', async () => {
    process.env.NOVEL_TEST_PROBE = '1';
    const failingDb: DbProbe = { ...okDbProbe, ping: async () => ({ ok: false, cause: 'connect_failed', message: 'refused' }) };
    setSeam('db', failingDb);
    setSeam('redis', okRedisProbe);

    const config = loadConfig(process.env, process.cwd());
    const runtime = createDoctorRuntime(config, createLogger('test', 'error'));
    try {
      const report = await runtime.runDoctor();
      const db = report.items.find((i) => i.name === 'db');
      expect(db?.status).toBe('fail');
      expect(db?.detail.cause).toBe('connect_failed');
      expect(report.overall).toBe('fail');
      expect(report.degraded).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });
});
