-- =========================================================================
-- MIGRATION 005: Version 3 Security, Integrity & Accounting Hardening
-- Additive only; preserves all production data and audit history.
-- =========================================================================

-- BL-V3-001: Genuine GST Provider Verification Columns & Mark Simulated Records Unverified
ALTER TABLE gst_compliance_records
  ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS provider_name TEXT,
  ADD COLUMN IF NOT EXISTS provider_request_id TEXT,
  ADD COLUMN IF NOT EXISTS signed_qr_payload TEXT,
  ADD COLUMN IF NOT EXISTS valid_upto TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS provider_response JSONB NOT NULL DEFAULT '{}'::jsonb;

UPDATE gst_compliance_records
SET verification_status = 'unverified'
WHERE provider_name IS NULL AND record_type IN ('einvoice', 'ewaybill') AND status = 'generated';

-- BL-V3-009: Secure 2FA Pending Enrollment, Replay Protection & Rate Limiting
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS pending_totp_secret TEXT,
  ADD COLUMN IF NOT EXISTS pending_totp_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS totp_failed_attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS totp_locked_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_totp_step BIGINT;

-- BL-V3-004: Durable Cheque Reminder Delivery Tracking
ALTER TABLE reminder_log
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'sent',
  ADD COLUMN IF NOT EXISTS provider_message_id TEXT,
  ADD COLUMN IF NOT EXISTS error_message TEXT,
  ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- BL-V3-005: Item Weight & Van Load Settlement Tracking
ALTER TABLE items
  ADD COLUMN IF NOT EXISTS unit_weight_kg NUMERIC(14,4);

ALTER TABLE van_loads
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS measured_weight_kg NUMERIC(14,4),
  ADD COLUMN IF NOT EXISTS settled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS discrepancy_notes TEXT;

-- BL-V3-006: Accounting-Integrated Delivery Collections & Remittance
ALTER TABLE deliveries
  ADD COLUMN IF NOT EXISTS party_id UUID REFERENCES parties(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS receipt_id UUID,
  ADD COLUMN IF NOT EXISTS cheque_id UUID,
  ADD COLUMN IF NOT EXISTS settlement_status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_biz_idem
  ON deliveries (business_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';

-- BL-V3-010 / BL-V3-013: Source Document & Line Traceability + Branch Isolation
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS source_doc_id UUID,
  ADD COLUMN IF NOT EXISTS source_doc_kind TEXT;

ALTER TABLE document_lines
  ADD COLUMN IF NOT EXISTS source_line_id UUID;

-- BL-V3-014: Separate Landed Cost Adjustments (Stock On-Hand vs COGS + GL Journal)
CREATE TABLE IF NOT EXISTS landed_cost_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  source_doc_type TEXT NOT NULL,
  source_doc_id UUID NOT NULL,
  adjustment_date DATE NOT NULL,
  allocation_basis TEXT NOT NULL DEFAULT 'value',
  payable_account_id UUID NOT NULL REFERENCES accounts(id),
  total_amount BIGINT NOT NULL CHECK (total_amount > 0),
  inventory_amount BIGINT NOT NULL DEFAULT 0,
  cogs_amount BIGINT NOT NULL DEFAULT 0,
  allocations JSONB NOT NULL DEFAULT '[]'::jsonb,
  journal_id UUID REFERENCES journal_entries(id),
  reversal_journal_id UUID REFERENCES journal_entries(id),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- BL-V3-015: Persistent Disaster Recovery Verification Audit Logs
CREATE TABLE IF NOT EXISTS dr_verification_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID,
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'not_tested')),
  backup_checksum TEXT,
  schema_version TEXT,
  duration_ms INT NOT NULL DEFAULT 0,
  checks JSONB NOT NULL DEFAULT '{}'::jsonb,
  errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  verified_by UUID REFERENCES users(id),
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
