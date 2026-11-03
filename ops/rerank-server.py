#!/usr/bin/env python
# -*- coding: utf-8 -*-
r"""ops/rerank-server.py —— 本地重排服务（TEI 兼容 `POST /rerank`）。

为什么不用 Ollama：它没有 cross-encoder 的 `/rerank` 端点（只有 chat/embeddings）。
重排是「(query, document) 对 → 分数」的任务，用 chat 模型冒充既慢又不准，
所以这里起一个最小的 HTTP 服务，协议与 TEI / Cohere 保持一致——
应用侧（`ai-engine/rerank/http.ts`）不用为某个实现写特例。

安装（CPU 即可，不需要 CUDA）：
    pip install fastapi uvicorn sentence-transformers

启动（默认 bge-reranker-v2-m3，0.6B，中文效果好）：
    python ops/rerank-server.py --port 8080

国内网络：huggingface.co 常超时，首次下载权重前先设镜像（huggingface_hub 自动读取）：
    set HF_ENDPOINT=https://hf-mirror.com          # Windows cmd
    export HF_ENDPOINT=https://hf-mirror.com       # bash
权重缓存到 %USERPROFILE%\.cache\huggingface，约 2.2GB（fp32）。

**启动默认走离线**（`HF_HUB_OFFLINE=1`，只读本地缓存）：否则每次起服务都会先探一次
huggingface.co，国内网络下 180 秒的启动窗口全耗在超时重试上。首次下载权重请显式：
    python ops/rerank-server.py --online --port 8080

更快的选择（质量略降，CPU 上快 3–4 倍）：
    python ops/rerank-server.py --model BAAI/bge-reranker-base --port 8080

换 Qwen3-Reranker（能跑，但本机不划算；见 `bench/reports/2026-10-29-rerank-cpu-ab.md`）：
    python ops/rerank-server.py --model Qwen/Qwen3-Reranker-0.6B --port 8080
    - 这是「因果式打分」模型（预测 yes/no 的 logit 差），**HuggingFace TEI 加载不了**
      （TEI 只认序列分类头），但 `sentence-transformers >= 6.2` 的 CrossEncoder 会按
      `*ForCausalLM` 自动装配 `Transformer + LogitScore`，本脚本不用改代码；
    - **CPU 实测比现状慢**：本机 16 线程、500 字块、`max_length=512` 下
      bge-reranker-v2-m3 = 0.99 秒/对，Qwen3-Reranker-0.6B(fp32) = 1.63 秒/对。
      应用按「候选数 × 1.5 秒」推导超时，50 条要 81.7 秒 > 75 秒 → **必然超时并静默回落 RRF**；
    - 必须显式走 fp32：默认按权重声明加载 bfloat16，在这台 CPU 上是 8.8 秒/对（慢 5.4 倍），
      要加 `--dtype float32`（本脚本已支持）；
    - 想要它的质量又要速度，走 API：硅基流动 `/v1/rerank` 与本客户端协议一致、零改造，
      百炼 qwen3-rerank 0.5 元/百万 token（端点 `/reranks` 已兼容）。整本 100 章约 0.2–1.3 元。

然后在设置页「重排模型」填 Base URL `http://127.0.0.1:8080`、模型名随便填
（服务只用启动参数里的模型；请求里的 model 字段仅用于回显）。

口径：
- `max_length` 默认 512：参考书块是 500 字，超过会被截断（截断只影响尾部，可接受）；
  想更快就 `--max-length 256`，代价是长块的后半段不参与打分；
- `top_n` 由调用方给（应用侧传 12），服务返回全部再截断，便于排查；
- 打分是**单条前向**的 batch，`--batch-size` 控制显存/内存峰值。
"""
from __future__ import annotations

import argparse
import os
import sys
import time
from typing import Any, Dict, List, Optional

# 离线优先（2026-10-29 真机定位）：桌面版在起服务之前已经确认权重在 HF 缓存里
# （不在就直接报 `weights_missing`，不会起进程），但 `huggingface_hub` 仍会先对
# `huggingface.co` 发 HEAD 探测。国内网络下每次连接 ~21 秒超时、默认重试 5 次，
# 而应用只等 180 秒（`LOCAL_RERANK_DEFAULTS.readyTimeoutMs`）——结果就是
# 「进程活着、8090 从不监听、状态一直未启动」，槽位还会因回滚被写回 null。
# 必须在导入 huggingface_hub 之前设环境变量才生效；要首次下载权重时显式加 `--online`。
ONLINE_FLAG = "--online"
FORCE_OFFLINE = (ONLINE_FLAG not in sys.argv) and os.environ.get("HF_HUB_OFFLINE", "") == ""
if FORCE_OFFLINE:
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

