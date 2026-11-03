// @vitest-environment jsdom
/**
 * 设置页「桌面」分栏测试。
 *
 * 钉住三条容易在后续改动里丢掉的语义：
 * ① 没有桥（浏览器/E2E）时整栏不渲染；② 密码留空 = 「不改已存凭证」而不是「清空密码」；
 * ③ 读不到状态时给的是「读不到」而不是把 undefined 拼进界面。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopInfo } from '@novel/shared-types';
import { DesktopSettingsPanel } from './DesktopSettingsPanel';

let root: Root | null = null;
let container: HTMLElement;

const INFO: DesktopInfo = {
  appVersion: '0.1.0',
  databaseSource: 'external',
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  database: 'novel_agent',
  serverVersion: '16.10',
  dataDirectory: 'C:/Program Files/PostgreSQL/16/data',
  dataRoot: 'C:/Users/x/AppData/Local/novel-agent',
  backendRunning: true,
  closeAction: 'tray',
  shortcut: 'CommandOrControl+Alt+N',
  passwordSaved: true,
};

type Bridge = Record<string, unknown>;

function stubBridge(bridge: Bridge | null): void {
  if (bridge === null) delete (globalThis as { novelDesktop?: unknown }).novelDesktop;
  else (globalThis as { novelDesktop?: unknown }).novelDesktop = bridge;
}

async function renderPanel(): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<DesktopSettingsPanel />);
    await Promise.resolve();
  });
}

function fullBridge(overrides: Bridge = {}): Bridge {
  return {
    closeWindow: vi.fn(),
    quitApp: vi.fn(),
    getInfo: async () => INFO,
    saveDatabase: async () => null,
    setPreferences: async () => null,
    ...overrides,
  };
}

function field(id: string): HTMLInputElement | HTMLSelectElement | null {
  return document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
}

async function setValue(el: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  await act(async () => {
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function clickByText(text: string): Promise<void> {
  const button = Array.from(document.querySelectorAll('button')).find((item) =>
    item.textContent?.includes(text),
  );
  expect(button, `找不到按钮「${text}」`).toBeDefined();
  await act(async () => {
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
});

afterEach(() => {
  act(() => {
    root?.unmount();
    root = null;
  });
  document.body.innerHTML = '';
  stubBridge(null);
});

describe('DesktopSettingsPanel', () => {
  it('浏览器里没有桥 → 整栏不渲染', async () => {
    stubBridge(null);
    await renderPanel();
    expect(container.textContent ?? '').toBe('');
  });

  it('有桥时展示自证回来的库事实，而不是配置里的意图', async () => {
    stubBridge(fullBridge());
    await renderPanel();
    const text = container.textContent ?? '';
    expect(text).toContain('本机已有实例');
    expect(text).toContain('127.0.0.1:5432');
    expect(text).toContain('16.10');
    expect(text).toContain('novel_agent');
    expect(text).toContain('C:/Program Files/PostgreSQL/16/data');
    expect(text).toContain('Ctrl');
  });

  it('读不到状态时明说读不到，不把 undefined 拼进界面', async () => {
    stubBridge(fullBridge({ getInfo: async () => ({ nonsense: 1 }) }));
    await renderPanel();
    expect(container.textContent ?? '').toContain('读不到桌面壳状态');
    expect(container.textContent ?? '').not.toContain('undefined');
  });

  it('密码留空提交时不带 password 字段（留空 = 不改已存凭证）', async () => {
    const saveDatabase = vi.fn(async (_payload: Record<string, unknown>) => null);
    stubBridge(fullBridge({ saveDatabase }));
    await renderPanel();
    await clickByText('保存库来源');
    expect(saveDatabase).toHaveBeenCalledTimes(1);
    const payload = saveDatabase.mock.calls[0]?.[0] ?? {};
    expect('password' in payload).toBe(false);
    expect(payload).toMatchObject({ source: 'external', host: '127.0.0.1', database: 'novel_agent' });
  });

  it('填了密码才提交，且提交后立刻清空输入框', async () => {
    const saveDatabase = vi.fn(async (_payload: Record<string, unknown>) => null);
    stubBridge(fullBridge({ saveDatabase }));
    await renderPanel();
    const password = field('desktop-db-password');
    expect(password).not.toBeNull();
    await setValue(password as HTMLInputElement, 'new-secret');
    await clickByText('保存库来源');
    expect((saveDatabase.mock.calls[0]?.[0] ?? {}).password).toBe('new-secret');
    expect((field('desktop-db-password') as HTMLInputElement).value).toBe('');
  });

  it('主进程的错误文字原样显示，不吞掉', async () => {
    stubBridge(fullBridge({ saveDatabase: async () => '目标实例缺扩展：vector' }));
    await renderPanel();
    await clickByText('保存库来源');
    expect((container.textContent ?? '')).toContain('目标实例缺扩展：vector');
  });

  it('切到「直接退出」并保存时按偏好写入（没动主笔算力时按显卡走）', async () => {
    const setPreferences = vi.fn(async () => null);
    stubBridge(fullBridge({ setPreferences }));
    await renderPanel();
    await setValue(field('desktop-close-action') as HTMLSelectElement, 'quit');
    await clickByText('保存偏好');
    expect(setPreferences).toHaveBeenCalledWith({ closeAction: 'quit', writerDevice: 'gpu' });
  });

  it('把本机主笔切到「内存」时一起写入 writerDevice（不碰显卡那档）', async () => {
    const setPreferences = vi.fn(async () => null);
    stubBridge(fullBridge({ setPreferences }));
    await renderPanel();
    await setValue(field('desktop-writer-device') as HTMLSelectElement, 'memory');
    await clickByText('保存偏好');
    expect(setPreferences).toHaveBeenCalledWith({ closeAction: 'tray', writerDevice: 'memory' });
  });

  it('旧版桥没回 writerDevice 时面板不崩，按显卡显示', async () => {
    const legacy = { ...INFO } as Record<string, unknown>;
    delete legacy.writerDevice;
    stubBridge(fullBridge({ getInfo: async () => legacy as never }));
    await renderPanel();
    expect((field('desktop-writer-device') as HTMLSelectElement).value).toBe('gpu');
  });

  it('随包模式下不显示连接地址与密码行（那些字段对它没有意义）', async () => {
    stubBridge(fullBridge({ getInfo: async () => ({ ...INFO, databaseSource: 'bundled' }) }));
    await renderPanel();
    const text = container.textContent ?? '';
    expect(text).toContain('随包数据库');
    expect(text).not.toContain('127.0.0.1:5432');
    expect(text).not.toContain('用户名 / 库名');
  });

  it('本机向量服务就绪时显示模型与地址，并带上「不收钱」的原话', async () => {
    stubBridge(
      fullBridge({
        getInfo: async () => ({
          ...INFO,
          vector: {
            state: 'ready',
            model: 'qwen3-embedding:4b',
            baseUrl: 'http://127.0.0.1:11434/v1',
            note: '已自动配好本机嵌入模型 qwen3-embedding:4b（无 Key）。',
            seeded: true,
          },
        }),
      }),
    );
    await renderPanel();
    const text = container.textContent ?? '';
    expect(text).toContain('已就绪（不收钱）');
    expect(text).toContain('qwen3-embedding:4b @ http://127.0.0.1:11434/v1');
    expect(text).toContain('无 Key');
  });

  it('缺模型时把 `ollama pull` 那句话原样摆出来（可恢复路径不能只写「失败」）', async () => {
    stubBridge(
      fullBridge({
        getInfo: async () => ({
          ...INFO,
          vector: {
            state: 'model_missing',
            model: 'qwen3-embedding:4b',
            baseUrl: 'http://127.0.0.1:11434/v1',
            note: 'Ollama 在跑，但没有 qwen3-embedding:4b（本机命令：ollama pull qwen3-embedding:4b）。',
            seeded: false,
          },
        }),
      }),
    );
    await renderPanel();
    expect(container.textContent ?? '').toContain('ollama pull qwen3-embedding:4b');
  });

  it('旧桥不带 vector 字段时这一栏照常渲染（不加空行、不拼 undefined）', async () => {
    stubBridge(fullBridge());
    await renderPanel();
    expect(container.textContent ?? '').not.toContain('本机向量服务');
  });

  it('重排与嵌入分两条显示，并说清是不是本应用起的（只有自己起的才允许停）', async () => {
    stubBridge(
      fullBridge({
        getInfo: async () => ({
          ...INFO,
          vector: {
            state: 'ready',
            model: 'qwen3-embedding:4b',
            baseUrl: 'http://127.0.0.1:11434/v1',
            note: '就绪',
            seeded: false,
          },
          rerank: {
            state: 'ready',
            model: 'BAAI/bge-reranker-v2-m3',
            baseUrl: 'http://127.0.0.1:8090',
            note: '重排服务已在运行（http://127.0.0.1:8090），不是本应用起的，本应用不会停它。',
            startedByUs: false,
          },
        }),
      }),
    );
    await renderPanel();
    const text = container.textContent ?? '';
    expect(text).toContain('本机重排服务');
    expect(text).toContain('BAAI/bge-reranker-v2-m3 @ http://127.0.0.1:8090');
    expect(text).toContain('不是本应用起的');
  });

  it('本机主笔状态：未配置时显示两个环境变量，而不是只说「失败」', async () => {
    stubBridge(
      fullBridge({
        getInfo: async () => ({
          ...INFO,
          writer: {
            state: 'not_configured',
            model: 'local-writer',
            baseUrl: 'http://127.0.0.1:8137/v1',
            note: '本机主笔未配置：需要同时设 NOVEL_LLAMA_SERVER 与 NOVEL_LLAMA_MODEL。',
            startedByUs: false,
          },
        }),
      }),
    );
    await renderPanel();
    const text = container.textContent ?? '';
    expect(text).toContain('本机主笔服务');
    expect(text).toContain('未配置（模型编制未选本机）');
    expect(text).toContain('NOVEL_LLAMA_SERVER');
  });

  it('缺依赖/缺权重时把安装动作显示出来，不停在「失败」两个字上', async () => {
    stubBridge(
      fullBridge({
        getInfo: async () => ({
          ...INFO,
          rerank: {
            state: 'deps_missing',
            model: 'BAAI/bge-reranker-v2-m3',
            baseUrl: 'http://127.0.0.1:8090',
            note: 'pip install fastapi uvicorn sentence-transformers',
            startedByUs: false,
          },
        }),
      }),
    );
    await renderPanel();
    const text = container.textContent ?? '';
    expect(text).toContain('Python 缺依赖包');
    expect(text).toContain('pip install fastapi uvicorn sentence-transformers');
  });

  it('axe 0 critical：这一栏有两个 select 与五个输入框，漏一个标签既有用巡检不会发现', async () => {
    stubBridge(fullBridge());
    await renderPanel();
    const results = await axe.run(container, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] },
      rules: { 'color-contrast': { enabled: false } },
    });
    const critical = results.violations.filter((violation) => violation.impact === 'critical');
    expect(critical.map((violation) => `${violation.id}: ${violation.help}`)).toEqual([]);
  });
});
