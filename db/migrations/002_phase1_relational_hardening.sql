-- BizLedger Database Migration 002
-- Phase 1: Relational Persistence, Concurrency Control, Audit Trail,
-- Inventory Movements, Bank Reconciliation, Period Locking & Idempotency

-- 1. Businesses enhancements (status, enabled_menus, period locking, optimistic concurrency)
ALTER TABLE businesses
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS enabled_menus JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS locked_until_date DATE,
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- 2. Users enhancements (allow super_admin role & NULL business_id for global super admin)
ALTER TABLE users ALTER COLUMN business_id DROP NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
DECLARE
  c_name TEXT;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'users'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%role%';
  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT %I', c_name);
  END IF;
END $$;

ALTER TABLE users
  ADD CONSTRAINT users_role_check
  CHECK (role IN ('super_admin', 'owner', 'accountant', 'staff', 'viewer'));

-- Ensure global username uniqueness even when business_id is NULL
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_global_superadmin_username
  ON users (lower(username))
  WHERE business_id IS NULL;

-- 3. Parties enhancements (retailer/distributor fields, discounts, concurrency)
ALTER TABLE parties
  ADD COLUMN IF NOT EXISTS distributor_code TEXT,
  ADD COLUMN IF NOT EXISTS distributor_name TEXT,
  ADD COLUMN IF NOT EXISTS retailer_code TEXT,
  ADD COLUMN IF NOT EXISTS address_1 TEXT,
  ADD COLUMN IF NOT EXISTS mobile_number TEXT,
  ADD COLUMN IF NOT EXISTS latitude TEXT,
  ADD COLUMN IF NOT EXISTS longitude TEXT,
  ADD COLUMN IF NOT EXISTS gst_no TEXT,
  ADD COLUMN IF NOT EXISTS tin_location_name TEXT,
  ADD COLUMN IF NOT EXISTS pan_no TEXT,
  ADD COLUMN IF NOT EXISTS dl_number TEXT,
  ADD COLUMN IF NOT EXISTS dl_expiry_date TEXT,
  ADD COLUMN IF NOT EXISTS discount_percentage NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS idx_parties_biz_retailer_code
  ON parties (business_id, retailer_code)
  WHERE retailer_code IS NOT NULL AND retailer_code <> '';

-- 4. Items enhancements (SKU fields, batch, MRP/RLP, discount, active flag, concurrency)
ALTER TABLE items
  ADD COLUMN IF NOT EXISTS company TEXT,
  ADD COLUMN IF NOT EXISTS category TEXT,
  ADD COLUMN IF NOT EXISTS sku_code TEXT,
  ADD COLUMN IF NOT EXISTS sku_name TEXT,
  ADD COLUMN IF NOT EXISTS product_batch TEXT,
  ADD COLUMN IF NOT EXISTS mrp BIGINT,
  ADD COLUMN IF NOT EXISTS rlp BIGINT,
  ADD COLUMN IF NOT EXISTS upc TEXT,
  ADD COLUMN IF NOT EXISTS hsn_code TEXT,
  ADD COLUMN IF NOT EXISTS expiry_date TEXT,
  ADD COLUMN IF NOT EXISTS ean_code TEXT,
  ADD COLUMN IF NOT EXISTS discount_percentage NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS idx_items_biz_sku_code
  ON items (business_id, sku_code)
  WHERE sku_code IS NOT NULL AND sku_code <> '';

-- 5. Journal Entries & Documents enhancements (immutability, reversals, concurrency)
ALTER TABLE journal_entries
  ADD COLUMN IF NOT EXISTS is_reversed BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reversed_by_entry_id UUID REFERENCES journal_entries(id),
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS reversal_entry_id UUID REFERENCES journal_entries(id),
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE document_lines
  ADD COLUMN IF NOT EXISTS unit TEXT DEFAULT 'PCS',
  ADD COLUMN IF NOT EXISTS discount_percent NUMERIC(5,2) DEFAULT 0;

-- Allow safe document status check
DO $$
DECLARE
  c_name TEXT;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'documents'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%status%';
  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE documents DROP CONSTRAINT %I', c_name);
  END IF;
END $$;

ALTER TABLE documents
  ADD CONSTRAINT documents_status_check
  CHECK (status IN ('draft', 'posted', 'void'));

-- 6. Cheques & Payments enhancements
ALTER TABLE cheques
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE payments_received_paid
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'posted',
  ADD COLUMN IF NOT EXISTS reversal_entry_id UUID REFERENCES journal_entries(id),
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- 7. Payment Allocations (relational join table for invoice-wise receipt/payment tracking)
CREATE TABLE IF NOT EXISTS payment_allocations (
  payment_id UUID NOT NULL REFERENCES payments_received_paid(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  amount BIGINT NOT NULL CHECK (amount > 0),
  PRIMARY KEY (payment_id, document_id)
);

-- 8. Inventory Stock Movements (auto-integrated ledger for sales, purchases, returns & adjustments)
CREATE TABLE IF NOT EXISTS stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  document_id UUID REFERENCES documents(id) ON DELETE SET NULL,
  document_line_id UUID,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('sale','purchase','sale_return','purchase_return','void_reversal','adjustment','opening')),
  qty_delta NUMERIC(14,3) NOT NULL,
  unit_cost BIGINT DEFAULT 0,
  balance_after NUMERIC(14,3) NOT NULL DEFAULT 0,
  movement_date DATE NOT NULL,
  reference TEXT,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 9. Bank Reconciliation Statement Lines
CREATE TABLE IF NOT EXISTS bank_statement_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  bank_account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  txn_date DATE NOT NULL,
  description TEXT NOT NULL,
  reference TEXT,
  debit BIGINT NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit BIGINT NOT NULL DEFAULT 0 CHECK (credit >= 0),
  balance BIGINT DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'unmatched' CHECK (status IN ('unmatched','reconciled','ignored')),
  matched_entry_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
  matched_payment_id UUID REFERENCES payments_received_paid(id) ON DELETE SET NULL,
  matched_cheque_id UUID REFERENCES cheques(id) ON DELETE SET NULL,
  reconciled_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 10. Idempotency Keys (prevent duplicate submissions on retries/double-clicks)
CREATE TABLE IF NOT EXISTS idempotency_keys (
  business_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status_code INT NOT NULL,
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, idempotency_key)
);

-- 11. Permanent Append-Only Audit Log fixes (allow batch IDs / text entity_id)
ALTER TABLE audit_log ALTER COLUMN entity_id TYPE TEXT USING entity_id::text;

-- 12. Performance & Tenant Isolation Indexes
CREATE INDEX IF NOT EXISTS idx_parties_biz_kind ON parties (business_id, kind);
CREATE INDEX IF NOT EXISTS idx_items_biz_active ON items (business_id, is_active);
CREATE INDEX IF NOT EXISTS idx_documents_biz_status_date ON documents (business_id, status, doc_date DESC);
CREATE INDEX IF NOT EXISTS idx_document_lines_doc_id ON document_lines (document_id);
CREATE INDEX IF NOT EXISTS idx_journal_entries_biz_date ON journal_entries (business_id, entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_journal_lines_party_id ON journal_lines (party_id) WHERE party_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_biz_date ON payments_received_paid (business_id, pay_date DESC);
CREATE INDEX IF NOT EXISTS idx_payment_allocations_doc ON payment_allocations (document_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_biz_item ON stock_movements (business_id, item_id, movement_date DESC);
CREATE INDEX IF NOT EXISTS idx_bank_stmt_biz_acct ON bank_statement_lines (business_id, bank_account_id, txn_date DESC);
CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_keys (created_at);
