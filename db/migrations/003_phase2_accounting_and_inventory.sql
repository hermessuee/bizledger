-- Phase 2 Migration: COGS Inventory Valuation, Multi-Warehouse Stock, Credit Control & Year-End Close
-- Strictly additive & idempotent — preserves all existing production data.

-- 1. Customer Credit Limits & Blocking Controls
ALTER TABLE parties ADD COLUMN IF NOT EXISTS credit_limit BIGINT NOT NULL DEFAULT 0;
ALTER TABLE parties ADD COLUMN IF NOT EXISTS block_on_credit_limit BOOLEAN NOT NULL DEFAULT false;

-- 2. Item Weighted Average Cost & Reorder Alerts
ALTER TABLE items ADD COLUMN IF NOT EXISTS avg_cost BIGINT NOT NULL DEFAULT 0;
ALTER TABLE items ADD COLUMN IF NOT EXISTS reorder_level NUMERIC(14,3) NOT NULL DEFAULT 0;

UPDATE items
SET avg_cost = COALESCE(purchase_price, 0)
WHERE avg_cost = 0 AND COALESCE(purchase_price, 0) > 0;

-- 3. Warehouses / Godown Locations
CREATE TABLE IF NOT EXISTS warehouses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  address TEXT,
  is_default BOOLEAN NOT NULL DEFAULT false,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, code)
);

-- Seed a default Main Warehouse for every existing business if none exists
INSERT INTO warehouses (business_id, code, name, is_default, is_active)
SELECT b.id, 'MAIN', 'Main Warehouse', true, true
FROM businesses b
WHERE NOT EXISTS (
  SELECT 1 FROM warehouses w WHERE w.business_id = b.id
);

-- 4. Warehouse-wise Stock Balances
CREATE TABLE IF NOT EXISTS item_warehouse_stock (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, warehouse_id)
);

-- Seed default warehouse stock from existing items.stock_qty
INSERT INTO item_warehouse_stock (business_id, item_id, warehouse_id, qty)
SELECT i.business_id, i.id, w.id, COALESCE(i.stock_qty, 0)
FROM items i
JOIN warehouses w ON w.business_id = i.business_id AND w.is_default = true
ON CONFLICT (item_id, warehouse_id) DO NOTHING;

-- 5. Warehouse linking on documents & stock movements
ALTER TABLE documents ADD COLUMN IF NOT EXISTS warehouse_id UUID REFERENCES warehouses(id) ON DELETE SET NULL;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS warehouse_id UUID REFERENCES warehouses(id) ON DELETE SET NULL;

ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check;
ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_movement_type_check
  CHECK (movement_type IN ('sale','purchase','sale_return','purchase_return','void_reversal','adjustment','opening','transfer_in','transfer_out'));

-- 6. Seed Cost of Goods Sold (5060) account for every business
INSERT INTO accounts (id, business_id, code, name, type, is_system, is_active)
SELECT gen_random_uuid(), b.id, '5060', 'Cost of Goods Sold (COGS)', 'expense', true, true
FROM businesses b
WHERE b.id <> '00000000-0000-0000-0000-000000000000'
  AND NOT EXISTS (
    SELECT 1 FROM accounts a WHERE a.business_id = b.id AND a.code = '5060'
  );

-- 7. Indexes for Phase 2 queries
CREATE INDEX IF NOT EXISTS idx_warehouses_biz ON warehouses (business_id, is_active);
CREATE INDEX IF NOT EXISTS idx_item_wh_stock_biz ON item_warehouse_stock (business_id, warehouse_id);
CREATE INDEX IF NOT EXISTS idx_documents_due_status ON documents (business_id, status, due_date);
