-- =========================================================================
-- MIGRATION 005b: Version 4 Audit Remaining Core ERP Hardening (BL-V4-001..008)
-- Additive only; keeps 006 cleanly reserved for HRMS Phase A-D.
-- =========================================================================

ALTER TABLE gst_compliance_records
  ADD COLUMN IF NOT EXISTS gsp_environment TEXT;

ALTER TABLE van_loads
  ADD COLUMN IF NOT EXISTS discrepancy_approved_by UUID REFERENCES users(id);

ALTER TABLE deliveries
  ADD COLUMN IF NOT EXISTS delivered_at DATE;
