-- Codex Independent Audit Hardening Migration (ERP-001..ERP-040)

-- ERP-001 / ERP-002: Atomic Idempotency Key Reservation + User/Payload Scoping
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS request_hash TEXT;
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'completed';
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_idempotency_biz_user ON idempotency_keys(business_id, user_id, updated_at DESC);

-- ERP-028: UUID-backed Depreciation Runs (fixes UUID source_id incompatibility on journal_entries)
CREATE TABLE IF NOT EXISTS fixed_asset_depreciation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  total_amount BIGINT NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  processed_count INT NOT NULL DEFAULT 0,
  journal_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, period_ym)
);
CREATE INDEX IF NOT EXISTS idx_fa_dep_runs_biz ON fixed_asset_depreciation_runs(business_id, period_ym);

-- ERP-040: Durable Recurring Journal Execution Lock / Uniqueness per Period
CREATE TABLE IF NOT EXISTS recurring_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  template_id UUID NOT NULL REFERENCES recurring_templates(id) ON DELETE CASCADE,
  period_key TEXT NOT NULL,
  journal_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
  executed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, template_id, period_key)
);

-- ERP-033: Refresh Token lookup performance index
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_active ON refresh_tokens(revoked, expires_at);

-- ERP-039: Partial Unique Constraints preventing duplicate active bank reconciliation matches
CREATE UNIQUE INDEX IF NOT EXISTS idx_bsl_uniq_reconciled_entry
  ON bank_statement_lines(business_id, matched_entry_id)
  WHERE status = 'reconciled' AND matched_entry_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bsl_uniq_reconciled_payment
  ON bank_statement_lines(business_id, matched_payment_id)
  WHERE status = 'reconciled' AND matched_payment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bsl_uniq_reconciled_cheque
  ON bank_statement_lines(business_id, matched_cheque_id)
  WHERE status = 'reconciled' AND matched_cheque_id IS NOT NULL;
