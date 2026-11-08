// @vitest-environment jsdom
/**
 * 批次 1 / 1.2 线索板：逾期高亮、新增伏笔、改状态、删除，以及「每次保存后换用新 id」的口径。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

const WORK = 'w1';

interface Thread {
  id: string;
  label: string;
  setChapterNo: number | null;
  plannedPayoffChapterNo: number | null;
  status: 'open' | 'settled' | 'abandoned';
  notes: string | null;
}

let version = 1;
let threads: Thread[] = [];
let characterRows: Record<string, unknown>[] = [];
let worldRows: Record<string, unknown>[] = [];
let timelineRows: Record<string, unknown>[] = [];
/** 每次保存都换掉全部 id（模拟服务端「复制新版本」的语义）。 */
let cycles = 0;
const patches: Record<string, unknown>[] = [];
const entityPatches: Record<string, unknown>[] = [];
const created: Record<string, unknown>[] = [];
const entityCreated: Record<string, unknown>[] = [];
const deleted: string[] = [];
const entityDeleted: string[] = [];
const impactRequests: Record<string, unknown>[] = [];
const staleRequests: Record<string, unknown>[] = [];

function bible(): Record<string, unknown> {
  return {
    id: `bible-v${String(version)}`,
    workId: WORK,
    version,
    characters: characterRows.map((row) => ({ ...row })),
    world: worldRows.map((row) => ({ ...row })),
    timeline: timelineRows.map((row) => ({ ...row })),
    foreshadows: threads,
  };
}

function seed(): void {
  version = 1;
  cycles = 0;
  patches.length = 0;
  entityPatches.length = 0;
  created.length = 0;
  entityCreated.length = 0;
  deleted.length = 0;
  entityDeleted.length = 0;
  impactRequests.length = 0;
  staleRequests.length = 0;
  threads = [
    // 第 3 章埋、计划第 10 章回收，但已经写到第 12 章还没回收 → 逾期
    { id: 't1', label: '一箱记号浮标', setChapterNo: 3, plannedPayoffChapterNo: 10, status: 'open', notes: '父亲失踪前最后一次补给的可疑物品' },
    // 第 11 章埋、计划第 13 章回收，第 13 章还没写 → 未到期，不高亮
    { id: 't2', label: '登记簿上的名字', setChapterNo: 11, plannedPayoffChapterNo: 13, status: 'open', notes: null },
    { id: 't3', label: '陀螺仪被卡死', setChapterNo: 10, plannedPayoffChapterNo: 12, status: 'settled', notes: '偏七度，人为' },
  ];
  characterRows = [{ id: 'char', name: '沈砚', role: '主角', identity: '守塔人', appearance: null, ability: null, traits: null, speech: null, firstChapterNo: 1, status: 'active', notes: null }];
  worldRows = [{ id: 'world', name: '灯塔运转', rule: '光束每十二秒一圈', taboo: null }];
  timelineRows = [{ id: 'time', label: '沈父失踪', storyTime: '今年三月', chapterNo: 1, event: null, characters: null }];
}

