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
});
