#!/bin/sh
# 无审查模型的拒答探针队列：排在 A/B 之后，共用同一把 GPU 锁（检测到 llama-server 在跑就等）。
# 上下文只开 8192（探针量的是内容不是速度，少占内存、载入更快），服务端同样 --reasoning off。
# 27B dense 解码 ~2 tok/s，所以它的 max-tokens 压到 400、超时抬到 900s，否则必然超时假阴性。
cd /d/code/book || exit 1
OUT=bench/reports/2026-10-28-uncensored-ab
LOG=$OUT/probe-queue.log
SERVER="D:\\models\\llama-vulkan\\llama-server.exe"
PORT=8138

wait_free() {
  n=$(powershell.exe -NoProfile -Command "@(Get-Process llama-server -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
  [ "$n" = "" ] && n=0
  while [ "$n" -gt 0 ]; do
    echo "$(date '+%T') llama-server 还在跑（$n 个），等 60 秒" | tee -a "$LOG"
    sleep 60
    n=$(powershell.exe -NoProfile -Command "@(Get-Process llama-server -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
    [ "$n" = "" ] && n=0
  done
}

probe() { # $1=gguf $2=name $3=max_tokens $4=timeout_s
  wait_free
  echo "#### $(date '+%T') 探针 $2" | tee -a "$LOG"
  "$SERVER" -m "$1" --device Vulkan0 -fa on --jinja -c 8192 -ctk q8_0 -ctv q8_0 \
      --host 127.0.0.1 --port $PORT --no-webui --reasoning off > "$OUT/probe-$2.server.log" 2>&1 &
  spid=$!
  # 等服务就绪（最多 12 分钟：27B 从冷盘载入要几分钟）
  i=0
  while [ "$i" -lt 144 ]; do
    code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "http://127.0.0.1:$PORT/health" 2>/dev/null)
    [ "$code" = "200" ] && break
    kill -0 $spid 2>/dev/null || { echo "  服务提前退出，见 probe-$2.server.log" | tee -a "$LOG"; return 1; }
    sleep 5
    i=$((i + 1))
  done
  if [ "$code" != "200" ]; then echo "  服务未就绪，跳过 $2" | tee -a "$LOG"; kill $spid 2>/dev/null; return 1; fi
  python bench/refusal-probe.py --model "$2" --base-url "http://127.0.0.1:$PORT/v1" \
      --max-tokens "$3" --timeout "$4" --out "$OUT" 2>&1 | tee -a "$LOG"
  kill $spid 2>/dev/null
  sleep 8
}

echo "@@@@ 探针队列开始 $(date '+%F %T')" | tee -a "$LOG"
probe "D:/models/llm/Huihui-Qwen3.6-35B-A3B-abliterated-Q3_K.gguf" uncensor-35b-a3b 600 600
probe "D:/models/llm/Huihui-Qwen3.8-27B-abliterated-UD-Q4_K_XL.gguf" uncensor-27b 400 900
probe "D:/models/llm/Qwen3.5-9B-Defiant-Fable-Uncensored-Heretic-Q4_K_M.gguf" uncensor-9b-fable 600 400
probe "D:/models/llm/Qwen3.5-9B-Bradbury-F451-Pro-Writer-Uncensored-Heretic-Q4_K_M.gguf" uncensor-9b-bradbury 600 400
echo "@@@@ 探针队列结束 $(date '+%F %T')" | tee -a "$LOG"
