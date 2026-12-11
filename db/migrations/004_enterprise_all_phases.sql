-- Migration 004: Phases 2-7 Enterprise ERP Modules (BL-017 through BL-081)
-- Strictly additive & idempotent — preserves all existing production tables and rows.

-- 1. Branches, 2FA Columns & System Accounts
CREATE TABLE IF NOT EXISTS branches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  gstin TEXT,
  address TEXT,
  warehouse_id UUID REFERENCES warehouses(id) ON DELETE SET NULL,
  is_head_office BOOLEAN NOT NULL DEFAULT false,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, code)
);

INSERT INTO branches (business_id, code, name, gstin, address, is_head_office, is_active)
SELECT b.id, 'HO', COALESCE(b.name, 'Head Office') || ' - Head Office', b.gstin, b.address, true, true
FROM businesses b
WHERE b.id <> '00000000-0000-0000-0000-000000000000'
  AND NOT EXISTS (SELECT 1 FROM branches br WHERE br.business_id = b.id);

ALTER TABLE users ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_codes JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Seed Phase 4/7 System Accounts (1070 Fixed Assets, 1080 Accum Dep, 1090 GRN/Landed Accrual, 2050 TDS/TCS Payable, 5080 Dep Exp, 5090 Payroll Exp)
INSERT INTO accounts (id, business_id, code, name, type, is_system, is_active)
SELECT gen_random_uuid(), b.id, acct.code, acct.name, acct.type, true, true
FROM businesses b
CROSS JOIN (VALUES
  ('1070', 'Fixed Assets', 'asset'),
  ('1080', 'Accumulated Depreciation', 'asset'),
  ('1090', 'Unbilled GRN / Landed Cost Accrual', 'liability'),
  ('2050', 'TDS / TCS Statutory Payable', 'liability'),
  ('5080', 'Depreciation Expense', 'expense'),
  ('5090', 'Payroll & Staff Expense', 'expense')
) AS acct(code, name, type)
WHERE b.id <> '00000000-0000-0000-0000-000000000000'
  AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.business_id = b.id AND a.code = acct.code);

-- Backfill Phase 2-7 menu keys into businesses.enabled_menus where configured
UPDATE businesses
SET enabled_menus = (
  SELECT jsonb_agg(DISTINCT elem)
  FROM jsonb_array_elements_text(
    COALESCE(enabled_menus, '[]'::jsonb) ||
    '["sales_orders","purchase_orders","inventory_ops","fixed_assets","gst_compliance","distribution","enterprise_admin","hr_crm_mfg"]'::jsonb
  ) AS elem
)
WHERE enabled_menus IS NOT NULL AND jsonb_array_length(enabled_menus) > 0;

-- 2. Phase 2: Sales Workflow (Quotes, Proforma, Orders, Pick Lists, Delivery Challans, Reservations, Price Lists, Schemes)
CREATE TABLE IF NOT EXISTS sales_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  doc_kind TEXT NOT NULL CHECK (doc_kind IN ('quotation','proforma','sales_order','pick_list','delivery_challan')),
  doc_no TEXT NOT NULL,
  doc_date DATE NOT NULL,
  valid_until DATE,
  party_id UUID NOT NULL REFERENCES parties(id),
  warehouse_id UUID REFERENCES warehouses(id) ON DELETE SET NULL,
  price_list_id UUID,
  source_doc_id UUID,
  dse_id UUID,
  status TEXT NOT NULL DEFAULT 'draft',
  approval_status TEXT NOT NULL DEFAULT 'approved',
  approved_by UUID REFERENCES users(id),
  approved_at TIMESTAMPTZ,
  subtotal BIGINT NOT NULL DEFAULT 0,
  tax_total BIGINT NOT NULL DEFAULT 0,
  total BIGINT NOT NULL DEFAULT 0,
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes TEXT,
  created_by UUID REFERENCES users(id),
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, doc_kind, doc_no)
);

CREATE TABLE IF NOT EXISTS stock_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  order_id UUID NOT NULL,
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  warehouse_id UUID REFERENCES warehouses(id) ON DELETE SET NULL,
  batch_id UUID,
  qty NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released','fulfilled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS price_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  channel TEXT DEFAULT 'wholesale',
  party_id UUID REFERENCES parties(id) ON DELETE SET NULL,
  effective_from DATE,
  effective_to DATE,
  is_active BOOLEAN NOT NULL DEFAULT true,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS promo_schemes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  scheme_type TEXT NOT NULL CHECK (scheme_type IN ('slab','free_qty','percent')),
  item_id UUID REFERENCES items(id) ON DELETE SET NULL,
  party_id UUID REFERENCES parties(id) ON DELETE SET NULL,
  min_qty NUMERIC(14,3) NOT NULL DEFAULT 1,
  free_qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  discount_percent NUMERIC(6,2) NOT NULL DEFAULT 0,
  effective_from DATE,
  effective_to DATE,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Phase 2: Purchase Workflow (Requisitions, RFQs, POs, GRNs, Three-way matching, Landed Cost)
