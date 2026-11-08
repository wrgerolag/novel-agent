/**
 * 设置页「桌面」分栏（只在 Electron 里出现）。
 *
 * 这一栏不走后端 HTTP 接口：库来源与关闭行为都是**壳**的状态，只能经 preload 桥问主进程。
 * 之所以值得单独开一栏，是 ADR-21 改向之后的新事实——桌面版可能连的是作者本机一直在用的
 * 那个实例，那么「我现在写的这些字进的是哪个库」就必须随时看得见；猜错的代价是
 * 往另一个库里写整本书。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import type { DesktopCloseAction, DesktopInfo } from '@novel/shared-types';
import { Button, Badge } from '../components';
import { desktopShell, type DesktopShell } from '../lib/desktop-shell';

const SOURCE_LABEL: Record<DesktopInfo['databaseSource'], string> = {
  bundled: '随包数据库',
  external: '本机已有实例',
  undecided: '尚未选择',
};

const CLOSE_LABEL: Record<DesktopCloseAction, string> = {
  tray: '收进托盘（停本地服务，下次秒开）',
  quit: '直接退出应用',
};

/** 本机向量服务的五种结论，逐条给「接下来怎么办」，不停在「失败」两个字上。 */
const VECTOR_LABEL: Record<NonNullable<DesktopInfo['vector']>['state'], string> = {
  probing: '正在确认…',
  starting: '正在预热…',
  ready: '已就绪（不收钱）',
  model_missing: '服务在跑，缺模型',
  not_installed: '未安装 Ollama',
  failed: '检查失败',
  stopped: '未启用（模型编制未选本机）',
  cloud: '使用云端向量',
};

/** 重排这条单独一套说法：它缺席只是精排不生效，嵌入缺席才是没有语义召回。 */
const RERANK_LABEL: Record<NonNullable<DesktopInfo['rerank']>['state'], string> = {
  starting: '正在启动…',
  ready: '已就绪（不收钱）',
  not_installed: '未找到 Python',
  deps_missing: 'Python 缺依赖包',
  weights_missing: '缺模型权重',
  failed: '未能就绪',
  stopped: '未启用（模型编制未选本机）',
  cloud: '使用云端重排',
};

/** 本机主笔这条：缺席只影响「本机写作」，不影响远端模型与其它功能。 */
const WRITER_LABEL: Record<NonNullable<DesktopInfo['writer']>['state'], string> = {
  ready: '已就绪（本机，不收钱）',
  starting: '正在启动…',
  not_configured: '未配置（模型编制未选本机）',
  exe_missing: '找不到 llama-server',
  model_missing: '找不到 GGUF 权重',
  failed: '未能就绪',
  stopped: '未启用（模型编制未选本机）',
  cloud: '使用云端主笔',
};

interface DatabaseDraft {
  source: 'bundled' | 'external';
  host: string;
  port: string;
  user: string;
  database: string;
  password: string;
}

/** Electron 的加速键写法（`CommandOrControl`）直接摆给人看读不懂，翻成两种平台的叫法。 */
function shortcutLabel(raw: string): string {
  return raw.replace('CommandOrControl', 'Ctrl / Cmd').replace(/\+/gu, ' + ');
}

function draftFrom(info: DesktopInfo | null): DatabaseDraft {
  return {
    source: info?.databaseSource === 'bundled' ? 'bundled' : 'external',
    host: info?.host ?? '127.0.0.1',
    port: info?.port === null ? '5432' : String(info?.port ?? 5432),
    user: info?.user ?? 'postgres',
    database: info?.database ?? 'novel_agent',
    password: '',
  };
}

function Row({ label, value }: { label: string; value: string }): ReactElement {
  return (
    <li>
      <span>{label}</span>
      <span className="muted mono">{value}</span>
    </li>
  );
}

