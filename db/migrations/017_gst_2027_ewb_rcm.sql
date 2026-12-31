-- 017_gst_2027_ewb_rcm.sql
-- Backward-compatible GST compliance updates effective 1 January 2027:
--   1. Adds optional cewb_no TEXT for Consolidated E-Way Bills (10/11 digits), distinct from ordinary ewb_no (12/14 digits).
--   2. Allows record_type = 'rcm_self_invoice' in gst_compliance_records for recipient-generated RCMDOM/RCMIMP e-invoices.
-- Note: ewb_no is already TEXT and supports both legacy 12-digit and new 14-digit identifiers without truncation.

ALTER TABLE gst_compliance_records
  ADD COLUMN IF NOT EXISTS cewb_no TEXT;

DO $$
DECLARE
  v_constraint TEXT;
BEGIN
  SELECT con.conname INTO v_constraint
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  WHERE rel.relname = 'gst_compliance_records'
    AND con.contype = 'c'
    AND pg_get_constraintdef(con.oid) LIKE '%record_type%';

  IF v_constraint IS NOT NULL THEN
    EXECUTE format('ALTER TABLE gst_compliance_records DROP CONSTRAINT %I', v_constraint);
  END IF;
END $$;

ALTER TABLE gst_compliance_records
  ADD CONSTRAINT gst_compliance_records_record_type_check
  CHECK (record_type IN ('einvoice', 'ewaybill', 'gstr2b', 'tds', 'tcs', 'rcm', 'rcm_self_invoice'));

CREATE INDEX IF NOT EXISTS idx_gst_compliance_ewb_no
  ON gst_compliance_records(business_id, ewb_no)
  WHERE ewb_no IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_gst_compliance_cewb_no
  ON gst_compliance_records(business_id, cewb_no)
  WHERE cewb_no IS NOT NULL;
