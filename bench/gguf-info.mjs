/**
 * GGUF 头部预检：只读文件头部的 metadata，打印 llama.cpp 架构名与关键尺寸。
 * 用途：下完一个模型先跑它，确认 llama.cpp b11932 Vulkan 认这个 arch，
 * 再决定要不要花 20 分钟起服务——避免「下完加载不了」这种事后才发现的失败。
 * 用法：node bench/gguf-info.mjs D:/models/llm/xxx.gguf
 */
import { open } from 'node:fs/promises';

const path = process.argv[2];
if (!path) {
  console.error('用法：node bench/gguf-info.mjs <gguf 路径>');
  process.exit(2);
}

const f = await open(path, 'r');
try {
  // 元数据几乎都落在开头几 MB（含 chat template）；只读这一段，避免为预检把整份权重拽进页缓存。
  const head = Buffer.alloc(16 << 20);
  const { bytesRead } = await f.read(head, 0, head.length, 0);
  if (head.subarray(0, 4).toString('latin1') !== 'GGUF') {
    console.error('不是 GGUF 文件（魔数不符），文件可能损坏');
    process.exit(1);
  }
  let o = 4;
  const version = head.readUInt32LE(o);
  o += 4;
  const nTensors = Number(head.readBigUInt64LE(o));
  o += 8;
  const nKv = head.readBigUInt64LE(o);
  o += 8;

  const TYPE_U8 = 0, TYPE_I8 = 1, TYPE_U16 = 2, TYPE_I16 = 3, TYPE_U32 = 4, TYPE_I32 = 5;
  const TYPE_F32 = 6, TYPE_BOOL = 7, TYPE_STR = 8, TYPE_ARR = 9, TYPE_I64 = 10, TYPE_U64 = 11, TYPE_F64 = 12;
  const ARR_SZ = { [TYPE_U8]: 1, [TYPE_I8]: 1, [TYPE_U16]: 2, [TYPE_I16]: 2, [TYPE_U32]: 4, [TYPE_I32]: 4, [TYPE_F32]: 4, [TYPE_BOOL]: 1, [TYPE_I64]: 8, [TYPE_U64]: 8, [TYPE_F64]: 8 };

  function str() {
    const n = Number(head.readBigUInt64LE(o));
    o += 8;
    const s = head.subarray(o, o + n).toString('utf8');
    o += n;
    return s;
  }
  function scalar(t) {
    switch (t) {
      case TYPE_STR: return str();
      case TYPE_BOOL: return head.readUInt8(o++) !== 0;
      case TYPE_U8: return head.readUInt8(o++);
      case TYPE_I8: return head.readInt8(o++);
      case TYPE_U16: return head.readUInt16LE((o += 2) - 2);
      case TYPE_I16: return head.readInt16LE((o += 2) - 2);
      case TYPE_U32: case TYPE_F32: return head.readUInt32LE((o += 4) - 4);
      case TYPE_I32: return head.readInt32LE((o += 4) - 4);
      case TYPE_I64: case TYPE_U64: return Number(head.readBigUInt64LE((o += 8) - 8));
      case TYPE_F64: return head.readDoubleLE((o += 8) - 8);
      default: throw new Error(`未知类型 ${String(t)} @${String(o)}`);
    }
  }
  function value(t) {
    if (t !== TYPE_ARR) return scalar(t);
    const elem = head.readUInt32LE(o);
    o += 4;
    const n = Number(head.readBigUInt64LE(o));
    o += 8;
    if (ARR_SZ[elem] !== undefined) {
      const bytes = n * ARR_SZ[elem];
      const out = elem === TYPE_F32
        ? Array.from({ length: n }, (_, i) => head.readFloatLE(o + i * 4))
        : undefined;
      o += bytes;
      return out ?? `(数值数组 ${String(n)} 项)`;
    }
    return Array.from({ length: n }, () => value(elem));
  }

  const kv = {};
  const interesting = new Set([
    'general.architecture', 'general.name', 'general.file_type', 'general.quantization_version',
    'tokenizer.ggml.model', 'tokenizer.ggml.pre', 'tokenizer.chat_template', 'tokenizer.ggml.eos_token_id',
  ]);
  for (let i = 0; i < Number(nKv); i++) {
    const k = str();
    const t = head.readUInt32LE(o);
    o += 4;
    const v = value(t);
    if (interesting.has(k)) kv[k] = v;
    if (k.endsWith('.context_length') || k.endsWith('.block_count') || k.endsWith('.embedding_length')
      || k.endsWith('.rope.dimension_count') || k.endsWith('.expert_count') || k.endsWith('.fc_expert_dim')) {
      kv[k] = v;
    }
  }

  const template = String(kv['tokenizer.chat_template'] ?? '');
  const fileTypes = ['unknown', 'all-f32', 'f16', 'bf16', 'q4_0', 'q4_1', 'q5_0', 'q5_1', 'q8_0',
    'q8_1', 'q2_k', 'q3_k_s', 'q3_k_m', 'q3_k_l', 'q4_k_s', 'q4_k_m', 'q4_k_l', 'q5_k_s', 'q5_k_m',
    'q5_k_l', 'q6_k', 'q6_k_s', 'q8_k'];
  const ft = Number(kv['general.file_type'] ?? 0);
  const out = {
    gguf_version: version,
    tensors: nTensors,
    architecture: kv['general.architecture'] ?? '?',
    name: kv['general.name'] ?? '?',
    file_type: fileTypes[ft] ?? `#${String(ft)}`,
    quantization_version: kv['general.quantization_version'],
    context_length: kv[`${kv['general.architecture']}.context_length`],
    block_count: kv[`${kv['general.architecture']}.block_count`],
    embedding_length: kv[`${kv['general.architecture']}.embedding_length`],
    expert_count: kv[`${kv['general.architecture']}.expert_count`],
    chat_template_bytes: template.length,
    template_has_think_tag: /<think|thinking|\/think|enable_thinking/.test(template),
    tokenizer_pre: kv['tokenizer.ggml.pre'],
  };
  for (const [k, v] of Object.entries(out)) console.log(`${k.padEnd(24)}: ${String(v)}`);
  console.log(`read ${String(Math.round(o))} 字节元数据（文件其余部分是权重）`);
  if (out.architecture === '?') console.error('警告：没读到 general.architecture');
} finally {
  await f.close();
}