export function DesktopSettingsPanel(): ReactElement | null {
  const [shell, setShell] = useState<DesktopShell | null>(null);
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [closeAction, setCloseAction] = useState<DesktopCloseAction>('tray');
  const [writerDevice, setWriterDevice] = useState<'gpu' | 'memory'>('gpu');
  const [draft, setDraft] = useState<DatabaseDraft>(() => draftFrom(null));
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setShell(desktopShell());
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (shell === null) return;
    const next = await shell.getInfo();
    setInfo(next);
    if (next !== null) {
      setCloseAction(next.closeAction);
      setWriterDevice(next.writerDevice ?? 'gpu');
      setDraft(draftFrom(next));
    }
  }, [shell]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 向量那一步是在窗口加载之后才跑完的（`ollama list` 冷的时候要几秒），
  // 停在「正在确认…」不动会让读者以为没这回事；只在中间态轮询，出结论就停。
  useEffect(() => {
    if (info?.vector?.state !== 'probing') return;
    const timer = setInterval(() => void refresh(), 2_000);
    const stop = setTimeout(() => clearInterval(timer), 60_000);
    return () => {
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, [info?.vector?.state, refresh]);

  if (shell === null) return null;

  const savePreferences = async (): Promise<void> => {
    setBusy(true);
    setMessage((await shell.setPreferences({ closeAction, writerDevice })) ?? '');
    setBusy(false);
    await refresh();
  };

  const saveDatabase = async (): Promise<void> => {
    setBusy(true);
    const password = draft.password;
    // 密码只在真填了的时候传：留空表示「不改已存的凭证」，而不是「改成无密码」。
    const result = await shell.saveDatabase({
      source: draft.source,
      host: draft.host,
      port: draft.port,
      user: draft.user,
      database: draft.database,
      ...(password === '' ? {} : { password }),
    });
    setDraft((current) => ({ ...current, password: '' }));
    setMessage(result ?? '');
    setBusy(false);
    await refresh();
  };

  return (
    <div className="stack">
      <div className="row">
        <Badge tone={info?.databaseSource === 'external' ? 'green' : 'amber'}>{SOURCE_LABEL[info?.databaseSource ?? 'undecided']}</Badge>
        <Badge tone={info?.backendRunning === true ? 'green' : 'amber'}>
          {info?.backendRunning === true ? '本地服务运行中' : '本地服务已停止'}
        </Badge>
      </div>
      {info === null ? (
        <p className="muted">读不到桌面壳状态（preload 与页面版本不同步时会这样）。重启应用可恢复。</p>
      ) : (
        <ul className="list-plain" aria-label="桌面运行状态">
          <Row label="应用版本" value={info.appVersion} />
          {info.databaseSource === 'external' ? (
            <>
              <Row label="连接地址" value={`${info.host ?? '?'}:${String(info.port ?? '?')}`} />
              <Row label="用户名 / 库名" value={`${info.user ?? '?'} / ${info.database ?? '?'}`} />
              <Row label="服务端版本" value={info.serverVersion ?? '未自证'} />
              <Row label="库数据目录" value={info.dataDirectory ?? '未自证（属本机实例，本应用不写它）'} />
              <Row label="密码" value={info.passwordSaved ? '已存（DPAPI 加密）' : '未保存'} />
            </>
          ) : (
            <Row label="库数据目录" value={info.dataDirectory ?? '随包集群尚未初始化'} />
          )}
          <Row label="数据根（备份/日志/AOF）" value={info.dataRoot} />
          <Row label="唤起快捷键" value={shortcutLabel(info.shortcut)} />
          {info.vector === null || info.vector === undefined ? null : (
            <>
              <Row label="本机向量服务" value={VECTOR_LABEL[info.vector.state]} />
              <Row label="嵌入模型" value={`${info.vector.model} @ ${info.vector.baseUrl}`} />
              <li>
                <span className="muted">{info.vector.note}</span>
              </li>
            </>
          )}
          {info.rerank === null || info.rerank === undefined ? null : (
            <>
              <Row label="本机重排服务" value={RERANK_LABEL[info.rerank.state]} />
              <Row label="重排模型" value={`${info.rerank.model} @ ${info.rerank.baseUrl}`} />
              <li>
                <span className="muted">{info.rerank.note}</span>
              </li>
            </>
          )}
          {info.writer === null || info.writer === undefined ? null : (
            <>
              <Row label="本机主笔服务" value={WRITER_LABEL[info.writer.state]} />
              <Row label="主笔模型" value={`${info.writer.model} @ ${info.writer.baseUrl}`} />
              <li>
                <span className="muted">{info.writer.note}</span>
              </li>
            </>
          )}
        </ul>
      )}

      <h3>关闭行为</h3>
      <p className="muted">
        决定点「关闭」按钮与窗口右上角 × 时的差别。两种都不会动你的 PostgreSQL 数据；
        收回托盘时停的是本地服务与本应用起的缓存，进程留着，所以再唤起是秒开。
      </p>
      <div className="field">
        <label htmlFor="desktop-close-action">点关闭时</label>
        <select
          id="desktop-close-action"
          value={closeAction}
          onChange={(event) => setCloseAction(event.target.value as DesktopCloseAction)}
        >
          <option value="tray">{CLOSE_LABEL.tray}</option>
          <option value="quit">{CLOSE_LABEL.quit}</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="desktop-writer-device">本机主笔用</label>
        <select
          id="desktop-writer-device"
          value={writerDevice}
          onChange={(event) => setWriterDevice(event.target.value as 'gpu' | 'memory')}
        >
          <option value="gpu">显卡（快，约 33 token/秒）</option>
          <option value="memory">内存（完全不碰显卡，约 7 token/秒）</option>
        </select>
        <p className="muted">
          选「内存」是为了避开显卡驱动超时：本机实测 Vulkan 长提交会让 AMD 驱动复位显卡，
          之后主笔进程报「设备丢失」并自行退出（你看到的就是 AMD Software 的驱动超时提示）。
          代价是写正文与档案抽取慢约 4 倍（单章 45 秒 → 约 180–220 秒）。
          改这里会重启本应用自己起的那个主笔服务；不是你起的进程我们不动。
        </p>
      </div>
      <div className="row">
        <Button variant="primary" disabled={busy} onClick={() => void savePreferences()}>
          保存偏好
        </Button>
      </div>

      <h3>数据库来源</h3>
      <p className="muted">
        改这里等于换一整套书与向量所在的位置，所以**下次启动才生效**（当前会话继续用现在的库，
        避免写到一半换地方）。填错不会毁数据：连不上或连到的库名不对时会停在启动失败页并给出恢复路径。
      </p>
      <div className="field">
        <label htmlFor="desktop-db-source">来源</label>
        <select
          id="desktop-db-source"
          value={draft.source}
          onChange={(event) => setDraft({ ...draft, source: event.target.value as DatabaseDraft['source'] })}
        >
          <option value="external">本机已有的 PostgreSQL（优先，用你现有的库）</option>
          <option value="bundled">随包数据库（本应用自己 initdb 的独立集群）</option>
        </select>
      </div>
      {draft.source === 'external' ? (
        <div className="grid grid--2">
          <div className="field">
            <label htmlFor="desktop-db-host">主机</label>
            <input id="desktop-db-host" value={draft.host} onChange={(event) => setDraft({ ...draft, host: event.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="desktop-db-port">端口</label>
            <input id="desktop-db-port" value={draft.port} onChange={(event) => setDraft({ ...draft, port: event.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="desktop-db-user">用户名</label>
            <input id="desktop-db-user" value={draft.user} onChange={(event) => setDraft({ ...draft, user: event.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="desktop-db-name">库名</label>
            <input id="desktop-db-name" value={draft.database} onChange={(event) => setDraft({ ...draft, database: event.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="desktop-db-password">
              密码（留空 = 不改已存凭证；{info?.passwordSaved === true ? '当前已存一份' : '当前未存'}）
            </label>
            <input
              id="desktop-db-password"
              type="password"
              value={draft.password}
              autoComplete="new-password"
              onChange={(event) => setDraft({ ...draft, password: event.target.value })}
            />
          </div>
        </div>
      ) : null}
      <div className="row">
        <Button variant="primary" disabled={busy} onClick={() => void saveDatabase()}>
          保存库来源（下次启动生效）
        </Button>
      </div>
      {message !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{message}</p> : null}
    </div>
  );
}
