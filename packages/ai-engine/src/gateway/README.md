# gateway/ — 模型网关（S1-AI-01）

## 一条调用链

```
model_configs 行 + KeyVault 解出的 Key
        │  createGatewayFromConfig()       ← 配置守卫（kind/baseUrl/Key）
        ▼
createOpenAiCompatibleGateway()           ← POST {baseUrl}/chat/completions，stream:true
        │  fetch seam（生产=原生 fetch，测试=ScriptedFetch）
        ▼
parseSse() → 逐帧 delta → onChunk(delta)   ← 逐字上屏（FR-02）
        ▼
ChatResult{text, usage, finishReason, ttftMs}
        │
        ▼
createChatMeter().call()                  ← 写 usage_ledger（token 非空）
```

## 错误码映射（验收②）

| 上游情况 | 我方 code | HTTP | 可重试 |
|---|---|---|---|
| 401 / 403 | `E_KEY_INVALID` | 400 | 否（改 Key 才有意义） |
| 429 | `E_RATE_LIMIT` | 429 | 是（读 `Retry-After`） |
| 408 / 504 / AbortError / 超时文案 | `E_MODEL_TIMEOUT` | 504 | 是 |
| 其余 4xx/5xx | `E_UPSTREAM` | 502 | 是 |
| 流读到一半断开 | `E_STREAM_TRUNCATED` | 502 | 是（`partialText` 保留已上屏内容） |

## 为什么测试里要同时出现 FakeProvider 与 ScriptedFetch

- `FakeProvider` 实现**同一个 `ChatGateway` 接口**，负责「3 次重放逐字段一致」；
- `ScriptedFetch` 只用来**计数**：断言 `calls() === 0`，证明这条路径没有真实网络。
  两个一起用，才能同时证明「结果确定」和「零外呼」——只 mock module 会把被测的流式拼接逻辑一起 mock 掉。

## 不在这一层做的事

- 不重试、不换模型（EX-04 的错误矩阵归 S1-AI-04）；
- 不算成本（`price_table` + 峰谷/缓存价归 S1-AI-04，网关只透传 `costMicro`）；
- 不读库、不解密 Key（Key 由 KeyVault 解出后传入，本层不落盘、不入日志）。
