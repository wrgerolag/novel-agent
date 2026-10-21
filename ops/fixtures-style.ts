/**
 * S1-QA-04 ⑥：文风回归基线物（独立实现，不 import 被测 StyleChecker）。
 *
 * 产出：
 * - `fixtures/style/golden-01.txt`：原创中文小说片段（≥800 字，含对话、长短句与 2 处负面清单套话）；
 * - `fixtures/style/expected.json`：句长 CV / 对话占比 / 4-gram 重复率 / 清单命中数（浮点 4 位）；
 * - `bench/golden/README.md`：公式、计算过程与参考链接。
 *
 * 用法：`pnpm fixtures:style`
 */
'use strict';

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const GOLDEN_TEXT = `雨是后半夜停的。沈砚推开木门时，檐角还在滴水，一滴一滴，落在青石阶上，像有人在门外数着更漏。他站了很久，才把肩上的水汽抖落，抬脚往巷子里走。

“你来晚了。”老周坐在灯下，桌上摊着一封没有署名的信。灯芯短了，火苗贴着油面，随时要灭。老周没有抬头，只把信往他那边推了推，指尖在纸角上停了停。

沈砚没有坐。他看见信纸边缘有一道细细的裂口，像是被人反复折过。窗外有马车经过，车轮碾过积水，声音一直拖到长街尽头才散。他忽然想起三年前的雪夜，想起那盏没有点亮的灯。

“信是谁送来的？”他问。

“一个孩子。”老周说，“把信放下就跑了，鞋上全是泥。”

沈砚把信收进袖中。空气仿佛凝固，连灯焰都不再晃。他知道老周还有话没说，也知道自己不该在这里问。可他到底还是问了：“你看见他的脸了吗？”

老周终于抬头。那双眼睛里有他熟悉的东西，疲惫、迟疑，还有一点被雨夜磨钝的锋利。他慢慢摇头，又像是点头。灯下两个人的影子落在墙上，一长一短，谁也没有先动。

巷口传来打更的声音。三更了。沈砚把门推开一条缝，冷风从缝里挤进来，灯芯“啪”地爆了一下。他听见自己的心跳，听见远处水声，听见老周在身后轻轻叹了口气。

“有些事，”老周说，“不是找到了信就能问明白的。”

沈砚没有回头。他走进雨后的长街，掌心还留着那封信的凉意。天快亮了，街边的店铺一间间卸下门板，热气从蒸笼里冒出来，混着湿泥和柴火的味道。他忽然觉得心中五味杂陈，却说不出是哪一个念头让他停住了脚。

长街尽头有一家卖纸鸢的铺子，门板只卸了一半。掌柜的坐在门槛上削竹篾，头也不抬地说：“今天不卖。”沈砚问他为什么。掌柜的把竹篾在膝上磕了磕，说：“风不对。”

沈砚抬头。天边压着一层铅灰色的云，风从北岸渡口吹来，带着河泥的腥气。他想起阿绫说过，纸鸢要等风稳了才放，风太急，线会断。那时候她站在石阶上，衣袖被风吹得鼓起来，像一只没有飞走的鸟。

“那就等风稳了再来。”他说。

掌柜的这才看他一眼：“你等得起吗？”

沈砚没有答。他把袖中的信按了按，转身往北岸走。渡口的船还没有开，船夫蹲在岸边修补一张旧网，网眼里卡着几片枯叶。河面上浮着薄雾，对岸的灯火一盏盏灭下去。他站在风口，忽然听见有人叫他的名字。

声音很轻，像是从水底浮上来的。

他回头。长街空着，只有一辆马车停在石阶下，车帘被风掀起一角。没有人。沈砚站了很久，直到河面的雾散开，才慢慢把掌心摊开。那封信还在，纸角已经被他的体温焐软。`;

const NEGATIVE_PHRASES = ['空气仿佛凝固', '心中五味杂陈'] as const;

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu;
const CJK_ONE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

/** 独立实现：按中文句末标点/换行切句，句长只数 CJK 字（不含标点）。 */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch === '\n') {
      if (current.trim() !== '' && CJK_ONE.test(current)) out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
    if ('。！？!?…'.includes(ch)) {
      const next = text[i + 1];
      if (next === '”' || next === '」' || next === '’' || next === '』') {
        current += next;
        i += 1;
      }
      if (current.trim() !== '' && CJK_ONE.test(current)) out.push(current.trim());
      current = '';
    }
  }
  if (current.trim() !== '' && CJK_ONE.test(current)) out.push(current.trim());
  return out;
}

