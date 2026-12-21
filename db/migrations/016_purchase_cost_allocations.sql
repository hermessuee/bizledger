-- 016_purchase_cost_allocations.sql
-- Durable per-(purchase bill, item, outbound document/movement, expense account) variance allocation table.
-- Permanently resolves ERP-V01, ERP-V02, ERP-V03, and ERP-V05.

CREATE TABLE IF NOT EXISTS purchase_cost_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  purchase_doc_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  outbound_doc_id UUID NULL,
  outbound_movement_id UUID NULL,
  outbound_movement_type TEXT NOT NULL,
  expense_account_code TEXT NOT NULL CHECK (expense_account_code IN ('5060', '5070')),
  allocated_paise BIGINT NOT NULL,
  restored_paise BIGINT NOT NULL DEFAULT 0,
  created_by UUID NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  restored_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_pca_biz_outbound_doc
  ON purchase_cost_allocations (business_id, outbound_doc_id)
  WHERE restored_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_pca_biz_purchase_item
  ON purchase_cost_allocations (business_id, purchase_doc_id, item_id);
