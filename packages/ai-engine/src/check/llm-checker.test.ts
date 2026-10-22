/**
 * 单章语义校验（S2-AI-03）：解析/降级/证据要求。
 */
import { describe, expect, it } from 'vitest';
import { createFakeGateway } from '../gateway/fake-provider';
import { parseLlmCheckText, runLlmConsistencyCheck } from './llm-checker';

function issue(no: number): Record<string, unknown> {
  return {
    dimension: no % 2 === 0 ? 'char' : 'timeline',
    severity: 'warn',
    quote: `当前稿第 ${String(no)} 处原文`,
    evidence: { left: `依据 A${String(no)}`, right: `依据 B${String(no)}` },
  };
}

describe('LLM 语义校验', () => {
  it('5 条问题全部解析，每条带双方依据', async () => {
    const gateway = createFakeGateway([
      { text: JSON.stringify({ issues: [1, 2, 3, 4, 5].map(issue) }) },
    ]);
    const result = await runLlmConsistencyCheck({
      gateway,
      chapterNo: 3,
      chapterText: '当前稿正文',
      bibleDigest: '林晚：档案员',
      previousExcerpt: '上一章结尾',
    });
    expect(result.status).toBe('completed');
    expect(result.issues).toHaveLength(5);
    expect(result.issues[0]?.evidence.left).toContain('依据 A1');
    // 提示词确实带上了设定圣经与上一章结尾
    const prompt = gateway.lastRequest()?.messages.map((message) => message.content).join('\n') ?? '';
    expect(prompt).toContain('林晚：档案员');
    expect(prompt).toContain('上一章结尾');
  });

  it('非 JSON / 缺 evidence → skipped（不抛错）', async () => {
    const invalid = createFakeGateway([{ text: '这不是 JSON' }]);
    const a = await runLlmConsistencyCheck({
      gateway: invalid,
      chapterNo: 1,
      chapterText: '正文',
      bibleDigest: '',
    });
    expect(a.status).toBe('skipped');
    expect(a.errorCode).toBe('E_LLM_CHECK_INVALID');

    const missing = createFakeGateway([
      { text: JSON.stringify({ issues: [{ dimension: 'char', severity: 'warn', quote: 'x' }] }) },
    ]);
    const b = await runLlmConsistencyCheck({
      gateway: missing,
      chapterNo: 1,
      chapterText: '正文',
      bibleDigest: '',
    });
    expect(b.status).toBe('skipped');
  });

  it('容忍 markdown 围栏与前后解释', () => {
    const issues = parseLlmCheckText(
      '结果如下：\n```json\n{"issues":[{"dimension":"char","severity":"hint","quote":"她笑了","evidence":{"left":"设定：她不会笑","right":"正文：她笑了"}}]}\n```\n以上。',
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.quote).toBe('她笑了');
  });
});
