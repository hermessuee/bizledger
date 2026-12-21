-- Critical ERP Stabilization & Final Hardening Migration (CR-01..CR-08)
-- Safe, additive, backward-compatible migration preserving all existing business records.

-- CR-08: Indexed, high-entropy O(1) refresh token lookup, rotation & revocation metadata
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS token_lookup_hash TEXT;
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS family_id UUID;
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS replaced_by_id UUID REFERENCES refresh_tokens(id) ON DELETE SET NULL;
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS revoked_reason TEXT;
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS idx_refresh_tokens_lookup
  ON refresh_tokens(token_lookup_hash)
  WHERE token_lookup_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_active
  ON refresh_tokens(user_id, revoked, expires_at DESC);

-- CR-07: Durable delivery cheque settlement allocations linked to cheques & invoices
ALTER TABLE cheque_documents ADD COLUMN IF NOT EXISTS business_id UUID REFERENCES businesses(id) ON DELETE CASCADE;
ALTER TABLE cheque_documents ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE cheque_documents ADD COLUMN IF NOT EXISTS delivery_id UUID;
ALTER TABLE cheque_documents ADD COLUMN IF NOT EXISTS settled_at TIMESTAMPTZ;
ALTER TABLE cheque_documents ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ;
ALTER TABLE cheque_documents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_cheque_documents_doc_status
  ON cheque_documents(document_id, status);
CREATE INDEX IF NOT EXISTS idx_cheque_documents_biz_chq
  ON cheque_documents(business_id, cheque_id);

-- CR-02 / CR-03: Fast indexed stock movement & journal reversal lookups (for docs beyond 5,000 cap)
CREATE INDEX IF NOT EXISTS idx_stock_movements_doc
  ON stock_movements(document_id)
  WHERE document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_je_reversal_of
  ON journal_entries(reversal_of)
  WHERE reversal_of IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_je_reversed_by
  ON journal_entries(reversed_by_entry_id)
  WHERE reversed_by_entry_id IS NOT NULL;

-- CR-06: Indexed stale-processing recovery & query-scoped idempotency support
CREATE INDEX IF NOT EXISTS idx_idempotency_status_updated
  ON idempotency_keys(status, updated_at);
