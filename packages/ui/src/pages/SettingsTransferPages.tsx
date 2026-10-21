'use strict';

import { useMemo, useState, type ReactElement } from 'react';
import { Button, Chip, Dialog, Drawer, Panel, StatStrip } from '../components';
import { usePageCommands, useToast } from '../context';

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
