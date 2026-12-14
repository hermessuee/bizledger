-- Migration 009: BizLedger V5 Indian HRMS Phase C (Employee Docs/Lifecycle, Shift Rosters, Attendance Requests, Leave Policy Extensions & Settlement Approval)
-- Additive migration preserving all historical records cleanly.

-- 1. Extend employees with dependants & exit_checklist
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS dependants JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS exit_checklist JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. Employee Documents (with issue/expiry tracking)
CREATE TABLE IF NOT EXISTS employee_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL,
  title TEXT NOT NULL,
  issue_date DATE,
  expiry_date DATE,
  mime_type TEXT,
  file_size_bytes INT DEFAULT 0,
  file_data_base64 TEXT,
  storage_url TEXT,
  uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_emp_docs_biz_emp ON employee_documents (business_id, employee_id);
CREATE INDEX IF NOT EXISTS idx_emp_docs_expiry ON employee_documents (business_id, expiry_date) WHERE expiry_date IS NOT NULL;

-- 3. Shift Templates early-departure grace & Shift Rosters / Attendance Regularization & Overtime Requests
ALTER TABLE shift_templates
  ADD COLUMN IF NOT EXISTS early_departure_grace_mins INT NOT NULL DEFAULT 15,
  ADD COLUMN IF NOT EXISTS min_overtime_mins INT NOT NULL DEFAULT 30;

CREATE TABLE IF NOT EXISTS shift_rosters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  shift_id UUID NOT NULL REFERENCES shift_templates(id) ON DELETE CASCADE,
  effective_from DATE NOT NULL,
  effective_to DATE,
  rotation_cycle_days INT NOT NULL DEFAULT 0,
  rotation_shift_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shift_rosters_lookup ON shift_rosters (business_id, employee_id, effective_from DESC);

CREATE TABLE IF NOT EXISTS attendance_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  request_type TEXT NOT NULL CHECK (request_type IN ('regularization','overtime','comp_off')),
  attendance_date DATE NOT NULL,
  requested_status TEXT,
  overtime_minutes INT NOT NULL DEFAULT 0,
  comp_off_days NUMERIC(6,2) NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  rejection_reason TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_att_requests_biz_emp ON attendance_requests (business_id, employee_id, attendance_date);

-- 4. Leave Types & Multi-Level Leave Requests extensions
ALTER TABLE leave_types
  ADD COLUMN IF NOT EXISTS eligible_employment_types JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS max_accumulation NUMERIC(8,2) NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS allow_negative_balance BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS max_negative_days NUMERIC(6,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS encashable BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS approval_levels INT NOT NULL DEFAULT 1;

ALTER TABLE attendance_leaves
  ADD COLUMN IF NOT EXISTS current_approval_level INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS required_approval_levels INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS approval_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS is_comp_off BOOLEAN NOT NULL DEFAULT false;

-- 5. Employee Loans schedule & Final Settlements approval metadata
ALTER TABLE employee_loans
  ADD COLUMN IF NOT EXISTS installment_schedule JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE final_settlements
  ADD COLUMN IF NOT EXISTS other_deductions BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS notes TEXT;
