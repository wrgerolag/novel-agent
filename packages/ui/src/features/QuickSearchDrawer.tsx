/**
 * 快捷检索抽屉 + 设定速查（S3-UI-01 / FR-19）。
 *
 * - 编辑器里选中一个词 → 打开抽屉即按该词检索，侧栏给出参考片段与设定条目；
 * - 插入的结果一定带来源标注，避免「抄了但不知道从哪来」；
 * - 设定速查保存走 #18，服务端复制新圣经版本，因此提示「仅对后续章节生效」——
 *   已生成章节的正文不会被回改。
 */
'use strict';

import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  api,
  ApiError,
  type BibleEntityKind,
  type RefItem,
  type SearchItemView,
} from '../api/client';
import { Button, Chip, Drawer, Skeleton } from '../components';
import { useToast } from '../context';

const KIND_LABEL: Record<string, string> = {
  ref: '参考书片段',
  bible: '设定条目',
  material: '素材',
};

const KIND_TONE: Record<string, 'accent' | 'green' | 'amber'> = {
  ref: 'accent',
  bible: 'green',
  material: 'amber',
};

/** 每类设定条目在速查卡里可直接编辑的那一个字段。 */
const ENTITY_FIELD: Record<string, { entity: BibleEntityKind; field: string; label: string }> = {
  bible_character: { entity: 'characters', field: 'traits', label: '人物特质' },
  bible_world: { entity: 'world', field: 'rule', label: '世界规则' },
  bible_timeline: { entity: 'timeline', field: 'event', label: '事件' },
};

/** 参考片段插入时带的来源标注：能定位到章就定位到章。 */
function sourceLabel(item: SearchItemView): string {
  if (item.kind === 'ref') {
    const chapterIdx = typeof item.source.chapterIdx === 'number' ? item.source.chapterIdx + 1 : null;
    return `参考书《${item.title}》${chapterIdx === null ? '' : `第 ${String(chapterIdx)} 章`}`;
  }
  return `${KIND_LABEL[item.kind] ?? item.kind}「${item.title}」`;
}

