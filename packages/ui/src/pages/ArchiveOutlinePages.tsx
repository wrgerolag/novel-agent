'use strict';

import { useMemo, useState, type ReactElement } from 'react';
import { Button, Chip, DiffView, Drawer, Panel, StatStrip, Tabs } from '../components';
import { usePageCommands, useToast } from '../context';

export function ArchivePage(): ReactElement {
  const { notify } = useToast();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [name, setName] = useState('林晚');
  const [identity, setIdentity] = useState('记忆档案馆员');
  const commands = useMemo(
    () => [{ id: 'archive.edit', label: '编辑人物设定', hint: '打开人物编辑抽屉', run: () => setDrawerOpen(true) }],
    [],
  );
  usePageCommands(commands);

  return (
    <div className="page" data-testid="page-archive">
      <header className="page-header">
        <div>
          <div className="kicker">ARCHIVE</div>
          <h1>档案</h1>
          <p>四类档案与参考书分开存放；保存新版本只对后续章节生效。</p>
        </div>
        <Button variant="primary" onClick={() => setDrawerOpen(true)}>编辑人物</Button>
      </header>

      <StatStrip
        items={[
          { label: '主要人物', value: 8, hint: '抽样 30 人待补' },
          { label: '关系', value: 17, hint: '准确率观察中' },
          { label: '世界观规则', value: 5, hint: '2 条禁忌' },
          { label: '档案版本', value: 'v3', hint: '最近更新 10:12' },
        ]}
      />

      <Panel title="档案分栏">
        <Tabs
          label="档案分类"
          items={[
            {
              id: 'plot',
              label: '剧情',
              content: (
                <div className="stack">
                  <p>档案员林晚收到一封没有署名的旧信，信上的字迹属于十年前的自己。</p>
                  <ul className="list-plain">
                    <li><span>主线：追查记忆档案馆的存档篡改</span><span className="muted">第 1 卷</span></li>
                    <li><span>暗线：周沉的身份与失踪档案</span><span className="muted">第 1–2 卷</span></li>
                  </ul>
                </div>
              ),
            },
            {
              id: 'characters',
              label: '人物',
              content: (
                <div className="grid grid--2">
                  {[
                    { name: '林晚', role: '主角', identity: '记忆档案馆员', trait: '冷静、执拗' },
                    { name: '周沉', role: '关键配角', identity: '修复师', trait: '寡言、手上有旧疤' },
                    { name: '许棠', role: '对手', identity: '档案局调查员', trait: '礼貌而危险' },
                    { name: '老钟', role: '线人', identity: '钟楼守夜人', trait: '只在下雨时出现' },
                  ].map((person) => (
                    <article className="person-card" key={person.name}>
                      <h3>{person.name}</h3>
                      <div className="row" style={{ margin: '6px 0' }}>
                        <Chip selected>{person.role}</Chip>
                        <span className="muted">{person.identity}</span>
                      </div>
                      <p>{person.trait}</p>
                    </article>
                  ))}
                </div>
              ),
            },
            {
              id: 'world',
              label: '世界观',
              content: (
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <caption className="visually-hidden">世界观规则与禁忌</caption>
                  <thead>
                    <tr><th scope="col" style={{ textAlign: 'left' }}>规则</th><th scope="col" style={{ textAlign: 'left' }}>禁忌</th></tr>
                  </thead>
                  <tbody>
                    <tr><td>记忆可以实体化存档</td><td>不可读取未授权档案</td></tr>
                    <tr><td>档案篡改会留下双重影子</td><td>不可在钟楼内说谎</td></tr>
                  </tbody>
                </table>
              ),
            },
            {
              id: 'style',
              label: '文风',
              content: (
                <ul className="list-plain">
                  <li><span>句长 CV</span><span className="mono">0.5684</span></li>
                  <li><span>对话占比</span><span className="mono">0.0827</span></li>
                  <li><span>4-gram 重复率</span><span className="mono">0.0059</span></li>
                </ul>
              ),
            },
            {
              id: 'refs',
              label: '参考书',
              content: <p>已导入 3 本参考书，解析完成 3/3；检索索引 HNSW 可用。</p>,
            },
          ]}
        />
      </Panel>

      <Drawer open={drawerOpen} title="编辑人物设定" onClose={() => setDrawerOpen(false)}>
        <div className="stack">
          <div className="field">
            <label htmlFor="character-name">姓名</label>
            <input id="character-name" value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="character-identity">身份</label>
            <input id="character-identity" value={identity} onChange={(event) => setIdentity(event.target.value)} />
          </div>
          <p className="muted">保存后生成档案新版本，只对后续章节生效。</p>
          <div className="row">
            <Button variant="primary" onClick={() => { setDrawerOpen(false); notify('档案已保存', `${name}（${identity}）已生成新版本`); }}>
              保存新版本
            </Button>
            <Button variant="ghost" onClick={() => setDrawerOpen(false)}>取消</Button>
          </div>
        </div>
      </Drawer>
    </div>
  );
}

