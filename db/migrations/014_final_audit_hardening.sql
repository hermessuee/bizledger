-- Final Independent Audit Hardening Migration (CA-01..CA-12)
-- Safe, additive, backward-compatible migration preserving all existing records.

-- CA-07: Track physical batch allocations consumed/returned per financial document line
ALTER TABLE stock_movements
  ADD COLUMN IF NOT EXISTS batch_id UUID REFERENCES item_batches(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS document_batch_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_line_id UUID,
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  warehouse_id UUID REFERENCES warehouses(id) ON DELETE SET NULL,
  batch_id UUID NOT NULL REFERENCES item_batches(id) ON DELETE CASCADE,
  qty NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  reversed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_doc_batch_alloc_doc
  ON document_batch_allocations(document_id);
CREATE INDEX IF NOT EXISTS idx_doc_batch_alloc_biz_batch
  ON document_batch_allocations(business_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_doc_batch
  ON stock_movements(document_id, batch_id)
  WHERE batch_id IS NOT NULL;

-- CA-09: Database-backed recovery/maintenance flag on businesses to coordinate with concurrent writes
ALTER TABLE businesses
  ADD COLUMN IF NOT EXISTS maintenance_mode BOOLEAN NOT NULL DEFAULT false;

-- CA-10: Close commit-vs-response window in idempotency processing
ALTER TABLE idempotency_keys
  ADD COLUMN IF NOT EXISTS tx_committed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE idempotency_keys
  ADD COLUMN IF NOT EXISTS resource_id TEXT;
