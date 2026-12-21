-- Read-only Preflight Diagnostic Audit SQL (CR-01..CR-08 & CA-01..CA-12)
-- Compatible with BOTH pre-013/014 production schemas and post-014 schemas; zero data mutations.

-- 1. Unbalanced OR empty (0-line) active journal entries
SELECT j.id, j.business_id, j.entry_no, j.entry_date,
       COUNT(jl.id)::int AS line_count,
       COALESCE(SUM(jl.debit), 0) AS sum_debit,
       COALESCE(SUM(jl.credit), 0) AS sum_credit
FROM journal_entries j
LEFT JOIN journal_lines jl ON jl.entry_id = j.id
WHERE j.is_void = false
GROUP BY j.id, j.business_id, j.entry_no, j.entry_date
HAVING COUNT(jl.id) = 0
    OR COALESCE(SUM(jl.debit), 0) <> COALESCE(SUM(jl.credit), 0);

-- 2. Historical journal reversal integrity anomalies:
--    (a) is_reversed = true AND is_void = true
--    (b) is_reversed = true AND reversed_by_entry_id IS NULL
--    (c) Voided documents whose original journal has is_void = true AND is_reversed = false (legacy void exclusion)
--    (d) Active reversal journal pointing to an original flagged is_void = true
SELECT j.id, j.business_id, j.entry_no, j.entry_date, j.source_type,
       j.is_void, j.is_reversed, j.reversed_by_entry_id,
       CASE
         WHEN j.is_reversed = true AND j.is_void = true THEN 'VOID_AND_REVERSED'
         WHEN j.is_reversed = true AND j.reversed_by_entry_id IS NULL THEN 'REVERSED_MISSING_TARGET'
         WHEN EXISTS (SELECT 1 FROM documents d WHERE d.entry_id = j.id AND d.status = 'void') AND j.is_void = true AND j.is_reversed = false THEN 'VOID_DOC_VOIDED_ORIG_JE'
         WHEN j.reversal_of IS NOT NULL AND EXISTS (SELECT 1 FROM journal_entries o WHERE o.id = j.reversal_of AND o.is_void = true) THEN 'REVERSAL_TARGETS_VOID_ORIG'
         ELSE 'OK'
       END AS anomaly_type
FROM journal_entries j
WHERE (j.is_reversed = true AND j.is_void = true)
   OR (j.is_reversed = true AND j.reversed_by_entry_id IS NULL)
   OR (EXISTS (SELECT 1 FROM documents d WHERE d.entry_id = j.id AND d.status = 'void') AND j.is_void = true AND j.is_reversed = false)
   OR (j.reversal_of IS NOT NULL AND EXISTS (SELECT 1 FROM journal_entries o WHERE o.id = j.reversal_of AND o.is_void = true));

-- 3. Dangling journal reversal references OR posted documents missing valid original journal / lines (CA-02)
SELECT 'DANGLING_JE_REF' AS check_type, j.id::text AS entity_id, j.business_id, j.entry_no AS ref_no
FROM journal_entries j
LEFT JOIN journal_entries r1 ON r1.id = j.reversed_by_entry_id
LEFT JOIN journal_entries r2 ON r2.id = j.reversal_of
WHERE (j.reversed_by_entry_id IS NOT NULL AND r1.id IS NULL)
   OR (j.reversal_of IS NOT NULL AND r2.id IS NULL)
UNION ALL
SELECT 'POSTED_DOC_MISSING_OR_EMPTY_JE' AS check_type, d.id::text AS entity_id, d.business_id, d.doc_no AS ref_no
FROM documents d
LEFT JOIN journal_entries j ON j.id = d.entry_id
WHERE d.status = 'posted'
  AND (
    d.entry_id IS NULL
    OR j.id IS NULL
    OR NOT EXISTS (SELECT 1 FROM journal_lines jl WHERE jl.entry_id = j.id)
  );

-- 4. Tracked item total stock vs item_warehouse_stock sum discrepancies OR negative stock (including items without warehouse rows)
SELECT i.id, i.business_id, i.name, i.stock_qty AS item_stock,
       COALESCE(SUM(iws.qty), 0) AS wh_sum
FROM items i
LEFT JOIN item_warehouse_stock iws ON iws.item_id = i.id
WHERE i.track_stock = true
GROUP BY i.id, i.business_id, i.name, i.stock_qty
HAVING ABS(i.stock_qty - COALESCE(SUM(iws.qty), 0)) > 0.001
    OR i.stock_qty < 0
    OR COALESCE(MIN(iws.qty), 0) < 0;

