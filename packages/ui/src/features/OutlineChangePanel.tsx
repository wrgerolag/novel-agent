/**
 * 改纲待确认面板（契约 §6.3 #44 / PRD FR-06.4）。
 *
 * FR-06.4 的链路是「智能体提议 → **用户确认** → 更新后续章纲 → 继续」，
 * 中间那一步没有界面就等于契约没实现。这里只承担确认这一件事：
 * 提案由服务端写入，面板不创建。
 *
 * 三个按钮的差别是真的，不是文案：
 * · 采纳全部 —— 受影响区间整段换成提案内容（提案比区间短就是删章）；
 * · 部分采纳 —— 只覆盖勾选的那几章，区间内没勾的**保持原样**；
 * · 驳回 —— 章纲一个字不动，只记状态。
 * 所以「部分采纳」必须能逐章勾，否则它和「采纳全部」就没有区别了。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { api, type OutlineChangeChapterView, type OutlineChangeView } from '../api/client';
import { Button, Chip, Panel } from '../components';
import { useToast } from '../context';

function hookOf(chapter: OutlineChangeChapterView): string {
  return chapter.hook ?? '—';
}

/** 提案里出现的章号并集，用来做「原 → 新」的逐章对照。 */
function chapterNumbers(proposal: OutlineChangeView): number[] {
  const nos = new Set<number>();
  for (const chapter of proposal.original) nos.add(chapter.chapterNo);
  for (const chapter of proposal.proposed) nos.add(chapter.chapterNo);
  return [...nos].sort((left, right) => left - right);
}

export function OutlineChangePanel({
  workId,
  onDecided,
}: {
  readonly workId: string;
  readonly onDecided?: () => void;
}): ReactElement | null {
  const { notify } = useToast();
  const [proposals, setProposals] = useState<readonly OutlineChangeView[]>([]);
  /** 记「被取消勾选的章号」而不是「勾选了的」：默认全勾，取消几章才叫部分采纳。 */
  const [excluded, setExcluded] = useState<Record<string, readonly number[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (): Promise<void> => {
    if (workId === '') return;
    try {
      const result = await api.listOutlineChanges(workId, 'pending');
      setProposals(result.items);
    } catch {
      // 没有待确认提案与「服务未就绪」在这里给作者的动作一样（什么都不用做），
      // 所以不弹错、只清空；真出问题时上层的大纲加载会报。
      setProposals([]);
    }
  }, [workId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (workId === '') return null;
  if (proposals.length === 0) return null;

  const decide = async (
    proposal: OutlineChangeView,
    decision: 'accept' | 'partial' | 'reject',
  ): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      const skipped = excluded[proposal.id] ?? [];
      const applied =
        decision === 'partial'
          ? proposal.proposed.filter((row) => !skipped.includes(row.chapterNo))
          : undefined;
      if (decision === 'partial' && (applied?.length ?? 0) === 0) {
        setError('部分采纳至少要留一章——一章都不留等于驳回，请直说。');
        setBusy(false);
        return;
      }
      await api.decideOutlineChange(proposal.id, decision, applied);
      notify(
        decision === 'accept' ? '改纲已采纳' : decision === 'partial' ? '改纲已部分采纳' : '改纲已驳回',
        decision === 'reject' ? '章纲未改动' : '已产出一版新的 L2 章纲（草稿态，需再确认才能进创作）',
      );
      await load();
      onDecided?.();
    } catch (catchError) {
      // 409 是这条链路最该被看见的错：基线漂移说明提案生成之后有人又改过纲，
      // 此时覆盖别人的编辑才是真事故，界面要把这件事说清楚。
      setError(
        catchError instanceof Error && catchError.message.includes('基线')
          ? `${catchError.message}`
          : `裁决失败：${catchError instanceof Error ? catchError.message : '未知错误'}`,
      );
    } finally {
      setBusy(false);
    }
  };

  const toggle = (proposalId: string, chapterNo: number, on: boolean): void => {
    const current = excluded[proposalId] ?? [];
    setExcluded({
      ...excluded,
      [proposalId]: on ? current.filter((item) => item !== chapterNo) : [...current, chapterNo],
    });
  };

  return (
    <Panel
      title="改纲待确认"
      actions={<Chip selected tone="amber">{`${String(proposals.length)} 条提案`}</Chip>}
    >
      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
      <div className="stack">
        {proposals.map((proposal) => {
          const skipped = excluded[proposal.id] ?? [];
          const chosenCount = proposal.proposed.filter((row) => !skipped.includes(row.chapterNo)).length;
          return (
            <section
              key={proposal.id}
              data-testid="outline-change"
              aria-label={`第 ${String(proposal.affectedFromChapter)} 至 ${String(proposal.affectedToChapter)} 章的改纲提案`}
              className="stack"
            >
              <p className="muted">
                写到第 {proposal.proposedAtChapter ?? '—'} 章时提出，影响第 {String(proposal.affectedFromChapter)}–
                {String(proposal.affectedToChapter)} 章。未确认前章纲不会改动。
              </p>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <caption className="visually-hidden">改纲对照</caption>
                <thead>
                  <tr>
                    <th scope="col" style={{ textAlign: 'left' }}>章</th>
                    <th scope="col" style={{ textAlign: 'left' }}>现钩子</th>
                    <th scope="col" style={{ textAlign: 'left' }}>提案钩子</th>
                    <th scope="col" style={{ textAlign: 'left' }}>采纳</th>
                  </tr>
                </thead>
                <tbody>
                  {chapterNumbers(proposal).map((chapterNo) => {
                    const before = proposal.original.find((row) => row.chapterNo === chapterNo);
                    const after = proposal.proposed.find((row) => row.chapterNo === chapterNo);
                    return (
                      <tr key={chapterNo}>
                        <td>{chapterNo}</td>
                        <td>{before === undefined ? '（新增）' : hookOf(before)}</td>
                        <td>{after === undefined ? '（提案删除）' : hookOf(after)}</td>
                        <td>
                          {after === undefined ? '—' : (
                            <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                              <input
                                type="checkbox"
                                aria-label={`采纳第 ${String(chapterNo)} 章`}
                                checked={!skipped.includes(chapterNo)}
                                disabled={busy}
                                onChange={(event) => toggle(proposal.id, chapterNo, event.target.checked)}
                              />
                            </label>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="row">
                <Button variant="primary" disabled={busy} onClick={() => void decide(proposal, 'accept')}>
                  采纳全部
                </Button>
                <Button
                  disabled={busy || chosenCount === 0 || chosenCount === proposal.proposed.length}
                  onClick={() => void decide(proposal, 'partial')}
                >
                  部分采纳（留 {String(chosenCount)}/{String(proposal.proposed.length)}）
                </Button>
                <Button disabled={busy} onClick={() => void decide(proposal, 'reject')}>
                  驳回
                </Button>
              </div>
            </section>
          );
        })}
      </div>
    </Panel>
  );
}
