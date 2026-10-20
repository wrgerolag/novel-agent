# 参考书语料（S1-QA-04 数据工厂 · 参考书部分）

由 `ops/fixtures-refs.ts` 生成，**不入库**（体积 2MB+，且可由固定 seed 在 4 秒内重建）。

## 生成

```bash
pnpm fixtures:refs                      # 默认 fixtures/refs，满规模（121 万字）
pnpm fixtures:refs --scale=0.02         # 小规模（本地联调快）
pnpm fixtures:refs --out=/tmp/refs      # 指定目录
```

随机源是进程内 xorshift32，与 Node/平台无关：**同一命令两次运行，文件 sha256 一致**，
所以「章节数 vs 金标准」的断言在任意机器上都可复现。

## 内容

| 文件 | 格式 | 字数 | 生成章节数 | 期望检出章节数 |
|---|---|---|---|---|
| `ref-a-50w.txt` | txt（UTF-8） | 505,249 | 200 | 201 |
| `ref-b-50w.docx` | docx（OOXML） | 504,086 | 180 | 181 |
| `ref-c-20w.epub` | epub（每章一个 XHTML） | 201,318 | 60 | 61 |
| 合计 | | 1,210,653 | | |

**期望检出 = 生成章节 + 1**：每本开头有《书名》与「作者：」两行，解析时被判为前导内容，
独占 `idx=0` 一章（标题记为「开篇」）。这条规则同时保证正文不会因为前导被静默丢弃。

`gold.json` 的 `chapters`/`words` 来自**生成器自身的记账**，不是「跑一遍解析器回填」——
后者等于用被测实现给自己打分。

## 损坏件（EX-01 单本失败隔离）

| 文件 | 成因 | 期望 code |
|---|---|---|
| `corrupt-01-truncated.docx` | 下载截断（砍掉后一半字节） | `E_REF_ZIP_INVALID` |
| `corrupt-02-not-a-zip.docx` | 伪扩展名（内容不是 ZIP） | `E_REF_ZIP_INVALID` |
| `corrupt-03-empty.txt` | 空文件（0 字节） | `E_REF_EMPTY` |
| `corrupt-04-bad-encoding.txt` | 既非 UTF-8 也非 GBK/GB18030 | `E_REF_ENCODING` |

## 验收怎么跑

```bash
pnpm refs:verify --target=test --dir=fixtures/refs
```

覆盖：章节数误差 ≤5%、分段耗时（提取/分章/切块/落库）、重跑幂等（行数 + uuid 均不变）、
四种损坏件 code 精确匹配。脚本会重建 `public` schema，**只允许 `--target=test`**。
