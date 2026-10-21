'use strict';

import { useMemo, useState, type ReactElement } from 'react';
import { Button, Chip, Dialog, Drawer, Panel, StatStrip, Tabs } from '../components';
import { usePageCommands, useToast } from '../context';

export function SettingsPage(): ReactElement {
  const { notify } = useToast();
  const [refCount, setRefCount] = useState(3);
  const [strength, setStrength] = useState('medium');
  const save = (): void => notify('设置已保存', `参考书 ${String(refCount)} 本 · 仿写强度 ${strength}；仅对后续章节生效`);
  const commands = useMemo(
    () => [{ id: 'settings.save', label: '保存设置', hint: '仅对后续章节生效', run: save }],
    [refCount, strength],
  );
  usePageCommands(commands);

  return (
    <div className="page" data-testid="page-settings">
      <header className="page-header">
        <div>
          <div className="kicker">SETTINGS</div>
          <h1>设置</h1>
          <p>模型 / 参数 / 提示词 / 数据四组；Key 只显示后 4 位，保存含审核指令的模板会被拦截。</p>
        </div>
        <Button variant="primary" onClick={save}>保存设置</Button>
      </header>

      <Panel title="设置分栏">
        <Tabs
          label="设置分类"
          items={[
            {
              id: 'models',
              label: '模型',
              content: (
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="chat-model">对话模型（主笔）</label>
                    <select id="chat-model" defaultValue="deepseek-flash">
                      <option value="deepseek-flash">DeepSeek Flash</option>
                      <option value="qwen-long">Qwen Long</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="embedding-model">嵌入模型</label>
                    <select id="embedding-model" defaultValue="bge-m3">
                      <option value="bge-m3">BGE-M3</option>
                      <option value="none">未配置（检索降级）</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="api-key">API Key</label>
                    <input id="api-key" type="password" defaultValue="sk-live-••••••••7f2a" />
                    <span className="muted mono">仅显示后 4 位：7f2a</span>
                  </div>
                  <div className="field">
                    <label htmlFor="platform-mode">托管模式</label>
                    <select id="platform-mode" defaultValue="byok">
                      <option value="byok">BYOK（本地 Key）</option>
                      <option value="platform">平台托管</option>
                    </select>
                  </div>
                </div>
              ),
            },
            {
              id: 'params',
              label: '创作参数',
              content: (
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="ref-count">参考书数量（1–10）</label>
                    <input
                      id="ref-count"
                      type="number"
                      min={1}
                      max={10}
                      value={refCount}
                      onChange={(event) => setRefCount(Number(event.target.value))}
                    />
                    {refCount > 5 ? <span className="muted">超过 5 本可能稀释文风，请确认质量影响。</span> : null}
                  </div>
                  <div className="field">
                    <label htmlFor="imitation">仿写强度</label>
                    <select id="imitation" value={strength} onChange={(event) => setStrength(event.target.value)}>
                      <option value="light">轻（样本 2 段）</option>
                      <option value="medium">中（样本 3 段）</option>
                      <option value="heavy">重（样本 5 段）</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="autonomy">自主档位</label>
                    <select id="autonomy" defaultValue="auto_after_outline">
                      <option value="step">逐章确认</option>
                      <option value="auto_after_outline">大纲确认后全自动</option>
                      <option value="checkpoint">关键节点确认</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="revise">自动修订</label>
                    <select id="revise" defaultValue="on">
                      <option value="on">开（只改语言不改剧情）</option>
                      <option value="off">关</option>
                    </select>
                  </div>
                </div>
              ),
            },
            {
              id: 'data',
              label: '数据',
              content: (
                <div className="stack">
                  <h3>会发送哪些内容</h3>
                  <ul className="list-plain">
                    <li><span>设定圣经（人物/世界观/时间线/伏笔）</span><Chip selected>发送</Chip></li>
                    <li><span>当前章纲与相邻章纲</span><Chip selected>发送</Chip></li>
                    <li><span>参考书召回片段（≤12 条）</span><Chip selected>发送</Chip></li>
                    <li><span>本机文件路径 / 内部 ID</span><Chip tone="green" selected>不发送</Chip></li>
                  </ul>
                  <p className="muted">首次发送前必须确认出域；确认记录写入 app_settings.exfiltrationAck。</p>
                </div>
              ),
            },
          ]}
        />
      </Panel>
    </div>
  );
}

