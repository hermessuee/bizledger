-- Migration 006: BizLedger V4 Indian HRMS Core (Phases A-D)
-- Additive, non-destructive migration preserving existing employee IDs, leave balances & historical payroll runs.

-- 1. Organization Masters
CREATE TABLE IF NOT EXISTS hr_departments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS hr_designations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS hr_grades (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  level_order INT NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, code)
);

-- 2. Extend employees (preserving existing business_id, emp_code uniqueness & IDs)
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS employment_type TEXT NOT NULL DEFAULT 'full_time',
  ADD COLUMN IF NOT EXISTS employment_status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS dob DATE,
  ADD COLUMN IF NOT EXISTS address TEXT,
  ADD COLUMN IF NOT EXISTS emergency_contact TEXT,
  ADD COLUMN IF NOT EXISTS manager_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS department_id UUID REFERENCES hr_departments(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS designation_id UUID REFERENCES hr_designations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS grade_id UUID REFERENCES hr_grades(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cost_centre_id UUID REFERENCES cost_centres(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS work_location TEXT,
  ADD COLUMN IF NOT EXISTS probation_end_date DATE,
  ADD COLUMN IF NOT EXISTS confirmation_date DATE,
  ADD COLUMN IF NOT EXISTS exit_date DATE,
  ADD COLUMN IF NOT EXISTS exit_reason TEXT,
  ADD COLUMN IF NOT EXISTS state_code TEXT DEFAULT '32',
  ADD COLUMN IF NOT EXISTS pan_masked TEXT,
  ADD COLUMN IF NOT EXISTS uan TEXT,
  ADD COLUMN IF NOT EXISTS esic_no TEXT,
  ADD COLUMN IF NOT EXISTS bank_name TEXT,
  ADD COLUMN IF NOT EXISTS bank_ifsc TEXT,
  ADD COLUMN IF NOT EXISTS bank_account_masked TEXT,
  ADD COLUMN IF NOT EXISTS bank_account_encrypted TEXT,
  ADD COLUMN IF NOT EXISTS bank_maker_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS bank_verified_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS bank_verified_status TEXT NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS pf_eligible BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS esi_eligible BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pt_eligible BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS tax_regime TEXT NOT NULL DEFAULT 'new',
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_business_user ON employees (business_id, user_id) WHERE user_id IS NOT NULL;

ALTER TABLE employees
  ALTER COLUMN leave_balance TYPE NUMERIC(8,2) USING leave_balance::NUMERIC(8,2);

CREATE TABLE IF NOT EXISTS employee_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('joined','probation_confirmed','transfer','promotion','salary_revision','bank_update','resignation','exit','rehire')),
  effective_date DATE NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Extend attendance_leaves & add Shift/Punch/Attendance Engine + Append-only Leave Ledger
ALTER TABLE attendance_leaves
  ALTER COLUMN days TYPE NUMERIC(8,2) USING days::NUMERIC(8,2);

ALTER TABLE attendance_leaves
  ADD COLUMN IF NOT EXISTS leave_type_code TEXT NOT NULL DEFAULT 'EL',
  ADD COLUMN IF NOT EXISTS is_half_day BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS half_day_slot TEXT,
  ADD COLUMN IF NOT EXISTS is_unpaid BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS leave_types (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  is_paid BOOLEAN NOT NULL DEFAULT true,
  allow_half_day BOOLEAN NOT NULL DEFAULT true,
  exclude_weekends BOOLEAN NOT NULL DEFAULT true,
  exclude_holidays BOOLEAN NOT NULL DEFAULT true,
  accrual_per_month NUMERIC(6,2) NOT NULL DEFAULT 0,
  max_carry_forward NUMERIC(6,2) NOT NULL DEFAULT 0,
  probation_allowed BOOLEAN NOT NULL DEFAULT true,
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS leave_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  leave_type_code TEXT NOT NULL DEFAULT 'EL',
  entry_type TEXT NOT NULL CHECK (entry_type IN ('opening','accrual','usage','reversal','adjustment','expiry','encashment')),
  unit_days NUMERIC(8,2) NOT NULL CHECK (unit_days <> 0),
  balance_after NUMERIC(8,2) NOT NULL,
  ref_id UUID,
  idempotency_key TEXT,
  notes TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_leave_ledger_idem ON leave_ledger (business_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS shift_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  start_min INT NOT NULL CHECK (start_min >= 0 AND start_min < 1440),
  end_min INT NOT NULL CHECK (end_min >= 0 AND end_min < 1440),
  break_mins INT NOT NULL DEFAULT 0 CHECK (break_mins >= 0),
  grace_mins INT NOT NULL DEFAULT 15 CHECK (grace_mins >= 0),
  is_overnight BOOLEAN NOT NULL DEFAULT false,
  weekly_offs JSONB NOT NULL DEFAULT '[0]'::jsonb,
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS holidays (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  holiday_date DATE NOT NULL,
  name TEXT NOT NULL,
  is_optional BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_holidays_biz_branch_date ON holidays (business_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), holiday_date);

CREATE TABLE IF NOT EXISTS attendance_punches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  punch_time TIMESTAMPTZ NOT NULL,
  punch_type TEXT NOT NULL CHECK (punch_type IN ('in','out')),
  source TEXT NOT NULL DEFAULT 'manual',
  source_event_id TEXT,
  work_mode TEXT NOT NULL DEFAULT 'office' CHECK (work_mode IN ('office','wfh','field')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_punches_source_event ON attendance_punches (business_id, source_event_id) WHERE source_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS attendance_daily (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  attendance_date DATE NOT NULL,
  shift_id UUID REFERENCES shift_templates(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('present','absent','half_day','holiday','weekly_off','leave','missing_punch','wfh')),
  work_minutes INT NOT NULL DEFAULT 0,
  overtime_minutes INT NOT NULL DEFAULT 0,
  late_minutes INT NOT NULL DEFAULT 0,
  notes TEXT,
  locked BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, employee_id, attendance_date)
);

CREATE TABLE IF NOT EXISTS attendance_periods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  closed_at TIMESTAMPTZ,
  snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (business_id, period_ym)
);

-- 4. Payroll & Statutory Engine (Keeping payroll_runs.UNIQUE(business_id, period_ym) intact)
ALTER TABLE payroll_runs
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS run_scope TEXT NOT NULL DEFAULT 'company',
  ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'approved',
  ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS prepared_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payment_state TEXT NOT NULL DEFAULT 'unverified_legacy',
  ADD COLUMN IF NOT EXISTS paid_amount BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS employer_cost BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS statutory_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS rule_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS reversal_journal_id UUID,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS salary_components (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('earning','deduction','employer_contrib','reimbursement')),
  formula TEXT,
  fixed_amount BIGINT NOT NULL DEFAULT 0,
  is_taxable BOOLEAN NOT NULL DEFAULT true,
  is_pf_wage BOOLEAN NOT NULL DEFAULT false,
  is_esi_wage BOOLEAN NOT NULL DEFAULT false,
  is_prorated BOOLEAN NOT NULL DEFAULT true,
  account_code TEXT,
  sort_order INT NOT NULL DEFAULT 10,
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS employee_salary_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  effective_from DATE NOT NULL,
  payable_days_mode TEXT NOT NULL DEFAULT 'calendar' CHECK (payable_days_mode IN ('calendar','fixed_30','working_days')),
  components JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payroll_payment_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  payroll_run_id UUID NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  pay_date DATE NOT NULL,
  bank_account_id UUID NOT NULL REFERENCES accounts(id),
  total_amount BIGINT NOT NULL CHECK (total_amount > 0),
  status TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid','failed','reversed')),
  bank_reference TEXT,
  export_checksum TEXT,
  journal_id UUID,
  reversal_journal_id UUID,
  idempotency_key TEXT,
  allocations JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_pay_idem ON payroll_payment_batches (business_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS statutory_remittances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  statutory_type TEXT NOT NULL CHECK (statutory_type IN ('epf','esic','pt','tds','lwf')),
  state_code TEXT,
  due_date DATE NOT NULL,
  amount_due BIGINT NOT NULL DEFAULT 0,
  amount_paid BIGINT NOT NULL DEFAULT 0,
  challan_no TEXT,
  paid_date DATE,
  bank_account_id UUID REFERENCES accounts(id),
  journal_id UUID,
  status TEXT NOT NULL DEFAULT 'due' CHECK (status IN ('due','paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS employee_loans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  loan_type TEXT NOT NULL DEFAULT 'advance' CHECK (loan_type IN ('advance','loan')),
  principal_amount BIGINT NOT NULL CHECK (principal_amount > 0),
  emi_amount BIGINT NOT NULL CHECK (emi_amount > 0),
  recovered_amount BIGINT NOT NULL DEFAULT 0,
  disburse_date DATE NOT NULL,
  journal_id UUID,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS employee_tax_declarations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  financial_year TEXT NOT NULL,
  regime TEXT NOT NULL DEFAULT 'new' CHECK (regime IN ('new','old')),
  sec_80c BIGINT NOT NULL DEFAULT 0,
  sec_80d BIGINT NOT NULL DEFAULT 0,
  hra_rent_annual BIGINT NOT NULL DEFAULT 0,
  other_exemptions BIGINT NOT NULL DEFAULT 0,
  prev_employer_income BIGINT NOT NULL DEFAULT 0,
  prev_employer_tds BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','verified','rejected')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, employee_id, financial_year)
);

CREATE TABLE IF NOT EXISTS final_settlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  exit_date DATE NOT NULL,
  salary_due BIGINT NOT NULL DEFAULT 0,
  leave_encashment BIGINT NOT NULL DEFAULT 0,
  gratuity_bonus BIGINT NOT NULL DEFAULT 0,
  loan_recovery BIGINT NOT NULL DEFAULT 0,
  notice_adjustment BIGINT NOT NULL DEFAULT 0,
  net_payable BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','paid')),
  journal_id UUID,
  payment_journal_id UUID,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, employee_id)
);

-- 5. Phase D: Recruitment, Onboarding, Performance & FMCG Incentives
CREATE TABLE IF NOT EXISTS recruitment_requisitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  department_id UUID REFERENCES hr_departments(id) ON DELETE SET NULL,
  vacancies INT NOT NULL DEFAULT 1 CHECK (vacancies > 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','closed','cancelled')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hr_candidates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  requisition_id UUID REFERENCES recruitment_requisitions(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  stage TEXT NOT NULL DEFAULT 'applied' CHECK (stage IN ('applied','shortlisted','interview','offered','hired','rejected')),
  offered_basic BIGINT NOT NULL DEFAULT 0,
  offered_hra BIGINT NOT NULL DEFAULT 0,
  converted_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  retention_until DATE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS onboarding_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  completed BOOLEAN NOT NULL DEFAULT false,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS incentive_awards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  metric_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  amount BIGINT NOT NULL CHECK (amount >= 0),
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('draft','approved','included_in_payroll')),
  payroll_run_id UUID REFERENCES payroll_runs(id) ON DELETE SET NULL,
  approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, employee_id, period_ym)
);
