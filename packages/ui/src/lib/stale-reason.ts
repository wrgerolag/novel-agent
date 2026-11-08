/**
 * 章节「待复核」原因的码值文案（与迁移 0051 的 CHECK 值域一一对应）。
 *
 * 为什么单开一个文件：库里从前同时存中文整句和码值，界面只能显示一枚灰点，
 * 作者看不出「这章是被谁标脏的、该去改纲还是改设定」。现在原因只有码值，
 * 中文说法就只允许写在这一处；加新码值必须同时改这里的表与数据库 CHECK。
 */
'use strict';

export const STALE_REASON_LABELS: Record<string, string> = {
  chapter_rollback: '本章回退过，后续章需要重看衔接',
  task_rollback: '批量任务回退过，这一章要重写',
  outline_changed: '章纲改过了，这一章与最新章纲不一致',
  setting_changed: '设定改过了，需要复核这一章的用法',
};

/** 短版本：用在章节树这种只有几个字位置的地方。 */
export const STALE_REASON_SHORT: Record<string, string> = {
  chapter_rollback: '本章回退',
  task_rollback: '批量回退',
  outline_changed: '章纲已改',
  setting_changed: '设定已改',
};

/** 未知原因不编造说法，直接回原文——脏值必须看得见，不能被文案洗成正常。 */
export function staleReasonText(reason: string | null | undefined): string {
  if (reason === null || reason === undefined || reason === '') return '待复核';
  return STALE_REASON_LABELS[reason] ?? `待复核（原因：${reason}）`;
}

export function staleReasonShort(reason: string | null | undefined): string {
  if (reason === null || reason === undefined || reason === '') return '待复核';
  return STALE_REASON_SHORT[reason] ?? `待复核（${reason}）`;
}