export function TransferPage(): ReactElement {
  const { notify } = useToast();
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [format, setFormat] = useState('epub');
  const commands = useMemo(
    () => [
      { id: 'transfer.import', label: '打开导入', hint: '导入半成品旧稿', run: () => setImportOpen(true) },
      { id: 'transfer.export', label: '打开导出', hint: '导出 epub/docx/txt', run: () => setExportOpen(true) },
    ],
    [],
  );
  usePageCommands(commands);

  return (
    <div className="page" data-testid="page-transfer">
      <header className="page-header">
        <div>
          <div className="kicker">TRANSFER</div>
          <h1>导入导出</h1>
          <p>半成品导入后自动体检；导出支持章区间与三种格式，文件不含内部 ID。</p>
        </div>
      </header>

      <StatStrip
        items={[
          { label: '上次导出', value: 'EPUB', hint: '20 章 · 2 分钟前' },
          { label: '导入体检', value: '12', hint: '待处理 3' },
          { label: '备份', value: '自动', hint: '删除前强制备份' },
        ]}
      />

      <div className="grid grid--2">
        <Panel title="导出作品" actions={<Button size="sm" variant="primary" onClick={() => setExportOpen(true)}>导出</Button>}>
          <p>按全部 / 卷 / 章区间导出，支持 epub、docx、txt；导出前后台任务可查进度。</p>
          <div className="row" style={{ marginTop: 12 }}>
            <Chip selected>epub</Chip><Chip>docx</Chip><Chip>txt</Chip>
          </div>
        </Panel>
        <Panel title="导入半成品" actions={<Button size="sm" onClick={() => setImportOpen(true)}>选择文件</Button>}>
          <p>15 万字旧稿可自动识别章节；识别失败按 3000 字降级切分，并可手工调章。</p>
          <div className="row" style={{ marginTop: 12 }}>
            <Chip selected tone="green">txt</Chip><Chip>docx</Chip><Chip>epub</Chip>
          </div>
        </Panel>
      </div>

      <Panel title="最近任务">
        <ul className="list-plain">
          <li><span>导出《记忆档案馆》EPUB</span><span className="muted">已完成 · 下载</span></li>
          <li><span>导入《北川来信》旧稿</span><span className="muted">体检中 · 12/20 章</span></li>
        </ul>
      </Panel>

      <Dialog
        open={exportOpen}
        title="导出作品"
        onClose={() => setExportOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setExportOpen(false)}>取消</Button>
            <Button variant="primary" onClick={() => { setExportOpen(false); notify('导出任务已创建', `${format.toUpperCase()} 导出已加入队列`); }}>
              开始导出
            </Button>
          </>
        }
      >
        <div className="stack">
          <div className="field">
            <label htmlFor="export-range">范围</label>
            <select id="export-range" defaultValue="all">
              <option value="all">全部章节</option>
              <option value="volume">按卷</option>
              <option value="range">章区间</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="export-format">格式</label>
            <select id="export-format" value={format} onChange={(event) => setFormat(event.target.value)}>
              <option value="epub">EPUB</option>
              <option value="docx">DOCX</option>
              <option value="txt">TXT</option>
            </select>
          </div>
          <p className="muted">导出文件将附带「AI 辅助创作」说明，不包含数据库内部 ID。</p>
        </div>
      </Dialog>

      <Drawer open={importOpen} title="导入半成品" onClose={() => setImportOpen(false)}>
        <div className="stack">
          <div className="field">
            <label htmlFor="import-file">选择旧稿文件</label>
            <input id="import-file" type="file" accept=".txt,.docx,.epub" />
          </div>
          <p className="muted">支持 txt / docx / epub，单本 ≤200MB；解析后可手工调整章节。</p>
          <Button variant="primary" onClick={() => { setImportOpen(false); notify('导入已创建', '解析任务已加入队列'); }}>
            开始导入
          </Button>
        </div>
      </Drawer>
    </div>
  );
}
