'use strict';

import { useMemo, useState, type ReactElement } from 'react';
import { Button, Chip, Dialog, Panel, StatStrip } from '../components';
import { usePageCommands, useToast } from '../context';

const BOOKS = [
  { title: '记忆档案馆', genre: '悬疑', words: '12.4 万', progress: 62, status: 'writing', tone: 'accent' },
  { title: '北川来信', genre: '都市', words: '8.1 万', progress: 41, status: 'writing', tone: 'green' },
  { title: '雾中列车', genre: '科幻', words: '20.0 万', progress: 100, status: 'completed', tone: 'amber' },
] as const;

export function LibraryPage(): ReactElement {
  const { notify } = useToast();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [genre, setGenre] = useState('悬疑');
  const [filter, setFilter] = useState<'all' | 'writing' | 'completed'>('all');

  const commands = useMemo(
    () => [
      { id: 'library.new', label: '新建作品', hint: '打开新建作品对话框', run: () => setDialogOpen(true) },
    ],
    [],
  );
  usePageCommands(commands);
  const visible = BOOKS.filter((book) => filter === 'all' || book.status === filter);

  const create = (): void => {
    const name = title.trim();
    if (name === '') {
      notify('无法创建', '作品标题不能为空', 'error');
      return;
    }
    setDialogOpen(false);
    setTitle('');
    notify('作品已创建', `《${name}》已加入作品库（${genre}）`);
  };

  return (
    <div className="page" data-testid="page-library">
      <header className="page-header">
        <div>
          <div className="kicker">LIBRARY</div>
          <h1>作品库</h1>
          <p>所有作品、进度与最近活动。归档作品默认隐藏，可通过筛选恢复。</p>
        </div>
        <div className="row">
          <Button variant="ghost" onClick={() => notify('提示', '归档作品可在筛选器中恢复')}>归档说明</Button>
          <Button variant="primary" onClick={() => setDialogOpen(true)}>新建作品</Button>
        </div>
      </header>

      <StatStrip
        items={[
          { label: '进行中', value: 2, hint: '本周更新 3 章' },
          { label: '累计字数', value: '40.5 万', hint: '全部作品' },
          { label: '本月成本', value: '¥ 18.60', hint: '预算 ¥ 80.00' },
          { label: '待处理', value: 4, hint: '检查点 2 / 校验 2' },
        ]}
      />

      <div className="row" role="group" aria-label="作品筛选">
        <Chip selected={filter === 'all'} onClick={() => setFilter('all')}>全部</Chip>
        <Chip selected={filter === 'writing'} onClick={() => setFilter('writing')}>连载中</Chip>
        <Chip selected={filter === 'completed'} tone="green" onClick={() => setFilter('completed')}>已完结</Chip>
        <span className="muted">共 {visible.length} 部</span>
      </div>

      <div className="library-grid">
        {visible.map((book) => (
          <article className="book-card" key={book.title}>
            <div className={`book-spine${book.tone === 'accent' ? '' : ` book-spine--${book.tone}`}`} />
            <div style={{ flex: 1 }}>
              <div className="spread">
                <h2 className="book-title">{book.title}</h2>
                <Chip selected tone={book.status === 'completed' ? 'green' : 'accent'}>
                  {book.status === 'completed' ? '已完结' : '连载中'}
                </Chip>
              </div>
              <div className="book-meta">{book.genre} · {book.words}字</div>
              <div className="progress" aria-label={`进度 ${String(book.progress)}%`}>
                <div className="progress__bar" style={{ width: `${String(book.progress)}%` }} />
              </div>
              <div className="book-meta" style={{ marginTop: 4 }}>{book.progress}% · 上次编辑 2 小时前</div>
            </div>
          </article>
        ))}
      </div>

      <Panel title="最近活动" actions={<Button size="sm" variant="ghost">查看全部</Button>}>
        <ul className="list-plain">
          <li><span>《记忆档案馆》第 12 章生成完成</span><span className="muted">10:42</span></li>
          <li><span>《北川来信》大纲 L2 已确认</span><span className="muted">昨天</span></li>
          <li><span>《雾中列车》已导出 EPUB</span><span className="muted">昨天</span></li>
        </ul>
      </Panel>

      <Dialog
        open={dialogOpen}
        title="新建作品"
        onClose={() => setDialogOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialogOpen(false)}>取消</Button>
            <Button variant="primary" onClick={create}>创建作品</Button>
          </>
        }
      >
        <div className="stack">
          <div className="field">
            <label htmlFor="new-work-title">作品标题</label>
            <input
              id="new-work-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：记忆档案馆"
              autoFocus
            />
          </div>
          <div className="field">
            <label htmlFor="new-work-genre">类型</label>
            <select id="new-work-genre" value={genre} onChange={(event) => setGenre(event.target.value)}>
              <option>悬疑</option>
              <option>都市</option>
              <option>科幻</option>
              <option>历史</option>
            </select>
          </div>
          <p className="muted">创建后可继续上传参考书、抽取档案与生成大纲。</p>
        </div>
      </Dialog>
    </div>
  );
}
