-- Final Audit Stabilization Migration (FA-01..FA-10)
-- Safe, additive, backward-compatible migration preserving all existing records.

-- FA-02: Durable GRN-to-purchase-bill price variance adjustment tracking for accurate void reversals
CREATE TABLE IF NOT EXISTS purchase_price_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  grn_id UUID REFERENCES purchase_documents(id) ON DELETE SET NULL,
  grn_line_id UUID,
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  orig_value BIGINT NOT NULL DEFAULT 0,
  billed_value BIGINT NOT NULL DEFAULT 0,
  inv_variance BIGINT NOT NULL DEFAULT 0,
  expense_variance BIGINT NOT NULL DEFAULT 0,
  qty_at_billing NUMERIC(14,3) NOT NULL DEFAULT 0,
  billed_qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  journal_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
  reversal_journal_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
  reversed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ppa_document
  ON purchase_price_adjustments(document_id);
CREATE INDEX IF NOT EXISTS idx_ppa_biz_item
  ON purchase_price_adjustments(business_id, item_id);

-- FA-03: Exact source sales order line linkage on stock reservations
ALTER TABLE stock_reservations
  ADD COLUMN IF NOT EXISTS source_line_id UUID;

CREATE INDEX IF NOT EXISTS idx_stock_reservations_source_line
  ON stock_reservations(order_id, source_line_id)
  WHERE source_line_id IS NOT NULL;

-- FA-06: Durable owner token and lease expiry for idempotency reservations
ALTER TABLE idempotency_keys
  ADD COLUMN IF NOT EXISTS owner_token UUID;
ALTER TABLE idempotency_keys
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

-- FA-09: Optional exact line-level movement cost for accurate repeated-item purchase reversals
ALTER TABLE stock_movements
  ADD COLUMN IF NOT EXISTS total_cost BIGINT;
