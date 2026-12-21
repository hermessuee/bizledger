-- post_016_allocation_audit.sql
-- Run ONLY AFTER migration 016_purchase_cost_allocations.sql has been applied.
-- Strictly read-only diagnostic verifying completeness, sign integrity, and reference consistency.

-- P1. Reconcile active allocations only. A purchase repost closes restored
-- allocations with a journal per allocation. GRNs have a separate price ledger.
WITH bills AS (
  SELECT id, business_id, doc_no, entry_id FROM documents
  WHERE doc_type = 'purchase_bill' AND status = 'posted'
    AND source_doc_kind IS DISTINCT FROM 'purchase_document'
), effects AS (
  SELECT b.business_id, b.id, b.doc_no, a.code, l.debit - l.credit AS difference
  FROM bills b JOIN journal_lines l ON l.entry_id = b.entry_id
  JOIN accounts a ON a.id = l.account_id WHERE a.code IN ('5060','5070')
  UNION ALL
  SELECT b.business_id, b.id, b.doc_no, p.expense_account_code, -p.allocated_paise
  FROM bills b JOIN purchase_cost_allocations p ON p.purchase_doc_id = b.id AND p.business_id = b.business_id
  WHERE NOT EXISTS (
    SELECT 1 FROM journal_entries j WHERE j.business_id = p.business_id AND j.source_id = p.id
      AND j.source_type = 'purchase_allocation_close' AND NOT j.is_void AND NOT j.is_reversed
  )
)
SELECT business_id, id AS purchase_doc_id, doc_no, code AS expense_account_code, SUM(difference) AS diff_paise
FROM effects GROUP BY business_id, id, doc_no, code HAVING SUM(difference) <> 0;

-- P2. Inconsistent restoration amounts, sign mismatches, or missing restored_at timestamps
SELECT id, business_id, purchase_doc_id, item_id, outbound_doc_id,
       expense_account_code, allocated_paise, restored_paise, restored_at
FROM purchase_cost_allocations
WHERE ABS(restored_paise) > ABS(allocated_paise)
   OR (restored_paise <> 0 AND SIGN(restored_paise) <> SIGN(allocated_paise))
   OR (restored_paise <> 0 AND restored_at IS NULL)
   OR (restored_at IS NOT NULL AND restored_paise <> allocated_paise);

-- P3. Cross-business or invalid document/item references
SELECT pca.id, pca.business_id, pca.purchase_doc_id, pca.item_id, pca.outbound_doc_id
FROM purchase_cost_allocations pca
LEFT JOIN documents pd ON pd.id = pca.purchase_doc_id
LEFT JOIN items it ON it.id = pca.item_id
LEFT JOIN documents od ON od.id = pca.outbound_doc_id
WHERE pd.id IS NULL OR pd.business_id <> pca.business_id OR pd.doc_type <> 'purchase_bill'
   OR it.id IS NULL OR it.business_id <> pca.business_id
   OR (pca.outbound_doc_id IS NOT NULL AND (od.id IS NULL OR od.business_id <> pca.business_id));

-- P4. Movement and signed origin checks, including opposing variances that net to zero.
SELECT p.business_id, p.purchase_doc_id, p.item_id, p.id AS allocation_id
FROM purchase_cost_allocations p
LEFT JOIN stock_movements m ON m.id = p.outbound_movement_id
LEFT JOIN journal_lines l ON l.id = p.id
LEFT JOIN journal_entries j ON j.id = l.entry_id
LEFT JOIN accounts a ON a.id = l.account_id
WHERE (p.outbound_movement_id IS NOT NULL AND
  (m.id IS NULL OR m.business_id <> p.business_id OR m.item_id <> p.item_id
   OR m.document_id IS DISTINCT FROM p.outbound_doc_id OR m.qty_delta >= 0
   OR m.movement_type <> p.outbound_movement_type))
  OR (l.id IS NOT NULL AND (j.source_id IS DISTINCT FROM p.purchase_doc_id
   OR j.business_id <> p.business_id OR a.code <> p.expense_account_code
   OR l.debit - l.credit <> p.allocated_paise));

-- P5. Only one active close may exist, for a restored allocation in the same firm.
SELECT j.business_id, j.source_id FROM journal_entries j
LEFT JOIN purchase_cost_allocations p ON p.id = j.source_id AND p.business_id = j.business_id
WHERE j.source_type = 'purchase_allocation_close' AND NOT j.is_void AND NOT j.is_reversed
GROUP BY j.business_id, j.source_id HAVING count(*) <> 1 OR count(p.restored_at) <> 1;