const L0_FIELDS = [
  ['题材', '悬疑'],
  ['主题', '记忆与身份'],
  ['核心冲突', '追查被机构篡改的记忆'],
  ['结局方向', '保留残缺的真实'],
  ['叙事视角', '第三人称限知'],
  ['节奏基调', '冷静克制，慢热'],
  ['篇幅目标', '80 万字'],
  ['主要人物', '林晚、周沉、许棠'],
  ['世界观钩子', '记忆可以实体化存档'],
  ['卖点', '档案员视角的悬疑'],
] as const;

export function OutlinePage(): ReactElement {
  const { notify } = useToast();
  const commands = useMemo(
    () => [{ id: 'outline.confirm', label: '确认当前大纲', hint: 'L2 确认后才可进入创作', run: () => notify('大纲已确认', 'L2 章纲已确认，可进入工作台') }],
    [notify],
  );
  usePageCommands(commands);

  return (
    <div className="page" data-testid="page-outline">
      <header className="page-header">
        <div>
          <div className="kicker">OUTLINE</div>
          <h1>大纲</h1>
          <p>L0 总纲 → L1 卷纲 → L2 章纲；改上级会使下级失效，确认前不能进入创作。</p>
        </div>
        <div className="row">
          <Button variant="ghost">重生成</Button>
          <Button variant="primary" onClick={() => notify('大纲已确认', 'L2 章纲已确认，可进入工作台')}>确认 L2</Button>
        </div>
      </header>

      <Panel title="L0 总纲 · 十字段">
        <div className="form-grid">
          {L0_FIELDS.map(([label, value]) => (
            <div className="field" key={label}>
              <label htmlFor={`l0-${label}`}>{label}</label>
              <input id={`l0-${label}`} defaultValue={value} />
            </div>
          ))}
        </div>
      </Panel>

      <div className="grid grid--2">
        <Panel title="卷纲 L1" actions={<Chip selected>已确认</Chip>}>
          <ul className="list-plain">
            <li><span>第一卷 · 雨停之后</span><span className="muted">3–6 事件</span></li>
            <li><span>第二卷 · 双重影子</span><span className="muted">待确认</span></li>
          </ul>
        </Panel>
        <Panel title="章纲 L2" actions={<Chip selected tone="amber">待确认</Chip>}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <caption className="visually-hidden">章纲列表</caption>
            <thead><tr><th scope="col" style={{ textAlign: 'left' }}>章</th><th scope="col" style={{ textAlign: 'left' }}>事件</th><th scope="col" style={{ textAlign: 'left' }}>钩子</th></tr></thead>
            <tbody>
              <tr><td>1</td><td>匿名档案出现</td><td>档案上是她自己的名字</td></tr>
              <tr><td>2</td><td>周沉拒绝解释旧疤</td><td>钟楼在雨里多亮了一层</td></tr>
            </tbody>
          </table>
        </Panel>
      </div>

      <Panel title="改纲差异">
        <DiffView
          leftTitle="当前 L2"
          rightTitle="提案 L2"
          rows={[
            { left: '第 2 章：周沉拒绝解释旧疤', right: '第 2 章：周沉承认旧疤来自档案馆', type: 'changed' },
            { left: '', right: '第 3 章：钟楼停电，档案室出现第二道影子', type: 'added' },
            { left: '第 4 章：林晚独自调查', right: '第 4 章：林晚独自调查', type: 'same' },
          ]}
        />
      </Panel>
    </div>
  );
}
