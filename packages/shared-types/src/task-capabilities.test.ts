'use strict';

import { describe, expect, it } from 'vitest';
import { TASK_CAPABILITIES, taskCapability } from './index';

/**
 * 任务能力表：界面按钮的唯一依据。
 * 此前按状态猜能力——running 就给「暂停」，而解析/大纲/巡检类任务的执行体
 * 根本不看 pause_requested，点了没反应，作者会以为产品坏了。
 */
describe('任务能力表', () => {
  it('批量连写能暂停能续跑；单章生成不支持暂停（没有章间循环可停）', () => {
    expect(taskCapability('chapter_write_batch')).toMatchObject({ pause: true, cancel: true, resume: true });
    // 单章生成不给「继续」：执行体只活在发起它的进程里，resume 后没人接手，
    // 60 秒后会被对账按 E_QUEUE_LOST 暂停（2026-11-08 修，见 TASK_CAPABILITIES 注释）
    expect(taskCapability('chapter_write')).toMatchObject({ pause: false, cancel: true, resume: false });
  });

  it('大纲族与解析类不谎报能力：不支持暂停，也不支持续跑', () => {
    for (const type of ['ref_parse', 'outline_candidates_generate', 'outline_refine_generate', 'outline_expand_generate']) {
      expect(taskCapability(type).pause).toBe(false);
      expect(taskCapability(type).resume).toBe(false);
    }
    // 解析不能取消：解析到一半中断会留下半套 chunks，重解析代价更大
    expect(taskCapability('ref_parse').cancel).toBe(false);
  });

  it('档案抽取与续写分析有检查点：可取消、可续跑', () => {
    expect(taskCapability('archive_extract')).toMatchObject({ cancel: true, resume: true, unitLabel: '章' });
    expect(taskCapability('sequel_analyze')).toMatchObject({ cancel: true, resume: true });
  });

  it('未登记的类型走最保守默认（能取消、其余都不承诺）', () => {
    expect(taskCapability('some_new_task')).toEqual({
      pause: false,
      cancel: true,
      resume: false,
      unitLabel: '个单元',
    });
  });

  it('表里的每个能力都声明了进度单位（界面要说「N/M 章」而不是「N/M」）', () => {
    for (const [type, caps] of Object.entries(TASK_CAPABILITIES)) {
      expect(caps.unitLabel.length, `${type} 缺少进度单位`).toBeGreaterThan(0);
    }
  });
});
