/**
 * S3-APP-01 ④ 的壳侧接线一致性（静态断言，不拉 Electron）。
 *
 * 三处必须同步，任何一处漂移都会让作者在失败页看到「点 X」却找不到 X：
 * 1. `main.ts` 把 supervisor 的报错交给 `classifyStartupError`，并把结果推给渲染进程；
 * 2. `renderer/index.html` 真的显示文案与可恢复路径，而不是只贴原始报错；
 * 3. 分类器文案里承诺的动作名 = 失败页按钮的实际标签。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { classifyStartupError } from '@novel/desktop-runtime';

const root = join(__dirname, '..', '..', '..');
const mainSource = readFileSync(join(root, 'apps/desktop/src/main.ts'), 'utf8');
const rendererSource = readFileSync(join(root, 'apps/desktop/src/renderer/index.html'), 'utf8');

/** 三类故障的代表性报错（取 supervisor 的原文形状）。 */
const FAULTS = [
  classifyStartupError(new Error('端口阶梯耗尽：pg、redis（请释放端口后重试）')),
  classifyStartupError(Object.assign(new Error('启动子进程失败：initdb｜No space left on device'), {})),
  classifyStartupError(new Error('pg_ctl 超时（-D pgdata -w start）')),
];

describe('桌面首启失败页的一致性', () => {
  it('主进程用分类器产出文案，而不是把原始报错直接贴给作者', () => {
    expect(mainSource).toMatch(/classifyStartupError\(error\)/);
    expect(mainSource).toMatch(/startup\.fault = \{ kind: fault\.kind, title: fault\.title, recovery: fault\.recovery \}/);
  });

  it('启动页显示标题与可恢复路径，并保留原始报错供排障', () => {
    expect(rendererSource).toMatch(/state\.fault/);
    expect(rendererSource).toMatch(/fault\.title/);
    expect(rendererSource).toMatch(/可恢复路径：\$\{fault\.recovery\}/);
    expect(rendererSource).toMatch(/原始报错：\$\{state\.error\}/);
  });

  it('三类故障各有非空文案与恢复路径', () => {
    expect(FAULTS.map((fault) => fault.kind)).toEqual(['port_exhausted', 'disk_full', 'init_timeout']);
    for (const fault of FAULTS) {
      expect(fault.title.length).toBeGreaterThan(0);
      expect(fault.recovery.length).toBeGreaterThan(0);
    }
  });

  it('恢复路径里引用的按钮名与失败页按钮标签一致', () => {
    const buttonLabel = /retry\.textContent = '([^']+)'/u.exec(rendererSource)?.[1] ?? '';
    expect(buttonLabel.length).toBeGreaterThan(0);
    for (const fault of FAULTS) {
      expect(fault.recovery, `${fault.kind} 的恢复路径要点名真实存在的按钮`).toContain(buttonLabel);
    }
  });
});
