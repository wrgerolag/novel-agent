/**
 * 参考书总览（全库素材池）。
 *
 * 库里的书是全库共享的素材池，不属于任何一部作品；这一页回答两件事：
 * 「我到底有多少本参考书」和「都是哪些、哪本解析好了、被几部作品挂着」。
 *
 * 清单走 `GET /refs`（不带作品上下文）——作者可以一部作品都还没有，这时素材池
 * 依然是他最关心的东西，不能因为「没有 workId」就列不出书。
 * 挂载/解除挂载是作品级动作，只在当前作品存在时给出按钮。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { api, ApiError, type PoolRefItem, type RefItem } from '../api/client';
import { Button, Panel, Skeleton, StatStrip , Badge } from '../components';
import { useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { putSequelSeed } from '../lib/wizard-draft';

/** 服务端把 limit 截到 100，这里按上限翻页取全量再汇总。 */
const PAGE_SIZE = 100;

function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

interface PoolSummary {
  readonly total: number;
  readonly ready: number;
  readonly failed: number;
  readonly processing: number;
  /** P0-B：解析成功但一个向量块都没有的书（检索只能走词法，必须让人看见）。 */
  readonly noVector: number;
  readonly words: number;
  readonly chapters: number;
  readonly vectors: number;
  readonly shared: number;
}

/**
 * 汇总口径（纯函数）：本数按状态分档；字数/章数/向量块只统计解析成功的书——
 * 没解析完的书那两个值本来就是 0，混进来只会让人以为「库是空的」。
 */
export function summarizePool(items: readonly PoolRefItem[]): PoolSummary {
  let ready = 0;
  let failed = 0;
  let processing = 0;
  let noVector = 0;
  let words = 0;
  let chapters = 0;
  let vectors = 0;
  let shared = 0;
  for (const item of items) {
    if (item.status === 'ready') {
      ready += 1;
      words += item.wordCount;
      chapters += item.chapterCount;
      vectors += item.vectorChunks;
      if (item.vectorChunks === 0) noVector += 1;
    } else if (item.status === 'failed') {
      failed += 1;
    } else {
      processing += 1;
    }
    if (item.workCount > 1) shared += 1;
  }
  return { total: items.length, ready, failed, processing, noVector, words, chapters, vectors, shared };
}

const STATUS_LABEL: Readonly<Record<PoolRefItem['status'], string>> = {
  pending: '排队中',
  parsing: '解析中',
  ready: '解析 + 向量完成',
  failed: '解析失败',
};

/**
 * P0-B：`ready` 只代表「解析完了」，不代表「有向量」。
 *
 * 无可用嵌入模型（或维度不符）时解析仍会成功，书被标成 ready 但库里一个向量都没有，
 * 检索静默退化为词法+实体。此前界面把它显示成「解析 + 向量完成」，
 * 等于把降级说成满配——作者不会想到要去补模型。
 */
export function statusLabelOf(item: Pick<PoolRefItem, 'status' | 'vectorChunks'>): string {
  if (item.status === 'ready' && item.vectorChunks === 0) return '已解析 · 未向量化';
  return STATUS_LABEL[item.status];
}

/** 该本是否「解析成功但没有向量」——界面据此给补向量入口与说明。 */
export function needsVectors(item: Pick<PoolRefItem, 'status' | 'vectorChunks'>): boolean {
  return item.status === 'ready' && item.vectorChunks === 0;
}

/** 桌面壳才有的「在文件夹中显示」；浏览器里没有这座桥，按钮随之消失。 */
function revealBridge(): ((path: string) => Promise<string | null>) | null {
  const bridge = (window as unknown as {
    novelDesktop?: { revealRefFile?: (path: string) => Promise<string | null> };
  }).novelDesktop;
  return typeof bridge?.revealRefFile === 'function' ? bridge.revealRefFile.bind(bridge) : null;
}

