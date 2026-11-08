/**
 * 通读模式（批次 7.2）。
 *
 * 作家完稿后要「像翻书一样」把全书过一遍，而不是一章章点工作台。这里给只读视图：
 * - 连续滚动（按章分页加载，不做虚拟滚动——通读是慢读，不是翻两千章）；
 * - 跳章 + 书签（书签存本机 localStorage，跟设备走，不进数据库）；
 * - 批注：选中正文写批注，落 `materials`（标签「通读批注」）回流成待办清单，
 *   **不新增表**；处理完直接删除即可。
 */
'use strict';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import { api, ApiError, type ChapterItem, type ManuscriptChapterView } from '../api/client';
import { Button, Dialog, Panel, Skeleton } from '../components';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { locateParagraph } from '../lib/reading-notes';

const PAGE_SIZE = 20;
const NOTE_TAG = '通读批注';

interface NoteView {
  readonly id: string;
  readonly title: string | null;
  readonly content: string;
  readonly source: { readonly from?: string } | null;
}

function bookmarkKey(workId: string): string {
  return `novel:bookmark:${workId}`;
}

export function ReadingPage({ workId }: { readonly workId?: string } = {}): ReactElement {
  const resolved = useResolvedWorkId(workId);
  const { notify } = useToast();
  const [chapters, setChapters] = useState<readonly ChapterItem[]>([]);
  const [loaded, setLoaded] = useState<readonly ManuscriptChapterView[]>([]);
  const [nextFromChapterNo, setNextFromChapterNo] = useState<number | null>(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [bookmark, setBookmark] = useState<number | null>(null);
  const [notes, setNotes] = useState<readonly NoteView[]>([]);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteChapter, setNoteChapter] = useState<ManuscriptChapterView | null>(null);
  const [noteText, setNoteText] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteError, setNoteError] = useState('');
  const [jumpTo, setJumpTo] = useState('');
  /** 目标章还没加载时先记着，等 loaded 渲染完再滚动定位。 */
  const [pendingJump, setPendingJump] = useState<number | null>(null);
  const [jumping, setJumping] = useState(false);
  const selectionRef = useRef('');
  /** 7.2 补漏：引文落在第几段（null = 跨段或未对上）。 */
  const paragraphRef = useRef<number | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  /**
   * `reset=true` 表示「从这一章重新开一页」，用于跳章/书签跳转；
   * 不重置时是「加载更多」的追加语义。两者不能混用，否则跳到第 500 章会
   * 把 500–519 追加到第 20 章之后，章序错乱且回不到前段。
   */
  const loadPage = useCallback(async (from: number | null, reset = false): Promise<void> => {
    if (resolved.id === '' || from === null) return;
    setLoading(true);
    setError('');
    try {
      const page = await api.getManuscript(resolved.id, { fromChapterNo: from, limit: PAGE_SIZE });
      setLoaded((current) => (reset || from <= 1 ? page.items : [...current, ...page.items]));
      setNextFromChapterNo(page.nextFromChapterNo);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '正文加载失败');
    } finally {
      setLoading(false);
    }
  }, [resolved.id]);

  /** 加载完成后再滚动：DOM 还没渲染出来时 querySelector 必然是 null。 */
  useEffect(() => {
    if (pendingJump === null || loading) return;
    const target = document.querySelector<HTMLElement>(`[data-chapter-no="${String(pendingJump)}"]`);
    if (target !== null) target.scrollIntoView({ block: 'start' });
    setPendingJump(null);
  }, [loaded, loading, pendingJump]);

  const goToChapter = useCallback((chapterNo: number): void => {
    const target = document.querySelector<HTMLElement>(`[data-chapter-no="${String(chapterNo)}"]`);
    if (target !== null) {
      target.scrollIntoView({ block: 'start' });
      return;
    }
    setPendingJump(chapterNo);
    setJumping(true);
    void loadPage(chapterNo, true).finally(() => setJumping(false));
  }, [loadPage]);

  useEffect(() => {
    if (resolved.id === '') return;
    setLoaded([]);
    setNextFromChapterNo(1);
    void loadPage(1);
    void api.listAllChapters(resolved.id).then(setChapters).catch(() => setChapters([]));
    const stored = Number(localStorage.getItem(bookmarkKey(resolved.id)) ?? '');
    setBookmark(Number.isInteger(stored) && stored > 0 ? stored : null);
    void api
      .listMaterials(resolved.id, { tags: [NOTE_TAG] })
      .then((page) => setNotes(page.items as unknown as NoteView[]))
      .catch(() => setNotes([]));
  }, [resolved.id, loadPage]);

  const saveBookmark = (chapterNo: number): void => {
    setBookmark(chapterNo);
    try {
      localStorage.setItem(bookmarkKey(resolved.id), String(chapterNo));
    } catch {
      // 隐私模式禁用存储：本次会话内仍然有效
    }
    notify('书签已记录', `下次打开通读模式会提示从第 ${String(chapterNo)} 章继续`);
  };

  const openNote = (chapter: ManuscriptChapterView): void => {
    setNoteChapter(chapter);
    setNoteText('');
    setNoteError('');
    const live = window.getSelection()?.toString().trim() ?? '';
    if (live !== '') selectionRef.current = live.slice(0, 300);
    paragraphRef.current = locateParagraph(chapter.body, selectionRef.current);
    setNoteOpen(true);
  };

  const saveNote = async (): Promise<void> => {
    if (resolved.id === '' || noteChapter === null) return;
    const body = [selectionRef.current, noteText.trim()].filter((item) => item !== '').join('\n\n');
    if (body === '') {
      setNoteError('写一句批注，或先在正文里选中要引用的句子');
      return;
    }
    setNoteBusy(true);
    setNoteError('');
    try {
      const created = await api.createMaterial(resolved.id, {
        kind: 'idea',
        title: `批注：第 ${String(noteChapter.chapterNo)} 章`,
        content: body,
        tags: [NOTE_TAG],
        source: {
          from: `第 ${String(noteChapter.chapterNo)} 章`,
          ...(paragraphRef.current === null ? {} : { paragraph: paragraphRef.current + 1 }),
        },
      });
      setNotes((current) => [created as unknown as NoteView, ...current]);
      setNoteOpen(false);
      selectionRef.current = '';
      paragraphRef.current = null;
      notify('批注已加入待办', '在右侧「通读批注」里处理，处理完删除即可');
    } catch (catchError) {
      setNoteError(catchError instanceof ApiError ? catchError.message : '批注保存失败');
    } finally {
      setNoteBusy(false);
    }
  };

  const removeNote = async (id: string): Promise<void> => {
    try {
      await api.deleteMaterial(id);
      setNotes((current) => current.filter((item) => item.id !== id));
    } catch (catchError) {
      notify('删除失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const jump = (): void => {
    const chapterNo = Number(jumpTo);
    if (!Number.isInteger(chapterNo) || chapterNo < 1) return;
    goToChapter(chapterNo);
  };

  const commands = useMemo(
    () => [
      {
        id: 'reading.bookmark',
        label: '在当前章留书签',
        hint: '记住读到哪一章',
        run: () => {
          const last = loaded[loaded.length - 1];
          if (last !== undefined) saveBookmark(last.chapterNo);
        },
      },
    ],
    [loaded],
  );
  usePageCommands(commands);

  if (resolved.id === '') {
    return (
      <Panel title="通读">
        {resolved.loading ? <Skeleton lines={4} label="正在确定当前作品" /> : <p className="muted">还没有作品。</p>}
      </Panel>
    );
  }

  return (
    <div className="reading-grid" data-testid="page-reading">
      <div
        className="reading-main"
        onMouseUp={() => {
          // 点按钮会丢选区：先把最后一次非空选择抓在 ref 里
          const selected = window.getSelection()?.toString().trim() ?? '';
          if (selected !== '') selectionRef.current = selected.slice(0, 300);
        }}
      >
        <header className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <div className="kicker">READ</div>
            <h1 style={{ margin: 0 }}>通读</h1>
          </div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <select aria-label="跳章" value={jumpTo} onChange={(event) => setJumpTo(event.target.value)}>
              <option value="">跳到…</option>
              {chapters.map((chapter) => (
                <option key={chapter.id} value={chapter.chapterNo}>
                  第 {chapter.chapterNo} 章 {chapter.title ?? ''}
                </option>
              ))}
            </select>
            <Button variant="ghost" onClick={jump} disabled={jumpTo === '' || jumping}>
              {jumping ? '跳转中…' : '跳转'}
            </Button>
            {bookmark === null ? null : (
              <Button variant="ghost" disabled={jumping} onClick={() => goToChapter(bookmark)}>
                回到书签（第 {bookmark} 章）
              </Button>
            )}
            <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/workspace`; }}>回工作台</Button>
          </div>
        </header>

        {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}

        {loaded.map((chapter) => (
          <article className="reading-chapter" key={chapter.chapterNo} data-chapter-no={chapter.chapterNo}>
            <header className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
              <h2>第 {chapter.chapterNo} 章 {chapter.title ?? '未命名'}</h2>
              <span className="muted mono">{chapter.wordCount} 字</span>
            </header>
            {chapter.body === '' ? (
              <p className="muted">这一章还没有正文。</p>
            ) : (
              chapter.body
                .split(/\r?\n+/u)
                .map((line) => line.trim())
                .filter((line) => line !== '')
                .map((paragraph, index) => <p key={`${String(chapter.chapterNo)}-${String(index)}`}>{paragraph}</p>)
            )}
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <Button size="sm" variant="ghost" onClick={() => openNote(chapter)}>写批注</Button>
              <Button size="sm" variant="ghost" onClick={() => saveBookmark(chapter.chapterNo)}>留书签</Button>
            </div>
          </article>
        ))}

        {loading ? <Skeleton lines={4} label="正在加载正文" /> : null}
        {!loading && nextFromChapterNo !== null ? (
          <Button onClick={() => void loadPage(nextFromChapterNo)}>加载更多（从第 {nextFromChapterNo} 章起）</Button>
        ) : null}
        {!loading && nextFromChapterNo === null ? (
          <p className="muted">
            {loaded.length === 0 ? '这本书还没有正文，先去工作台写一章吧。' : '已经到底了。'}
          </p>
        ) : null}
        <div ref={bottomRef} />
      </div>

      <aside className="reading-side">
        <Panel title={`通读批注（${String(notes.length)}）`}>
          {notes.length === 0 ? (
            <p className="muted">还没有批注。选中正文后点「写批注」，会作为待办收在这里。</p>
          ) : (
            <ul className="list-plain" aria-label="通读批注待办">
              {notes.map((note) => (
                <li key={note.id} data-testid="reading-note" style={{ display: 'block' }}>
                  <strong>{note.title ?? '批注'}</strong>
                  <div className="muted">
                    {note.source?.from ?? ''}
                    {typeof (note.source as { paragraph?: unknown } | null)?.paragraph === 'number'
                      ? ` · 第 ${String((note.source as { paragraph: number }).paragraph)} 段`
                      : ''}
                  </div>
                  <p style={{ whiteSpace: 'pre-wrap' }}>{note.content}</p>
                  <Button size="sm" variant="ghost" onClick={() => void removeNote(note.id)}>处理完，删除</Button>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </aside>

      <Dialog
        open={noteOpen}
        title={noteChapter === null ? '写批注' : `批注 · 第 ${String(noteChapter.chapterNo)} 章`}
        onClose={() => setNoteOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setNoteOpen(false)}>取消</Button>
            <Button variant="primary" onClick={() => void saveNote()} disabled={noteBusy}>
              {noteBusy ? '保存中…' : '保存为待办'}
            </Button>
          </>
        }
      >
        <div className="stack">
          {selectionRef.current === '' ? (
            <p className="muted">可以先在正文里选中一段再点「写批注」，选中的文字会自动带进来。</p>
          ) : (
            <blockquote className="muted" style={{ margin: 0 }}>{selectionRef.current}</blockquote>
          )}
          <textarea
            aria-label="批注内容"
            rows={4}
            value={noteText}
            onChange={(event) => setNoteText(event.target.value)}
            placeholder="要改什么、哪里不对、下一轮注意什么…"
          />
          {noteError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{noteError}</p> : null}
        </div>
      </Dialog>
    </div>
  );
}
