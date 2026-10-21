# 文风黄金值（QA-04 ⑥ / AI-07 对拍基线）

## 样本

- 文件：`fixtures/style/golden-01.txt`
- 来源：**原创中文小说片段**（非公开语料转载，规避版权问题；≥800 字，含对话、长短句与 2 处负面清单套话）。
- 生成/计算脚本：`ops/fixtures-style.ts`（独立实现，**不 import** `ai-engine/style` 的被测实现）。

## 公式（与 `packages/ai-engine/src/style/metrics.ts` 必须逐条一致）

1. **切句**：按 `。！？!?…` 与换行切分，忽略不含 CJK 的片段；句长=该句 CJK 字数（不含标点）。
2. **句长 CV**：`populationStdDev(sentenceLengths) / mean(sentenceLengths)`（总体标准差，除以 n；不是样本标准差）。
3. **对话占比**：中文引号 `“...”` / `「...」` 内的 CJK 字数 ÷ 全文 CJK 字数。
4. **4-gram 重复率**：先移除标点/空白只留 CJK，令 total=max(0,N-3)、unique=不同 4-gram 数，
   `repeat = 1 - unique/total`（A=0 时为 0）。
5. **清单命中数**：给定负面清单短语，按**不重叠子串**计数并求和。

## 计算结果（浮点 4 位）

| 指标 | 值 |
|---|---|
| CJK 字数 | 846 |
| 句数 | 54 |
| 平均句长 | 15.6667 |
| 句长 CV | 0.5684 |
| 对话占比 | 0.0827 |
| 4-gram 重复率 | 0.0059 |
| 清单命中数 | 2 |

命中短语：`空气仿佛凝固`、`心中五味杂陈`。

## 参考（网络调研）

- 中文 AI 写作特征的句长变异/连词密度检查：[KKKKhazix/human-writing](https://github.com/KKKKhazix/human-writing)
- 中文网文 AI 率指标（TTR、句长 CV、段落模板）：[qiuxinyuan321/novel-writer-master](https://github.com/qiuxinyuan321/novel-writer-master)
- burstiness 单指标实测 AUROC≈0.72，只能作弱信号：[andrescas168/ai-text-verifier](https://github.com/andrescas168/ai-text-verifier)
- 中文小说 n-gram/风格计量参考：[li-han-wan-nangong/fanren-novel-stylometry](https://github.com/li-han-wan-nangong/fanren-novel-stylometry)
- 公开中文语料（授权各异，本项目黄金样本未直接转载）：[liuhuanyong/ChineseNLPCorpus](https://github.com/liuhuanyong/ChineseNLPCorpus)、[MNBVC](https://github.com/esbatmop/MNBVC)

> 这些指标是**文风护栏**，不是 AI 内容检测器；不用于对用户稿件做“AI 判定”。
