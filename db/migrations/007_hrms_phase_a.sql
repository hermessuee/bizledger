-- Migration 007: BizLedger V5 Indian HRMS Phase A Hardening
-- Additive, non-destructive migration preserving existing employee IDs, leave balances, and historical payroll runs.

-- 1. Extend employees with shift link, EPS eligibility, and ESIC continuity tracking
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS shift_id UUID REFERENCES shift_templates(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS eps_eligible BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS esi_continuity_until DATE;

-- 2. Extend attendance_periods with exception reason, exemption approver, and reopen audit
ALTER TABLE attendance_periods
  ADD COLUMN IF NOT EXISTS exemption_reason TEXT,
  ADD COLUMN IF NOT EXISTS exemption_approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reopened_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reopened_at TIMESTAMPTZ;

-- 3. Extend payroll_runs with separated deduction_breakdown and pinned statutory_rule_versions
ALTER TABLE payroll_runs
  ADD COLUMN IF NOT EXISTS deduction_breakdown JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS statutory_rule_versions JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 4. Effective-dated, jurisdiction-aware statutory rule versions table
CREATE TABLE IF NOT EXISTS statutory_rule_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  rule_type TEXT NOT NULL CHECK (rule_type IN ('epf','esic','pt','tds','lwf','gratuity')),
  jurisdiction_code TEXT NOT NULL DEFAULT 'IN',
  effective_from DATE NOT NULL,
  effective_to DATE,
  source_ref TEXT,
  verification_status TEXT NOT NULL DEFAULT 'draft' CHECK (verification_status IN ('draft','verified','rejected')),
  verified_by UUID REFERENCES users(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, rule_type, jurisdiction_code, effective_from)
);

CREATE INDEX IF NOT EXISTS idx_stat_rules_lookup
  ON statutory_rule_versions (business_id, rule_type, jurisdiction_code, effective_from DESC);

-- 5. Enforce unique non-null bank reference per business/run to guard duplicate payment confirmations
CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_pay_bank_ref
  ON payroll_payment_batches (business_id, payroll_run_id, bank_reference)
  WHERE bank_reference IS NOT NULL AND status = 'paid';
