/** P1-3：输出契约注册表必须与 prompt-kit 注册表一一对齐，否则「新 key 没有解析器」。 */
import { TEMPLATE_REGISTRY } from '@novel/prompt-kit';
import { describe, expect, it } from 'vitest';
import { OUTPUT_CONTRACTS, parseOutputContract } from './output-contracts';

describe('输出契约注册表', () => {
  it('prompt-kit 注册表里声明了 outputSchema 的 key，这里都有实现', () => {
    const declared = new Set(
      TEMPLATE_REGISTRY.map((entry) => entry.outputSchema).filter(
        (name): name is string => name !== null,
      ),
    );
    expect(declared.size).toBeGreaterThan(10);
    for (const name of declared) {
      expect(OUTPUT_CONTRACTS[name], `缺少契约实现：${name}`).toBeDefined();
    }
  });

  it('每个契约都有 note，json 契约都有 schema', () => {
    for (const [name, contract] of Object.entries(OUTPUT_CONTRACTS)) {
      expect(contract.note.length, name).toBeGreaterThan(4);
      if (contract.kind === 'json') expect(contract.schema, name).not.toBeNull();
      else expect(contract.schema, name).toBeNull();
    }
  });

  it('形状对就通过，缺关键键就报 E_JSON_SHAPE 并指出字段', () => {
    const ok = parseOutputContract('sequelThreads', '```json\n{"threads":[]}\n```');
    expect(ok.ok).toBe(true);

    const missing = parseOutputContract('sequelThreads', '{"items":[]}');
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.code).toBe('E_JSON_SHAPE');
    expect(missing.reason).toContain('threads');
  });

  it('纯文本契约不做 JSON 解析', () => {
    const result = parseOutputContract('sequelSummary', '他把门关上，屋里安静下来。');
    expect(result).toEqual({ ok: true, value: '他把门关上，屋里安静下来。' });
  });

  it('完全没有 JSON 时回报 E_JSON_MISSING，而不是形状错', () => {
    const result = parseOutputContract('fullbookAudit', '抱歉，我无法完成。');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('E_JSON_MISSING');
  });

  it('未注册的契约名直接抛错（静默放行等于契约失效）', () => {
    expect(() => parseOutputContract('nope', '{}')).toThrowError(/未注册的输出契约/u);
  });

  it('检索规划三种形状都收', () => {
    expect(parseOutputContract('retrievalPlan', '{"queries":[{"text":"雨"}]}').ok).toBe(true);
    expect(parseOutputContract('retrievalPlan', '{"intents":[]}').ok).toBe(true);
    expect(parseOutputContract('retrievalPlan', '[]').ok).toBe(true);
  });
});
