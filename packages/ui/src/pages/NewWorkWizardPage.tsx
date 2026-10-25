/**
 * 4 步新建向导（S1-UI-02）：
 * 1 基本信息 → 2 上传参考书（逐本解析进度/失败重试）→ 3 档案确认 → 4 需求澄清。
 */
'use strict';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { GENRE_TEMPLATES, genreTemplatePrompt, type GenreTemplate } from '@novel/shared-types';
import { api, ApiError, type ArchiveView, type RefItem } from '../api/client';
import { Button, Chip, Panel, Skeleton } from '../components';
import { useToast } from '../context';

const STEPS = ['基本信息', '上传参考书', '档案确认', '需求澄清'] as const;

/**
 * L5 清单版本的中文名。只给版本名、不给条数：条数由 prompt-kit 的
 * `L5_VARIANT_COUNTS` 单点定义，抄一份到 UI 迟早对不上。
 */
const L5_LABEL: Record<GenreTemplate['imitationStrength'], string> = {
  light: '基础版',
  medium: '标准版',
  heavy: '强化版',
};

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

export function NewWorkWizardPage(): ReactElement {
  const { notify } = useToast();
  const [step, setStep] = useState(1);
  const [workId, setWorkId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [title, setTitle] = useState('');
  const [genre, setGenre] = useState('悬疑');
  const [targetLength, setTargetLength] = useState('800000');
  const [templateId, setTemplateId] = useState('');
  const [templateSkipped, setTemplateSkipped] = useState(false);

  const [refs, setRefs] = useState<readonly RefItem[]>([]);
  const [refBusy, setRefBusy] = useState(false);
  const [refError, setRefError] = useState('');
  const [refSkipped, setRefSkipped] = useState(false);
  const archiveStarted = useRef(false);
  const [archive, setArchive] = useState<ArchiveView | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const [archiveErrorCode, setArchiveErrorCode] = useState('');
  const [ackChecked, setAckChecked] = useState(false);
  const [archiveSkipped, setArchiveSkipped] = useState(false);

  const [message, setMessage] = useState('');
  const [clarifyBusy, setClarifyBusy] = useState(false);
  const [clarifyError, setClarifyError] = useState('');
  const [questions, setQuestions] = useState<readonly string[]>([]);
  const [proposal, setProposal] = useState<Record<string, unknown> | null>(null);

  const template = useMemo(
    (): GenreTemplate | null => GENRE_TEMPLATES.find((item) => item.id === templateId) ?? null,
    [templateId],
  );

  /** 选模板只做预填，用户之后改任何字段都不受影响；不选就是跳过（不强制）。 */
  const applyTemplate = (id: string): void => {
    setTemplateId(id);
    const picked = GENRE_TEMPLATES.find((item) => item.id === id);
    if (picked === undefined) return;
    setGenre(picked.genre);
    setTargetLength(String(picked.lengthTarget));
    setMessage((current) => (current.trim() === '' ? genreTemplatePrompt(picked) : current));
    setTemplateSkipped(false);
  };

  const skipTemplate = (): void => {
    setTemplateId('');
    setTemplateSkipped(true);
  };

  const goStep1 = async (): Promise<void> => {
    setError('');
    if (title.trim() === '') {
      setError('请填写作品标题');
      return;
    }
    const parsedLength = targetLength.trim() === '' ? undefined : Number(targetLength);
    if (parsedLength !== undefined && (!Number.isInteger(parsedLength) || parsedLength <= 0)) {
      setError('目标篇幅必须是正整数');
      return;
    }
    setBusy(true);
    try {
      const created = await api.createWork({
        title: title.trim(),
        genre,
        ...(parsedLength === undefined ? {} : { targetLength: parsedLength }),
      });
      setWorkId(created.work.id);
      // 模板决定的 L5 版本要落到作品设置里，生成时才会按强度取对应负面清单档。
      if (template !== null) {
        await api.updateWorkSettings(created.work.id, { imitationStrength: template.imitationStrength });
      }
      setStep(2);
    } catch (catchError) {
      setError(messageOf(catchError, '创建作品失败'));
    } finally {
      setBusy(false);
    }
  };

  const refreshRefs = useCallback(async (): Promise<void> => {
    if (workId === '') return;
    try {
      const result = await api.listRefs(workId);
      setRefs(result.items);
    } catch {
      // 列表失败不阻断上传流程，逐本状态会在下一轮刷新
    }
  }, [workId]);

  useEffect(() => {
    if (step === 2) void refreshRefs();
  }, [step, refreshRefs]);

  const upload = async (files: FileList | null): Promise<void> => {
    if (files === null || files.length === 0) return;
    setRefBusy(true);
    setRefError('');
    try {
      for (const file of Array.from(files)) {
        const uploaded = await api.uploadRef(workId, file);
        await api.parseRef(workId, uploaded.refId);
      }
      await refreshRefs();
      const finalRefs = await api.waitForRefs(workId, { intervalMs: 400, timeoutMs: 30_000 });
      setRefs(finalRefs);
    } catch (catchError) {
      await refreshRefs();
      setRefError(messageOf(catchError, '参考书上传/解析失败'));
    } finally {
      setRefBusy(false);
    }
  };

  const retryFailed = async (): Promise<void> => {
    const failed = refs.filter((ref) => ref.status === 'failed');
    if (failed.length === 0) return;
    setRefBusy(true);
    setRefError('');
    try {
      for (const ref of failed) await api.parseRef(workId, ref.id);
      const finalRefs = await api.waitForRefs(workId, { intervalMs: 400, timeoutMs: 30_000 });
      setRefs(finalRefs);
    } catch (catchError) {
      setRefError(messageOf(catchError, '重试失败'));
    } finally {
      setRefBusy(false);
    }
  };

  const goStep2 = (): void => {
    setRefError('');
    const ready = refs.filter((ref) => ref.status === 'ready').length;
    if (ready === 0 && !refSkipped) {
      setRefError('至少需要一本解析成功的参考书，或选择跳过');
      return;
    }
    setStep(3);
  };

  const extractArchive = useCallback(async (): Promise<void> => {
    if (workId === '') return;
    setArchiveBusy(true);
    setArchiveError('');
    setArchiveErrorCode('');
    setArchive(null);
    try {
      const { taskId } = await api.startArchive(workId);
      const task = await api.waitForTask(taskId, { intervalMs: 300, timeoutMs: 30_000 });
      if (task.status !== 'completed') {
        throw new Error(task.errorCode ?? `档案抽取未完成（${task.status}）`);
      }
      const latest = await api.getLatestArchive(workId);
      setArchive(latest);
    } catch (catchError) {
      setArchiveError(messageOf(catchError, '档案抽取失败'));
      setArchiveErrorCode(catchError instanceof ApiError ? catchError.code : '');
    } finally {
      setArchiveBusy(false);
    }
  }, [workId]);

  const confirmExfiltration = async (): Promise<void> => {
    if (!ackChecked) {
      setArchiveError('请先勾选确认，再继续抽取档案');
      return;
    }
    setArchiveBusy(true);
    setArchiveError('');
    try {
      await api.updateSettings({ exfiltrationAck: true });
      archiveStarted.current = true;
      await extractArchive();
    } catch (catchError) {
      setArchiveError(messageOf(catchError, '出域确认失败'));
    } finally {
      setArchiveBusy(false);
    }
  };

  useEffect(() => {
    if (step !== 3 || workId === '' || archiveStarted.current) return;
    archiveStarted.current = true;
    void extractArchive();
  }, [step, workId, extractArchive]);

  const goStep3 = (): void => {
    setArchiveError('');
    if (archive === null && !archiveSkipped) {
      setArchiveError('档案尚未生成，可重试或选择跳过');
      return;
    }
    setStep(4);
  };

  const sendClarify = async (): Promise<void> => {
    setClarifyError('');
    if (message.trim() === '') {
      setClarifyError('请先描述你的创作需求');
      return;
    }
    setClarifyBusy(true);
    try {
      const result = await api.clarify(workId, [{ role: 'user', content: message.trim() }]);
      setQuestions(result.questions ?? []);
      setProposal(result.proposal ?? null);
    } catch (catchError) {
      setClarifyError(messageOf(catchError, '澄清请求失败'));
    } finally {
      setClarifyBusy(false);
    }
  };

  const finish = (): void => {
    setClarifyError('');
    if (questions.length === 0 && proposal === null) {
      setClarifyError('请先发送需求并得到澄清结果');
      return;
    }
    notify('作品已创建', `《${title.trim()}》初始化完成，可进入工作台`);
    window.location.hash = '#/works';
  };

  return (
    <div className="page" data-testid="page-new-work-wizard">
      <header className="page-header">
        <div>
          <div className="kicker">NEW WORK</div>
          <h1>新建作品</h1>
          <p>四步完成：基本信息 → 参考书解析 → 档案确认 → 需求澄清。</p>
        </div>
        <Button variant="ghost" onClick={() => { window.location.hash = '#/works'; }}>退出向导</Button>
      </header>

      <Panel title="进度">
        <ol className="list-plain" aria-label="新建作品步骤">
          {STEPS.map((label, index) => (
            <li key={label} aria-current={step === index + 1 ? 'step' : undefined}>
              <span>{index + 1}. {label}</span>
              <Chip selected={step === index + 1} tone={step > index + 1 ? 'green' : 'accent'}>
                {step > index + 1 ? '已完成' : step === index + 1 ? '进行中' : '待开始'}
              </Chip>
            </li>
          ))}
        </ol>
      </Panel>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}

      {step === 1 ? (
        <Panel title="1. 基本信息" actions={<Button variant="primary" onClick={() => void goStep1()} disabled={busy}>{busy ? '创建中…' : '下一步'}</Button>}>
          <div className="field">
            <label htmlFor="wizard-template">题材模板（可跳过，只作预填）</label>
            <div className="row">
              <select
                id="wizard-template"
                value={templateId}
                onChange={(event) => applyTemplate(event.target.value)}
              >
                <option value="">不使用模板</option>
                {GENRE_TEMPLATES.map((item) => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
              </select>
              <Button variant="ghost" onClick={skipTemplate} disabled={templateId === ''}>跳过模板</Button>
            </div>
            {template === null ? (
              <p className="muted" data-testid="template-state">
                {templateSkipped ? '已跳过模板：题材、视角、篇幅与 L5 负面清单版本都按你填的来。' : '未选模板：可直接填下面三项，或在第 4 步自己描述。'}
              </p>
            ) : (
              <p className="muted" data-testid="template-state">
                预填：{template.genre} · {template.pov} · {String(template.lengthTarget)} 字 ·
                L5 负面清单 {L5_LABEL[template.imitationStrength]}；雷区：{template.taboos}
              </p>
            )}
          </div>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="wizard-title">作品标题</label>
              <input id="wizard-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：记忆档案馆" />
            </div>
            <div className="field">
              <label htmlFor="wizard-genre">类型</label>
              <select id="wizard-genre" value={genre} onChange={(event) => setGenre(event.target.value)}>
                <option>悬疑</option><option>都市</option><option>科幻</option><option>历史</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="wizard-length">目标篇幅（字）</label>
              <input id="wizard-length" inputMode="numeric" value={targetLength} onChange={(event) => setTargetLength(event.target.value)} />
            </div>
          </div>
        </Panel>
      ) : null}

      {step === 2 ? (
        <Panel
          title="2. 上传参考书"
          actions={<Button variant="primary" onClick={goStep2} disabled={refBusy || refs.some((ref) => ref.status === 'parsing')}>下一步</Button>}
        >
          <div className="stack">
            <div className="field">
              <label htmlFor="wizard-ref-files">参考书文件（txt / docx / epub，可多选）</label>
              <input
                id="wizard-ref-files"
                data-testid="ref-file-input"
                type="file"
                multiple
                accept=".txt,.docx,.epub"
                onChange={(event) => void upload(event.target.files)}
                disabled={refBusy}
              />
            </div>
            {refBusy ? <p role="status">正在解析参考书，逐本更新进度…</p> : null}
            {refError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{refError}</p> : null}
            {refs.length === 0 ? (
              <div className="empty-state">
                <p>尚未上传参考书。解析失败可重试，也可以跳过。</p>
                <Button onClick={() => { setRefSkipped(true); setStep(3); }}>跳过参考书</Button>
              </div>
            ) : (
              <ul className="list-plain">
                {refs.map((ref) => (
                  <li key={ref.id}>
                    <span>
                      {ref.title}
                      <span className="book-meta"> · {ref.format.toUpperCase()} · {ref.chapterCount} 章 · {ref.wordCount} 字</span>
                      {ref.errorCode === null ? null : <span className="muted"> · {ref.errorCode}</span>}
                    </span>
                    <span className="row">
                      <Chip selected tone={ref.status === 'ready' ? 'green' : ref.status === 'failed' ? 'amber' : 'accent'}>
                        {ref.status === 'ready' ? '解析完成' : ref.status === 'failed' ? '解析失败' : ref.status === 'parsing' ? '解析中' : '排队中'}
                      </Chip>
                      {ref.status === 'failed' ? (
                        <Button size="sm" onClick={() => void retryFailed()} disabled={refBusy}>重试</Button>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="row">
              <Button variant="ghost" onClick={() => setStep(1)}>上一步</Button>
              <Button variant="ghost" onClick={() => { setRefSkipped(true); setStep(3); }}>跳过参考书</Button>
            </div>
          </div>
        </Panel>
      ) : null}

      {step === 3 ? (
        <Panel
          title="3. 档案确认"
          actions={<Button variant="primary" onClick={goStep3} disabled={archiveBusy}>下一步</Button>}
        >
          <div className="stack">
            {archiveBusy ? <Skeleton lines={3} height={22} label="正在抽取档案" /> : null}
            {archiveErrorCode === 'E_EXFIL_UNACKED' ? (
              <div className="stack">
                <p role="alert" style={{ color: 'var(--accent-ink)' }}>{archiveError}</p>
                <div className="field">
                  <label htmlFor="wizard-exfil-ack">
                    <input
                      id="wizard-exfil-ack"
                      type="checkbox"
                      checked={ackChecked}
                      onChange={(event) => setAckChecked(event.target.checked)}
                    />{' '}
                    我确认：参考书原文将发送至当前配置的模型服务商，用于抽取档案。
                  </label>
                </div>
                <div className="row">
                  <Button variant="primary" onClick={() => void confirmExfiltration()} disabled={!ackChecked || archiveBusy}>
                    确认并继续抽取
                  </Button>
                  <Button variant="ghost" onClick={() => { setArchiveSkipped(true); setStep(4); }}>跳过档案</Button>
                </div>
              </div>
            ) : archiveError !== '' ? (
              <div className="stack">
                <p role="alert" style={{ color: 'var(--accent-ink)' }}>{archiveError}</p>
                <div className="row">
                  <Button onClick={() => { archiveStarted.current = true; void extractArchive(); }}>重新抽取</Button>
                  <Button variant="ghost" onClick={() => { setArchiveSkipped(true); setStep(4); }}>跳过档案</Button>
                </div>
              </div>
            ) : null}
            {archive === null && !archiveBusy && archiveError === '' ? <p>等待档案抽取…</p> : null}
            {archive !== null ? (
              <div className="stack">
                <div className="row">
                  <Chip selected tone="green">档案 v{archive.version}</Chip>
                  <Chip selected>{archive.sourceKind === 'own_manuscript' ? '自有稿件' : '参考书'}</Chip>
                  <span className="muted">{archive.characters.length} 人物 · {archive.world.length} 条世界观</span>
                </div>
                <p>{archive.plotSummary ?? '暂无剧情摘要'}</p>
                <ul className="list-plain">
                  {archive.characters.slice(0, 6).map((character) => (
                    <li key={character.id}><span>{character.name}</span><span className="muted">{character.role ?? character.identity ?? ''}</span></li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="row">
              <Button variant="ghost" onClick={() => setStep(2)}>上一步</Button>
              {archive !== null ? <Button variant="ghost" onClick={() => { archiveStarted.current = true; void extractArchive(); }}>重新抽取</Button> : null}
            </div>
          </div>
        </Panel>
      ) : null}

      {step === 4 ? (
        <Panel title="4. 需求澄清" actions={<Button variant="primary" onClick={finish}>完成</Button>}>
          <div className="stack">
            <div className="field">
              <label htmlFor="wizard-message">描述你想写的故事</label>
              <textarea
                id="wizard-message"
                rows={4}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                placeholder="例如：一个档案员发现自己的记忆被人存档并篡改…"
              />
            </div>
            <div className="row">
              <Button onClick={() => void sendClarify()} disabled={clarifyBusy}>{clarifyBusy ? '发送中…' : '发送澄清'}</Button>
              <Button variant="ghost" onClick={() => setStep(3)}>上一步</Button>
            </div>
            {clarifyError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{clarifyError}</p> : null}
            {questions.length > 0 ? (
              <div>
                <h3>智能体还缺少这些信息</h3>
                <ol>{questions.map((question) => <li key={question}>{question}</li>)}</ol>
              </div>
            ) : null}
            {proposal !== null ? (
              <div>
                <h3>创作方案</h3>
                <ul className="list-plain">
                  {Object.entries(proposal).map(([key, value]) => (
                    <li key={key}><span>{key}</span><span>{String(value)}</span></li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </Panel>
      ) : null}
    </div>
  );
}
