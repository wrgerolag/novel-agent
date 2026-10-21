'use strict';

import { useMemo, useState, type ReactElement } from 'react';
import { Button, Chip, Panel, Skeleton, StatStrip, Tabs, VirtualList } from '../components';
import { usePageCommands, useToast } from '../context';

const CHAPTERS = Array.from({ length: 2000 }, (_, index) => ({
  no: index + 1,
  title: `第${String(index + 1)}章 · ${['雨停之后', '匿名档案', '钟楼回声', '旧疤', '双重影子'][index % 5]}`,
}));

export function WorkspacePage(): ReactElement {
  const { notify } = useToast();
  const commands = useMemo(
    () => [
      { id: 'workspace.generate', label: '生成下一章', hint: '从当前章纲继续写作', run: () => notify('已加入生成队列', '第 13 章将在章边界开始生成') },
      { id: 'workspace.pause', label: '暂停任务', hint: '当前章完成后暂停', run: () => notify('已请求暂停', '将在当前章完成后暂停（≤5 秒不再发起新请求）') },
    ],
    [notify],
  );
  usePageCommands(commands);

  return (
    <div className="page" data-testid="page-workspace">
      <header className="page-header">
        <div>
          <div className="kicker">WORKSPACE</div>
          <h1>工作台 · 记忆档案馆</h1>
          <p>章节树（虚拟滚动）/ 编辑器 / 智能体面板三栏；成本常驻，检查点只在章边界。</p>
        </div>
        <div className="row">
          <Chip selected>自动档：大纲确认后全自动</Chip>
          <Button variant="primary" onClick={() => notify('已加入生成队列', '第 13 章将在章边界开始生成')}>生成下一章</Button>
        </div>
      </header>

      <div className="workspace-grid">
        <section className="workspace-col" aria-label="章节树">
          <Panel title="章节" actions={<span className="muted mono">2000</span>}>
            <VirtualList
              items={CHAPTERS}
              height={520}
              label="章节树（2000 章）"
              renderItem={(chapter) => (
                <span className="spread" style={{ width: '100%' }}>
                  <span>{chapter.title}</span>
                  {chapter.no === 12 ? <span className="muted">编辑中</span> : null}
                </span>
              )}
            />
          </Panel>
        </section>

        <section className="workspace-col" aria-label="编辑器">
          <Panel title="第 12 章 · 雨停之后" actions={<span className="muted mono">2846 字 · 已保存 10:41</span>}>
            <div className="editor-sheet">
              <p>雨是后半夜停的。林晚站在旧档案馆的门口，雨水沿着檐角滴落，在石阶上敲出细小的回声。</p>
              <p>她记得自己来过这里，却记不起上一次是什么时候。门内的灯没有亮，只有值班室的窗口浮着一层灰白。</p>
              <p>“你还是来了。”周沉的声音从阴影里传来。他手里拿着一只没有署名的档案袋。</p>
            </div>
          </Panel>
        </section>

        <section className="workspace-col" aria-label="智能体面板">
          <Panel title="智能体" actions={<Chip selected tone="green">写作中</Chip>}>
            <Tabs
              label="智能体面板"
              items={[
                { id: 'context', label: '上下文', content: <p>圣经 8 条 · 章纲 1 条 · 召回 6 条；预算 52%。</p> },
                { id: 'checks', label: '校验', content: <ul className="list-plain"><li><span>人物属性冲突</span><span>0</span></li><li><span>时间线冲突</span><span>1</span></li><li><span>伏笔未回收</span><span>2</span></li></ul> },
                { id: 'style', label: '文风', content: <p>句长 CV 0.52 · 对话 0.31 · 套话命中 0。</p> },
                { id: 'cost', label: '成本', content: <p className="mono">本章 ¥0.0286 · 累计 ¥18.60 / ¥80.00</p> },
              ]}
            />
          </Panel>
        </section>
      </div>
    </div>
  );
}

export function StatsPage(): ReactElement {
  const { notify } = useToast();
  const [loading, setLoading] = useState(false);
  const commands = useMemo(
    () => [
      {
        id: 'stats.refresh',
        label: '刷新统计',
        hint: '重新聚合用量与文风指标',
        run: () => {
          setLoading(true);
          setTimeout(() => {
            setLoading(false);
            notify('统计已刷新', '数据来自 usage_ledger / chapter_versions');
          }, 600);
        },
      },
    ],
    [notify],
  );
  usePageCommands(commands);

  return (
    <div className="page" data-testid="page-stats">
      <header className="page-header">
        <div>
          <div className="kicker">STATS</div>
          <h1>统计与成本</h1>
          <p>用量、成本、文风趋势与质量表；金额以微元存储，界面按元显示。</p>
        </div>
        <Button variant="ghost" onClick={() => { setLoading(true); setTimeout(() => { setLoading(false); notify('统计已刷新'); }, 600); }}>
          刷新
        </Button>
      </header>

      <StatStrip
        items={[
          { label: '总字数', value: '12.4 万', hint: '已采纳 12 章' },
          { label: '本月成本', value: '¥ 18.60', hint: '预算 23%' },
          { label: '平均章成本', value: '¥ 0.031', hint: '近 30 章' },
          { label: '缓存节省', value: '¥ 4.12', hint: '前缀命中 38%' },
        ]}
      />

      {loading ? (
        <Panel title="成本趋势"><Skeleton lines={4} height={22} label="正在加载统计" /></Panel>
      ) : (
        <Panel title="成本趋势（近 8 章）">
          <div className="bar-chart" role="img" aria-label="近 8 章成本柱状图，整体平稳">
            {[22, 34, 28, 41, 30, 36, 29, 32].map((value, index) => (
              <div key={index} className={`bar${index % 3 === 0 ? ' bar--green' : ''}`} style={{ height: `${String(value * 3)}px` }} />
            ))}
          </div>
        </Panel>
      )}

      <div className="grid grid--2">
        <Panel title="质量指标">
          <ul className="list-plain">
            <li><span>文风句长 CV</span><span className="mono">0.5684</span></li>
            <li><span>4-gram 重复率</span><span className="mono">0.0059</span></li>
            <li><span>未解决校验</span><span className="mono">3</span></li>
          </ul>
        </Panel>
        <Panel title="按角色成本">
          <ul className="list-plain">
            <li><span>主笔</span><span className="mono">¥ 14.20</span></li>
            <li><span>记忆官</span><span className="mono">¥ 2.80</span></li>
            <li><span>巡检</span><span className="mono">¥ 1.60</span></li>
          </ul>
        </Panel>
      </div>
    </div>
  );
}
