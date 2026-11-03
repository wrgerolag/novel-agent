/**
 * 「当前作品已经在库里不存在」的单一信号。
 *
 * 作品可以被界面之外删掉（脚本、另一个窗口、导出重置），此时
 * `novel:lastWorkId` 与已经写进 hash 的路由 id 都会变成死 id：每个工作页
 * 都在请求它、每次刷新都再报一遍「作品 xxx 不存在」，用户只能手动改地址。
 * 这里把「服务端说这个 id 没了」变成一次可订阅的事件，让解析层立刻换一本活的。
 */
'use strict';

const LAST_WORK_KEY = 'novel:lastWorkId';

type MissingListener = (workId: string) => void;

const listeners = new Set<MissingListener>();

/**
 * 本次会话内已判定不存在的 id。
 *
 * 死 id 会同时挂在 `lastWorkId`、hash 路由和浏览器前进/后退里，只清 storage
 * 挡不住「路由把它带回来」；这份名单让解析层对同一个死 id 不再二次尝试。
 * 作品 id 是 uuid，删掉后不会复用，所以名单不需要过期机制。
 */
const barred = new Set<string>();

export function isWorkBarred(workId: string): boolean {
  return barred.has(workId);
}

export function onWorkMissing(listener: MissingListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 只有服务端自述「作品 <id> 不存在」才算证据。
 *
 * 单看 404 不够：`/works/<id>/refs/attach` 的 404 说的是那本书不存在，
 * 作品本身好好的，误判会把作者从正在写的书上踢下来。
 */
export function isWorkMissingResponse(status: number, message: string, workId: string): boolean {
  return status === 404 && message.includes(`作品 ${workId} 不存在`);
}

export function reportWorkMissing(workId: string): void {
  barred.add(workId);
  if (typeof localStorage !== 'undefined' && localStorage.getItem(LAST_WORK_KEY) === workId) {
    localStorage.removeItem(LAST_WORK_KEY);
  }
  for (const listener of [...listeners]) listener(workId);
}
