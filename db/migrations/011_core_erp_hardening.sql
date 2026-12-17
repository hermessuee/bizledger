-- Core ERP Stability & Production Hardening Migration (P0/P1 Fixes)

-- P1-10: Unique asset-period depreciation tracking
CREATE TABLE IF NOT EXISTS fixed_asset_depreciations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK (amount >= 0),
  journal_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, asset_id, period_ym)
);
CREATE INDEX IF NOT EXISTS idx_fa_dep_biz_period ON fixed_asset_depreciations(business_id, period_ym);

-- P1-17: Normalize any rare legacy duplicate entry_no safely before creating unique constraint per company
DO $$
BEGIN
  WITH dups AS (
    SELECT id,
           entry_no,
           ROW_NUMBER() OVER (PARTITION BY business_id, entry_no ORDER BY created_at ASC, id ASC) AS rn
    FROM journal_entries
  )
  UPDATE journal_entries j
  SET entry_no = d.entry_no || '-D' || d.rn
  FROM dups d
  WHERE j.id = d.id AND d.rn > 1;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_biz_entry_no
  ON journal_entries(business_id, entry_no);

CREATE INDEX IF NOT EXISTS idx_bank_stmt_dedup
  ON bank_statement_lines(business_id, bank_account_id, txn_date, debit, credit);

CREATE INDEX IF NOT EXISTS idx_payment_alloc_doc
  ON payment_allocations(document_id);

CREATE INDEX IF NOT EXISTS idx_iws_biz_item_wh
  ON item_warehouse_stock(business_id, item_id, warehouse_id);
