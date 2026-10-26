/**
 * 预加载（仅暴露启动页需要的最小能力）。
 *
 * 渲染进程开了 sandbox + contextIsolation，不注入 Node；启动失败时页面只需一个
 * 「重试」动作 → 主进程收到后 `app.relaunch()`，等价于用户重新双击，避免在半初始化
 * 状态里重入 initdb/pg_ctl。
 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('novelDesktop', {
  retryStartup: (): void => {
    ipcRenderer.send('novel:retry-startup');
  },
  /** 首次启动选择数据目录；返回选中的绝对路径，取消返回 null。 */
  chooseDataRoot: (): Promise<string | null> => ipcRenderer.invoke('novel:choose-data-root'),
  /** 用默认目录（%LOCALAPPDATA%/novel-agent）开始初始化。 */
  useDefaultDataRoot: (): void => {
    ipcRenderer.send('novel:use-default-data-root');
  },
  /** 用户选完目录后开始初始化。 */
  startRuntime: (): void => {
    ipcRenderer.send('novel:start-runtime');
  },
});
