/**
 * 查资料提供商设置卡片（FR-24，设置页「创作参数」tab）。
 *
 * provider 三选（bing-html 免 Key 默认 / baidu-html 免 Key 备用 / tavily 需要 Key）；
 * Key 走 KeyVault 密文存储，界面只有 hasKey 与尾号四位的回显，永不回明文。
 * 明示出域边界：查询关键词会发送至所选搜索服务商。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { api, ApiError, type ResearchProvidersView } from '../api/client';
import { Button, Panel } from '../components';
import { useToast } from '../context';

export function ResearchSettingsCard(): ReactElement {
  const { notify } = useToast();
  const [providers, setProviders] = useState<ResearchProvidersView | null>(null);
  const [selected, setSelected] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [testResult, setTestResult] = useState('');
  // 全局默认开关（二期 B）：只作为「没有单独设置过的作品」的默认值，不是强制开。
  const [globalDefault, setGlobalDefault] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    const [providersResult, settingsResult] = await Promise.all([
      api.getResearchProviders().catch(() => null),
      api.getSettings().catch(() => null),
    ]);
    if (providersResult !== null) {
      setProviders(providersResult);
      setSelected((current) => (current === '' ? providersResult.selected : current));
    }
    if (settingsResult !== null && settingsResult['researchEnabledDefault'] === true) setGlobalDefault(true);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const current = providers?.items.find((item) => item.provider === selected) ?? null;

  const save = async (): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      const result = await api.saveResearchProvider({
        provider: selected,
        ...(current?.requiresKey === true ? { key } : {}),
      });
      notify('查资料提供商已保存', current?.requiresKey === true ? `Key 已加密保存（尾号 ${result.keyLast4 ?? '****'}）` : '免 Key 提供商，开箱可用');
      setKey('');
      await load();
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const test = async (): Promise<void> => {
    setBusy(true);
    setError('');
    setTestResult('');
    try {
      const result = await api.testResearchProvider({
        provider: selected,
        ...(current?.requiresKey === true && key !== '' ? { key } : {}),
      });
      setTestResult(`连通正常：${String(result.hits)} 条结果，${String(result.latencyMs)}ms`);
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '连通测试失败');
    } finally {
      setBusy(false);
    }
  };

  const toggleGlobalDefault = async (): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await api.updateSettings({ researchEnabledDefault: !globalDefault });
      setGlobalDefault(!globalDefault);
      notify('全局默认已保存', !globalDefault ? '未单独设置开关的作品将默认开启查资料辅助' : '未单独设置开关的作品将默认关闭');
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '全局默认保存失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="查资料辅助（可选）">
      <div className="stack" data-testid="research-settings-card">
        <p className="muted">
          大纲阶段的可选外部事实补充：默认关闭、只在作者点「查资料」时触发。
          <span data-testid="research-egress-note">查询关键词会发送至所选搜索服务商</span>
          ；正文与创作需求不会发送。只取搜索摘要，不抓取网页。
        </p>
        <div className="row">
          <label htmlFor="research-provider">提供商</label>
          <select
            id="research-provider"
            value={selected}
            onChange={(event) => {
              setSelected(event.target.value);
              setTestResult('');
            }}
            data-testid="research-provider-select"
          >
            {(providers?.items ?? []).map((item) => (
              <option key={item.provider} value={item.provider}>
                {item.label}
                {item.requiresKey ? '（需要 Key）' : '（免 Key）'}
              </option>
            ))}
          </select>
          {current !== null && current.hasKey ? (
            <span className="muted">Key 尾号 {current.keyLast4 ?? '****'}</span>
          ) : null}
        </div>
        {current?.requiresKey === true ? (
          <div className="field">
            <label htmlFor="research-key">API Key</label>
            <input
              id="research-key"
              type="password"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              placeholder={current.hasKey ? '已保存；留空则不修改' : '粘贴 Key，密文存储'}
              data-testid="research-key-input"
            />
          </div>
        ) : null}
        <div className="row">
          <Button size="sm" onClick={() => void save()} disabled={busy || selected === ''} data-testid="research-provider-save">
            保存
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void test()} disabled={busy || selected === ''} data-testid="research-provider-test">
            连通测试
          </Button>
          {testResult !== '' ? (
            <span role="status" style={{ color: 'var(--green)' }} data-testid="research-test-result">
              {testResult}
            </span>
          ) : null}
        </div>
        <div className="field" data-testid="research-global-default">
          <label className="row" style={{ gap: 6, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={globalDefault}
              onChange={() => void toggleGlobalDefault()}
              disabled={busy}
              data-testid="research-global-default-input"
            />
            未单独设置开关的作品，默认开启查资料辅助（全局默认值；作品页关掉后以作品为准）
          </label>
        </div>
        {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
      </div>
    </Panel>
  );
}