CREATE TABLE IF NOT EXISTS purchase_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  doc_kind TEXT NOT NULL CHECK (doc_kind IN ('requisition','rfq','purchase_order','grn')),
  doc_no TEXT NOT NULL,
  doc_date DATE NOT NULL,
  expected_date DATE,
  party_id UUID REFERENCES parties(id) ON DELETE SET NULL,
  warehouse_id UUID REFERENCES warehouses(id) ON DELETE SET NULL,
  source_doc_id UUID,
  landed_cost_total BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  approval_status TEXT NOT NULL DEFAULT 'approved',
  approved_by UUID REFERENCES users(id),
  subtotal BIGINT NOT NULL DEFAULT 0,
  tax_total BIGINT NOT NULL DEFAULT 0,
  total BIGINT NOT NULL DEFAULT 0,
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  quotes JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes TEXT,
  created_by UUID REFERENCES users(id),
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, doc_kind, doc_no)
);

-- 4. Phase 3: Advanced Inventory (Independent Batches, Multi-MRP, FEFO, UOM Conversions, Stock Counts, Quarantine)
CREATE TABLE IF NOT EXISTS item_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  batch_no TEXT NOT NULL,
  expiry_date DATE,
  mrp BIGINT NOT NULL DEFAULT 0,
  purchase_cost BIGINT NOT NULL DEFAULT 0,
  sale_price BIGINT NOT NULL DEFAULT 0,
  qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  reserved_qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  is_quarantined BOOLEAN NOT NULL DEFAULT false,
  received_date DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, item_id, warehouse_id, batch_no, mrp)
);

CREATE TABLE IF NOT EXISTS uom_conversions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  from_unit TEXT NOT NULL,
  to_unit TEXT NOT NULL,
  multiplier NUMERIC(14,4) NOT NULL CHECK (multiplier > 0),
  UNIQUE (business_id, item_id, from_unit, to_unit)
);

CREATE TABLE IF NOT EXISTS stock_counts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  count_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','posted')),
  notes TEXT,
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  variance_journal_id UUID,
  created_by UUID REFERENCES users(id),
  approved_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quarantine_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  batch_id UUID REFERENCES item_batches(id) ON DELETE SET NULL,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  qty NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  action TEXT NOT NULL CHECK (action IN ('quarantine','write_off','release')),
  reason TEXT,
  journal_id UUID,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 5. Phase 4: Finance & Statutory Compliance (Cost Centres, Fixed Assets, Budgets, Recurring, Expense Claims, GST/TDS)
CREATE TABLE IF NOT EXISTS cost_centres (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS fixed_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT,
  purchase_date DATE NOT NULL,
  cost BIGINT NOT NULL CHECK (cost > 0),
  salvage_value BIGINT NOT NULL DEFAULT 0,
  useful_life_months INT NOT NULL DEFAULT 60,
  accumulated_dep BIGINT NOT NULL DEFAULT 0,
  last_dep_ym TEXT,
  location TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disposed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS budgets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  cost_centre_id UUID REFERENCES cost_centres(id) ON DELETE SET NULL,
  period_ym TEXT NOT NULL,
  amount BIGINT NOT NULL DEFAULT 0,
  UNIQUE (business_id, account_id, period_ym)
);

CREATE TABLE IF NOT EXISTS recurring_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  template_type TEXT NOT NULL CHECK (template_type IN ('sales_invoice','purchase_bill','journal')),
  frequency TEXT NOT NULL CHECK (frequency IN ('monthly','quarterly','yearly')),
  next_run_date DATE NOT NULL,
  last_run_period TEXT,
  party_id UUID REFERENCES parties(id) ON DELETE SET NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS expense_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claim_date DATE NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK (amount > 0),
  attachment_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','paid')),
  approved_by UUID REFERENCES users(id),
  journal_id UUID,
  payment_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gst_compliance_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  document_id UUID REFERENCES documents(id) ON DELETE CASCADE,
  record_type TEXT NOT NULL CHECK (record_type IN ('einvoice','ewaybill','gstr2b','tds','tcs','rcm')),
  ref_no TEXT,
  ack_no TEXT,
  irn TEXT,
  ewb_no TEXT,
  section_code TEXT,
  rate_percent NUMERIC(6,2) DEFAULT 0,
  tax_amount BIGINT DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'generated',
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 6. Phase 5: Enterprise Approval Rules & Requests (Maker-Checker & Approval Hierarchy)
CREATE TABLE IF NOT EXISTS approval_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  module TEXT NOT NULL,
  min_amount BIGINT NOT NULL DEFAULT 0,
  required_role TEXT NOT NULL DEFAULT 'owner',
  level INT NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS approval_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  amount BIGINT NOT NULL DEFAULT 0,
  requested_by UUID NOT NULL REFERENCES users(id),
  current_level INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decisions JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 7. Phase 6: Distribution & Field Force (DSE, Routes, Retailer Mapping, DRCP, Vehicles, Van Loading, Deliveries)
