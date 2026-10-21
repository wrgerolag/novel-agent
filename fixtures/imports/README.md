# 半成品导入数据集（QA-04 ⑤）

- 生成命令：`pnpm fixtures:import`
- 生成器：`packages/ai-engine/src/import/fixture.ts`（固定模板，可重复哈希）
- 内容：20 章 / 约 15 万字原创模板文本，含 **12 处人工植入矛盾**（人物属性、年龄、身份、关系、物品位置、死亡后出场）
- `manuscript-20ch.txt`：带「第N章」标题，用于导入解析正常路径
- `manuscript-no-headings.txt`：无标题，用于 EX-19 按 3000 字降级切分
- `gold.json`：章节数、字数、12 处矛盾的首末原文（供检出率 ≥8/12 对拍）
- 大文本文件不入库（`.gitignore`），`gold.json` 入库；生成器与 gold 的哈希稳定
- 用途：S1-API-03 导入提交后的自动体检（`detectManuscriptContradictions` 确定性规则层）
