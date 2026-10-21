'use strict';

import { useMemo, useState, type ReactElement } from 'react';
import { Button, Panel, Skeleton, StatStrip } from '../components';
import { usePageCommands, useToast } from '../context';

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
