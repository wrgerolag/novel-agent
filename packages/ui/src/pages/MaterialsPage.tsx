/**
 * 灵感素材库（S3-UI-02 / FR-20）。
 *
 * 素材归属作品；可按标签检索；可从参考书检索结果一键摘录并保留来源。
 * 注入生成时优先级低于作品档案（预算见架构 §8.1 的 material 段，先被裁）。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  api,
  ApiError,
  type MaterialView,
  type SearchItemView,
} from '../api/client';
import { Button, Chip, Panel, Skeleton , Badge } from '../components';
import { useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';

const KIND_LABEL: Record<MaterialView['kind'], string> = {
  snippet: '片段',
  synopsis: '梗概',
  idea: '点子',
  excerpt: '摘录',
};

const KINDS: readonly MaterialView['kind'][] = ['snippet', 'synopsis', 'idea', 'excerpt'];

function parseTags(raw: string): string[] {
  return [...new Set(raw.split(/[,，、]/u).map((tag) => tag.trim()).filter((tag) => tag !== ''))];
}

interface FormState {
  readonly kind: MaterialView['kind'];
  readonly title: string;
  readonly content: string;
  readonly tagText: string;
}

const EMPTY_FORM: FormState = { kind: 'idea', title: '', content: '', tagText: '' };

export function MaterialsPage({ workId }: { readonly workId?: string } = {}): ReactElement {
  const resolved = useResolvedWorkId(workId);
  const { notify } = useToast();
  const [items, setItems] = useState<readonly MaterialView[]>([]);
  const [selectedTags, setSelectedTags] = useState<readonly string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [excerptQuery, setExcerptQuery] = useState('');
  const [excerptHits, setExcerptHits] = useState<readonly SearchItemView[]>([]);
  const [excerptLoading, setExcerptLoading] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    if (resolved.id === '') return;
    setLoading(true);
    try {
      const page = await api.listMaterials(resolved.id, selectedTags.length === 0 ? {} : { tags: selectedTags });
      setItems(page.items);
      setError('');
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '素材读取失败');
    } finally {
      setLoading(false);
    }
  }, [resolved.id, selectedTags]);

  useEffect(() => {
    void load();
  }, [load]);

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [items]);

  const submit = async (): Promise<void> => {
    if (resolved.id === '' || form.content.trim() === '') {
      notify('内容不能为空', '先写一条素材正文再保存', 'error');
      return;
    }
    setSaving(true);
    try {
      await api.createMaterial(resolved.id, {
        kind: form.kind,
        content: form.content.trim(),
        tags: parseTags(form.tagText),
        ...(form.title.trim() === '' ? {} : { title: form.title.trim() }),
      });
      setForm(EMPTY_FORM);
      await load();
      notify('素材已保存', '注入生成时优先级低于作品档案');
    } catch (catchError) {
      notify('保存失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    } finally {
      setSaving(false);
    }
  };

  const searchExcerpts = async (): Promise<void> => {
    if (resolved.id === '' || excerptQuery.trim() === '') return;
    setExcerptLoading(true);
    try {
      const result = await api.searchWork(resolved.id, excerptQuery.trim(), { kinds: ['ref'], k: 8 });
      setExcerptHits(result.items);
    } catch (catchError) {
      notify('参考书检索失败', catchError instanceof ApiError ? catchError.message : '请确认已上传并解析参考书', 'error');
    } finally {
      setExcerptLoading(false);
    }
  };

  const excerptToMaterial = async (hit: SearchItemView): Promise<void> => {
    const chapterIdx = typeof hit.source.chapterIdx === 'number' ? hit.source.chapterIdx + 1 : null;
    const from = `参考书《${hit.title}》${chapterIdx === null ? '' : `第 ${String(chapterIdx)} 章`}`;
    try {
      await api.createMaterial(resolved.id, {
        kind: 'excerpt',
        title: hit.title,
        content: hit.snippet,
        tags: ['摘录'],
        source: {
          from,
          ...(typeof hit.source.refId === 'string' ? { refId: hit.source.refId } : {}),
        },
      });
      await load();
      notify('已摘录为素材', `来源：${from}`);
    } catch (catchError) {
      notify('摘录失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  const remove = async (id: string): Promise<void> => {
    try {
      await api.deleteMaterial(id);
      await load();
      notify('素材已删除', '回收站不做保留，删除即从后续生成中移除');
    } catch (catchError) {
      notify('删除失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    }
  };

  /**
   * 复制到剪贴板：素材页没有编辑器，拿不到「当前章 / 光标位置」，
   * 所以这里只做复制；真正的「插入到光标处」在工作台的「素材库」抽屉里完成。
   */
  const copy = async (item: MaterialView): Promise<void> => {
    try {
      await navigator.clipboard.writeText(item.content);
      notify('已复制素材', '粘贴到正文即可；要带来源请用工作台的「素材库」插入');
    } catch {
      notify('复制失败', '浏览器未授权剪贴板权限，请手动选中文字复制', 'error');
    }
  };

  return (
    <div className="page" data-testid="page-materials">
      <header className="page-header">
        <div>
          <div className="kicker">MATERIALS</div>
          <h1>灵感素材库</h1>
          <p>素材归属作品，可按标签检索；注入生成时优先级低于作品档案。</p>
        </div>
        <div className="row">
          <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${resolved.id}/workspace`; }}>回工作台</Button>
        </div>
      </header>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}

      <div className="materials-grid">
        <section className="workspace-col" aria-label="素材清单">
          <Panel title="素材" actions={<span className="muted mono">{String(items.length)}</span>}>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <span className="muted">标签</span>
              {allTags.length === 0 ? <span className="muted">（还没有带标签的素材）</span> : null}
              {allTags.map(([tag, count]) => (
                <Chip
                  key={tag}
                  aria-label={`按标签 ${tag} 筛选，共 ${String(count)} 条`}
                  selected={selectedTags.includes(tag)}
                  onClick={() => setSelectedTags((current) => current.includes(tag)
                    ? current.filter((item) => item !== tag)
                    : [...current, tag])}
                >
                  {tag} {String(count)}
                </Chip>
              ))}
              {selectedTags.length > 0 ? (
                <Button size="sm" variant="ghost" onClick={() => setSelectedTags([])}>清空筛选</Button>
              ) : null}
            </div>
            {selectedTags.length > 0 ? (
              <p className="muted" data-testid="active-tag-filter">按标签筛选：{selectedTags.join('、')}</p>
            ) : null}
            {loading ? <Skeleton lines={4} label="正在加载素材" /> : null}
            {!loading && items.length === 0 ? (
              <p className="muted" data-testid="materials-empty">没有符合条件的素材。在正文里选中一段点「存素材」，或清掉标签筛选再试。</p>
            ) : null}
            <ul className="list-plain" aria-label="素材列表">
              {loading ? null : items.map((item) => (
                <li key={item.id} data-testid="material-item" style={{ display: 'block' }}>
                  <div className="row">
                    <Badge tone={item.kind === 'excerpt' ? 'amber' : 'green'}>{KIND_LABEL[item.kind]}</Badge>
                    <strong>{item.title ?? item.content.slice(0, 16)}</strong>
                    <Button size="sm" variant="ghost" onClick={() => void copy(item)}>复制</Button>
                    <Button size="sm" variant="ghost" onClick={() => void remove(item.id)}>删除</Button>
                  </div>
                  <p>{item.content}</p>
                  <p className="muted">
                    {item.tags.length === 0 ? '无标签' : item.tags.join('、')}
                    {item.source?.from === undefined ? '' : ` · 来源：${item.source.from}`}
                  </p>
                </li>
              ))}
            </ul>
          </Panel>
        </section>

        <section className="workspace-col" aria-label="新增素材">
          <Panel title="新增素材">
            <div className="field">
              <label htmlFor="material-kind">类型</label>
              <select
                id="material-kind"
                value={form.kind}
                onChange={(event) => setForm((current) => ({ ...current, kind: event.target.value as MaterialView['kind'] }))}
              >
                {KINDS.map((kind) => <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="material-title">标题</label>
              <input
                id="material-title"
                value={form.title}
                onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))}
              />
            </div>
            <div className="field">
              <label htmlFor="material-content">内容</label>
              <textarea
                id="material-content"
                rows={3}
                value={form.content}
                onChange={(event) => setForm((current) => ({ ...current, content: event.target.value }))}
              />
            </div>
            <div className="field">
              <label htmlFor="material-tags">标签（逗号分隔）</label>
              <input
                id="material-tags"
                value={form.tagText}
                placeholder="道具、开场"
                onChange={(event) => setForm((current) => ({ ...current, tagText: event.target.value }))}
              />
            </div>
            <Button variant="primary" onClick={() => void submit()} disabled={saving || resolved.id === ''}>
              {saving ? '保存中…' : '保存素材'}
            </Button>
          </Panel>

          <Panel title="从参考书摘录">
            <div className="row">
              <input
                aria-label="参考书检索词"
                value={excerptQuery}
                placeholder="如「玉佩」"
                onChange={(event) => setExcerptQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void searchExcerpts();
                }}
                style={{ flex: 1 }}
              />
              <Button size="sm" onClick={() => void searchExcerpts()} disabled={excerptLoading || excerptQuery.trim() === ''}>
                检索
              </Button>
            </div>
            {excerptLoading ? <Skeleton lines={2} label="正在检索参考书" /> : null}
            {!excerptLoading && excerptHits.length === 0 ? (
              <p className="muted" data-testid="excerpt-empty">检索后点「摘录为素材」，会把来源一并记下。</p>
            ) : null}
            <ul className="list-plain" aria-label="参考书命中">
              {excerptHits.map((hit, index) => {
                const chapterIdx = typeof hit.source.chapterIdx === 'number' ? hit.source.chapterIdx + 1 : null;
                return (
                  <li key={`${hit.id}-${String(index)}`} data-testid="excerpt-item" style={{ display: 'block' }}>
                    <p>{hit.snippet}</p>
                    <p className="muted mono">
                      《{hit.title}》{chapterIdx === null ? '' : ` 第 ${String(chapterIdx)} 章`}
                    </p>
                    <Button size="sm" variant="ghost" onClick={() => void excerptToMaterial(hit)}>摘录为素材</Button>
                  </li>
                );
              })}
            </ul>
            <p className="muted">摘录只截取检索返回的片段（≤200 字），来源标注到章。</p>
          </Panel>
        </section>
      </div>
    </div>
  );
}
