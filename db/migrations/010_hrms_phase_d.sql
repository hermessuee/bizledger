-- Phase D HRMS Migration: Recruitment Pipeline, Onboarding, Performance & FMCG KPIs, ESS Workflows & Notifications

ALTER TABLE recruitment_requisitions
  ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS min_salary BIGINT,
  ADD COLUMN IF NOT EXISTS max_salary BIGINT,
  ADD COLUMN IF NOT EXISTS description TEXT;

ALTER TABLE hr_candidates DROP CONSTRAINT IF EXISTS hr_candidates_stage_check;
ALTER TABLE hr_candidates
  ADD CONSTRAINT hr_candidates_stage_check CHECK (stage IN ('applied','shortlisted','interview','offered','accepted','hired','rejected'));

ALTER TABLE hr_candidates
  ADD COLUMN IF NOT EXISTS offer_status TEXT NOT NULL DEFAULT 'none' CHECK (offer_status IN ('none','issued','accepted','rejected')),
  ADD COLUMN IF NOT EXISTS offer_letter_no TEXT,
  ADD COLUMN IF NOT EXISTS offer_date DATE,
  ADD COLUMN IF NOT EXISTS expected_joining_date DATE,
  ADD COLUMN IF NOT EXISTS offer_response_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

CREATE TABLE IF NOT EXISTS recruitment_interviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  candidate_id UUID NOT NULL REFERENCES hr_candidates(id) ON DELETE CASCADE,
  round_name TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  interviewer_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  interviewer_name TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','completed','cancelled')),
  scorecards JSONB NOT NULL DEFAULT '[]'::jsonb,
  overall_rating NUMERIC(4,2),
  recommendation TEXT CHECK (recommendation IN ('strong_hire','hire','hold','reject')),
  feedback TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_recruitment_interviews_cand ON recruitment_interviews(business_id, candidate_id);

ALTER TABLE onboarding_tasks
  ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS verified_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS due_date DATE,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS hr_kpi_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'fmcg' CHECK (category IN ('fmcg','general','sales','operations')),
  unit TEXT NOT NULL DEFAULT 'score',
  formula TEXT,
  target_default NUMERIC(14,2) NOT NULL DEFAULT 100,
  weight_pct NUMERIC(6,2) NOT NULL DEFAULT 0,
  reporting_period TEXT NOT NULL DEFAULT 'monthly' CHECK (reporting_period IN ('monthly','quarterly','annual')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS performance_cycles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  period_from DATE NOT NULL,
  period_to DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','review','closed')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS performance_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  cycle_id UUID NOT NULL REFERENCES performance_cycles(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  reviewer_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  goals JSONB NOT NULL DEFAULT '[]'::jsonb,
  weighted_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','self_submitted','manager_reviewed','calibrated','closed')),
  increment_recommended_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
  increment_effective_from DATE,
  promotion_recommended_designation TEXT,
  travel_allowance_paise BIGINT NOT NULL DEFAULT 0,
  daily_allowance_paise BIGINT NOT NULL DEFAULT 0,
  self_submitted_at TIMESTAMPTZ,
  manager_reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, cycle_id, employee_id)
);
CREATE INDEX IF NOT EXISTS idx_performance_reviews_biz ON performance_reviews(business_id, cycle_id, employee_id);

CREATE TABLE IF NOT EXISTS ess_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  request_category TEXT NOT NULL CHECK (request_category IN ('reimbursement','travel','document','profile_update','bank_change')),
  title TEXT NOT NULL,
  request_date DATE NOT NULL DEFAULT CURRENT_DATE,
  amount BIGINT NOT NULL DEFAULT 0 CHECK (amount >= 0),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','paid')),
  approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  rejection_reason TEXT,
  journal_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ess_requests_emp ON ess_requests(business_id, employee_id, status);

CREATE TABLE IF NOT EXISTS hr_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES employees(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  ref_id UUID,
  is_read BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hr_notifications_emp ON hr_notifications(business_id, employee_id, is_read);
