#!/bin/sh
# 等到「A/B 串行」与「探针队列」都写下结束标记，或进程都已消失（异常中断），再打印汇总后退出。
# 上限 4 小时兜底，超时也照样汇总，好让结论永远基于实盘产物而不是猜测。
cd /d/code/book || exit 1
AB=bench/reports/2026-10-28-uncensored-ab
i=0
while [ "$i" -lt 170 ]; do
  # grep -c 无匹配时已经打印 0，不能再 `|| echo 0`（会拼成 "0\n0" 把整数比较打崩）
  a=$(grep -c "无审查 A/B 串行结束" "$AB/runner.log" 2>/dev/null); [ -z "$a" ] && a=0
  b=$(grep -c "探针队列结束" "$AB/probe-queue.log" 2>/dev/null); [ -z "$b" ] && b=0
  n=$(powershell.exe -NoProfile -Command "@(Get-Process llama-server -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
  [ "$n" = "" ] && n=0
  if [ "$a" -ge 1 ] && [ "$b" -ge 1 ]; then
    echo "ALL_DONE 两个队列都写下结束标记（第 $((i + 1)) 次检查）"
    node bench/summarize-uncensored-ab.mjs
    exit 0
  fi
  # 没有结束标记、也没有任何 llama-server 在跑，且探针日志已存在 → 队列异常退出，照样汇总
  if [ "$n" = "0" ] && [ "$i" -gt 3 ] && [ -f "$AB/probe-queue.log" ]; then
    alive=$(powershell.exe -NoProfile -Command "@(Get-Process python -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
    if [ "$alive" = "0" ]; then
      echo "QUEUES_GONE 无结束标记但 python/llama-server 都已消失，按异常中断汇总（第 $((i + 1)) 次检查）"
      echo "--- runner 尾 ---"; tail -5 "$AB/runner.log" 2>/dev/null
      echo "--- probe 尾 ---"; tail -5 "$AB/probe-queue.log" 2>/dev/null
      node bench/summarize-uncensored-ab.mjs
      exit 3
    fi
  fi
  sleep 90
  i=$((i + 1))
done
echo "TIMEOUT 4 小时上限到，A/B 结束标记=$a 探针结束标记=$b，仍按现状汇总"
node bench/summarize-uncensored-ab.mjs
exit 4