export function ReferenceLibraryPage(): ReactElement {
  const { notify } = useToast();
  const { id: workId, loading: workLoading } = useResolvedWorkId();
  const [items, setItems] = useState<readonly PoolRefItem[]>([]);
  const [workRefs, setWorkRefs] = useState<readonly RefItem[]>([]);
  const [limit, setLimit] = useState(10);
  const [refCount, setRefCount] = useState(3);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [rowBusy, setRowBusy] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const reveal = useMemo(() => revealBridge(), []);

  const loadWorkRefs = useCallback(async (): Promise<void> => {
    if (workId === '') {
      setWorkRefs([]);
      return;
    }
    try {
      const result = await api.listRefs(workId);
      setWorkRefs(result.items);
      setLimit(result.limit);
      setRefCount(result.refCount);
    } catch {
      // 读不到本作品的挂载情况只影响按钮可用性，不影响全库清单
      setWorkRefs([]);
    }
  }, [workId]);

  const load = useCallback(
    async (keyword: string): Promise<void> => {
      setBusy(true);
      setError('');
      try {
        const collected: PoolRefItem[] = [];
        let offset = 0;
        let last = await api.listRefPool({ q: keyword, limit: PAGE_SIZE, offset });
        // total 是过滤后的全库本数；按它翻页，不靠「拿到空页」判定结束
        for (;;) {
          collected.push(...last.items);
          offset += PAGE_SIZE;
          if (collected.length >= last.total || last.items.length === 0) break;
          last = await api.listRefPool({ q: keyword, limit: PAGE_SIZE, offset });
        }
        setItems(collected);
        setLimit(last.limit);
        await loadWorkRefs();
      } catch (catchError) {
        setError(errorText(catchError, '参考书清单读取失败'));
      } finally {
        setBusy(false);
      }
    },
    [loadWorkRefs],
  );

  useEffect(() => {
    void load('');
  }, [load]);

  const summary = useMemo(() => summarizePool(items), [items]);
  const attachedCount = workRefs.length;
  const participating = workRefs.filter((ref) => ref.participate && ref.status === 'ready').length;

  const mount = async (item: PoolRefItem): Promise<void> => {
    if (workId === '') return;
    setRowBusy(item.id);
    setError('');
    try {
      const result = await api.attachRef(workId, item.id);
      await load(query.trim());
      notify(
        result.alreadyAttached ? '这本书已经挂在当前作品上' : '已挂载到当前作品',
        result.participate
          ? `《${item.title}》已加入融合`
          : `《${item.title}》已挂载但未参与融合${result.reason === undefined ? '' : `：${result.reason}`}`,
      );
    } catch (catchError) {
      setError(errorText(catchError, '挂载失败'));
    } finally {
      setRowBusy('');
    }
  };

  const unmount = async (item: PoolRefItem): Promise<void> => {
    if (workId === '') return;
    setRowBusy(item.id);
    setError('');
    try {
      const result = await api.detachRef(workId, item.id);
      await load(query.trim());
      notify('已解除挂载', `《${item.title}》仍在素材池里，向量保留（还有 ${String(result.otherWorks)} 部作品挂着）`);
    } catch (catchError) {
      setError(errorText(catchError, '解除挂载失败'));
    } finally {
      setRowBusy('');
    }
  };

  /**
   * P0-B：补向量。没有「只补向量」的独立接口时走重新解析——
   * 解析 → 分块 → 向量是一条链，重跑一次就把缺失的向量补齐（正文不用重传）。
   */
  const reparse = async (item: PoolRefItem): Promise<void> => {
    if (workId === '') return;
    setRowBusy(item.id);
    setError('');
    try {
      const result = await api.parseRef(workId, item.id);
      notify(
        result.reused === true ? '这本书正在解析，已复用进行中的任务' : '已提交重新解析',
        '解析完成后向量会一起补齐；进度看这一行的状态。',
      );
      await load(query.trim());
    } catch (catchError) {
      setError(errorText(catchError, '提交解析失败'));
    } finally {
      setRowBusy('');
    }
  };

  const copyPath = async (item: PoolRefItem): Promise<void> => {
    setError('');
    try {
      await navigator.clipboard.writeText(item.filePath);
      setCopied(item.id);
      notify('路径已复制', item.fileName);
    } catch {
      setError('浏览器不让程序写剪贴板；路径已在下方列出，可选中后手动复制');
    }
  };

  const revealInFolder = async (item: PoolRefItem): Promise<void> => {
    if (reveal === null) return;
    setError('');
    const message = await reveal(item.filePath);
    if (message !== null) setError(message);
  };

  const header = (
    <header className="page-header">
      <div>
        <div className="kicker">REFERENCES</div>
        <h1>参考书（全库素材池）</h1>
        <p>
          导入一次，所有作品共用；每本书的原件都复制在数据目录的 <code>refs/library</code> 里，
          文件名就是书名 + 内容哈希前 8 位，可直接在文件夹里找到。挂载与参与是两件事，
          参与上限由设置页的「参考书数量」决定。
        </p>
      </div>
      <Button variant="ghost" onClick={() => { window.location.hash = '#/works'; }}>返回作品库</Button>
    </header>
  );

  return (
    <div className="page" data-testid="page-refs">
      {header}

      <Panel title="总览">
        <StatStrip
          items={[
            {
              label: '库中本数',
              value: String(summary.total),
              hint: `解析完成 ${String(summary.ready)} · 未向量化 ${String(summary.noVector)} · 处理中 ${String(summary.processing)} · 失败 ${String(summary.failed)}`,
            },
            {
              label: '已解析字数',
              value: summary.words.toLocaleString('zh-CN'),
              hint: `${String(summary.chapters)} 章 / ${String(summary.vectors)} 个向量块（只统计解析成功的书）`,
            },
            {
              label: workId === '' ? '当前作品' : '当前作品挂载',
              value: workId === '' ? '未选作品' : `${String(attachedCount)}/${String(limit)}`,
              hint: workId === '' ? '新建作品后可在这里一键挂载' : `参与融合 ${String(participating)} 本（数量上限 ${String(refCount)}）`,
            },
            { label: '多作品共用', value: String(summary.shared), hint: '挂在 2 部以上作品上的书' },
          ]}
        />
      </Panel>

      <Panel title="清单">
        <div className="stack">
          <div className="field">
            <label htmlFor="refs-q">按书名搜索</label>
            <div className="row">
              <input
                id="refs-q"
                data-testid="refs-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void load(query.trim());
                }}
                placeholder="例如：御兽"
              />
              <Button size="sm" onClick={() => void load(query.trim())} disabled={busy} data-testid="refs-search-go">搜索</Button>
              <Button size="sm" variant="ghost" onClick={() => void load(query.trim())} disabled={busy} data-testid="refs-reload">
                重新读取
              </Button>
              {query.trim() === '' ? null : (
                <Button size="sm" variant="ghost" onClick={() => { setQuery(''); void load(''); }} data-testid="refs-clear">
                  清空
                </Button>
              )}
            </div>
          </div>
          {busy || (workLoading && items.length === 0) ? <Skeleton lines={5} height={20} label="正在读取素材池" /> : null}
          {error !== '' ? <p role="alert" data-testid="refs-error" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
          {!busy && items.length === 0 ? (
            <p className="muted" data-testid="refs-empty">
              {query.trim() === '' ? '素材池是空的：在新建向导第 2 步或档案页上传参考书。' : '没有匹配这个书名的参考书。'}
            </p>
          ) : (
            <ul className="list-plain" data-testid="refs-list">
              {items.map((item) => {
                const attached = workId !== '' && workRefs.some((ref) => ref.id === item.id);
                return (
                  <li key={item.id} data-testid={`ref-row-${item.id}`}>
                    <span>
                      {item.title}
                      <span className="book-meta">
                        {' · '}
                        {item.format.toUpperCase()}
                        {' · '}
                        {String(item.chapterCount)}
                        {' 章 · '}
                        {item.wordCount.toLocaleString('zh-CN')}
                        {' 字 · '}
                        {String(item.vectorChunks)}
                        {' 块向量 · 被 '}
                        {String(item.workCount)}
                        {' 部作品挂载'}
                        {item.excludedChapters > 0 ? ` · 排除 ${String(item.excludedChapters)} 章` : ''}
                      </span>
                      {item.errorCode === null ? null : <span className="muted"> · {item.errorCode}</span>}
                      <span className="book-meta" data-testid={`ref-file-${item.id}`} title={item.filePath}>
                        {' · 文件 '}
                        {item.fileName}
                      </span>
                    </span>
                    <span className="row">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void copyPath(item)}
                        data-testid={`ref-copy-path-${item.id}`}
                        title={item.filePath}
                      >
                        {copied === item.id ? '已复制' : '复制路径'}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={item.status !== 'ready'}
                        data-testid={`ref-sequel-${item.id}`}
                        title={
                          item.status === 'ready'
                            ? '以这本书开一本续写作品：它的正文会被复制成本作品章节'
                            : '还没解析完成：先解析，才能把正文落地成章节'
                        }
                        onClick={() => {
                          putSequelSeed({
                            refId: item.id,
                            title: item.title,
                            chapterCount: item.chapterCount,
                            wordCount: item.wordCount,
                          });
                          window.location.hash = '#/works/new';
                        }}
                      >
                        续写这本
                      </Button>
                      {reveal === null ? null : (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => void revealInFolder(item)}
                          data-testid={`ref-reveal-${item.id}`}
                        >
                          在文件夹中显示
                        </Button>
                      )}
                      <Badge
                        tone={
                          item.status === 'failed' || needsVectors(item)
                            ? 'amber'
                            : item.status === 'ready'
                              ? 'green'
                              : 'accent'
                        }
                      >
                        {statusLabelOf(item)}
                      </Badge>
                      {needsVectors(item) ? (
                        <>
                          <span className="muted" data-testid={`ref-novector-hint-${item.id}`}>
                            检索只能走关键词：配好嵌入模型后点「补向量」
                          </span>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={workId === '' || rowBusy === item.id}
                            data-testid={`ref-embed-${item.id}`}
                            title={
                              workId === ''
                                ? '先选一部作品再补向量（解析入口挂在作品下）'
                                : '重新解析这本书：会重新分块并生成向量'
                            }
                            onClick={() => void reparse(item)}
                          >
                            {rowBusy === item.id ? '提交中…' : '补向量'}
                          </Button>
                        </>
                      ) : null}
                      {attached ? (
                        <>
                          <Badge tone="green">当前作品已挂</Badge>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void unmount(item)}
                            disabled={rowBusy === item.id}
                            data-testid={`ref-detach-${item.id}`}
                          >
                            {rowBusy === item.id ? '处理中…' : '解除挂载'}
                          </Button>
                        </>
                      ) : workId === '' ? (
                        <span className="muted">{item.status === 'ready' ? '可挂载（需先有作品）' : '还没解析完'}</span>
                      ) : (
                        <Button
                          size="sm"
                          onClick={() => void mount(item)}
                          disabled={item.status !== 'ready' || attachedCount >= limit || rowBusy === item.id}
                          data-testid={`ref-attach-${item.id}`}
                          title={
                            item.status !== 'ready'
                              ? '这本书还没解析完成，挂上来也不能参与融合'
                              : attachedCount >= limit
                                ? `当前作品已挂满 ${String(limit)} 本：先解除一本`
                                : '挂载到当前作品（不重传、不重解析）'
                          }
                        >
                          {rowBusy === item.id ? '挂载中…' : '挂到当前作品'}
                        </Button>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {!busy && items.length > 0 ? (
            <p className="muted">{`共 ${String(items.length)} 本${query.trim() === '' ? '' : '（按书名过滤后）'}；逐本章节在档案页的参考书面板里看。`}</p>
          ) : null}
        </div>
      </Panel>
    </div>
  );
}
