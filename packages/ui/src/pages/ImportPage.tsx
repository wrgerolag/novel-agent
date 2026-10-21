/**
 * 半成品导入页（S1-UI-02 / FR-12）：上传 → 解析/降级 → 手工调章 → 提交体检。
 */
'use strict';

import { useState, type ReactElement } from 'react';
import { api, ApiError, type ConsistencyIssue, type ImportChapter, type ImportView } from '../api/client';
import { Button, Chip, Panel, Skeleton, StatStrip } from '../components';
import { useToast } from '../context';

export function ImportPage(): ReactElement {
  const { notify } = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [record, setRecord] = useState<ImportView | null>(null);
  const [chapters, setChapters] = useState<readonly ImportChapter[]>([]);
  const [issues, setIssues] = useState<readonly ConsistencyIssue[]>([]);
  const [strategy, setStrategy] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '导入操作失败');
    } finally {
      setBusy(false);
    }
  };

  const uploadAndParse = (): Promise<void> =>
    run(async () => {
      if (file === null) throw new ApiError('E_VALIDATION', '请先选择旧稿文件', 400);
      const created = await api.createImport(file, title.trim() === '' ? undefined : title.trim());
      try {
        const parsed = await api.parseImport(created.importId);
        const detail = await api.getImport(created.importId);
        setRecord(detail);
        setChapters(detail.chapters);
        setStrategy(parsed.strategy);
        notify('解析完成', `识别 ${String(parsed.detectedChapters)} 章 / ${String(parsed.wordCount)} 字`);
      } catch (parseError) {
        // 解析失败也保留导入记录，页面可展示失败状态并重试
        const detail = await api.getImport(created.importId).catch(() => null);
        if (detail !== null) setRecord(detail);
        throw parseError;
      }
    });

  const retryParse = (): Promise<void> =>
    run(async () => {
      if (record === null) return;
      const parsed = await api.parseImport(record.id);
      const detail = await api.getImport(record.id);
      setRecord(detail);
      setChapters(detail.chapters);
      setStrategy(parsed.strategy);
    });

  const saveChapters = (): Promise<void> =>
    run(async () => {
      if (record === null) return;
      const updated = await api.updateImportChapters(record.id, chapters);
      setRecord(updated);
      setChapters(updated.chapters);
      notify('章节已保存', `共 ${String(updated.chapters.length)} 章`);
    });

  const commit = (): Promise<void> =>
    run(async () => {
      if (record === null) return;
      const result = await api.commitImport(record.id);
      const detail = await api.getImport(record.id);
      setRecord(detail);
      const list = await api.listIssues(result.workId);
      setIssues(list.items);
      notify('导入已提交', `${String(result.chapterCount)} 章已建档，体检发现 ${String(result.consistency.issues)} 处问题`);
    });

  return (
    <div className="page" data-testid="page-import">
      <header className="page-header">
        <div>
          <div className="kicker">IMPORT</div>
          <h1>导入旧稿</h1>
          <p>解析章节 → 手工调整 → 提交建档；无标题稿按 3000 字降级切分，提交后自动体检。</p>
        </div>
        <Button variant="ghost" onClick={() => { window.location.hash = '#/works'; }}>返回作品库</Button>
      </header>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}

      <Panel title="1. 选择文件" actions={<Button variant="primary" onClick={() => void uploadAndParse()} disabled={busy}>{busy ? '处理中…' : '上传并解析'}</Button>}>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="import-file">旧稿文件（txt / docx / epub）</label>
            <input
              id="import-file"
              data-testid="import-file-input"
              type="file"
              accept=".txt,.docx,.epub"
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
          </div>
          <div className="field">
            <label htmlFor="import-title">作品标题（可选）</label>
            <input id="import-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="默认使用文件名" />
          </div>
        </div>
      </Panel>

      {busy && record === null ? <Panel title="解析中"><Skeleton lines={3} height={22} label="正在解析旧稿" /></Panel> : null}

      {record !== null ? (
        <>
          <StatStrip
            items={[
              { label: '解析状态', value: record.status === 'ready' ? '完成' : record.status === 'failed' ? '失败' : record.status, hint: record.fileName },
              { label: '识别章节', value: record.detectedChapters, hint: strategy === 'char_count' ? '按 3000 字降级' : strategy === 'manual' ? '手工调整' : '按标题' },
              { label: '字数', value: record.wordCount, hint: '解析口径' },
            ]}
          />

          {strategy === 'char_count' ? (
            <p role="status" style={{ color: 'var(--amber)' }}>
              未识别到章节标题，已按每 3000 字降级切分；可在下方调整标题后保存。
            </p>
          ) : null}

          {record.status === 'failed' ? (
            <Panel title="解析失败" actions={<Button onClick={() => void retryParse()} disabled={busy}>重试解析</Button>}>
              <p role="alert">{record.errorCode ?? '解析失败'}</p>
            </Panel>
          ) : null}

          {record.status === 'ready' && record.committedAt === null ? (
            <Panel
              title="2. 章节确认"
              actions={
                <div className="row">
                  <Button onClick={() => void saveChapters()} disabled={busy}>保存章节</Button>
                  <Button variant="primary" onClick={() => void commit()} disabled={busy}>提交建档</Button>
                </div>
              }
            >
              <div className="stack" style={{ maxHeight: 420, overflow: 'auto' }}>
                {chapters.map((chapter, index) => (
                  <div className="field" key={chapter.no}>
                    <label htmlFor={`import-chapter-${String(chapter.no)}`}>第 {chapter.no} 章 · {chapter.wordCount} 字</label>
                    <input
                      id={`import-chapter-${String(chapter.no)}`}
                      value={chapter.title}
                      onChange={(event) => {
                        const next = [...chapters];
                        next[index] = { ...chapter, title: event.target.value };
                        setChapters(next);
                      }}
                    />
                  </div>
                ))}
              </div>
            </Panel>
          ) : null}

          {record.committedAt !== null ? (
            <Panel title="3. 体检结果" actions={<Button onClick={() => { window.location.hash = '#/works'; }}>打开作品库</Button>}>
              <div className="row">
                <Chip selected tone="green">已建档</Chip>
                <Chip selected tone={issues.length > 0 ? 'amber' : 'green'}>{issues.length} 处问题</Chip>
                <span className="muted">自有稿件档案（own_manuscript）已创建</span>
              </div>
              {issues.length === 0 ? <p>未发现确定性矛盾。</p> : (
                <ul className="list-plain">
                  {issues.map((issue) => (
                    <li key={issue.id}>
                      <span>{issue.dimension} · {issue.quote}</span>
                      <Chip selected tone="amber">{issue.severity}</Chip>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