-- 5. Posted documents whose paid_amount exceeds total, mismatches actual payment_allocations + settled cheques, or is over-settled (CA-05/Q5)
SELECT d.id, d.business_id, d.doc_no, d.total, d.paid_amount,
       COALESCE((
         SELECT SUM(pa.amount)
         FROM payment_allocations pa
         JOIN payments_received_paid p ON p.id = pa.payment_id
         WHERE pa.document_id = d.id AND p.status <> 'void'
       ), 0) AS active_payment_allocs,
       COALESCE((
         SELECT SUM(c.amount)
         FROM (
           SELECT DISTINCT dl.cheque_id, c2.amount
           FROM deliveries dl
           JOIN cheques c2 ON c2.id = dl.cheque_id
           WHERE dl.document_id = d.id AND c2.status = 'cleared'
             AND (to_jsonb(dl)->>'settlement_status' IS NULL OR dl.settlement_status = 'settled')
         ) c
       ), 0) AS settled_delivery_cheques
FROM documents d
WHERE d.status = 'posted'
  AND (
    d.paid_amount > d.total
    OR d.paid_amount < 0
    OR ABS(
      d.paid_amount - (
        COALESCE((
          SELECT SUM(pa.amount)
          FROM payment_allocations pa
          JOIN payments_received_paid p ON p.id = pa.payment_id
          WHERE pa.document_id = d.id AND p.status <> 'void'
        ), 0)
        + COALESCE((
          SELECT SUM(c.amount)
          FROM (
            SELECT DISTINCT dl.cheque_id, c2.amount
            FROM deliveries dl
            JOIN cheques c2 ON c2.id = dl.cheque_id
            WHERE dl.document_id = d.id AND c2.status = 'cleared'
              AND (to_jsonb(dl)->>'settlement_status' IS NULL OR dl.settlement_status = 'settled')
          ) c
        ), 0)
      )
    ) > 1
    OR (
      COALESCE((
        SELECT SUM(pa.amount)
        FROM payment_allocations pa
        JOIN payments_received_paid p ON p.id = pa.payment_id
        WHERE pa.document_id = d.id AND p.status <> 'void'
      ), 0)
      + COALESCE((
        SELECT SUM(c.amount)
        FROM (
          SELECT DISTINCT dl.cheque_id, c2.amount
          FROM deliveries dl
          JOIN cheques c2 ON c2.id = dl.cheque_id
          WHERE dl.document_id = d.id AND c2.status = 'cleared'
            AND (to_jsonb(dl)->>'settlement_status' IS NULL OR dl.settlement_status = 'settled')
        ) c
      ), 0)
    ) > d.total
  );

-- 6. Cross-tenant referential integrity checks across documents, payments, cheques & warehouse stock
SELECT 'DOC_PARTY' AS rel_type, d.id::text AS src_id, d.business_id AS src_biz, p.business_id AS ref_biz
FROM documents d JOIN parties p ON p.id = d.party_id WHERE d.business_id <> p.business_id
UNION ALL
SELECT 'DOC_WAREHOUSE', d.id::text, d.business_id, w.business_id
FROM documents d JOIN warehouses w ON w.id = d.warehouse_id WHERE d.warehouse_id IS NOT NULL AND d.business_id <> w.business_id
UNION ALL
SELECT 'DOC_LINE_ITEM', dl.id::text, d.business_id, i.business_id
FROM document_lines dl JOIN documents d ON d.id = dl.document_id JOIN items i ON i.id = dl.item_id WHERE d.business_id <> i.business_id
UNION ALL
SELECT 'PAY_ALLOC_DOC', pa.payment_id::text, p.business_id, d.business_id
FROM payment_allocations pa JOIN payments_received_paid p ON p.id = pa.payment_id JOIN documents d ON d.id = pa.document_id WHERE p.business_id <> d.business_id
UNION ALL
SELECT 'CHQ_DOC_MISMATCH', cd.cheque_id::text, c.business_id, d.business_id
FROM cheque_documents cd JOIN cheques c ON c.id = cd.cheque_id JOIN documents d ON d.id = cd.document_id WHERE c.business_id <> d.business_id
UNION ALL
SELECT 'IWS_ITEM_MISMATCH', iws.item_id::text, iws.business_id, i.business_id
FROM item_warehouse_stock iws JOIN items i ON i.id = iws.item_id WHERE iws.business_id <> i.business_id
UNION ALL
SELECT 'IWS_WH_MISMATCH', iws.warehouse_id::text, iws.business_id, w.business_id
FROM item_warehouse_stock iws JOIN warehouses w ON w.id = iws.warehouse_id WHERE iws.business_id <> w.business_id;

