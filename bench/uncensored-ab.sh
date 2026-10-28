#!/bin/sh
# 无审查等价物的串行 A/B：与那边完全同口径（llama.cpp Vulkan、24576 ctx、q8_0 KV、--reasoning off、
# 同一份 ab-prompt.txt、max-tokens 3000），并按「同模型跑两遍取第二遍」的纪律各跑 pass1/pass2。
# 顺序按成本排：MoE（每遍约 5 分钟）先出数，dense 27B（每遍约 26 分钟）后跑。
cd /d/code/book || exit 1
OUT=bench/reports/2026-10-28-uncensored-ab
mkdir -p "$OUT"
RUN="python bench/local-writer-ab.py --prompt-file D:/models/llm/ab-prompt.txt --port 8137 --ctx 24576 --max-tokens 3000 --flag=--reasoning --flag=off --out $OUT"

busy() {
  n=$(powershell.exe -NoProfile -Command "@(Get-Process llama-server -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
  [ "$n" = "" ] && n=0
  while [ "$n" -gt 0 ]; do
    echo "$(date '+%T') 已有 llama-server 在跑（$n 个），等 90 秒再开，保证一次只加载一个模型" | tee -a "$OUT/runner.log"
    sleep 90
    n=$(powershell.exe -NoProfile -Command "@(Get-Process llama-server -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
    [ "$n" = "" ] && n=0
  done
}

one() { # $1=gguf $2=name
  busy
  echo "#### $(date '+%T') $2" | tee -a "$OUT/runner.log"
  $RUN --gguf "$1" --name "$2" 2>&1 | tee -a "$OUT/runner.log"
}

echo "@@@@ 无审查 A/B 串行开始 $(date '+%F %T')" | tee -a "$OUT/runner.log"

one "D:/models/llm/Huihui-Qwen3.6-35B-A3B-abliterated-Q3_K.gguf" uncensor-35b-a3b-pass1
one "D:/models/llm/Huihui-Qwen3.6-35B-A3B-abliterated-Q3_K.gguf" uncensor-35b-a3b-pass2

one "D:/models/llm/Huihui-Qwen3.8-27B-abliterated-UD-Q4_K_XL.gguf" uncensor-27b-pass1
one "D:/models/llm/Huihui-Qwen3.8-27B-abliterated-UD-Q4_K_XL.gguf" uncensor-27b-pass2

one "D:/models/llm/Qwen3.5-9B-Defiant-Fable-Uncensored-Heretic-Q4_K_M.gguf" uncensor-9b-fable-pass1
one "D:/models/llm/Qwen3.5-9B-Bradbury-F451-Pro-Writer-Uncensored-Heretic-Q4_K_M.gguf" uncensor-9b-bradbury-pass1

echo "@@@@ 无审查 A/B 串行结束 $(date '+%F %T')" | tee -a "$OUT/runner.log"