from fastapi import FastAPI
from pydantic import BaseModel
from sentence_transformers import CrossEncoder  # noqa: E402
import uvicorn  # noqa: E402


class RerankRequest(BaseModel):
    query: str
    documents: List[str]
    top_n: Optional[int] = None
    model: Optional[str] = None
    return_documents: bool = False


def build_app(
    model_name: str, max_length: int, batch_size: int, dtype: Optional[str] = None
) -> FastAPI:
    app = FastAPI(title="local rerank", version="1.0")
    state: Dict[str, Any] = {"model": None, "load_ms": None}

    @app.on_event("startup")
    def _load() -> None:  # noqa: ANN202 - FastAPI 事件回调
        import torch

        started = time.time()
        # device 固定 cpu：本机是 AMD 显卡，torch 的 ROCm 在 Windows 上不可用
        # dtype 默认交给权重声明，但因果式重排模型（Qwen3-Reranker）默认 bf16，
        # 在 CPU 上实测比 fp32 慢 5.4 倍（8.8 秒/对 vs 1.63 秒/对），所以显式可选。
        model_kwargs = {} if dtype in (None, "", "auto") else {"dtype": getattr(torch, dtype)}
        state["model"] = CrossEncoder(
            model_name,
            max_length=max_length,
            device="cpu",
            model_kwargs=model_kwargs,
        )
        state["load_ms"] = int((time.time() - started) * 1000)
        print(
            f"[rerank] loaded {model_name} in {state['load_ms']}ms "
            f"(max_length={max_length}, dtype={dtype or 'auto'})"
        )

    @app.get("/health")
    def health() -> Dict[str, Any]:
        return {
            "ok": state["model"] is not None,
            "model": model_name,
            "load_ms": state["load_ms"],
            "max_length": max_length,
        }

    @app.post("/rerank")
    def rerank(request: RerankRequest) -> List[Dict[str, Any]]:
        model: Optional[CrossEncoder] = state["model"]
        if model is None:
            raise RuntimeError("model not loaded")
        if not request.documents:
            return []
        started = time.time()
        pairs = [(request.query, document) for document in request.documents]
        scores = model.predict(
            pairs,
            batch_size=batch_size,
            show_progress_bar=False,
            convert_to_numpy=True,
        )
        items = [
            {"index": index, "score": float(score)}
            for index, score in enumerate(scores)
        ]
        items.sort(key=lambda item: item["score"], reverse=True)
        if request.return_documents:
            for item in items:
                item["document"] = {"text": request.documents[item["index"]]}
        if request.top_n is not None and request.top_n > 0:
            items = items[: request.top_n]
        elapsed_ms = int((time.time() - started) * 1000)
        print(f"[rerank] {len(request.documents)} docs → {len(items)} in {elapsed_ms}ms")
        return items

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="TEI-compatible local rerank server")
    parser.add_argument("--model", default=os.environ.get("RERANK_MODEL", "BAAI/bge-reranker-v2-m3"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("RERANK_PORT", "8080")))
    parser.add_argument("--host", default=os.environ.get("RERANK_HOST", "127.0.0.1"))
    parser.add_argument("--max-length", type=int, default=int(os.environ.get("RERANK_MAX_LENGTH", "512")))
    parser.add_argument("--batch-size", type=int, default=int(os.environ.get("RERANK_BATCH_SIZE", "8")))
    # float32 / bfloat16 / float16；留空 = 交给权重自身声明（因果式重排模型请务必填 float32）
    parser.add_argument("--dtype", default=os.environ.get("RERANK_DTYPE", ""))
    # 显式联网（首次下载权重才需要）；默认离线，只用 HF 缓存
    parser.add_argument("--online", action="store_true", default=False)
    args = parser.parse_args()

    print(f"[rerank] hub mode={'online' if args.online else 'offline'}")
    app = build_app(args.model, args.max_length, args.batch_size, args.dtype)
    print(f"[rerank] listening on http://{args.host}:{args.port}/rerank")
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