-- 7. Legacy active refresh tokens missing token_lookup_hash (safe on BOTH pre-013 and post-013 schemas via to_jsonb)
SELECT COUNT(*)::int AS legacy_active_refresh_tokens
FROM refresh_tokens r
WHERE r.revoked = false
  AND r.expires_at > now()
  AND (to_jsonb(r)->>'token_lookup_hash') IS NULL;

-- 8. FA-02: Active GRN purchase price adjustments lingering after the linked purchase bill was voided
SELECT ppa.id, ppa.business_id, ppa.document_id, d.doc_no, ppa.item_id, ppa.inv_variance
FROM purchase_price_adjustments ppa
JOIN documents d ON d.id = ppa.document_id
WHERE d.status = 'void'
  AND ppa.reversed_at IS NULL;

-- 9. FA-10: Posted document party_id vs AR/AP journal line party_id mismatch
SELECT d.id AS document_id, d.business_id, d.doc_no, d.party_id AS doc_party_id,
       jl.party_id AS journal_party_id, a.code AS account_code
FROM documents d
JOIN journal_entries j ON j.id = d.entry_id
JOIN journal_lines jl ON jl.entry_id = j.id
JOIN accounts a ON a.id = jl.account_id
WHERE d.status = 'posted'
  AND a.code IN ('1030', '2010')
  AND jl.party_id IS NOT NULL
  AND jl.party_id <> d.party_id;

-- 10. Section 5.1 + RA-14: Posted document journal missing OR mismatched source_id / source_type
SELECT d.id AS document_id, d.business_id, d.doc_no, d.doc_type,
       j.id AS journal_id, j.source_type, j.source_id
FROM documents d
JOIN journal_entries j ON j.id = d.entry_id
WHERE j.source_id IS NULL
   OR j.source_id <> d.id
   OR j.source_type IS NULL
   OR j.source_type <> d.doc_type;

-- 11. Duplicate active (non-reversed, non-void, non-reversal) financial journals per source document
SELECT business_id, source_type, source_id, COUNT(*)::int AS active_je_count
FROM journal_entries
WHERE is_void = false
  AND is_reversed = false
  AND reversal_of IS NULL
  AND source_id IS NOT NULL
  AND source_type IN ('sales_invoice', 'purchase_bill', 'credit_note', 'debit_note')
GROUP BY business_id, source_type, source_id
HAVING COUNT(*) > 1;

-- 12. Batch stock sum vs warehouse stock balance discrepancy
SELECT ib.business_id, ib.item_id, ib.warehouse_id,
       SUM(ib.qty) AS batch_sum,
       COALESCE(iws.qty, 0) AS wh_qty
FROM item_batches ib
LEFT JOIN item_warehouse_stock iws
  ON iws.business_id = ib.business_id AND iws.item_id = ib.item_id AND iws.warehouse_id = ib.warehouse_id
GROUP BY ib.business_id, ib.item_id, ib.warehouse_id, iws.qty
HAVING ABS(SUM(ib.qty) - COALESCE(iws.qty, 0)) > 0.001;

-- 13. Non-owner/non-super_admin users with unrestricted NULL branch_id when the firm has branches defined
SELECT u.id AS user_id, u.business_id, u.username, u.role
FROM users u
WHERE u.is_active = true
  AND u.role NOT IN ('owner', 'super_admin')
  AND u.branch_id IS NULL
  AND EXISTS (SELECT 1 FROM branches b WHERE b.business_id = u.business_id);

-- 14. ERP-X04 (PRE-016 SAFE): Posted purchase_bills carrying 5060/5070 variance on active JE (does NOT reference purchase_cost_allocations)
SELECT d.id AS purchase_doc_id, d.business_id, d.doc_no, d.doc_date,
       a.code AS expense_account_code,
       COALESCE(SUM(jl.debit - jl.credit), 0)::bigint AS expense_variance_paise
FROM documents d
JOIN journal_entries j ON j.id = d.entry_id
JOIN journal_lines jl ON jl.entry_id = j.id
JOIN accounts a ON a.id = jl.account_id
WHERE d.doc_type = 'purchase_bill'
  AND d.status = 'posted'
  AND j.is_void = false
  AND j.is_reversed = false
  AND a.code IN ('5060', '5070')
GROUP BY d.id, d.business_id, d.doc_no, d.doc_date, a.code
HAVING COALESCE(SUM(jl.debit - jl.credit), 0) <> 0;
