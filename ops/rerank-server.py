#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""ops/rerank-server.py —— 本地重排服务（TEI 兼容 `POST /rerank`）。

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

更快的选择（质量略降，CPU 上快 3–4 倍）：
    python ops/rerank-server.py --model BAAI/bge-reranker-base --port 8080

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
import time
from typing import Any, Dict, List, Optional

from fastapi import FastAPI
from pydantic import BaseModel
from sentence_transformers import CrossEncoder
import uvicorn


class RerankRequest(BaseModel):
    query: str
    documents: List[str]
    top_n: Optional[int] = None
    model: Optional[str] = None
    return_documents: bool = False


def build_app(model_name: str, max_length: int, batch_size: int) -> FastAPI:
    app = FastAPI(title="local rerank", version="1.0")
    state: Dict[str, Any] = {"model": None, "load_ms": None}

    @app.on_event("startup")
    def _load() -> None:  # noqa: ANN202 - FastAPI 事件回调
        started = time.time()
        # device 固定 cpu：本机是 AMD 显卡，torch 的 ROCm 在 Windows 上不可用
        state["model"] = CrossEncoder(model_name, max_length=max_length, device="cpu")
        state["load_ms"] = int((time.time() - started) * 1000)
        print(f"[rerank] loaded {model_name} in {state['load_ms']}ms (max_length={max_length})")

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
    args = parser.parse_args()

    app = build_app(args.model, args.max_length, args.batch_size)
    print(f"[rerank] listening on http://{args.host}:{args.port}/rerank")
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
