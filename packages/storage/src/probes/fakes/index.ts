/**
 * S1-QA-06 替身集合出口。
 *
 * **只供测试与 probe 模式使用**：生产代码不得 import 本文件
 * （registry.setSeam 在未设 NOVEL_TEST_PROBE=1 时直接抛错，双重保险）。
 */
'use strict';

export { FakeDiskProbe, type DiskWriteErrorCode } from './fake-disk';
export { FakeClock } from './fake-clock';
export { MemoryVault } from './memory-vault';
export { ScriptedFetch } from './scripted-fetch';
export { FakeSseRecorder } from './fake-sse-recorder';
export { FakeDbProbe } from './fake-db-probe';
export { RedisStub, REDIS_STUB_MODES, type RedisStubMode } from './redis-stub';
export { createFakeRedisCommands, type FakeRedisCommands } from './fake-redis-commands';
