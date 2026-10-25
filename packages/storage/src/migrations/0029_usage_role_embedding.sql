-- 0029_usage_role_embedding.sql
-- down: ALTER TABLE usage_ledger DROP CONSTRAINT IF EXISTS usage_ledger_role_check; ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_role_check CHECK (role IN ('memory', 'writer', 'auditor'));
--
-- 嵌入调用也要进成本看板（token 可观测；价目表暂无 embedding 价目 → cost_micro=0）。
-- 只扩 usage_ledger 的角色检查；generations.role 仍只有三角色（嵌入不建 generation）。表数不变（57）。
ALTER TABLE usage_ledger DROP CONSTRAINT IF EXISTS usage_ledger_role_check;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_role_check
  CHECK (role IN ('memory', 'writer', 'auditor', 'embedding'));