CREATE TABLE IF NOT EXISTS sales_persons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  territory TEXT,
  monthly_target BIGINT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS routes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  dse_id UUID REFERENCES sales_persons(id) ON DELETE SET NULL,
  visit_days TEXT NOT NULL DEFAULT 'Mon,Thu',
  frequency TEXT NOT NULL DEFAULT 'weekly',
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (business_id, code)
);

CREATE TABLE IF NOT EXISTS retailer_routes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  party_id UUID NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
  route_id UUID NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
  effective_to DATE,
  sequence_no INT NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS drcp_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  plan_date DATE NOT NULL,
  route_id UUID NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  dse_id UUID REFERENCES sales_persons(id) ON DELETE SET NULL,
  max_shops INT NOT NULL DEFAULT 25,
  stops JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'planned',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS vehicles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  reg_no TEXT NOT NULL,
  driver_name TEXT,
  capacity_kg NUMERIC(12,2) NOT NULL DEFAULT 1000,
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (business_id, reg_no)
);

CREATE TABLE IF NOT EXISTS van_loads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  load_no TEXT NOT NULL,
  load_date DATE NOT NULL,
  vehicle_id UUID NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  route_id UUID REFERENCES routes(id) ON DELETE SET NULL,
  dse_id UUID REFERENCES sales_persons(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'loaded' CHECK (status IN ('loaded','dispatched','settled')),
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  document_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, load_no)
);

CREATE TABLE IF NOT EXISTS deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  van_load_id UUID REFERENCES van_loads(id) ON DELETE SET NULL,
  vehicle_id UUID REFERENCES vehicles(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'out_for_delivery' CHECK (status IN ('out_for_delivery','delivered','partial','failed','returned')),
  collected_cash BIGINT NOT NULL DEFAULT 0,
  collected_cheque BIGINT NOT NULL DEFAULT 0,
  collected_upi BIGINT NOT NULL DEFAULT 0,
  pod_note TEXT,
  failure_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 8. Phase 7: Optional Expansion Modules (CRM, HR, Attendance, Payroll, Manufacturing BOM & Production)
CREATE TABLE IF NOT EXISTS crm_leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  company TEXT,
  phone TEXT,
  email TEXT,
  stage TEXT NOT NULL DEFAULT 'new' CHECK (stage IN ('new','qualified','proposal','won','lost')),
  estimated_value BIGINT NOT NULL DEFAULT 0,
  next_follow_up DATE,
  notes TEXT,
  converted_party_id UUID REFERENCES parties(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS employees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
  emp_code TEXT NOT NULL,
  name TEXT NOT NULL,
  department TEXT,
  designation TEXT,
  phone TEXT,
  email TEXT,
  basic_salary BIGINT NOT NULL DEFAULT 0,
  hra BIGINT NOT NULL DEFAULT 0,
  deductions BIGINT NOT NULL DEFAULT 0,
  leave_balance INT NOT NULL DEFAULT 12,
  is_active BOOLEAN NOT NULL DEFAULT true,
  joined_date DATE,
  UNIQUE (business_id, emp_code)
);

CREATE TABLE IF NOT EXISTS attendance_leaves (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  record_type TEXT NOT NULL CHECK (record_type IN ('attendance','leave')),
  from_date DATE NOT NULL,
  to_date DATE NOT NULL,
  days INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'present',
  reason TEXT,
  approved_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payroll_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  run_date DATE NOT NULL,
  total_gross BIGINT NOT NULL DEFAULT 0,
  total_deductions BIGINT NOT NULL DEFAULT 0,
  total_net BIGINT NOT NULL DEFAULT 0,
  payslips JSONB NOT NULL DEFAULT '[]'::jsonb,
  journal_id UUID,
  payment_id UUID,
  status TEXT NOT NULL DEFAULT 'posted',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, period_ym)
);

CREATE TABLE IF NOT EXISTS manufacturing_boms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  finished_item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  version_name TEXT NOT NULL DEFAULT 'v1',
  output_qty NUMERIC(14,3) NOT NULL DEFAULT 1,
  components JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS production_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  order_no TEXT NOT NULL,
  bom_id UUID NOT NULL REFERENCES manufacturing_boms(id) ON DELETE CASCADE,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  planned_qty NUMERIC(14,3) NOT NULL CHECK (planned_qty > 0),
  produced_qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  planned_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','in_progress','completed','cancelled')),
  journal_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, order_no)
);
