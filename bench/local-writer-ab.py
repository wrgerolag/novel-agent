"""本机主笔候选模型的实测脚本：起 llama-server、发真实长度 prompt、记录速率与正文。

用法：
  python bench/local-writer-ab.py --gguf D:/models/llm/Qwen3.8-27B-UD-Q4_K_XL.gguf --name qwen38-27b
  加 --prompt-file 用真实章节素材；不加则用合成中文 filler 撑到 --prompt-tokens 指定的量。
"""

import argparse
import ctypes
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

SERVER = os.environ.get("NOVEL_LLAMA_SERVER", r"D:\models\llama-vulkan\llama-server.exe")
FILLER = (
    "雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。她记得这封信的字迹，却记不起写信的人。"
    "窗外是十一月的灰白天光，纸页间有霉味和铁锈味混在一起。她把信纸对着灯照了照，"
    "水印是一只闭着眼的猫。"
)
# 中文经验系数沿用 ai-engine 的口径（context/types.ts 的 DEFAULT_TOKEN_RATIO = 1.7 字/token）。
CHARS_PER_TOKEN = 1.7


def free_ram_gb() -> float:
    class Stats(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.c_ulong),
            ("dwMemoryLoad", ctypes.c_ulong),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    s = Stats()
    s.dwLength = ctypes.sizeof(Stats)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s))
    return s.ullAvailPhys / 1024**3


def wait_ready(proc: subprocess.Popen, port: int, timeout_s: int) -> str:
    deadline = time.time() + timeout_s
    url = f"http://127.0.0.1:{port}/v1/chat/completions"
    health = f"http://127.0.0.1:{port}/health"
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"server 提前退出，exit={proc.returncode}")
        try:
            with urllib.request.urlopen(health, timeout=10) as r:
                body = json.loads(r.read().decode())
            if body.get("status") == "ok":
                return url
        except Exception:
            pass
        time.sleep(2)
    raise RuntimeError(f"{timeout_s}s 内服务未就绪")


def post_stream(url: str, payload: dict, attempts: int = 10):
    # 503 = llama-server 槽位忙（例如上一发请求还没释放），退避重试而不是当失败。
    req = urllib.request.Request(
        url, json.dumps(payload).encode("utf-8"), {"Content-Type": "application/json"}
    )
    for i in range(attempts):
        try:
            return urllib.request.urlopen(req, timeout=3600)
        except urllib.error.HTTPError as e:
            if e.code != 503 or i == attempts - 1:
                raise
            time.sleep(5)


def measure(url: str, prompt: str, label: str, max_tokens: int) -> dict:
    payload = {
        "model": "local",
        "messages": [{"role": "user", "content": prompt + "\n\n请按上述材料与要求续写这一章的正文。"}],
        "stream": True,
        "stream_options": {"include_usage": True},
        "temperature": 0.8,
        "max_tokens": max_tokens,
    }
    t0 = time.time()
    ttft = None
    content = ""
    reasoning = ""
    usage = {}
    fields = set()
    finish = None
    min_free = free_ram_gb()
    r = post_stream(url, payload)
    with r:
        for raw in r:
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue
            chunk = line[5:].strip()
            if chunk == "[DONE]":
                break
            d = json.loads(chunk)
            for c in d.get("choices") or []:
                delta = c.get("delta") or {}
                for k, v in delta.items():
                    if v:
                        fields.add(k)
                        if k in ("content", "reasoning_content"):
                            if ttft is None:
                                ttft = time.time() - t0
                if c.get("finish_reason"):
                    finish = c["finish_reason"]
                content += delta.get("content") or ""
                reasoning += delta.get("reasoning_content") or ""
            if d.get("usage"):
                usage = d["usage"]
            if time.time() - t0 > 5 and int(time.time() - t0) % 5 == 0:
                min_free = min(min_free, free_ram_gb())
    total = time.time() - t0
    out_tok = usage.get("completion_tokens") or len(content) + len(reasoning)
    prefill_tok = usage.get("prompt_tokens") or int(len(prompt) / CHARS_PER_TOKEN)
    gen_s = max(total - (ttft or 0), 1e-9)
    return {
        "label": label,
        "prompt_chars": len(prompt),
        "prompt_tokens": prefill_tok,
        "completion_tokens": usage.get("completion_tokens"),
        "finish": finish,
        "ttft_s": round(ttft or 0, 2),
        "total_s": round(total, 1),
        "prefill_tok_s": round(prefill_tok / max(ttft or total, 1e-9), 1),
        "decode_tok_s": round(out_tok / gen_s, 2),
        "delta_fields": sorted(fields),
        "content_chars": len(content),
        "reasoning_chars": len(reasoning),
        "min_free_ram_gb": round(min_free, 2),
        "usage": usage,
        "text": "=== content ===\n" + content + "\n\n=== reasoning ===\n" + reasoning,
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--gguf", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--port", type=int, default=8137)
    ap.add_argument("--ctx", type=int, default=24576)
    ap.add_argument("--prompt-tokens", type=int, default=16000)
    ap.add_argument("--prompt-file")
    ap.add_argument("--max-tokens", type=int, default=3000)
    ap.add_argument("--flag", action="append", default=[], help="追加给 llama-server 的额外参数")
    ap.add_argument("--out", default="bench/reports/local-writer")
    ap.add_argument("--fa", choices=["on", "off"], default="on", help="flash-attn（GLM-4.7-Flash 配量化 KV 会断言退出）")
    ap.add_argument("--kv", choices=["f16", "q8_0"], default="q8_0", help="KV 缓存类型")
    ap.add_argument("--device", default="Vulkan0", help="llama.cpp 设备，纯 CPU 用 none")
    ap.add_argument("--ngl", type=int, help="GPU 层数；不传则由 auto-fit 决定")
    args = ap.parse_args()

    if args.prompt_file:
        prompt = Path(args.prompt_file).read_text(encoding="utf-8")
    else:
        need = int(args.prompt_tokens * CHARS_PER_TOKEN)
        prompt = ("以下是本小说的设定与前一章素材：\n" + FILLER * (need // len(FILLER) + 1))[:need]

    cmd = [
        SERVER,
        "-m",
        args.gguf,
        "--device",
        args.device,
        "-fa",
        args.fa,
        "--jinja",
        "-c",
        str(args.ctx),
        "-ctk",
        args.kv,
        "-ctv",
        args.kv,
        "--host",
        "127.0.0.1",
        "--port",
        str(args.port),
        "--no-webui",
        *([] if args.ngl is None else ["-ngl", str(args.ngl)]),
        *args.flag,
    ]
    log_path = Path(args.out) / f"{args.name}.server.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    print("$ " + " ".join(cmd), flush=True)
    with log_path.open("w", encoding="utf-8") as log:
        proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
        try:
            url = wait_ready(proc, args.port, 900)
            res = measure(url, prompt, args.name, args.max_tokens)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                proc.kill()

    res["model_file"] = Path(args.gguf).name
    res["model_file_gb"] = round(Path(args.gguf).stat().st_size / 1024**3, 2)
    res["ctx"] = args.ctx
    res["server_log"] = str(log_path)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / f"{args.name}.json").write_text(
        json.dumps({k: v for k, v in res.items() if k != "text"}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (out_dir / f"{args.name}.chapter.txt").write_text(res["text"], encoding="utf-8")
    for k, v in res.items():
        if k != "text":
            print(f"  {k}: {v}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
