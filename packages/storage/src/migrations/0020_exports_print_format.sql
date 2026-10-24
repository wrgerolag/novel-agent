-- 0020_exports_print_format.sql
-- down: ALTER TABLE exports DROP CONSTRAINT IF EXISTS exports_format_check;
--       ALTER TABLE exports ADD CONSTRAINT exports_format_check CHECK (format IN ('txt', 'docx', 'epub'));
--
-- 批次 7.1：导出增加 print（A4 打印稿）。
-- 只放宽 CHECK，不新增表、不加列；表数仍为 56。

ALTER TABLE exports DROP CONSTRAINT IF EXISTS exports_format_check;
ALTER TABLE exports
  ADD CONSTRAINT exports_format_check CHECK (format IN ('txt', 'docx', 'epub', 'print'));

COMMENT ON COLUMN exports.format IS
  '批次 7.1：txt/docx/epub/print；print 是 A4 打印稿（docx 容器：宋体、1.5 行距、页脚页码、章起新页）';
