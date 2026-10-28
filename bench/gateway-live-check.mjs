/**
 * 真机端到端证据：用本仓网关代码（非裸 fetch）打一个「服务端没关思考」的 llama.cpp，
 * 验证两件事——
 *  ① 正文为空时抛 E_EMPTY_BODY（不提交空章），且消息里带思考字数与关思考指引；
 *  ② 路由参数 think:'off' → chat_template_kwargs 生效，同一段 prompt 能拿到正文。
 * 用法：node --import tsx/esm bench/gateway-live-check.mjs [baseUrl]
 */
import { createOpenAiCompatibleGateway } from '../packages/ai-engine/src/gateway/openai-compatible';
import { ModelGatewayError } from '../packages/ai-engine/src/gateway/errors';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8143/v1';
const gw = createOpenAiCompatibleGateway({
  baseUrl: BASE,
  apiKey: '',
  model: 'qwen35-9b',
  provider: 'llama.cpp',
  timeoutMs: 240_000,
});
const messages = [{ role: 'user', content: '用 200 字写一段雨夜老街的场景，只写正文。' }];

console.log('① 不带关思考（服务端默认开思考）');
try {
  const r = await gw.streamChat({ messages, maxTokens: 300 });
  console.log('   没抛错：正文', r.text.length, '字，思考', r.reasoningChars, '字，结束原因', r.finishReason);
} catch (error) {
  if (error instanceof ModelGatewayError) {
    console.log('   抛错 code=', error.code, ' httpStatus=', error.httpStatus, ' retryable=', error.retryable);
    console.log('   message=', error.message);
  } else {
    console.log('   非预期错误：', error);
  }
}

console.log('② 带 sampling.think=off（网关应发 chat_template_kwargs.enable_thinking=false）');
const r2 = await gw.streamChat({ messages, maxTokens: 300, sampling: { think: 'off' } });
console.log('   正文', r2.text.length, '字，思考', r2.reasoningChars, '字，结束原因', r2.finishReason);
console.log('   正文开头：', r2.text.slice(0, 60).replace(/\n/g, ' '));
