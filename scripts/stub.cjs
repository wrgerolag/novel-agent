#!/usr/bin/env node
/**
 * 占位 stub（S1-INF-01 骨架期的统一出口）。
 *
 * 用途：本期（骨架期）未到的能力——dev 启动序 / e2e / eval / db:* / redis:rebuild——
 * 在此留“会说清楚归属”的可执行占位，避免散布空实现或假装成功。
 * 对应能力实现后，删除根 package.json 里指向本脚本的 script 即可。
 */
'use strict';

const feature = process.argv[2] ?? '(unknown)';
const owner = process.argv[3] ?? '后续 WBS 任务';

process.stdout.write(`[stub] "${feature}" 尚未实现（归属：${owner}）\n`);