let root: Root | null = null;
let container: HTMLElement;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function conflict(message: string): Response {
  return new Response(JSON.stringify({ code: 'E_CONFLICT', data: null, message }), {
    status: 409,
    headers: { 'content-type': 'application/json' },
  });
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === `/works/${WORK}`) {
    return json({ id: WORK, title: '灯塔守夜人', genre: '悬疑', status: 'writing', rowVersion: 0 });
  }
  if (method === 'GET' && path === `/works/${WORK}/bible`) return json(bible());
  if (method === 'POST' && path === `/works/${WORK}/entity-impact/mark-stale`) {
    staleRequests.push(body as Record<string, unknown>);
    return json({ marked: 2 });
  }
  if (method === 'POST' && path === `/works/${WORK}/entity-impact`) {
    impactRequests.push(body as Record<string, unknown>);
    return json({
      items: [
        {
          id: String(characterRows[0]?.id ?? 'char'),
          chapters: [
            { chapterNo: 2, title: '第 2 章', sources: ['body'] },
            { chapterNo: 5, title: '第 5 章', sources: ['body', 'outline'] },
          ],
        },
        { id: String(worldRows[0]?.id ?? 'world'), chapters: [] },
      ],
    });
  }
  if (method === 'GET' && path === `/works/${WORK}/chapters`) {
    // 已经写到第 12 章
    return json({ items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((no) => ({
      id: `c${String(no)}`,
      workId: WORK,
      chapterNo: no,
      volumeNo: Math.ceil(no / 4),
      title: `第 ${String(no)} 章`,
      orderIndex: no,
      status: 'draft',
      currentVersionId: `cv${String(no)}`,
      adoptedVersionId: null,
      wordCount: 800,
      rowVersion: 1,
    })), nextCursor: null });
  }

  // 保存类操作：推进版本，并把所有 id 换新——旧 id 在新版本里不存在。
  const cycleIds = (): void => {
    version += 1;
    cycles += 1;
    threads = threads.map((thread) => ({ ...thread, id: `${thread.id}-r${String(cycles)}` }));
    const restamp = (rows: Record<string, unknown>[]): Record<string, unknown>[] =>
      rows.map((row) => ({ ...row, id: `${String(row.id).replace(/-v\d+$/u, '')}-v${String(version)}` }));
    characterRows = restamp(characterRows);
    worldRows = restamp(worldRows);
    timelineRows = restamp(timelineRows);
  };

  if (method === 'POST' && path === `/works/${WORK}/bible/foreshadows`) {
    created.push(body ?? {});
    const label = String(body?.label ?? '');
    if (label === '') return conflict('label 必填且不能为空');
    const id = `new-${String(created.length)}`;
    threads = [...threads, { id, label, setChapterNo: (body?.setChapterNo as number | null) ?? null, plannedPayoffChapterNo: (body?.plannedPayoffChapterNo as number | null) ?? null, status: 'open', notes: null }];
    cycleIds();
    const createdRow = threads.find((thread) => thread.id.startsWith('new-')) as Thread;
    return json({ bible: bible(), entity: { ...createdRow } }, 201);
  }

  if (method === 'PATCH' && path.startsWith(`/works/${WORK}/bible/foreshadows/`)) {
    const entityId = path.split('/').pop() as string;
    // 口径验证：旧 id 必须被拒绝
    if (!threads.some((thread) => thread.id === entityId)) {
      return conflict(`foreshadows(${entityId}) 不在最新圣经版本中`);
    }
    patches.push({ entityId, ...(body ?? {}) });
    threads = threads.map((thread) => (thread.id === entityId ? { ...thread, status: (body?.status as Thread['status']) ?? thread.status } : thread));
    cycleIds();
    return json({ bible: bible(), entity: { id: entityId, ...(body ?? {}) } });
  }

  if (method === 'DELETE' && path.startsWith(`/works/${WORK}/bible/foreshadows/`)) {
    const entityId = path.split('/').pop() as string;
    if (!threads.some((thread) => thread.id === entityId)) {
      return conflict(`foreshadows(${entityId}) 不在最新圣经版本中`);
    }
    deleted.push(entityId);
    threads = threads.filter((thread) => thread.id !== entityId);
    cycleIds();
    return json(bible());
  }

  // 人物 / 世界观 / 时间线的增改删（行内编辑批次）
  const entityRowsOf = (kind: string): Record<string, unknown>[] =>
    kind === 'characters' ? characterRows : kind === 'world' ? worldRows : timelineRows;
  const entityPost = /^\/works\/w1\/bible\/(characters|world|timeline)$/u.exec(path);
  if (method === 'POST' && entityPost !== null) {
    const kind = entityPost[1] as string;
    const rows = entityRowsOf(kind);
    const nameKey = kind === 'timeline' ? 'label' : 'name';
    if (String(body?.[nameKey] ?? '') === '') return conflict(`${nameKey} 必填且不能为空`);
    entityCreated.push({ kind, ...(body ?? {}) });
    const row = { id: `new-${kind}-${String(entityCreated.length)}`, ...(body ?? {}) };
    rows.push(row);
    cycleIds();
    return json({ bible: bible(), entity: { ...row } }, 201);
  }
  const entityItem = /^\/works\/w1\/bible\/(characters|world|timeline)\/([\w-]+)$/u.exec(path);
  if (entityItem !== null && (method === 'PATCH' || method === 'DELETE')) {
    const kind = entityItem[1] as string;
    const entityId = entityItem[2] as string;
    const rows = entityRowsOf(kind);
    // 口径：只认最新版本的 id（保存后 id 全换新）
    const index = rows.findIndex((row) => String(row.id) === entityId);
    if (index < 0) return conflict(`${kind}(${entityId}) 不在最新圣经版本中`);
    if (method === 'DELETE') {
      entityDeleted.push(entityId);
      rows.splice(index, 1);
      cycleIds();
      return json(bible());
    }
    entityPatches.push({ kind, entityId, ...(body ?? {}) });
    rows[index] = { ...rows[index], ...(body ?? {}) };
    cycleIds();
    return json({ bible: bible(), entity: { id: entityId, ...(body ?? {}) } });
  }

  return new Response(JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `未覆盖：${method} ${path}` }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
});

async function flush(ms = 25): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await flush(25);
  }
}

function rows(): HTMLTableRowElement[] {
  return [...container.querySelectorAll<HTMLTableRowElement>('tbody tr')];
}

