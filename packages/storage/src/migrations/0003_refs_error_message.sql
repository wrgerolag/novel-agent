-- 0003：参考书失败文案列
--
-- 为什么单独一条迁移（§5.4-3「一条文件一件事」）：
--   EX-01 要求「1 本损坏文件仅该本失败」，UI 需要把原因展示给用户。此前只有 `error_code`
--   （机器可读），人话原因（「第 3 本不是有效的 docx：ZIP 中央目录损坏」）没有地方存，
--   要么丢掉（用户只看到一串 code），要么挤进 JSON 列（不可检索）。
--   加一列 TEXT，改动极小、独立回滚，不与其它实体纠缠。
--
-- 注意：**不动 schema_version**（§5.4 口径：枚举/列增补类兼容改动不升版本号，
-- 只有 breaking 的形状变更才升）。

ALTER TABLE IF EXISTS refs ADD COLUMN IF NOT EXISTS error_message text;