function countCjk(text: string): number {
  return text.match(CJK)?.length ?? 0;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

interface StyleGoldenMetrics {
  charCount: number;
  sentenceCount: number;
  avgSentenceLen: number;
  sentenceCv: number;
  dialogueRatio: number;
  gram4Repeat: number;
  negativeHits: number;
}

function computeMetrics(text: string): StyleGoldenMetrics {
  const chars = countCjk(text);
  const sentences = splitSentences(text);
  const lengths = sentences.map((sentence) => countCjk(sentence)).filter((length) => length > 0);
  const sentenceCount = lengths.length;
  const mean = sentenceCount === 0 ? 0 : lengths.reduce((sum, length) => sum + length, 0) / sentenceCount;
  const variance =
    sentenceCount === 0
      ? 0
      : lengths.reduce((sum, length) => sum + (length - mean) ** 2, 0) / sentenceCount;
  const cv = mean === 0 ? 0 : Math.sqrt(variance) / mean;

  let dialogueChars = 0;
  for (const match of text.matchAll(/“([^”]*)”|「([^」]*)」/gu)) {
    dialogueChars += countCjk(match[1] ?? match[2] ?? '');
  }
  const dialogueRatio = chars === 0 ? 0 : dialogueChars / chars;

  const cjkOnly = text.match(CJK)?.join('') ?? '';
  const totalGram4 = Math.max(0, cjkOnly.length - 3);
  const uniqueGram4 = new Set<string>();
  for (let i = 0; i + 4 <= cjkOnly.length; i += 1) uniqueGram4.add(cjkOnly.slice(i, i + 4));
  const gram4Repeat = totalGram4 === 0 ? 0 : 1 - uniqueGram4.size / totalGram4;

  let negativeHits = 0;
  for (const phrase of NEGATIVE_PHRASES) {
    let index = 0;
    while (true) {
      const found = text.indexOf(phrase, index);
      if (found < 0) break;
      negativeHits += 1;
      index = found + phrase.length;
    }
  }

  return {
    charCount: chars,
    sentenceCount,
    avgSentenceLen: round4(mean),
    sentenceCv: round4(cv),
    dialogueRatio: round4(dialogueRatio),
    gram4Repeat: round4(gram4Repeat),
    negativeHits,
  };
}

function buildMarkdown(metrics: StyleGoldenMetrics): string {
  return `# 文风黄金值（QA-04 ⑥ / AI-07 对拍基线）

## 样本

- 文件：\`fixtures/style/golden-01.txt\`
- 来源：**原创中文小说片段**（非公开语料转载，规避版权问题；≥800 字，含对话、长短句与 2 处负面清单套话）。
- 生成/计算脚本：\`ops/fixtures-style.ts\`（独立实现，**不 import** \`ai-engine/style\` 的被测实现）。

## 公式（与 \`packages/ai-engine/src/style/metrics.ts\` 必须逐条一致）

1. **切句**：按 \`。！？!?…\` 与换行切分，忽略不含 CJK 的片段；句长=该句 CJK 字数（不含标点）。
2. **句长 CV**：\`populationStdDev(sentenceLengths) / mean(sentenceLengths)\`（总体标准差，除以 n；不是样本标准差）。
3. **对话占比**：中文引号 \`“...”\` / \`「...」\` 内的 CJK 字数 ÷ 全文 CJK 字数。
4. **4-gram 重复率**：先移除标点/空白只留 CJK，令 total=max(0,N-3)、unique=不同 4-gram 数，
   \`repeat = 1 - unique/total\`（A=0 时为 0）。
5. **清单命中数**：给定负面清单短语，按**不重叠子串**计数并求和。

## 计算结果（浮点 4 位）

| 指标 | 值 |
|---|---|
| CJK 字数 | ${String(metrics.charCount)} |
| 句数 | ${String(metrics.sentenceCount)} |
| 平均句长 | ${metrics.avgSentenceLen.toFixed(4)} |
| 句长 CV | ${metrics.sentenceCv.toFixed(4)} |
| 对话占比 | ${metrics.dialogueRatio.toFixed(4)} |
| 4-gram 重复率 | ${metrics.gram4Repeat.toFixed(4)} |
| 清单命中数 | ${String(metrics.negativeHits)} |

命中短语：\`${NEGATIVE_PHRASES.join('`、`')}\`。

## 参考（网络调研）

- 中文 AI 写作特征的句长变异/连词密度检查：[KKKKhazix/human-writing](https://github.com/KKKKhazix/human-writing)
- 中文网文 AI 率指标（TTR、句长 CV、段落模板）：[qiuxinyuan321/novel-writer-master](https://github.com/qiuxinyuan321/novel-writer-master)
- burstiness 单指标实测 AUROC≈0.72，只能作弱信号：[andrescas168/ai-text-verifier](https://github.com/andrescas168/ai-text-verifier)
- 中文小说 n-gram/风格计量参考：[li-han-wan-nangong/fanren-novel-stylometry](https://github.com/li-han-wan-nangong/fanren-novel-stylometry)
- 公开中文语料（授权各异，本项目黄金样本未直接转载）：[liuhuanyong/ChineseNLPCorpus](https://github.com/liuhuanyong/ChineseNLPCorpus)、[MNBVC](https://github.com/esbatmop/MNBVC)

> 这些指标是**文风护栏**，不是 AI 内容检测器；不用于对用户稿件做“AI 判定”。
`;
}

async function main(): Promise<void> {
  const metrics = computeMetrics(GOLDEN_TEXT);
  if (metrics.charCount < 800) {
    throw new Error(`黄金样本不足 800 字：${String(metrics.charCount)}`);
  }
  const expected = {
    version: 1,
    file: 'golden-01.txt',
    generatedBy: 'ops/fixtures-style.ts',
    independentOf: 'packages/ai-engine/src/style/metrics.ts',
    negativePhrases: [...NEGATIVE_PHRASES],
    metrics,
  };

  const fixtureDir = resolve('fixtures/style');
  await mkdir(fixtureDir, { recursive: true });
  await mkdir(resolve('bench/golden'), { recursive: true });
  await writeFile(resolve(fixtureDir, 'golden-01.txt'), `${GOLDEN_TEXT}\n`, 'utf8');
  await writeFile(
    resolve(fixtureDir, 'expected.json'),
    `${JSON.stringify(expected, null, 2)}\n`,
    'utf8',
  );
  await writeFile(resolve('bench/golden/README.md'), buildMarkdown(metrics), 'utf8');

  console.log(JSON.stringify(metrics, null, 2));
  console.log('写入 fixtures/style/golden-01.txt、expected.json、bench/golden/README.md');
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