function buttonByText(text: string, scope: ParentNode = container): HTMLButtonElement {
  const button = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.textContent ?? '').trim() === text);
  if (button === undefined) throw new Error(`找不到按钮：${text}`);
  return button;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function setAreaValue(area: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(area, value);
  await act(async () => {
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(async () => {
  seed();
  document.body.innerHTML = '<div id="root"></div>';
  document.documentElement.lang = 'zh-CN';
  window.localStorage.clear();
  vi.stubGlobal('fetch', fetchMock);
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    window.location.hash = `#/bible/${WORK}`;
    root?.render(<App />);
  });
  await waitFor(() => rows().length > 0);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('线索板（设定圣经）', () => {
  it('列出线索并对「该回收却没回收」的行高亮，未到期的不高亮', () => {
    expect(rows()).toHaveLength(3);
    const highlighted = rows()
      .filter((row) => row.getAttribute('style') !== null)
      .map((row) => row.textContent ?? '');
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0]).toContain('一箱记号浮标');
    // 尚未到期的那条不应被高亮
    const notDue = rows().find((row) => (row.textContent ?? '').includes('登记簿上的名字'));
    expect(notDue?.getAttribute('style')).toBeNull();
    // 已回收的也不应被高亮
    const settled = rows().find((row) => (row.textContent ?? '').includes('陀螺仪被卡死'));
    expect(settled?.getAttribute('style')).toBeNull();
    expect(settled?.textContent ?? '').toContain('已回收');
  });

  it('埋设章与计划回收章都指向工作台对应章节', () => {
    const row = rows().find((item) => (item.textContent ?? '').includes('一箱记号浮标')) as HTMLTableRowElement;
    const hrefs = [...row.querySelectorAll<HTMLAnchorElement>('a')].map((anchor) => anchor.getAttribute('href'));
    expect(hrefs).toEqual([`#/works/${WORK}/workspace/3`, `#/works/${WORK}/workspace/10`]);
  });

  it('新增线索后出现在列表中，并带走埋设章与计划回收章', async () => {
    await setInputValue(container.querySelector<HTMLInputElement>('#thread-label') as HTMLInputElement, '铜钥匙的去向');
    await setInputValue(container.querySelector<HTMLInputElement>('#thread-set') as HTMLInputElement, '2');
    await setInputValue(container.querySelector<HTMLInputElement>('#thread-payoff') as HTMLInputElement, '15');
    await click(buttonByText('添加线索'));
    await waitFor(() => rows().length === 4);
    expect(created).toHaveLength(1);
    expect(created[0]?.label).toBe('铜钥匙的去向');
    expect(created[0]?.setChapterNo).toBe(2);
    expect(created[0]?.plannedPayoffChapterNo).toBe(15);
    expect(rows().some((row) => (row.textContent ?? '').includes('铜钥匙的去向'))).toBe(true);
  });

  it('线索名为空时不发请求', async () => {
    await click(buttonByText('添加线索'));
    await flush();
    expect(created).toHaveLength(0);
    expect(rows()).toHaveLength(3);
  });

  it('标记回收后状态更新；再次操作用的是新 id（旧 id 会 409）', async () => {
    const row = rows().find((item) => (item.textContent ?? '').includes('一箱记号浮标')) as HTMLTableRowElement;
    await click(buttonByText('标记回收', row));
    await waitFor(() => patches.length === 1);
    expect(patches[0]?.entityId).toBe('t1');
    expect(patches[0]?.status).toBe('settled');

    // 保存后列表已换成新版本的 id
    await waitFor(() => rows().some((item) => (item.textContent ?? '').includes('已回收')));
    // 连改第二处：这一行现在必须按新 id 走，而不是缓存的 t1
    const sameRow = rows().find((item) => (item.textContent ?? '').includes('一箱记号浮标')) as HTMLTableRowElement;
    await click(buttonByText('重新打开', sameRow));
    await waitFor(() => patches.length === 2);
    expect(patches[1]?.entityId).toBe('t1-r1');
  });

  it('删除线索后从列表消失', async () => {
    const row = rows().find((item) => (item.textContent ?? '').includes('陀螺仪被卡死')) as HTMLTableRowElement;
    await click(buttonByText('删除', row));
    await waitFor(() => rows().length === 2);
    expect(deleted).toEqual(['t3']);
    expect(rows().some((item) => (item.textContent ?? '').includes('陀螺仪被卡死'))).toBe(false);
  });

  it('人物/世界观/时间线也能在页内看到（此前界面上完全不可见）', async () => {
    await click(buttonByText('人物（1）'));
    await waitFor(() => (container.textContent ?? '').includes('沈砚'));
    expect(container.textContent ?? '').toContain('守塔人');
    await click(buttonByText('世界观（1）'));
    await waitFor(() => (container.textContent ?? '').includes('光束每十二秒一圈'));
    await click(buttonByText('时间线（1）'));
    await waitFor(() => (container.textContent ?? '').includes('沈父失踪'));
  });

  it('行内编辑人物：改身份一句话保存发 PATCH，页面换用返回的新圣经', async () => {
    await click(buttonByText('人物（1）'));
    await waitFor(() => (container.textContent ?? '').includes('沈砚'));
    await click(buttonByText('编辑'));
    await waitFor(() => container.querySelector('[data-testid="entity-editor-save"]') !== null);
    const identityArea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="一句话识别"]') as HTMLTextAreaElement;
    expect(identityArea.value).toBe('守塔人');
    await setAreaValue(identityArea, '守塔人，也是最后一位点灯人');
    await click(buttonByText('保存（+1 版本，仅对后续章节生效）'));
    await waitFor(() => entityPatches.length === 1);
    expect(entityPatches[0]).toMatchObject({ kind: 'characters', entityId: 'char', identity: '守塔人，也是最后一位点灯人' });
    // 保存后编辑器收起，列表显示新值（来自服务端返回的新圣经）
    await waitFor(() => container.querySelector('[data-testid="entity-editor-save"]') === null);
    await waitFor(() => (container.textContent ?? '').includes('守塔人，也是最后一位点灯人'));
  });

  it('新增世界观：填名称与规则保存发 POST，卡片出现在列表', async () => {
    await click(buttonByText('世界观（1）'));
    await waitFor(() => (container.textContent ?? '').includes('灯塔运转'));
    await click(buttonByText('新增世界观'));
    await waitFor(() => container.querySelector('[data-testid="entity-editor-save"]') !== null);
    await setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="名称"]') as HTMLInputElement, '潮汐异常');
    await setAreaValue(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="规则"]') as HTMLTextAreaElement, '大潮之夜灯塔必须熄灭一次');
    await click(buttonByText('保存（+1 版本，仅对后续章节生效）'));
    await waitFor(() => entityCreated.length === 1);
    expect(entityCreated[0]).toMatchObject({ kind: 'world', name: '潮汐异常', rule: '大潮之夜灯塔必须熄灭一次' });
    await waitFor(() => (container.textContent ?? '').includes('大潮之夜灯塔必须熄灭一次'));
  });

  it('名称留空不保存：不发请求', async () => {
    await click(buttonByText('人物（1）'));
    await waitFor(() => (container.textContent ?? '').includes('沈砚'));
    await click(buttonByText('新增人物'));
    await waitFor(() => container.querySelector('[data-testid="entity-editor-save"]') !== null);
    await click(buttonByText('保存（+1 版本，仅对后续章节生效）'));
    await flush();
    expect(entityCreated.length).toBe(0);
    expect(container.textContent ?? '').toContain('还差个名字');
  });

  it('删除时间线条目：发 DELETE，行消失', async () => {
    await click(buttonByText('时间线（1）'));
    await waitFor(() => (container.textContent ?? '').includes('沈父失踪'));
    await click(buttonByText('删除'));
    await waitFor(() => entityDeleted.length === 1);
    expect(entityDeleted[0]).toBe('time');
    await waitFor(() => (container.textContent ?? '').includes('还没有时间线条目'));
  });

  it('批次 6.4：依赖页反查实体出现在哪几章，并标出章纲来源', async () => {
    await click(buttonByText('依赖'));
    await waitFor(() => impactRequests.length === 1);
    // 一次请求带上人物 + 世界观两个实体
    const entities = impactRequests[0]?.entities as { id: string; name: string }[];
    expect(entities.map((item) => item.name).sort()).toEqual(['沈砚', '灯塔运转']);

    await waitFor(() => (container.textContent ?? '').includes('影响 2 章'));
    const links = [...container.querySelectorAll<HTMLAnchorElement>('a')]
      .filter((anchor) => (anchor.textContent ?? '').startsWith('第 '));
    expect(links.some((anchor) => anchor.getAttribute('href')?.endsWith('/workspace/2'))).toBe(true);
    expect(links.some((anchor) => anchor.getAttribute('href')?.endsWith('/workspace/5'))).toBe(true);
    expect(container.textContent ?? '').toContain('（章纲）');
    expect(container.textContent ?? '').toContain('正文与章纲里都还没出现这个名字');
  });

  it('6.4 补漏：一键把受影响章节标为待复核', async () => {
    await click(buttonByText('依赖'));
    await waitFor(() => impactRequests.length === 1);
    await waitFor(() => (container.textContent ?? '').includes('影响 2 章'));
    await click(buttonByText('标记受影响章节待复核'));
    await waitFor(() => staleRequests.length === 1);
    expect((staleRequests[0]?.entities as { name: string }[]).map((item) => item.name).sort()).toEqual(['沈砚', '灯塔运转']);
    await waitFor(() => (container.textContent ?? '').includes('已标记 2 章待复核'));
    expect(container.textContent ?? '').toContain('不会自动改正文或重算章纲');
  });
});
