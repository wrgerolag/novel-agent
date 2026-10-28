#!/bin/sh
# 等 v2 探针队列写下结束标记（或异常停止）后打印汇总。
# 注意 grep -c 的写法：无匹配时它已经打印 0，绝不能再 `|| echo 0`（会拼成 "0\n0" 让整数比较崩，
# 上一版监视器就是这么漏掉通知的）。
cd /d/code/book || exit 1
AB=bench/reports/2026-10-28-uncensored-ab
i=0
while [ "$i" -lt 200 ]; do
  done_flag=$(grep -c "v2 队列结束" "$AB/probe-v2.log" 2>/dev/null); [ -z "$done_flag" ] && done_flag=0
  if [ "$done_flag" -ge 1 ]; then
    echo "V2_ALL_DONE 第 $((i + 1)) 次检查命中结束标记"
    node bench/summarize-uncensored-ab.mjs
    exit 0
  fi
  # 存活判定：探针之间会有几秒空档（服务已停、下一个未起），所以必须同时看 sh 是否还在——
  # 只看 llama-server 会把空档误判成「队列挂了」。
  svr=$(powershell.exe -NoProfile -Command "@(Get-Process llama-server -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
  shn=$(powershell.exe -NoProfile -Command "@(Get-Process sh -EA SilentlyContinue).Count" 2>/dev/null | tr -d '\r')
  [ -z "$svr" ] && svr=0
  [ -z "$shn" ] && shn=0
  if [ "$svr" = "0" ] && [ "$shn" = "0" ] && [ "$i" -gt 4 ]; then
    echo "V2_QUEUE_STOPPED_EARLY 无结束标记且 llama-server 与 sh 都已消失（第 $((i + 1)) 次检查）"
    tail -12 "$AB/probe-v2.log" 2>/dev/null | tr -d '\r'
    node bench/summarize-uncensored-ab.mjs
    exit 3
  fi
  sleep 60
  i=$((i + 1))
done
echo "V2_TIMEOUT 上限到，仍未见结束标记，按现状汇总"
node bench/summarize-uncensored-ab.mjs
exit 4
