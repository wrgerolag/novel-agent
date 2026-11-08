'use strict';

import { useMemo, useState, type ReactElement } from 'react';
import {
  Button,
  Chip,
  COMPONENT_NAMES,
  Dialog,
  DiffView,
  Drawer,
  Panel,
  Progress,
  Rule,
  Skeleton,
  StatStrip,
  Tabs,
  VirtualList,
  componentSlug,
} from '../components';
import { useToast } from '../context';
import { titleFor } from '../navigation';

const DESCRIPTIONS: Record<string, string> = {
  Button: '主/次/幽灵/危险四种动作，统一焦点环。',
  Chip: '筛选与状态标签，支持 aria-pressed。',
  Panel: '带标题与操作的纸面容器。',
  Rule: '分隔线与小标题。',
  StatStrip: '并排指标条，成本/字数/进度共用。',
  Skeleton: '加载占位，尊重 reduced-motion。',
  Toast: '非阻塞反馈，role=status/alert。',
  Dialog: '模态对话框，Esc 关闭、焦点圈定。',
  Drawer: '右侧抽屉，检索/导入等场景。',
  Tabs: '页签，方向键切换并维护 ARIA 关系。',
  VirtualList: '固定行高虚拟滚动，2000 章不卡。',
  DiffView: '并排差异，原文/修订双列。',
  Progress: '唯一进度条：≤40 单位画章格，再多自动降级细条。',
};

export function ComponentsPage(): ReactElement {
  return (
    <div className="page" data-testid="page-components">
      <header className="page-header">
        <div>
          <div className="kicker">COMPONENTS</div>
          <h1>组件库</h1>
          <p>13 个基础组件各有独立示例页；所有颜色来自原型 token。</p>
        </div>
      </header>
      <div className="component-grid">
        {COMPONENT_NAMES.map((name) => (
          <a className="component-link" key={name} href={`#/components/${componentSlug(name)}`}>
            <strong>{name}</strong>
            <span>{DESCRIPTIONS[name]}</span>
          </a>
        ))}
      </div>
    </div>
  );
}

function DemoSection({ label, children }: { readonly label: string; readonly children: ReactElement }): ReactElement {
  return (
    <section className="demo-section">
      <div className="demo-label">{label}</div>
      {children}
    </section>
  );
}

