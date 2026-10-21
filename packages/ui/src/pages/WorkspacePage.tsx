/**
 * 工作台（S1-UI-04）：章节树（虚拟滚动）/ 编辑器 / 智能体面板 + 检查点 + 导出弹窗。
 *
 * 数据全部走 API-02/03：章节列表/详情、手动版本（自动保存 1.5s 防抖）、
 * 生成 SSE（meta/token/consistency/style/cost/done）、采纳/重生成/暂停、导出任务。
 */
'use strict';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  api,
  ApiError,
  streamGeneration,
  type ChapterDetailView,
  type ChapterItem,
  type ExportScopeView,
  type ExportView,
  type GenerationStreamHandlers,
  type GenerationView,
  type WorkItem,
} from '../api/client';
import { Button, Chip, Dialog, Panel, Skeleton, Tabs, VirtualList } from '../components';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';

function yuan(micro: string | undefined): string {
  if (micro === undefined) return '¥ 0.0000';
  return `¥ ${(Number(micro) / 1_000_000).toFixed(4)}`;
}

function statusLabel(status: string): string {
  if (status === 'adopted') return '已采纳';
  if (status === 'draft') return '草稿';
  if (status === 'generating') return '生成中';
  if (status === 'revised') return '已修订';
  return status;
}

export function WorkspacePage({
  workId,
  chapterNo,
}: {
  readonly workId?: string;
  readonly chapterNo?: string;
}): ReactElement {
  const { notify } = useToast();
  const resolved = useResolvedWorkId(workId);
  const [work, setWork] = useState<WorkItem | null>(null);
  const [chapters, setChapters] = useState<readonly ChapterItem[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<ChapterDetailView | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState('');
  const [saveState, setSaveState] = useState('');
  useEffect(() => {
    if (!loading && chapters.length > 0 && typeof performance !== 'undefined') {
      performance.mark('workspace-chapters-loaded');
    }
  }, [loading, chapters.length]);
  const editorValue = useRef(editor);
  editorValue.current = editor;
  const dirty = useRef(false);
  const saveTimer = useRef<number | null>(null);

  const [generating, setGenerating] = useState(false);
  const [streamedText, setStreamedText] = useState('');
  const [genError, setGenError] = useState('');
  const [genDone, setGenDone] = useState<Record<string, unknown> | null>(null);
  const [genInfo, setGenInfo] = useState<{ generationId: string; taskId: string } | null>(null);
  const [issues, setIssues] = useState<readonly Record<string, unknown>[]>([]);
  const [cost, setCost] = useState<Record<string, unknown> | null>(null);
  const tokenBuffer = useRef('');
  const flushTimer = useRef<number | null>(null);
  const abortStream = useRef<AbortController | null>(null);
  const generatingRef = useRef(false);
  const editorRef = useRef<HTMLTextAreaElement>(null);

  const [exportOpen, setExportOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<'epub' | 'docx' | 'txt'>('epub');
  const [exportScope, setExportScope] = useState<'all' | 'volume' | 'range'>('all');
  const [exportVolume, setExportVolume] = useState('1');
  const [exportFrom, setExportFrom] = useState('1');
  const [exportTo, setExportTo] = useState('1');
  const [exporting, setExporting] = useState(false);
  const [exportRecord, setExportRecord] = useState<ExportView | null>(null);
  const [exportError, setExportError] = useState('');

  const loadChapters = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    setLoading(true);
    setError('');
    try {
      const [workInfo, list] = await Promise.all([
        api.getWork(resolved.id),
        api.listAllChapters(resolved.id),
      ]);
      setWork(workInfo);
      setChapters(list);
      const preferred = chapterNo === undefined ? undefined : list.find((item) => String(item.chapterNo) === chapterNo);
      setSelectedId((current) => current !== '' ? current : (preferred?.id ?? list[0]?.id ?? ''));
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '工作台加载失败');
    } finally {
      setLoading(false);
    }
  }, [resolved.id, chapterNo]);

  useEffect(() => {
    void loadChapters();
  }, [loadChapters]);

  const loadDetail = useCallback(async (chapterId: string): Promise<void> => {
    if (chapterId === '') return;
    setDetailLoading(true);
    try {
      const value = await api.getChapter(chapterId);
      setDetail(value);
      setEditor(value.currentVersion?.body ?? '');
      setStreamedText('');
      setGenDone(null);
      setIssues([]);
      setCost(null);
      dirty.current = false;
      setSaveState('');
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '章节加载失败');
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedId !== '') void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  useEffect(() => () => {
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    if (flushTimer.current !== null) window.clearTimeout(flushTimer.current);
    abortStream.current?.abort();
  }, []);

  const saveNow = useCallback(async (): Promise<void> => {
    if (detail === null || !dirty.current) return;
    try {
      const saved = await api.saveChapterVersion(detail.chapter.id, editorValue.current);
      dirty.current = false;
      setSaveState(`已保存 ${new Date().toLocaleTimeString('zh-CN')}`);
      setDetail((current) => current === null ? current : {
        ...current,
        chapter: { ...current.chapter, ...saved.chapter },
        currentVersion: { ...saved.version },
      });
      setChapters((current) => current.map((item) => item.id === saved.chapter.id ? { ...item, ...saved.chapter } : item));
    } catch (catchError) {
      setSaveState(`保存失败：${catchError instanceof ApiError ? catchError.message : '未知错误'}`);
    }
  }, [detail]);

  const onEditorChange = (value: string): void => {
    setEditor(value);
    dirty.current = true;
    setSaveState('未保存');
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    // 自动保存：停止输入 1.5s 后落库（验收要求 ≤30s）
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      void saveNow();
    }, 1500);
  };

  const flushTokens = useCallback((): void => {
    if (flushTimer.current !== null) {
      window.clearTimeout(flushTimer.current);
      flushTimer.current = null;
    }
    const pending = tokenBuffer.current;
    tokenBuffer.current = '';
    if (pending !== '') setStreamedText((current) => current + pending);
  }, []);

  const beginStream = useCallback(async (generationId: string, taskId: string): Promise<void> => {
    setGenInfo({ generationId, taskId });
    const controller = new AbortController();
    abortStream.current = controller;
    const handlers: GenerationStreamHandlers = {
      onToken: (text) => {
        tokenBuffer.current += text;
        if (flushTimer.current === null) {
          flushTimer.current = window.setTimeout(() => {
            flushTimer.current = null;
            const pending = tokenBuffer.current;
            tokenBuffer.current = '';
            if (pending !== '') setStreamedText((current) => current + pending);
          }, 30);
        }
      },
      onConsistency: (data) => setIssues(data.issues),
      onCost: (data) => setCost(data),
      onDone: (data) => {
        flushTokens();
        setGenDone(data);
        setGenerating(false);
        generatingRef.current = false;
        setSaveState('生成完成');
        const versionId = typeof data.versionId === 'string' ? data.versionId : '';
        if (versionId !== '') {
          void api.getChapter(selectedId).then((value) => {
            setDetail(value);
            setEditor(value.currentVersion?.body ?? '');
            setChapters((current) => current.map((item) => item.id === value.chapter.id ? value.chapter : item));
          });
        }
      },
      onError: (data) => {
        flushTokens();
        setGenerating(false);
        generatingRef.current = false;
        setGenError(`${data.code}: ${data.message}`);
      },
      onResync: () => {
        void api.getGeneration(generationId).then((value: GenerationView) => {
          if (value.status === 'completed' && value.version !== null) {
            setGenDone({ versionId: value.version.id, versionNo: value.version.versionNo, words: value.version.wordCount });
          }
          setGenerating(false);
          generatingRef.current = false;
        }).catch(() => {
          setGenerating(false);
          generatingRef.current = false;
        });
      },
    };
    try {
      await streamGeneration(generationId, handlers, { signal: controller.signal });
    } catch (catchError) {
      if ((catchError as { name?: string }).name !== 'AbortError') {
        setGenError(catchError instanceof ApiError ? catchError.message : '生成流中断');
      }
    } finally {
      if (generatingRef.current) {
        setGenerating(false);
        generatingRef.current = false;
      }
    }
  }, [selectedId, flushTokens]);

  const generate = useCallback(async (): Promise<void> => {
    if (detail === null || generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    setGenError('');
    setGenDone(null);
    setStreamedText('');
    setIssues([]);
    setCost(null);
    tokenBuffer.current = '';
    try {
      const started = await api.startGeneration(detail.chapter.id, `ui-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`);
      await beginStream(started.generationId, started.taskId);
    } catch (catchError) {
      setGenError(catchError instanceof ApiError ? catchError.message : '生成失败');
      setGenerating(false);
      generatingRef.current = false;
    }
  }, [detail, beginStream]);

  const regenerate = useCallback(async (): Promise<void> => {
    if (detail === null || generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    setGenError('');
    setGenDone(null);
    setStreamedText('');
    setIssues([]);
    setCost(null);
    tokenBuffer.current = '';
    try {
      const started = await api.regenerate(detail.chapter.id);
      await beginStream(started.generationId, started.taskId);
    } catch (catchError) {
      setGenError(catchError instanceof ApiError ? catchError.message : '重生成失败');
      setGenerating(false);
      generatingRef.current = false;
    }
  }, [detail, beginStream]);

  const adopt = useCallback(async (): Promise<void> => {
    if (detail === null) return;
    const versionId = typeof genDone?.versionId === 'string' ? genDone.versionId : detail.chapter.currentVersionId ?? undefined;
    try {
      const chapter = await api.adopt(detail.chapter.id, versionId);
      setDetail((current) => current === null ? current : { ...current, chapter });
      setChapters((current) => current.map((item) => item.id === chapter.id ? chapter : item));
      const next = chapters.find((item) => item.chapterNo === chapter.chapterNo + 1);
      if (next !== undefined) setSelectedId(next.id);
      notify('本章已采纳', next === undefined ? '已是最后一章' : `已切换到第 ${String(next.chapterNo)} 章`);
    } catch (catchError) {
      notify('采纳失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  }, [detail, genDone, chapters, notify]);

  const pause = useCallback(async (): Promise<void> => {
    abortStream.current?.abort();
    setGenerating(false);
    generatingRef.current = false;
    if (genInfo !== null) {
      await api.pauseTask(genInfo.taskId).catch(() => undefined);
      notify('已请求暂停', '当前章完成后暂停（≤5 秒不再发起新请求）');
    }
  }, [genInfo, notify]);

  const openExport = (): void => {
    setExportError('');
    setExportRecord(null);
    setExportFrom(String(detail?.chapter.chapterNo ?? 1));
    setExportTo(String(detail?.chapter.chapterNo ?? 1));
    setExportVolume(String(detail?.chapter.volumeNo ?? 1));
    setExportOpen(true);
  };

  const runExport = async (): Promise<void> => {
    if (work === null) return;
    setExporting(true);
    setExportError('');
    setExportRecord(null);
    const scope: ExportScopeView =
      exportScope === 'all'
        ? { scope: 'all' }
        : exportScope === 'volume'
          ? { scope: 'volume', volumeNo: Number(exportVolume) }
          : { scope: 'range', fromChapter: Number(exportFrom), toChapter: Number(exportTo) };
    try {
      const created = await api.createExport(work.id, { format: exportFormat, scope });
      let record = await api.getExport(created.exportId);
      const deadline = Date.now() + 60_000;
      while ((record.status === 'queued' || record.status === 'running') && Date.now() < deadline) {
        setExportRecord(record);
        await new Promise((resolve) => setTimeout(resolve, 400));
        record = await api.getExport(created.exportId);
      }
      setExportRecord(record);
      if (record.status !== 'completed') throw new Error(record.errorCode ?? `导出未完成（${record.status}）`);
      notify('导出完成', `${String(record.wordCount)} 字 · ${record.fileName ?? ''}`);
    } catch (catchError) {
      setExportError(catchError instanceof ApiError ? catchError.message : catchError instanceof Error ? catchError.message : '导出失败');
    } finally {
      setExporting(false);
    }
  };

  const expectedChapters = useMemo(() => {
    if (exportScope === 'all') return chapters.length;
    if (exportScope === 'volume') return chapters.filter((item) => item.volumeNo === Number(exportVolume)).length;
    return chapters.filter((item) => item.chapterNo >= Number(exportFrom) && item.chapterNo <= Number(exportTo)).length;
  }, [chapters, exportScope, exportVolume, exportFrom, exportTo]);

  const commands = useMemo(
    () => [
      { id: 'workspace.generate', label: '生成当前章', hint: '流式生成并落版本', run: () => void generate() },
      { id: 'workspace.adopt', label: '采纳当前章', hint: '采纳后切到下一章', run: () => void adopt() },
      { id: 'workspace.export', label: '导出作品', hint: '全部/卷/章区间', run: () => openExport() },
      { id: 'workspace.pause', label: '暂停生成', hint: '章边界暂停', run: () => void pause() },
    ],
    [generate, adopt, pause, openExport],
  );
  usePageCommands(commands);

  if (resolved.id === '') {
    return (
      <div className="page" data-testid="page-workspace">
        {resolved.loading ? <Panel title="工作台"><Skeleton lines={4} label="正在加载作品" /></Panel> : (
          <div className="empty-state"><p>还没有作品。先新建作品或导入旧稿。</p><Button onClick={() => { window.location.hash = '#/works'; }}>返回作品库</Button></div>
        )}
      </div>
    );
  }

  return (
    <div className="page" data-testid="page-workspace">
      <header className="page-header">
        <div>
          <div className="kicker">WORKSPACE</div>
          <h1>{work?.title ?? '工作台'}</h1>
          <p>章节树 / 编辑器 / 智能体面板；生成在章边界暂停，成本常驻。</p>
        </div>
        <div className="row">
          <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/outline`; }}>大纲</Button>
          <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/archive`; }}>档案</Button>
          <Button onClick={openExport}>导出</Button>
          <Button variant="primary" onClick={() => void generate()} disabled={generating || detail === null}>
            {generating ? '生成中…' : '生成当前章'}
          </Button>
        </div>
      </header>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
      {loading ? <Panel title="工作台"><Skeleton lines={5} label="正在加载章节" /></Panel> : null}

      {!loading ? (
        <div className="workspace-grid">
          <section className="workspace-col" aria-label="章节树">
            <Panel title="章节" actions={<span className="muted mono">{chapters.length}</span>}>
              <VirtualList
                items={chapters}
                height={560}
                label="章节树"
                renderItem={(chapter) => (
                  <button
                    type="button"
                    onClick={() => setSelectedId(chapter.id)}
                    disabled={generating}
                    aria-current={selectedId === chapter.id ? 'true' : undefined}
                    style={{ flex: 1, textAlign: 'left', color: 'inherit', font: 'inherit', padding: 0 }}
                  >
                    <span className="spread" style={{ width: '100%' }}>
                      <span>第 {chapter.chapterNo} 章 · {chapter.title ?? '未命名'}</span>
                      <span className="muted">{chapter.wordCount} 字 · {statusLabel(chapter.status)}</span>
                    </span>
                  </button>
                )}
              />
            </Panel>
          </section>

          <section className="workspace-col" aria-label="编辑器">
            <Panel
              title={detail === null ? '编辑器' : `第 ${String(detail.chapter.chapterNo)} 章 · ${detail.chapter.title ?? '未命名'}`}
              actions={<span className="muted mono">{saveState === '' ? `${String(detail?.chapter.wordCount ?? 0)} 字` : saveState}</span>}
            >
              {detailLoading ? <Skeleton lines={6} label="正在加载章节" /> : detail === null ? <p>请选择左侧章节。</p> : generating ? (
                <div className="editor-sheet" aria-live="polite" data-testid="streaming-text">{streamedText}</div>
              ) : (
                <textarea
                  ref={editorRef}
                  aria-label="章节正文"
                  value={editor}
                  onChange={(event) => onEditorChange(event.target.value)}
                  style={{ width: '100%', minHeight: 520, border: 0, background: 'transparent', fontFamily: 'var(--serif)', fontSize: 16, lineHeight: 2, resize: 'vertical' }}
                />
              )}
            </Panel>
          </section>

          <section className="workspace-col" aria-label="智能体面板">
            <Panel title="智能体" actions={<Chip selected tone={generating ? 'amber' : genDone === null ? 'accent' : 'green'}>{generating ? '生成中' : genDone === null ? '待生成' : '待采纳'}</Chip>}>
              <Tabs
                label="智能体面板"
                items={[
                  {
                    id: 'checkpoint',
                    label: '检查点',
                    content: (
                      <div className="stack">
                        {genError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{genError}</p> : null}
                        {genDone === null ? <p className="muted">生成完成后在这里采纳、重生成或暂停。</p> : (
                          <p className="muted" data-testid="generation-done">第 {String(genDone.versionNo ?? '')} 版 · {String(genDone.words ?? '')} 字</p>
                        )}
                        <div className="row">
                          <Button variant="primary" onClick={() => void adopt()} disabled={detail === null || generating}>采纳并继续</Button>
                          <Button onClick={() => void regenerate()} disabled={detail === null || generating}>重生成</Button>
                          <Button variant="ghost" onClick={() => void pause()} disabled={!generating}>暂停</Button>
                        </div>
                      </div>
                    ),
                  },
                  {
                    id: 'issues',
                    label: '校验',
                    content: (
                      <div className="stack">
                        <p className="muted">只提示不阻断；忽略回流在 S2 接入后开放。</p>
                        {issues.length === 0 ? <p>本章暂无校验问题。</p> : (
                          <ul className="list-plain">
                            {issues.map((issue, index) => (
                              <li key={String(issue.id ?? index)}>
                                <span>{String(issue.dimension ?? '')} · {String(issue.quote ?? '')}</span>
                                <Button size="sm" variant="ghost" disabled title="忽略回流（S2 接入后可用）">忽略</Button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ),
                  },
                  {
                    id: 'cost',
                    label: '成本',
                    content: (
                      <ul className="list-plain">
                        <li><span>本章</span><span className="mono">{yuan(typeof cost?.costMicro === 'string' ? cost.costMicro : undefined)}</span></li>
                        <li><span>输入 tokens</span><span className="mono">{String(cost?.tokensIn ?? 0)}</span></li>
                        <li><span>输出 tokens</span><span className="mono">{String(cost?.tokensOut ?? 0)}</span></li>
                      </ul>
                    ),
                  },
                  {
                    id: 'context',
                    label: '上下文',
                    content: <p className="muted">生成时显示 manifest、召回与预算；数据页清单与 manifest 同源。</p>,
                  },
                ]}
              />
            </Panel>
          </section>
        </div>
      ) : null}

      <footer className="toolbar" aria-label="成本常驻">
        <span>本章 {yuan(typeof cost?.costMicro === 'string' ? cost.costMicro : undefined)}</span>
        <span className="muted">累计 {yuan(typeof cost?.cumulativeMicro === 'string' ? cost.cumulativeMicro : undefined)}</span>
        <span className="muted">预算 {String(cost?.budgetPct ?? 0)}%</span>
        <span className="muted">自动保存：停止输入 1.5s</span>
      </footer>

      <Dialog
        open={exportOpen}
        title="导出作品"
        onClose={() => setExportOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setExportOpen(false)}>关闭</Button>
            {exportRecord?.status === 'completed' ? (
              <a className="ui-button ui-button--primary" href={api.exportDownloadUrl(exportRecord.id)} download>
                下载 {exportRecord.fileName ?? ''}
              </a>
            ) : (
              <Button variant="primary" onClick={() => void runExport()} disabled={exporting}>
                {exporting ? '导出中…' : '开始导出'}
              </Button>
            )}
          </>
        }
      >
        <div className="stack">
          <div className="form-grid">
            <div className="field">
              <label htmlFor="export-scope">范围</label>
              <select id="export-scope" value={exportScope} onChange={(event) => setExportScope(event.target.value as typeof exportScope)}>
                <option value="all">全部章节（{chapters.length} 章）</option>
                <option value="volume">按卷</option>
                <option value="range">章区间</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="export-format">格式</label>
              <select id="export-format" value={exportFormat} onChange={(event) => setExportFormat(event.target.value as typeof exportFormat)}>
                <option value="epub">EPUB</option>
                <option value="docx">DOCX</option>
                <option value="txt">TXT</option>
              </select>
            </div>
            {exportScope === 'volume' ? (
              <div className="field">
                <label htmlFor="export-volume">卷</label>
                <input id="export-volume" type="number" min={1} value={exportVolume} onChange={(event) => setExportVolume(event.target.value)} />
              </div>
            ) : null}
            {exportScope === 'range' ? (
              <>
                <div className="field">
                  <label htmlFor="export-from">起始章</label>
                  <input id="export-from" type="number" min={1} value={exportFrom} onChange={(event) => setExportFrom(event.target.value)} />
                </div>
                <div className="field">
                  <label htmlFor="export-to">结束章</label>
                  <input id="export-to" type="number" min={1} value={exportTo} onChange={(event) => setExportTo(event.target.value)} />
                </div>
              </>
            ) : null}
          </div>
          <p className="muted">本次将导出 {expectedChapters} 章；文件附带「AI 辅助创作」说明，不含内部 ID。</p>
          {exportRecord !== null ? (
            <p role="status" className="mono">
              {exportRecord.status} · {exportRecord.progress}% · {exportRecord.wordCount} 字
            </p>
          ) : null}
          {exportError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{exportError}</p> : null}
        </div>
      </Dialog>
    </div>
  );
}
