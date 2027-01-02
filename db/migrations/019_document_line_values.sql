-- NULL preserves legacy rows. Their values are recovered from document totals
-- and original GRN adjustments when the accounting evidence is unambiguous.
ALTER TABLE document_lines
  ADD COLUMN IF NOT EXISTS is_fixed_rate BOOLEAN,
  ADD COLUMN IF NOT EXISTS allocated_accrual BIGINT CHECK (allocated_accrual >= 0);
