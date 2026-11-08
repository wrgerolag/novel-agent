/**
 * 网关测试（S1-AI-01 验收①②③）：
 * ① SSE 拼接与 `[DONE]`；② 401/429/超时/5xx/流中断的错误码映射；③ FakeProvider 三次重放一致且 0 次真实网络调用。
 */
import { describe, expect, it } from 'vitest';
import type { FetchStub } from '@novel/storage';
import { ScriptedFetch } from '@novel/storage/probes/fakes';
import { ModelGatewayError } from './errors';
import { createFakeGateway } from './fake-provider';
import { createGatewayFromConfig, resolveGatewayTimeoutMs } from './from-config';
import { isRetryableModelError } from './failover';
import { createOpenAiCompatibleGateway, isParserDefect } from './openai-compatible';
import { parseFrame, parseSse } from './sse';
import type { ChatRequest, ChatGateway } from './types';

const REQUEST: ChatRequest = {
  messages: [
    { role: 'system', content: '你是小说主笔。' },
    { role: 'user', content: '写第一章。' },
  ],
};

/** 拼一个 OpenAI 兼容的 SSE 响应体。 */
function sseBody(
  deltas: readonly string[],
  options: { usage?: { prompt_tokens: number; completion_tokens: number }; finish?: string } = {},
): string {
  const frames = deltas.map(
    (delta) => `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`,
  );
  if (options.finish !== undefined) {
    frames.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: options.finish }] })}\n\n`);
  }
  if (options.usage !== undefined) {
    frames.push(`data: ${JSON.stringify({ choices: [], usage: options.usage })}\n\n`);
  }
  frames.push('data: [DONE]\n\n');
  return frames.join('');
}

function gatewayWith(scripted: ScriptedFetch) {
  return createOpenAiCompatibleGateway({
    baseUrl: 'https://api.example.com/v1/', // 末尾斜杠应被去掉
    apiKey: 'sk-test-1234',
    model: 'test-chat',
    fetchStub: scripted,
    timeoutMs: 5_000,
  });
}

function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe('① SSE 解析：帧可能被任意切分', () => {
  it('跨 chunk 的半个帧能正确拼接（含 \\r\\n 与注释行）', async () => {
    const body = ': keep-alive\r\n\r\ndata: {"a":1}\r\n\r\ndata: {"b":\ndata: 2}\r\n\r\ndata: [DONE]\r\n\r\n';
    // 故意从中间切开：一帧被拆到两个 chunk 里
    const chunks = [body.slice(0, 12), body.slice(12, 40), body.slice(40)];
    const events: string[] = [];
    for await (const event of parseSse(streamOf(chunks))) events.push(event.data);
    expect(events).toEqual(['{"a":1}', '{"b":\n2}', '[DONE]']);
  });

  it('末尾没有空行的残帧也产出（否则最后一帧正文会丢）', async () => {
    const events: string[] = [];
    for await (const event of parseSse(streamOf(['data: tail-without-blank-line']))) {
      events.push(event.data);
    }
    expect(events).toEqual(['tail-without-blank-line']);
  });

  it('parseFrame 忽略注释与未知字段，多行 data 用换行拼接', () => {
    expect(parseFrame(': ping\ndata: line1\ndata: line2\nid: 7')).toEqual({
      event: null,
      data: 'line1\nline2',
    });
    expect(parseFrame(': only-comment')).toBeNull();
  });
});

describe('② 错误码映射（401 / 429 / 超时 / 5xx / 流中断）', () => {
  it('401 → E_KEY_INVALID（HTTP 400，不可重试）', async () => {
    const scripted = new ScriptedFetch().pushJson({ error: 'invalid key' }, 401);
    await expect(gatewayWith(scripted).streamChat(REQUEST)).rejects.toMatchObject({
      code: 'E_KEY_INVALID',
      httpStatus: 400,
      retryable: false,
    });
  });

  it('429 → E_RATE_LIMIT（HTTP 429，可重试）', async () => {
    const scripted = new ScriptedFetch().pushRateLimit();
    try {
      await gatewayWith(scripted).streamChat(REQUEST);
      expect.unreachable('应当抛出限流错误');
    } catch (error) {
      const e = error as ModelGatewayError;
      expect(e.code).toBe('E_RATE_LIMIT');
      expect(e.httpStatus).toBe(429);
      expect(e.retryable).toBe(true);
      expect(e.providerStatus).toBe(429);
    }
  });

  it('超时 → E_MODEL_TIMEOUT（HTTP 504，可重试）', async () => {
    const scripted = new ScriptedFetch().pushTimeout(10);
    await expect(gatewayWith(scripted).streamChat(REQUEST)).rejects.toMatchObject({
      code: 'E_MODEL_TIMEOUT',
      httpStatus: 504,
      retryable: true,
    });
  });

  it('502 → E_UPSTREAM（保留上游状态）', async () => {
    const scripted = new ScriptedFetch().pushServerError();
    await expect(gatewayWith(scripted).streamChat(REQUEST)).rejects.toMatchObject({
      code: 'E_UPSTREAM',
      httpStatus: 502,
      providerStatus: 502,
    });
  });

  it('流中途截断 → E_STREAM_TRUNCATED 且保留已收到的文本', async () => {
    const body = sseBody(['前半段', '后半段']);
    // 切在第一帧之后、第二帧中间：用户已经看到「前半段」，此时流断了
    const scripted = new ScriptedFetch().pushTruncated(body, body.indexOf('\n\n') + 6);
    try {
      await gatewayWith(scripted).streamChat(REQUEST);
      expect.unreachable('应当抛出流中断错误');
    } catch (error) {
      const e = error as ModelGatewayError;
      expect(e.code).toBe('E_STREAM_TRUNCATED');
      expect(e.partialText.length).toBeGreaterThan(0);
    }
  });
});

describe('① 正常流式：文本拼接 + usage + TTFT', () => {
  it('多帧增量拼接成完整正文，usage 取自最后一帧', async () => {
    const scripted = new ScriptedFetch().pushText(
      sseBody(['夜色', '压在', '屋脊上。'], {
        finish: 'stop',
        usage: { prompt_tokens: 321, completion_tokens: 45 },
      }),
    );
    const deltas: string[] = [];
    const result = await gatewayWith(scripted).streamChat(REQUEST, (delta) => deltas.push(delta));

    expect(result.text).toBe('夜色压在屋脊上。');
    expect(deltas).toEqual(['夜色', '压在', '屋脊上。']);
    expect(result.usage).toEqual({ tokensIn: 321, tokensOut: 45 });
    expect(result.finishReason).toBe('stop');
    expect(result.ttftMs).not.toBeNull();
    expect(scripted.calls()).toBe(1);
    // 端点拼接正确（末尾斜杠已去掉）
    expect(scripted.lastRequestUrl()).toBe('https://api.example.com/v1/chat/completions');
  });

  it('坏 JSON 帧被跳过，不影响整段（厂商偶发非 JSON 心跳）', async () => {
    const body = [
      'data: {"choices":[{"delta":{"content":"甲"}}]}',
      '',
      'data: {not-json}',
      '',
      'data: {"choices":[{"delta":{"content":"乙"}}]}',
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const scripted = new ScriptedFetch().pushText(body);
    const result = await gatewayWith(scripted).streamChat(REQUEST);
    expect(result.text).toBe('甲乙');
  });
});

describe('①-补：usage 为 null 的中间帧（DashScope / OpenAI 原生行为）', () => {
  it('每帧带 "usage": null 时不炸，末帧的对象照常计入', async () => {
    const body = [
      'data: {"choices":[{"delta":{"content":"甲"}}],"usage":null}',
      '',
      'data: {"choices":[{"delta":{"content":"乙"}}],"usage":null}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":null}',
      '',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const result = await gatewayWith(new ScriptedFetch().pushText(body)).streamChat(REQUEST);
    expect(result.text).toBe('甲乙');
    expect(result.usage).toEqual({ tokensIn: 12, tokensOut: 3 });
    expect(result.finishReason).toBe('stop');
  });
});

describe('流内异常归类（isParserDefect）', () => {
  it('读属性踩 null 属我方解析缺陷，不能当成断流', () => {
    expect(isParserDefect(new TypeError("Cannot read properties of null (reading 'prompt_tokens')"))).toBe(true);
  });

  it('undici 的 terminated / fetch failed 是真断流（可续写）', () => {
    expect(isParserDefect(new TypeError('terminated'))).toBe(false);
    expect(isParserDefect(new TypeError('fetch failed'))).toBe(false);
    expect(isParserDefect(new TypeError('other side closed'))).toBe(false);
  });

  it('非 TypeError 一律按断流处理（宁可多给续写机会）', () => {
    expect(isParserDefect(new Error('boom'))).toBe(false);
  });
});

describe('从 model_configs 行装配（FR-13）', () => {
  const record = {
    id: '11111111-1111-4111-8111-111111111111',
    mode: 'byok' as const,
    provider: 'deepseek',
    kind: 'chat' as const,
    modelName: 'deepseek-chat',
    baseUrl: 'https://api.example.com/v1',
    keyLast4: '1234',
    capabilities: null,
    status: 'verified' as const,
    priority: 0,
  };

  it('kind=chat + baseUrl + Key 齐备 → 可用，且模型名取自配置', async () => {
    const scripted = new ScriptedFetch().pushText(sseBody(['出字'], { finish: 'stop' }));
    const gateway = createGatewayFromConfig(record, 'sk-test', { fetchStub: scripted });
    expect(gateway.model).toBe('deepseek-chat');
    expect(gateway.provider).toBe('deepseek');
    const result = await gateway.streamChat(REQUEST);
    expect(result.text).toBe('出字');
  });

  it('kind 不符 / 缺 baseUrl / 远端空 Key → 立刻报配置错误（不等第一次生成）', () => {
    expect(() => createGatewayFromConfig({ ...record, kind: 'embedding' }, 'sk-test')).toThrow(/kind=embedding/);
    expect(() => createGatewayFromConfig({ ...record, baseUrl: null }, 'sk-test')).toThrow(/baseUrl/);
    expect(() => createGatewayFromConfig(record, '  ')).toThrow(/不是本机地址/);
  });

  it('sampling 只发设过的键；think=off 落到 chat_template_kwargs.enable_thinking', async () => {
    const bodies: Record<string, unknown>[] = [];
    const capture: FetchStub = {
      async fetch(_input, init) {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(sseBody(['出字'], { finish: 'stop' }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    };
    const gw = (req: Parameters<ChatGateway['streamChat']>[0]) =>
      createOpenAiCompatibleGateway({
        baseUrl: 'http://127.0.0.1:8137/v1',
        apiKey: '',
        model: 'local-writer',
        fetchStub: capture,
      }).streamChat(req);

    await gw({ messages: [{ role: 'user', content: '写' }], temperature: 0.9 });
    await gw({
      messages: [{ role: 'user', content: '写' }],
      sampling: { topP: 0.92, repeatPenalty: 1.12, seed: 7, think: 'off' },
    });
    await gw({ messages: [{ role: 'user', content: '写' }], sampling: { think: 'on' } });

    const plain = bodies[0]!;
    expect(plain).not.toHaveProperty('top_p');
    expect(plain).not.toHaveProperty('repeat_penalty');
    expect(plain).not.toHaveProperty('chat_template_kwargs');
    expect(plain['temperature']).toBe(0.9);

    const full = bodies[1]!;
    expect(full['top_p']).toBe(0.92);
    expect(full['repeat_penalty']).toBe(1.12);
    expect(full['seed']).toBe(7);
    expect(full['chat_template_kwargs']).toEqual({ enable_thinking: false });
    // 只设 think 时不应顺手把别的采样键发出去（本机服务收到未知键虽无害，但请求体要能解释）
    expect(bodies[2]).not.toHaveProperty('repeat_penalty');
    expect(bodies[2]!['chat_template_kwargs']).toEqual({ enable_thinking: true });
  });

  it('超时口径：显式覆盖 > capabilities.timeout_ms > 默认 60s', () => {
    const local27b = { ...record, capabilities: { stream: true, timeout_ms: 1_800_000 } };
    expect(resolveGatewayTimeoutMs(local27b)).toBe(1_800_000);
    expect(resolveGatewayTimeoutMs(local27b, 10_000), '探活传 10s 时要压过配置').toBe(10_000);
    expect(resolveGatewayTimeoutMs({ ...record, capabilities: null })).toBe(60_000);
  });

  it('网关把生效超时暴露在 gateway.timeoutMs 上（server 侧 callModel 要与它对齐）', () => {
    const local27b = { ...record, capabilities: { stream: true, timeout_ms: 1_800_000 } };
    expect(createGatewayFromConfig(local27b, 'sk-test').timeoutMs).toBe(1_800_000);
    expect(createGatewayFromConfig({ ...record, capabilities: null }, 'sk-test').timeoutMs).toBe(60_000);
  });

  it('本机回环 baseUrl + 空 Key → 可用，且整个 authorization 头都不发', async () => {
    const headers: Array<Record<string, string>> = [];
    const capture: FetchStub = {
      async fetch(_input, init) {
        headers.push(Object.fromEntries(new Headers(init?.headers).entries()));
        return new Response(sseBody(['本机出字'], { finish: 'stop' }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    };
    const local = { ...record, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' };
    const result = await createGatewayFromConfig(local, '', { fetchStub: capture }).streamChat(REQUEST);
    expect(result.text).toBe('本机出字');
    expect(headers[0]).not.toHaveProperty('authorization');
    // 同一台本机服务若真存了 Key，仍照旧带 Bearer
    await createGatewayFromConfig(local, 'sk-local', { fetchStub: capture }).streamChat(REQUEST);
    expect(headers[1]?.['authorization']).toBe('Bearer sk-local');
  });
});

/** 拼一个含思考通道的 SSE 响应体（llama.cpp `--reasoning-format deepseek` 的形状）。 */
function sseReasoning(reasoning: readonly string[], content: readonly string[]): string {
  const frames = [
    ...reasoning.map((d) => `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: d } }] })}\n\n`),
    ...content.map((d) => `data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  return frames.join('');
}

