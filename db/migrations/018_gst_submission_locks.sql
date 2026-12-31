-- 018_gst_submission_locks.sql
-- Additive, backward-compatible hardening for AUD-07, AUD-08, and AUD-13:
--   1. Durable operation_key unique partial index preventing concurrent duplicate active GST provider submissions.
--   2. Explicit entry_date column for canonical statutory accounting date reporting (AUD-13).
--   3. Preserves all existing rows and does not alter previous migrations 001-017.

ALTER TABLE gst_compliance_records
  ADD COLUMN IF NOT EXISTS operation_key TEXT;

ALTER TABLE gst_compliance_records
  ADD COLUMN IF NOT EXISTS entry_date DATE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_gst_compliance_active_op_key
  ON gst_compliance_records(business_id, operation_key)
  WHERE operation_key IS NOT NULL
    AND status NOT IN ('cancelled', 'failed');