export function ComponentDemoPage({ slug }: { readonly slug: string }): ReactElement {
  const { notify } = useToast();
  const name = COMPONENT_NAMES.find((item) => componentSlug(item) === slug);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [chipOn, setChipOn] = useState(true);
  const items = useMemo(() => Array.from({ length: 2000 }, (_, index) => `第 ${String(index + 1)} 章 · 雨停之后`), []);

  if (name === undefined) {
    return (
      <div className="page" data-testid="component-demo-not-found">
        <h1>组件示例不存在</h1>
        <p><a href="#/components">返回组件库</a></p>
      </div>
    );
  }

  const demos: Record<string, ReactElement> = {
    Button: (
      <div className="stack">
        <DemoSection label="变体">
          <div className="row">
            <Button variant="primary">确认生成</Button>
            <Button>保存草稿</Button>
            <Button variant="ghost">取消</Button>
            <Button variant="danger">删除作品</Button>
          </div>
        </DemoSection>
        <DemoSection label="尺寸与禁用"><div className="row"><Button size="sm">小号</Button><Button size="lg" disabled>禁用</Button></div></DemoSection>
      </div>
    ),
    Chip: (
      <div className="row">
        <Chip selected={chipOn} onClick={() => setChipOn((value) => !value)}>记忆</Chip>
        <Chip selected={!chipOn} tone="green" onClick={() => setChipOn((value) => !value)}>悬疑</Chip>
        <Chip tone="amber" selected>待确认</Chip>
      </div>
    ),
    Panel: (
      <Panel title="档案版本" actions={<Button size="sm">查看全部</Button>}>
        <p>Panel 提供标题、操作区与正文，页面不再重复写边框与阴影。</p>
      </Panel>
    ),
    Rule: <div><Rule label="第一幕" /><p>分隔线用于章节与信息组之间。</p></div>,
    StatStrip: (
      <StatStrip
        items={[
          { label: '字数', value: '12.4 万', hint: '已采纳 12 章' },
          { label: '成本', value: '¥ 18.60', hint: '预算 23%' },
          { label: '校验', value: 3, hint: '未处理' },
        ]}
      />
    ),
    Skeleton: <Skeleton lines={4} height={18} />,
    Toast: <Button onClick={() => notify('这是 Toast', '右下角非阻塞提示，15 秒后自动收起；错误使用 role=alert')}>显示 Toast</Button>,
    Dialog: (
      <>
        <Button onClick={() => setDialogOpen(true)}>打开 Dialog</Button>
        <Dialog
          open={dialogOpen}
          title="删除确认"
          onClose={() => setDialogOpen(false)}
          footer={<><Button variant="ghost" onClick={() => setDialogOpen(false)}>取消</Button><Button variant="danger" onClick={() => { setDialogOpen(false); notify('已取消'); }}>确认</Button></>}
        >
          <p>危险操作要二次确认；这是 Dialog 的焦点圈定示例。</p>
        </Dialog>
      </>
    ),
    Drawer: (
      <>
        <Button onClick={() => setDrawerOpen(true)}>打开 Drawer</Button>
        <Drawer open={drawerOpen} title="检索" onClose={() => setDrawerOpen(false)}>
          <div className="field"><label htmlFor="demo-search">关键词</label><input id="demo-search" defaultValue="记忆" /></div>
          <p style={{ marginTop: 12 }}>抽屉用于检索、任务中心与导入；Esc 关闭并归还焦点。</p>
        </Drawer>
      </>
    ),
    Tabs: (
      <Tabs
        label="示例页签"
        items={[
          { id: 'one', label: '上下文', content: <p>页签内容一。</p> },
          { id: 'two', label: '校验', content: <p>页签内容二。</p> },
          { id: 'three', label: '成本', content: <p>页签内容三。</p> },
        ]}
      />
    ),
    VirtualList: (
      <VirtualList
        items={items}
        height={240}
        label="2000 章虚拟列表"
        renderItem={(item) => item}
      />
    ),
    Progress: (
      <div className="stack">
        <DemoSection label="章格（≤40 单位）：执行中 · 已暂停 · 已完成">
          <div className="stack" style={{ gap: 12 }}>
            <Progress value={14} max={20} active label="批量生成进度" valueText="14/20 章，执行中" />
            <Progress value={68} max={200} tone="amber" label="档案抽取进度" valueText="68/200 章，已暂停" />
            <Progress value={12} max={12} tone="green" label="巡检进度" valueText="12/12 章，已完成" />
          </div>
        </DemoSection>
        <DemoSection label="细条（>40 单位自动降级）与未知总量">
          <div className="stack" style={{ gap: 12 }}>
            <Progress value={68} max={200} label="参考书重新解析进度" valueText="68/200 章" />
            <Progress value={0} max={0} label="大纲生成进度" />
          </div>
        </DemoSection>
        <DemoSection label="小号（顶栏/专注条）">
          <Progress value={7} max={10} size="sm" variant="line" label="本章字数进度" valueText="7/10 千字" />
        </DemoSection>
      </div>
    ),
    DiffView: (
      <DiffView
        leftTitle="原文"
        rightTitle="修订"
        rows={[
          { left: '雨落在瓦上。', right: '雨落在青瓦上，声音更密。', type: 'changed' },
          { left: '他沉默了。', right: '他沉默了。', type: 'same' },
          { left: '', right: '她把信折好，放回抽屉。', type: 'added' },
        ]}
      />
    ),
  };

  return (
    <div className="page" data-testid={`component-demo-${slug}`}>
      <header className="page-header">
        <div>
          <div className="kicker">COMPONENT</div>
          <h1>{titleFor({ page: 'components', segments: [slug] })}</h1>
          <p>{DESCRIPTIONS[name] ?? ''}</p>
        </div>
        <a href="#/components">← 返回组件库</a>
      </header>
      <Panel title="示例">
        {demos[name] ?? <p>示例暂无。</p>}
      </Panel>
    </div>
  );
}