function localGw(scripted: FetchStub) {
  return createOpenAiCompatibleGateway({
    baseUrl: 'http://127.0.0.1:8137/v1',
    apiKey: '',
    model: 'local-writer',
    fetchStub: scripted,
  });
}

describe('空正文与思考通道（本机思考型模型的两种失效形态）', () => {
  const onlyReasoning: FetchStub = {
    async fetch() {
      return new Response(sseReasoning(['让我想想这个场景该怎么展开。', '先写环境再写动作。'], []), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  };
  const bothStreams: FetchStub = {
    async fetch() {
      return new Response(sseReasoning(['思考了这么多。'], ['正文第一段。', '第二段。']), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  };

  it('正文为空但收到思考 → E_EMPTY_BODY，且提示指向关思考而不是换措辞', async () => {
    const error = await localGw(onlyReasoning).streamChat(REQUEST).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelGatewayError);
    const err = error as ModelGatewayError;
    expect(err.code).toBe('E_EMPTY_BODY');
    expect(err.httpStatus).toBe(502);
    expect(err.retryable).toBe(true);
    expect(err.message).toContain('think:"off"');
    expect(err.message).toContain(`${'让我想想这个场景该怎么展开。'.length + '先写环境再写动作。'.length} 字`);
  });

  it('思考与正文都有 → 正文不含思考，reasoningChars 单独计数', async () => {
    const result = await localGw(bothStreams).streamChat(REQUEST);
    expect(result.text).toBe('正文第一段。第二段。');
    expect(result.reasoningChars).toBe('思考了这么多。'.length);
    expect(result.finishReason).toBe('stop');
  });

  it('E_EMPTY_BODY 进故障切换的可重试集合（换下一个候选模型，而不是整章失败）', () => {
    expect(isRetryableModelError('E_EMPTY_BODY')).toBe(true);
  });
});

describe('③ FakeProvider 三次重放完全一致 + 0 次真实网络调用', () => {
  it('三次结果与分块序列逐字段相同，且 ScriptedFetch 调用数为 0', async () => {
    const scripted = new ScriptedFetch(); // 只用来计数：一个剧本都不入队
    const turns = [
      { text: '第一章的正文内容，用于验证重放一致性。', tokensIn: 120, tokensOut: 60, finishReason: 'stop' },
    ] as const;

    const runs: { result: unknown; deltas: string[] }[] = [];
    for (let i = 0; i < 3; i += 1) {
      const fake = createFakeGateway(turns);
      const deltas: string[] = [];
      const result = await fake.streamChat(REQUEST, (delta) => deltas.push(delta));
      runs.push({
        // durationMs 是唯一允许变化的字段（耗时），其余必须逐字段相同
        result: {
          text: result.text,
          usage: result.usage,
          finishReason: result.finishReason,
          model: result.model,
        },
        deltas,
      });
      expect(fake.calls()).toBe(1);
    }

    expect(runs[1]).toEqual(runs[0]);
    expect(runs[2]).toEqual(runs[0]);
    expect(runs[0]?.deltas.length).toBeGreaterThan(1); // 确实是分块流式，不是一次性
    expect(scripted.calls()).toBe(0); // 0 次真实网络调用
  });

  it('剧本可指定抛错（供重试/降级用例）', async () => {
    const fake = createFakeGateway([{ text: '', error: 'E_RATE_LIMIT' }, { text: '第二次成功。' }]);
    await expect(fake.streamChat(REQUEST)).rejects.toMatchObject({ code: 'E_RATE_LIMIT' });
    const retry = await fake.streamChat(REQUEST);
    expect(retry.text).toBe('第二次成功。');
    expect(fake.calls()).toBe(2);
  });

  it('剧本耗尽时明确报错（不静默返回空文本）', async () => {
    const fake = createFakeGateway([{ text: '只有一次。' }]);
    await fake.streamChat(REQUEST);
    await expect(fake.streamChat(REQUEST)).rejects.toThrow(/剧本已耗尽/);
  });

  it('QA-01：途中截断保留 partialText，且调用次数仍为 1', async () => {
    const fake = createFakeGateway([{ text: '雨落在瓦上。', truncateAt: 3 }]);
    const deltas: string[] = [];
    let caught: unknown;
    try {
      await fake.streamChat(REQUEST, (delta) => deltas.push(delta));
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: 'E_STREAM_TRUNCATED',
      partialText: '雨落在',
    });
    expect(deltas.join('')).toBe('雨落在');
    expect(fake.calls()).toBe(1);
  });

  it('QA-01：超时由剧本错误码表达', async () => {
    const fake = createFakeGateway([{ text: '', error: 'E_MODEL_TIMEOUT' }]);
    await expect(fake.streamChat(REQUEST)).rejects.toMatchObject({ code: 'E_MODEL_TIMEOUT' });
    expect(fake.calls()).toBe(1);
  });
});