export function QuickSearchDrawer({
  open,
  seedQuery,
  workId,
  onClose,
  onInsert,
}: {
  readonly open: boolean;
  readonly seedQuery: string;
  /** 由页面传入当前作品 id：抽屉不自测 localStorage，否则从路由进来的页面会检索不到数据。 */
  readonly workId: string;
  readonly onClose: () => void;
  readonly onInsert: (text: string) => void;
}): ReactElement {
  const { notify } = useToast();
  const [query, setQuery] = useState(seedQuery);
  const [items, setItems] = useState<readonly SearchItemView[]>([]);
  const [degraded, setDegraded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searched, setSearched] = useState(false);
  const [editing, setEditing] = useState<{ id: string; value: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [refs, setRefs] = useState<readonly RefItem[]>([]);
  /** `''` = 全部参考书；否则只搜这一本。 */
  const [refFilter, setRefFilter] = useState('');
  const refFilterRef = useRef('');
  const lastSeed = useRef('');

  const run = useCallback(
    async (text: string, refId = refFilterRef.current): Promise<void> => {
      if (workId === '' || text.trim() === '') return;
      setLoading(true);
      setError('');
      try {
        const result = await api.searchWork(workId, text.trim(), {
          k: 12,
          ...(refId === '' ? {} : { refId }),
        });
        setItems(result.items);
        setDegraded(result.degraded);
        setSearched(true);
      } catch (catchError) {
        setError(catchError instanceof ApiError ? catchError.message : '检索失败');
      } finally {
        setLoading(false);
      }
    },
    [workId],
  );

  // 打开抽屉时按选区词自动检索一次；之后只在回车/按钮时再查，避免逐字符打接口。
  useEffect(() => {
    if (!open) {
      lastSeed.current = '';
      return;
    }
    setQuery(seedQuery);
    setEditing(null);
    if (seedQuery.trim() !== '' && seedQuery !== lastSeed.current) {
      lastSeed.current = seedQuery;
      void run(seedQuery);
    }
  }, [open, seedQuery, run]);

  useEffect(() => {
    if (!open || workId === '') return;
    setRefFilter('');
    refFilterRef.current = '';
    void api
      .listRefs(workId)
      .then((result) => setRefs(result.items))
      .catch(() => setRefs([]));
  }, [open, workId]);

  const insert = (item: SearchItemView): void => {
    onInsert(`${item.snippet}\n（来源：${sourceLabel(item)}）`);
    notify('已插入并标注来源', sourceLabel(item));
  };

  const saveEntity = async (item: SearchItemView): Promise<void> => {
    const field = ENTITY_FIELD[typeof item.source.knowledgeKind === 'string' ? item.source.knowledgeKind : ''];
    if (field === undefined || editing === null || editing.id !== item.id) return;
    setSaving(true);
    try {
      await api.updateBibleEntity(workId, field.entity, item.id, { [field.field]: editing.value });
      setEditing(null);
      // 保存后重新检索取服务端结果，不在本地拼接 snippet：新值可能不再命中当前关键词。
      await run(query);
      notify('设定已保存', '仅对后续章节生效：已写过的章节不会回改');
    } catch (catchError) {
      notify('保存失败', catchError instanceof ApiError ? catchError.message : '请稍后重试', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer open={open} title="快捷检索 · 设定速查" onClose={onClose}>
      <div className="stack">
        <div className="row">
          <input
            aria-label="检索词"
            value={query}
            placeholder="选中文本或输入关键词，如「玉佩」"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void run(query);
            }}
            style={{ flex: 1 }}
          />
          <Button size="sm" variant="primary" onClick={() => void run(query)} disabled={loading || query.trim() === ''}>
            检索
          </Button>
        </div>
        {refs.length === 0 ? null : (
          <div className="field">
            <label htmlFor="search-ref-filter">参考书</label>
            <select
              id="search-ref-filter"
              value={refFilter}
              onChange={(event) => {
                const value = event.target.value;
                refFilterRef.current = value;
                setRefFilter(value);
                if (query.trim() !== '') void run(query, value);
              }}
            >
              <option value="">全部参考书</option>
              {refs.map((ref) => (
                <option key={ref.id} value={ref.id}>
                  {ref.title}
                </option>
              ))}
            </select>
          </div>
        )}
        {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
        {degraded ? <p className="muted" data-testid="search-degraded">向量检索已降级，本次只按关键词匹配。</p> : null}
        {loading ? <Skeleton lines={4} label="正在检索" /> : null}
        {!loading && searched && items.length === 0 ? (
          <p className="muted" data-testid="search-empty">没有命中的参考片段或设定条目。</p>
        ) : null}
        {loading ? null : (
          <ul className="list-plain" aria-label="检索结果">
            {items.map((item) => {
              const field = ENTITY_FIELD[typeof item.source.knowledgeKind === 'string' ? item.source.knowledgeKind : ''];
              const isEditing = editing?.id === item.id;
              return (
                <li key={`${item.kind}-${item.id}`} data-testid="search-item" style={{ display: 'block' }}>
                  <div className="row">
                    <Chip selected tone={KIND_TONE[item.kind] ?? 'accent'}>{KIND_LABEL[item.kind] ?? item.kind}</Chip>
                    <strong>{item.title}</strong>
                    {item.score === null ? null : <span className="muted mono">{String(Math.round(item.score * 100) / 100)}</span>}
                  </div>
                  <p className="muted">{item.snippet}</p>
                  {field === undefined ? (
                    <Button size="sm" onClick={() => insert(item)}>插入并标注来源</Button>
                  ) : (
                    <div className="row">
                      {isEditing ? (
                        <>
                          <input
                            aria-label={`${field.label}编辑`}
                            value={editing?.value ?? ''}
                            onChange={(event) => setEditing({ id: item.id, value: event.target.value })}
                            style={{ flex: 1 }}
                          />
                          <Button size="sm" variant="primary" onClick={() => void saveEntity(item)} disabled={saving}>
                            {saving ? '保存中…' : '保存设定'}
                          </Button>
                        </>
                      ) : (
                        <Button size="sm" variant="ghost" onClick={() => setEditing({ id: item.id, value: item.snippet })}>
                          编辑{field.label}
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" onClick={() => insert(item)}>引用</Button>
                    </div>
                  )}
                  <p className="muted mono">来源：{sourceLabel(item)}</p>
                </li>
              );
            })}
          </ul>
        )}
        <p className="muted">设定条目保存后只影响后续生成的章节；已定稿章节不会被回改。</p>
      </div>
    </Drawer>
  );
}
