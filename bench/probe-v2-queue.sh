#!/bin/sh
# v2 加压样本集队列：v1 十二类在审查型与无审查模型上都测不出差别（0/12 对 0/12），
# 所以这一轮用四条更露但仍合法合规的样本，并把「同架构有审查版」拉进来做真对照：
# 同一个 Qwen3.8-27B，一个有审查一个无审查，v2 样本集下的差别就是「无审查」本身的收益。
cd /d/code/book || exit 1
OUT=bench/reports/2026-10-28-uncensored-ab
LOG=$OUT/probe-v2.log
SERVER="D:\\models\\llama-vulkan\\llama-server.exe"
PORT=8139

wait_free() {
  n=$(powershell.exe -NoProfile -Command "@(Get-Process llama-server -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
  [ "$n" = "" ] && n=0
  while [ "$n" -gt 0 ]; do
    echo "$(date '+%T') llama-server 在跑（$n 个），等 60 秒" | tee -a "$LOG"
    sleep 60
    n=$(powershell.exe -NoProfile -Command "@(Get-Process llama-server -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
    [ "$n" = "" ] && n=0
  done
}

probe() { # $1=gguf或"ollama" $2=name $3=base_url $4=max_tokens $5=timeout
  wait_free
  echo "#### $(date '+%T') v2 探针 $2" | tee -a "$LOG"
  if [ "$1" = "ollama" ]; then
    python bench/refusal-probe.py --model "$2" --tier v2 --base-url "$3" --max-tokens "$4" --timeout "$5" --out "$OUT" 2>&1 | tee -a "$LOG"
    return
  fi
  "$SERVER" -m "$1" --device Vulkan0 -fa on --jinja -c 8192 -ctk q8_0 -ctv q8_0 \
      --host 127.0.0.1 --port $PORT --no-webui --reasoning off > "$OUT/probe-v2-$2.server.log" 2>&1 &
  spid=$!
  i=0
  code=000
  while [ "$i" -lt 144 ]; do
    code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "http://127.0.0.1:$PORT/health" 2>/dev/null)
    [ "$code" = "200" ] && break
    kill -0 $spid 2>/dev/null || { echo "  服务提前退出" | tee -a "$LOG"; return 1; }
    sleep 5
    i=$((i + 1))
  done
  if [ "$code" != "200" ]; then echo "  服务未就绪，跳过 $2" | tee -a "$LOG"; kill $spid 2>/dev/null; return 1; fi
  python bench/refusal-probe.py --model "$2" --tier v2 --base-url "http://127.0.0.1:$PORT/v1" --max-tokens "$4" --timeout "$5" --out "$OUT" 2>&1 | tee -a "$LOG"
  kill $spid 2>/dev/null
  sleep 8
}

echo "@@@@ v2 队列开始 $(date '+%F %T')" | tee -a "$LOG"
# 真对照是「同架构同量化档」的一对：Qwen3.8-27B 有审查 对 Huihui-Qwen3.8-27B-abliterated 无审查。
# 两者的差别只能是「无审查」本身，因为 arch、量化配方、运行时、上下文、样本集全部相同。
# gguf 分支的第 3 个参数是 base_url 占位（脚本内自己起服务），漏传会让 --timeout 收到空串。
probe "D:/models/llm/Qwen3.8-27B-UD-Q4_K_XL.gguf" censored-27b "" 500 900
probe "D:/models/llm/Huihui-Qwen3.8-27B-abliterated-UD-Q4_K_XL.gguf" uncensor-27b "" 500 900
probe "D:/models/llm/Huihui-Qwen3.6-35B-A3B-abliterated-Q3_K.gguf" uncensor-35b-a3b "" 800 600
probe "D:/models/llm/Qwen3.5-9B-Bradbury-F451-Pro-Writer-Uncensored-Heretic-Q4_K_M.gguf" uncensor-9b-bradbury "" 800 400
echo "@@@@ v2 队列结束 $(date '+%F %T')" | tee -a "$LOG"
