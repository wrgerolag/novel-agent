/**
 * S1-UI-01 应用壳：hash 路由 + 左侧导航 + ⌘K 命令面板 + Toast 容器。
 *
 * 8 个演示页面（作品库/档案/大纲/工作台/统计/导入导出/设置/组件库）与
 * 12 个组件示例页；不 import 任何后端包（架构 §3.2 规则①）。
 */
'use strict';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import './styles/global.css';
import { Button, type ToastMessage } from './components';
import { AppProviders, type PageCommand } from './context';
import { CommandPalette, type PaletteCommand } from './features/CommandPalette';
import { TaskCenterDrawer } from './features/TaskCenterDrawer';
import { desktopShell } from './lib/desktop-shell';
import { NAV_PAGES, parseRoute, routeFor, titleFor } from './navigation';
import { ArchivePage, OutlinePage } from './pages/ArchiveOutlinePages';
import { BiblePage } from './pages/BiblePage';
import { ComponentsPage, ComponentDemoPage } from './pages/ComponentsPages';
import { ImportPage } from './pages/ImportPage';
import { LibraryPage } from './pages/LibraryPage';
import { ReadingPage } from './pages/ReadingPage';
import { MaterialsPage } from './pages/MaterialsPage';
import { NewWorkWizardPage } from './pages/NewWorkWizardPage';
import { ReferenceLibraryPage } from './pages/ReferenceLibraryPage';
import { SettingsPage } from './pages/SettingsPage';
import { TransferPage } from './pages/SettingsTransferPages';
import { StatsPage } from './pages/WorkspaceStatsPages';
import { WorkspacePage } from './pages/WorkspacePage';
import type { AppRoute } from './navigation';

function currentRoute(): AppRoute {
  return parseRoute(window.location.hash);
}

/** 通知停留时长：够读完两行字，又不至于攒成一摞要人手点掉。 */
const TOAST_TTL_MS = 15_000;

