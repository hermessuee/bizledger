-- Migration 008: BizLedger V5 Indian HRMS Phase B (Statutory Exports, Partial Remittances & Formula Versioning)
-- Additive migration preserving existing records cleanly.

-- 1. Extend salary_components with formula_version tracking
ALTER TABLE salary_components
  ADD COLUMN IF NOT EXISTS formula_version INT NOT NULL DEFAULT 1;

-- 2. Extend statutory_remittances for partial remittances, internal bank references & authorized reversals
ALTER TABLE statutory_remittances
  DROP CONSTRAINT IF EXISTS statutory_remittances_status_check;

ALTER TABLE statutory_remittances
  ADD COLUMN IF NOT EXISTS bank_reference TEXT,
  ADD COLUMN IF NOT EXISTS reversal_journal_id UUID,
  ADD COLUMN IF NOT EXISTS payment_batches JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE statutory_remittances
  ADD CONSTRAINT statutory_remittances_status_check
  CHECK (status IN ('due','partially_paid','paid','reversed'));