export default function App(): ReactElement {
  const [route, setRoute] = useState(currentRoute);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [taskCenterOpen, setTaskCenterOpen] = useState(false);
  const [paletteCommands, setPaletteCommands] = useState<readonly PaletteCommand[]>([]);
  const [toasts, setToasts] = useState<readonly ToastMessage[]>([]);
  const pageProvider = useRef<() => readonly PageCommand[]>(() => []);
  const toastSeq = useRef(1);
  const toastTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismissToast = useCallback((id: number): void => {
    const timer = toastTimers.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      toastTimers.current.delete(id);
    }
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const notify = useCallback((title: string, message?: string, variant?: 'success' | 'error'): void => {
    const id = toastSeq.current;
    toastSeq.current += 1;
    setToasts((current) => [...current, {
      id,
      title,
      ...(message === undefined ? {} : { message }),
      ...(variant === undefined ? {} : { variant }),
    }]);
    // 通知不自己退场就得人手一条条点 ×，写一章能积出七八条；到点统一收掉。
    toastTimers.current.set(id, setTimeout(() => dismissToast(id), TOAST_TTL_MS));
  }, [dismissToast]);

  useEffect(() => {
    const timers = toastTimers.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const setPageCommandProvider = useCallback((provider: () => readonly PageCommand[]): void => {
    pageProvider.current = provider;
  }, []);

  useEffect(() => {
    const onHashChange = (): void => setRoute(currentRoute());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    document.title = `${titleFor(route)} · 小说创作智能体`;
    document.documentElement.lang = 'zh-CN';
  }, [route]);

  const navigate = useCallback((page: string): void => {
    window.location.hash = routeFor(page);
  }, []);

  const navCommands = useMemo<readonly PaletteCommand[]>(
    () => [
      {
        id: 'nav.tasks',
        label: '打开任务中心',
        hint: '任务/断点恢复',
        group: '导航' as const,
        run: () => setTaskCenterOpen(true),
      },
      ...NAV_PAGES.map((page) => ({
        id: `nav.${page.id}`,
        label: `前往：${page.label}`,
        hint: page.id,
        group: '导航' as const,
        run: () => {
          if (page.id === 'workspace') {
            const last = localStorage.getItem('novel:lastWorkId');
            if (last !== null && last !== '') {
              window.location.hash = `#/works/${last}/workspace`;
              return;
            }
          }
          navigate(page.id);
        },
      })),
    ],
    [navigate],
  );

  const openPalette = useCallback((): void => {
    const pageCommands = pageProvider.current().map<PaletteCommand>((command) => ({ ...command, group: '页面' }));
    setPaletteCommands([...pageCommands, ...navCommands]);
    setPaletteOpen(true);
  }, [navCommands]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (paletteOpen) setPaletteOpen(false);
        else openPalette();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openPalette, paletteOpen]);

  const renderPage = (): ReactElement => {
    if (route.page === 'works' && route.segments[0] === 'new') return <NewWorkWizardPage />;
    if (route.page === 'works' && route.segments[1] === 'import') return <ImportPage />;
    if (route.page === 'works' && route.segments[1] === 'archive') {
      return <ArchivePage {...(route.segments[0] === undefined ? {} : { workId: route.segments[0] })} />;
    }
    if (route.page === 'works' && route.segments[1] === 'outline') {
      return <OutlinePage {...(route.segments[0] === undefined ? {} : { workId: route.segments[0] })} />;
    }
    if (route.page === 'works' && route.segments[1] === 'workspace') {
      return (
        <WorkspacePage
          {...(route.segments[0] === undefined ? {} : { workId: route.segments[0] })}
          {...(route.segments[2] === undefined ? {} : { chapterNo: route.segments[2] })}
        />
      );
    }
    if (route.page === 'works' && route.segments[1] === 'read') {
      return <ReadingPage {...(route.segments[0] === undefined ? {} : { workId: route.segments[0] })} />;
    }
    if (route.page === 'materials') {
      return <MaterialsPage {...(route.segments[0] === undefined ? {} : { workId: route.segments[0] })} />;
    }
    if (route.page === 'bible') {
      return <BiblePage {...(route.segments[0] === undefined ? {} : { workId: route.segments[0] })} />;
    }
    if (route.page === 'import') return <ImportPage />;
    if (route.page === 'components') {
      return route.segments[0] === undefined ? <ComponentsPage /> : <ComponentDemoPage slug={route.segments[0]} />;
    }
    switch (route.page) {
      case 'archive':
        return <ArchivePage />;
      case 'bible':
        return <BiblePage />;
      case 'outline':
        return <OutlinePage />;
      case 'refs':
        return <ReferenceLibraryPage />;
      case 'workspace':
        return <WorkspacePage />;
      case 'stats':
        return <StatsPage />;
      case 'transfer':
        return <TransferPage />;
      case 'settings':
        return <SettingsPage />;
      case 'works':
      default:
        return <LibraryPage />;
    }
  };

  // Electron 里才有；浏览器（含 Playwright E2E）打开同一份 UI 时为 null，按钮随之不渲染。
  const shell = useMemo(() => desktopShell(), []);

  return (
    <AppProviders
      setPageCommandProvider={setPageCommandProvider}
      notify={notify}
      toasts={toasts}
      dismissToast={dismissToast}
    >
      <a className="skip-link" href="#main-content">跳到主内容</a>
      <div className="app-shell">
        <aside className="rail" aria-label="主导航">
          <div className="brand" aria-hidden="true">墨</div>
          <nav className="rail-nav" aria-label="页面">
            {NAV_PAGES.map((page) => (
              <a
                key={page.id}
                className="rail-btn"
                href={routeFor(page.id)}
                aria-current={route.page === page.id ? 'page' : undefined}
              >
                <span className="rail-icon" aria-hidden="true">{page.icon}</span>
                <span>{page.label}</span>
              </a>
            ))}
          </nav>
          <div className="rail-foot">S1 · v0.1</div>
        </aside>

        <div className="main">
          <header className="topbar">
            <div className="topbar__title">{titleFor(route)}</div>
            <div className="topbar__hint">
              <Button size="sm" variant="ghost" onClick={() => setTaskCenterOpen(true)} aria-label="打开任务中心">
                任务中心
              </Button>
              <Button size="sm" variant="ghost" onClick={openPalette} aria-label="打开命令面板（Ctrl+K）">
                命令面板 <span className="kbd" aria-hidden="true">Ctrl K</span>
              </Button>
              {shell !== null && (
                <>
                  <Button size="sm" variant="ghost" onClick={shell.closeWindow} title="按设置里的关闭偏好执行（默认收回托盘并停止本地服务，数据库不受影响）">
                    关闭
                  </Button>
                  <Button size="sm" variant="ghost" onClick={shell.quitApp} title="完全退出应用">
                    退出
                  </Button>
                </>
              )}
            </div>
          </header>
          <main className="content" id="main-content" tabIndex={-1}>
            {renderPage()}
          </main>
        </div>
      </div>

      <TaskCenterDrawer open={taskCenterOpen} onClose={() => setTaskCenterOpen(false)} />

      <CommandPalette
        open={paletteOpen}
        commands={paletteCommands}
        onClose={() => setPaletteOpen(false)}
        onRun={(command) => {
          setPaletteOpen(false);
          command.run();
        }}
      />
    </AppProviders>
  );
}
