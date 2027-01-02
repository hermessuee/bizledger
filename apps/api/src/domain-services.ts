import { PoolClient } from '@neondatabase/serverless';
import { memoryStore } from './store';
import { recordAuditLog } from './audit';
import { hasMenuPermission } from './middleware/permissions';
import {
  upsertDocumentRel,
  lineAccountingFields,
  insertJournalEntryRel,
  insertPaymentRel,
  upsertItemRel,
  insertStockMovementRel,
  upsertItemWarehouseStockRel,
  upsertChequeRel,
  updateDocumentPaidAmountRel,
  upsertChequeDocumentRel,
  upsertWarehouseRel,
  updateItemAvgCostOnlyRel,
} from './db-relational';
import { upsertSalesDocRel, upsertPurchaseDocRel, upsertDeliveryRel, upsertItemBatchRel } from './db-enterprise';
import { lockDocPostDependenciesRel, lockBatchDependenciesRel, ensureSystemAccount } from './enterprise-utils';
import { ChequeStatus, StockMovement, priceReturnLine, returnRoundOff } from '@bizledger/shared';

type StoredDoc = (typeof memoryStore.documents)[number];

export function isReturn(type: string) {
  return type === 'credit_note' || type === 'debit_note';
}

// The caller holds the original document lock when editing or voiding it.
export async function preventOrphanReturns(client: PoolClient | null, doc: StoredDoc) {
  if (doc.docType !== 'sales_invoice' && doc.docType !== 'purchase_bill') return;
  const active = client ? (await client.query(
    "SELECT 1 FROM documents WHERE business_id=$1 AND source_doc_id=$2 AND source_doc_kind='return' AND status='posted' LIMIT 1",
    [doc.businessId, doc.id])).rows.length : memoryStore.documents.some(d =>
      d.businessId === doc.businessId && d.sourceDocId === doc.id && d.sourceDocKind === 'return' && d.status === 'posted');
  if (active) throw httpErr('Void the linked returns before changing this document.', 409, 'ACTIVE_RETURNS');
}

// Serialize all returns on the same original, then read committed prior notes.
// Recheck on draft promotion, since another note may have posted in the meantime.
export async function validateReturnTx(client: PoolClient | null, note: StoredDoc) {
  if (!isReturn(note.docType)) return;
  const id = note.sourceDocId;
  if (!id || note.sourceDocKind !== 'return') {
    if (note.lines.some(l => l.itemId)) throw httpErr('Select the original document for a goods return.', 400, 'RETURN_SOURCE_REQUIRED');
    return;
  }
  const business = note.businessId;
  const expected = note.docType === 'credit_note' ? 'sales_invoice' : 'purchase_bill';
  const source = client ? (await client.query(
    `SELECT doc_type AS "docType", status, party_id AS "partyId", warehouse_id AS "warehouseId",
            branch_id AS "branchId", place_of_supply AS "placeOfSupply", total, round_off AS "roundOff"
       FROM documents WHERE business_id=$1 AND id=$2 FOR UPDATE`, [business, id])).rows[0]
    : memoryStore.documents.find(d => d.id === id && d.businessId === business);
  if (!source || source.docType !== expected || source.status !== 'posted' || source.partyId !== note.partyId ||
      (source.branchId ?? null) !== (note.branchId ?? null) ||
      (source.warehouseId && source.warehouseId !== note.warehouseId) ||
      (source.placeOfSupply && source.placeOfSupply !== note.placeOfSupply)) {
    throw httpErr('Return source, party, branch, warehouse or place of supply does not match.', 409, 'INVALID_RETURN_SOURCE');
  }
  const lines: StoredDoc['lines'] = client ? await loadAuthoritativeDocumentLinesRel(client, id) : source.lines;
  const history: Array<{total: number; roundOff: number; lines: StoredDoc['lines']}> = [];
  if (client) {
    const posted = await client.query(
      "SELECT id, total, round_off FROM documents WHERE business_id=$1 AND source_doc_id=$2 AND source_doc_kind='return' AND status='posted'",
      [business, id]);
    for (const row of posted.rows) {
      history.push({ total: Number(row.total), roundOff: Number(row.round_off), lines: await loadAuthoritativeDocumentLinesRel(client, row.id) });
    }
  } else {
    for (const d of memoryStore.documents) {
      if (d.businessId === business && d.sourceDocId === id && d.sourceDocKind === 'return' && d.status === 'posted') {
        history.push({ total: d.total, roundOff: d.roundOff || 0, lines: d.lines });
      }
    }
  }
  const prior = history.flatMap(d => d.lines);
  if (prior.some(l => !lines.some(src => src.id === l.sourceLineId))) {
    throw httpErr('Return history cannot be matched to original lines.', 409, 'INVALID_RETURN_HISTORY');
  }
  let net = 0, tax = 0;
  const seen = new Set<string>();
  for (const l of note.lines) {
    const src = lines.find(x => x.id === l.sourceLineId);
    if (!src || seen.has(src.id) || (src.itemId || null) !== (l.itemId || null) || l.qty <= 0) {
      throw httpErr('Select each original return line once.', 400, 'INVALID_RETURN_LINE');
    }
    seen.add(src.id);
    let price;
    try {
      price = priceReturnLine(src, prior.filter(p => p.sourceLineId === src.id), l.qty);
    } catch {
      throw httpErr('Return exceeds the original remaining quantity or amount.', 409, 'RETURN_LIMIT_EXCEEDED');
    }
    if (l.lineTotal !== price.lineTotal || l.cgst !== price.cgst || l.sgst !== price.sgst || l.igst !== price.igst ||
        l.discount !== price.discount || l.rate !== price.rate || l.gstRate !== src.gstRate) {
      throw httpErr('Return pricing has changed. Reload the original document.', 409, 'RETURN_VALUE_MISMATCH');
    }
    l.isFixedRate = price.isFixedRate;
    net += price.taxable;
    tax += price.cgst + price.sgst + price.igst;
  }
  const round = returnRoundOff({ total: Number(source.total), roundOff: Number(source.roundOff) }, history, net + tax);
  if (note.subtotal !== net || note.taxTotal !== tax || note.roundOff !== round || note.total !== net + tax + round ||
      note.total + history.reduce((sum, d) => sum + d.total, 0) > Number(source.total)) {
    throw httpErr('Return totals do not match the original document.', 409, 'RETURN_VALUE_MISMATCH');
  }
}

function httpErr(message: string, status: number, code: string) {
  return Object.assign(new Error(message), { status, statusCode: status, code });
}

/**
 * RC-01: Pure, deterministic movement-type-aware purchase price variance replay.
 * Tracks explicit remaining monetary variance (paise) and exact variance consumed per outbound sale documentId.
 * - Paired internal transfers (transfer_in, transfer_out) never affect company-wide variance.
 * - Outbound sales consume variance proportionally; voiding a specific sale restores THAT sale's exact variance.
 * - New purchases/replenishments expand the stock pool without recreating previously consumed variance.
 */
export function computePurchaseVarianceReversal(params: {
  invVariance: number;
  qtyAtBilling: number;
  currentStockQty: number;
  billDocId: string;
  movements: Array<{
    movementType: string;
    qtyDelta: number;
    documentId?: string | null;
  }>;
}): { revInvPart: number; consumedCogsPart: number; remainingStock: number } {
  const invVar = Math.round(Number(params.invVariance || 0));
  const qtyAtBill = Math.max(0, Number(params.qtyAtBilling || 0));
  const curStock = Math.max(0, Number(params.currentStockQty || 0));
  if (invVar === 0) {
    return { revInvPart: 0, consumedCogsPart: 0, remainingStock: curStock };
  }

  let runningStock = qtyAtBill;
  let remainingVariance = qtyAtBill > 0 ? invVar : 0;
  const consumedByDoc = new Map<string, number>();

  const relevant = (params.movements || []).filter(
    (m) =>
      m.movementType !== 'transfer_in' &&
      m.movementType !== 'transfer_out' &&
      !(m.movementType === 'void_reversal' && m.documentId && m.documentId === params.billDocId)
  );

  if (relevant.length === 0) {
    if (qtyAtBill <= 0 || curStock <= 0) {
      return { revInvPart: 0, consumedCogsPart: invVar, remainingStock: curStock };
    }
    const revInvPart = Math.round((invVar * Math.min(1, curStock / qtyAtBill)));
    return { revInvPart, consumedCogsPart: invVar - revInvPart, remainingStock: curStock };
  }

  for (const sm of relevant) {
    const d = Number(sm.qtyDelta || 0);
    const mType = String(sm.movementType || '');
    const docId = sm.documentId ? String(sm.documentId) : null;
    if (Math.abs(d) < 0.00001) continue;

    if (d < 0) {
      if (runningStock > 0) {
        const sold = Math.min(runningStock, Math.abs(d));
        const consumed = Math.round((remainingVariance * sold) / runningStock);
        remainingVariance -= consumed;
        if (docId) {
          consumedByDoc.set(docId, (consumedByDoc.get(docId) || 0) + consumed);
        }
        runningStock = Math.max(0, Number((runningStock - sold).toFixed(4)));
      }
    } else if (d > 0) {
      if (mType === 'void_reversal' && docId && consumedByDoc.has(docId)) {
        const restoredVar = consumedByDoc.get(docId)!;
        remainingVariance += restoredVar;
        consumedByDoc.delete(docId);
      }
      runningStock = Number((runningStock + d).toFixed(4));
    }
  }

  const revInvPart = curStock > 0 ? remainingVariance : 0;
  return {
    revInvPart,
    consumedCogsPart: invVar - revInvPart,
    remainingStock: runningStock,
  };
}

/**
 * RC-05: Shared exact-value stock movement aggregator used by BOTH voidFinancialDocumentTx and documents.ts edit reversal.
 * Uses persisted totalCost when non-null, falling back to |qtyDelta| * unitCost only for legacy rows lacking totalCost.
 */
export function aggregateStockMovementsForReversal(
  sourceMvs: Array<{
    itemId: string;
    warehouseId?: string | null;
    qtyDelta: number;
    unitCost: number;
    totalCost?: number | null;
    documentLineId?: string | null;
  }>,
  defaultWhId: string
): Map<
  string,
  { itemId: string; warehouseId: string; netDelta: number; netValue: number; unitCost: number; documentLineId?: string | null }
> {
  const netByKey = new Map<
    string,
    { itemId: string; warehouseId: string; netDelta: number; netValue: number; unitCost: number; documentLineId?: string | null }
  >();
  for (const m of sourceMvs) {
    const whId = m.warehouseId || defaultWhId;
    const k = `${m.itemId}::${whId}`;
    const qtyD = Number(m.qtyDelta) || 0;
    const lineAbsVal =
      m.totalCost !== null && m.totalCost !== undefined
        ? Math.abs(Number(m.totalCost))
        : Math.abs(qtyD) * Number(m.unitCost || 0);
    const signedVal = qtyD >= 0 ? lineAbsVal : -lineAbsVal;
    const existing = netByKey.get(k);
    if (existing) {
      existing.netDelta = Number((existing.netDelta + qtyD).toFixed(3));
      existing.netValue += signedVal;
      if (Math.abs(existing.netDelta) > 0.0001) {
        existing.unitCost = Math.round(Math.abs(existing.netValue) / Math.abs(existing.netDelta));
      }
    } else {
      netByKey.set(k, {
        itemId: m.itemId,
        warehouseId: whId,
        netDelta: Number(qtyD.toFixed(3)),
        netValue: signedVal,
        unitCost: qtyD !== 0 ? Math.round(lineAbsVal / Math.abs(qtyD)) : Number(m.unitCost || 0),
        documentLineId: m.documentLineId,
      });
    }
  }
  return netByKey;
}

/**
 * ST-01: Shared weighted-average cost recalculation when reversing stock movements.
 * - purchase_bill reversal (revDelta < 0): subtract exactRevVal from current inventory value.
 * - sales_invoice reversal (revDelta > 0): blend exactRevVal back into current inventory value.
 * Returns updated avgCost (in paise, rounded to nearest paisa).
 */
export function computeReversedAvgCost(params: {
  docType: string;
  prevQty: number;
  revDelta: number;
  prevAvgCost: number;
  purchasePrice: number;
  exactRevVal: number;
}): number {
  const newBal = Number((params.prevQty + params.revDelta).toFixed(3));
  const curAvg = Number(params.prevAvgCost ?? params.purchasePrice ?? 0);
  const absDelta = Math.abs(params.revDelta);
  const effRevUnitCost = absDelta > 0 ? Math.round(params.exactRevVal / absDelta) : curAvg;

  if (params.docType === 'purchase_bill' && params.revDelta < 0) {
    if (newBal > 0) {
      const curVal = Math.max(0, params.prevQty) * curAvg;
      return Math.max(0, Math.round((curVal - params.exactRevVal) / newBal));
    }
    return Number(params.purchasePrice || effRevUnitCost || 0);
  }

  if (['sales_invoice', 'debit_note'].includes(params.docType) && params.revDelta > 0) {
    if (newBal > 0) {
      if (params.prevQty <= 0) {
        return effRevUnitCost;
      }
      const curVal = params.prevQty * curAvg;
      return Math.max(0, Math.round((curVal + params.exactRevVal) / newBal));
    }
    return effRevUnitCost;
  }

  return curAvg;
}

/**
 * ERP-R01: Shared consumption-aware purchase price correction calculator.
 * Given an existing purchase's qty/value and a corrected purchase's qty/value at the same quantity,
 * replays subsequent stock movements to split (newValue - oldValue) into:
 * - invDelta: portion attributable to remaining on-hand stock (adjusts Inventory 1060 & avg_cost)
 * - cogsDelta: portion attributable to already-consumed stock (adjusts COGS 5060)
 * Invariant: invDelta + cogsDelta === newValue - oldValue.
 */
export function computePurchasePriceCorrection(params: {
  oldValue: number;
  newValue: number;
  qtyAtPurchase: number;
  currentStockQty: number;
  currentAvgCost: number;
  billDocId: string;
  movements: Array<{
    movementType: string;
    qtyDelta: number;
    documentId?: string | null;
  }>;
}): {
  variance: number;
  invDelta: number;
  cogsDelta: number;
  nextAvgCost: number;
  survivingStock: number;
} {
  const oldVal = Math.round(Number(params.oldValue || 0));
  const newVal = Math.round(Number(params.newValue || 0));
  const variance = newVal - oldVal;
  const curStock = Math.max(0, Number(params.currentStockQty || 0));
  const curAvg = Math.max(0, Number(params.currentAvgCost || 0));

  if (variance === 0) {
    return { variance: 0, invDelta: 0, cogsDelta: 0, nextAvgCost: curAvg, survivingStock: curStock };
  }

  const split = computePurchaseVarianceReversal({
    invVariance: variance,
    qtyAtBilling: params.qtyAtPurchase,
    currentStockQty: curStock,
    billDocId: params.billDocId,
    movements: params.movements,
  });

  const invDelta = split.revInvPart;
  const cogsDelta = split.consumedCogsPart;
  const nextAvgCost =
    curStock > 0
      ? Math.max(0, Math.round((curStock * curAvg + invDelta) / curStock))
      : curAvg;

  return {
    variance,
    invDelta,
    cogsDelta,
    nextAvgCost,
    survivingStock: split.remainingStock,
  };
}

export interface PurchaseCostAllocationEntry {
  outboundMovementId: string | null;
  outboundDocId: string | null;
  movementType: string;
  expenseAccountCode: '5060' | '5070';
  amountPaise: number;
}

/**
 * Permanent Fix (ERP-V01, ERP-V02, ERP-V05):
 * Replays subsequent movements chronologically and allocates (newValue - oldValue) into:
 * - invDelta (remaining inventory 1060 & avg_cost)
 * - exact per-outbound-movement entries classified to '5060' (COGS) or '5070' (Inventory Adjustment / Shrinkage).
 * Invariant: invDelta + sum(allocations.amountPaise) === newValue - oldValue.
 */
export function computeDetailedPurchaseCorrection(params: {
  oldValue: number;
  newValue: number;
  qtyAtPurchase: number;
  currentStockQty: number;
  currentAvgCost: number;
  billDocId: string;
  movements: Array<{
    id?: string | null;
    movementType: string;
    qtyDelta: number;
    documentId?: string | null;
  }>;
}): {
  variance: number;
  invDelta: number;
  cogsDelta: number;
  adjDelta: number;
  nextAvgCost: number;
  allocations: PurchaseCostAllocationEntry[];
} {
  const oldVal = Math.round(Number(params.oldValue || 0));
  const newVal = Math.round(Number(params.newValue || 0));
  const variance = newVal - oldVal;
  const curStock = Math.max(0, Number(params.currentStockQty || 0));
  const curAvg = Math.max(0, Number(params.currentAvgCost || 0));

  if (variance === 0) {
    return { variance: 0, invDelta: 0, cogsDelta: 0, adjDelta: 0, nextAvgCost: curAvg, allocations: [] };
  }

  let runningStock = Math.max(0, Number(params.qtyAtPurchase || 0));
  let remainingVariance = runningStock > 0 ? variance : 0;
  const entriesByMv = new Map<number, PurchaseCostAllocationEntry>();
  const docEntryIdxs = new Map<string, number[]>();
  let nextIdx = 0;

  const relevant = (params.movements || []).filter(
    (m) =>
      m.movementType !== 'transfer_in' &&
      m.movementType !== 'transfer_out' &&
      !(m.movementType === 'void_reversal' && m.documentId && m.documentId === params.billDocId)
  );

  for (const sm of relevant) {
    const d = Number(sm.qtyDelta || 0);
    const mType = String(sm.movementType || '');
    const docId = sm.documentId ? String(sm.documentId) : null;
    if (Math.abs(d) < 0.00001) continue;

    if (d < 0 && runningStock > 0) {
      const sold = Math.min(runningStock, Math.abs(d));
      const consumed = Math.round((remainingVariance * sold) / runningStock);
      remainingVariance -= consumed;
      const acctCode: '5060' | '5070' = mType === 'adjustment' ? '5070' : '5060';
      if (consumed !== 0) {
        const idx = nextIdx++;
        entriesByMv.set(idx, {
          outboundMovementId: sm.id ? String(sm.id) : null,
          outboundDocId: docId,
          movementType: mType,
          expenseAccountCode: acctCode,
          amountPaise: consumed,
        });
        if (docId) {
          const list = docEntryIdxs.get(docId) || [];
          list.push(idx);
          docEntryIdxs.set(docId, list);
        }
      }
      runningStock = Math.max(0, Number((runningStock - sold).toFixed(4)));
    } else if (d > 0) {
      if (mType === 'void_reversal' && docId && docEntryIdxs.has(docId)) {
        for (const idx of docEntryIdxs.get(docId)!) {
          const prev = entriesByMv.get(idx);
          if (prev) {
            remainingVariance += prev.amountPaise;
            entriesByMv.delete(idx);
          }
        }
        docEntryIdxs.delete(docId);
      }
      runningStock = Number((runningStock + d).toFixed(4));
    }
  }

  const allocations = Array.from(entriesByMv.values());
  const sumConsumed = allocations.reduce((s, a) => s + a.amountPaise, 0);
  const invDelta = curStock > 0 ? variance - sumConsumed : 0;

  // If stock is completely sold out (curStock === 0), ensure residual variance goes to expense
  if (curStock <= 0 && variance - sumConsumed !== 0) {
    const residual = variance - sumConsumed;
    if (allocations.length > 0) {
      allocations[allocations.length - 1].amountPaise += residual;
    } else {
      allocations.push({
        outboundMovementId: null,
        outboundDocId: null,
        movementType: 'sale',
        expenseAccountCode: '5060',
        amountPaise: residual,
      });
    }
  }

  let cogsDelta = 0;
  let adjDelta = 0;
  for (const a of allocations) {
    if (a.expenseAccountCode === '5070') adjDelta += a.amountPaise;
    else cogsDelta += a.amountPaise;
  }

  const nextAvgCost =
    curStock > 0
      ? Math.max(0, Math.round((curStock * curAvg + invDelta) / curStock))
      : curAvg;

  return { variance, invDelta, cogsDelta, adjDelta, nextAvgCost, allocations };
}

// Each counter-entry owns the exact allocation it closed, across edits,
// restart and backup restore. Historical allocations remain immutable.
const activeAllocationSql = `NOT EXISTS (
  SELECT 1 FROM journal_entries closed
  WHERE closed.business_id = pca.business_id AND closed.source_id = pca.id
    AND closed.source_type = 'purchase_allocation_close'
    AND closed.is_void = false AND closed.is_reversed = false
)`;

/** Standalone bills use allocations. GRN price adjustments have their own ledger.
 * Restrict the check to the sale's actual inventory window, not every sale of an SKU.
 * Expense lines posted since allocation linking share their UUID with the allocation.
 */
export async function verifyPurchaseCostsTx(
  client: PoolClient, businessId: string, scope: {sale: string} | {bill: string}
) {
  const regPpa = await client.query(`SELECT to_regclass('public.purchase_price_adjustments') IS NOT NULL AS ok`);
  const hasPpa = Boolean(regPpa.rows[0]?.ok);
  const grnBranchSql = hasPpa
    ? `OR (d.source_doc_kind = 'purchase_document' AND EXISTS (
          SELECT 1 FROM journal_entries receipt
          JOIN journal_entries bill ON bill.id = d.entry_id AND bill.business_id = d.business_id
          JOIN document_lines line ON line.document_id = d.id
          JOIN stock_movements sold ON sold.item_id = line.item_id AND sold.business_id = d.business_id
          WHERE receipt.business_id = d.business_id AND receipt.source_type = 'grn'
            AND receipt.source_id = d.source_doc_id AND sold.document_id = $3
            AND sold.qty_delta < 0 AND sold.created_at BETWEEN receipt.created_at AND bill.created_at
            AND EXISTS (SELECT 1 FROM purchase_price_adjustments pa
              WHERE pa.document_id = d.id AND pa.item_id = sold.item_id
                AND pa.expense_variance <> 0 AND pa.reversed_at IS NULL)
        ))`
    : '';
  const result = await client.query(
    `WITH bills AS (
      SELECT d.id, d.entry_id, d.doc_no FROM documents d
      WHERE d.business_id = $1 AND d.doc_type = 'purchase_bill' AND d.status = 'posted'
        AND (d.id = $2 OR EXISTS (
          SELECT 1 FROM stock_movements sold
          JOIN stock_movements receipt ON receipt.item_id = sold.item_id AND receipt.business_id = sold.business_id
          WHERE sold.document_id = $3 AND sold.business_id = d.business_id
            AND sold.qty_delta < 0 AND receipt.document_id = d.id
            AND receipt.movement_type = 'purchase' AND receipt.created_at <= sold.created_at
        ) ${grnBranchSql})
    ), active AS (
      SELECT pca.* FROM purchase_cost_allocations pca JOIN bills b ON b.id = pca.purchase_doc_id
      WHERE pca.business_id = $1 AND ${activeAllocationSql}
    ), expenses AS (
      SELECT b.id AS bill, a.code, jl.debit - jl.credit AS amount
      FROM bills b JOIN journal_lines jl ON jl.entry_id = b.entry_id
      JOIN accounts a ON a.id = jl.account_id WHERE a.code IN ('5060','5070')
      UNION ALL
      SELECT purchase_doc_id, expense_account_code, -allocated_paise FROM active
    ), invalid AS (
      SELECT bill FROM expenses GROUP BY bill, code HAVING SUM(amount) <> 0
      UNION ALL
      SELECT p.purchase_doc_id FROM active p
      LEFT JOIN stock_movements m ON m.id = p.outbound_movement_id
      LEFT JOIN journal_lines origin ON origin.id = p.id
      LEFT JOIN journal_entries j ON j.id = origin.entry_id
      LEFT JOIN accounts a ON a.id = origin.account_id
      WHERE (p.outbound_movement_id IS NOT NULL AND
             (m.id IS NULL OR m.business_id <> $1 OR m.item_id <> p.item_id OR m.qty_delta >= 0
              OR m.document_id IS DISTINCT FROM p.outbound_doc_id OR m.movement_type <> p.outbound_movement_type))
         OR (origin.id IS NOT NULL AND
             (j.source_id IS DISTINCT FROM p.purchase_doc_id OR j.business_id <> $1
              OR a.code <> p.expense_account_code OR origin.debit - origin.credit <> p.allocated_paise))
         OR (p.restored_at IS NULL AND p.restored_paise <> 0)
         OR (p.restored_at IS NOT NULL AND p.restored_paise <> p.allocated_paise)
    )
    SELECT b.doc_no FROM bills b JOIN invalid i ON i.bill = b.id LIMIT 1`,
    [businessId, 'bill' in scope ? scope.bill : null, 'sale' in scope ? scope.sale : null]
  );
  if (result.rows.length) {
    throw httpErr('Purchase #' + result.rows[0].doc_no + ' has inconsistent cost allocations. Reconcile before continuing.',
      409, 'LEGACY_UNALLOCATED_PURCHASE_CORRECTION');
  }
}

export async function restoreOutboundPurchaseCostAllocationsTx(params: {
  client: PoolClient | null;
  businessId: string;
  outboundDocId: string;
}): Promise<{
  byItem: Map<string, number>;
  byAccount: Map<'5060' | '5070', number>;
  totalRestored: number;
  restoredIds: string[];
}> {
  const byItem = new Map<string, number>();
  const byAccount = new Map<'5060' | '5070', number>();
  let totalRestored = 0;
  const restoredIds: string[] = [];

  if (!params.client) {
    return { byItem, byAccount, totalRestored, restoredIds };
  }

  const res = await params.client.query(
    `SELECT id, item_id, expense_account_code, (allocated_paise - restored_paise)::bigint AS rem_paise
     FROM purchase_cost_allocations pca
     WHERE business_id = $1 AND outbound_doc_id = $2 AND restored_at IS NULL AND ${activeAllocationSql}
       AND EXISTS (SELECT 1 FROM documents bill WHERE bill.id = pca.purchase_doc_id
         AND bill.business_id = pca.business_id AND bill.status = 'posted')
     ORDER BY id
     FOR UPDATE`,
    [params.businessId, params.outboundDocId]
  );

  await verifyPurchaseCostsTx(params.client, params.businessId, { sale: params.outboundDocId });

  for (const row of res.rows) {
    const id = String(row.id);
    const itemId = String(row.item_id);
    const acct = (row.expense_account_code === '5070' ? '5070' : '5060') as '5060' | '5070';
    const rem = Number(row.rem_paise || 0);
    restoredIds.push(id);
    if (rem === 0) continue;
    byItem.set(itemId, (byItem.get(itemId) || 0) + rem);
    byAccount.set(acct, (byAccount.get(acct) || 0) + rem);
    totalRestored += rem;
  }

  if (restoredIds.length > 0) {
    await params.client.query(
      `UPDATE purchase_cost_allocations
       SET restored_paise = allocated_paise, restored_at = now()
       WHERE id = ANY($1::uuid[]) AND business_id = $2`,
      [restoredIds, params.businessId]
    );
  }

  return { byItem, byAccount, totalRestored, restoredIds };
}

/**
 * Posts a balanced staged reclassification journal restoring Inventory (1060) vs 5060/5070.
 */
export async function postVarianceReclassJournalTx(params: {
  client: PoolClient | null;
  businessId: string;
  entryDate: string;
  narration: string;
  sourceType: string;
  sourceId: string;
  userId?: string;
  byAccount: Map<'5060' | '5070', number>;
  branchId?: string | null;
  onCommit: (cb: () => void) => void;
}): Promise<any | null> {
  const cogsAmt = params.byAccount.get('5060') || 0;
  const adjAmt = params.byAccount.get('5070') || 0;
  const netInvAmt = cogsAmt + adjAmt;
  if (cogsAmt === 0 && adjAmt === 0) return null;

  const invAcc = await ensureSystemAccount(params.businessId, '1060', 'Inventory', 'asset', params.client);
  const cogsAcc = await ensureSystemAccount(params.businessId, '5060', 'Cost of Goods Sold (COGS)', 'expense', params.client);
  const adjAcc = await ensureSystemAccount(params.businessId, '5070', 'Inventory Adjustment / Shrinkage', 'expense', params.client);

  const lines: Array<{ accountId: string; debit: number; credit: number }> = [];
  if (netInvAmt > 0) lines.push({ accountId: invAcc.id, debit: netInvAmt, credit: 0 });
  else if (netInvAmt < 0) lines.push({ accountId: invAcc.id, debit: 0, credit: Math.abs(netInvAmt) });

  if (cogsAmt > 0) lines.push({ accountId: cogsAcc.id, debit: 0, credit: cogsAmt });
  else if (cogsAmt < 0) lines.push({ accountId: cogsAcc.id, debit: Math.abs(cogsAmt), credit: 0 });

  if (adjAmt > 0) lines.push({ accountId: adjAcc.id, debit: 0, credit: adjAmt });
  else if (adjAmt < 0) lines.push({ accountId: adjAcc.id, debit: Math.abs(adjAmt), credit: 0 });

  const je = memoryStore.createJournalEntry(
    {
      businessId: params.businessId,
      entryDate: params.entryDate,
      narration: params.narration,
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      createdBy: params.userId,
      lines,
    },
    true
  );
  if (params.branchId) je.branchId = params.branchId;
  if (params.client) await insertJournalEntryRel(params.client, je);
  params.onCommit(() => {
    memoryStore.journalEntries.push(je);
  });
  return je;
}

/**
 * ERP-T02 + ERP-T03: Shared authoritative check for whether a purchase_bill's
 * tracked items have genuine subsequent consumption (excluding internal transfers
 * and the bill's own superseded edit/reversal movements).
 */
export async function hasSubsequentPurchaseConsumption(params: {
  client: PoolClient | null;
  businessId: string;
  purchaseDocId: string;
  itemIds: string[];
  billMovements: Array<{ itemId: string; movementType: string; qtyDelta?: number; balanceAfter?: number; createdAt?: string }>;
}): Promise<boolean> {
  const { client, businessId, purchaseDocId, itemIds, billMovements } = params;
  for (const itemId of itemIds) {
    // Anchor on the LATEST active purchase movement for this (bill, item)
    const latestPur = (billMovements || [])
      .filter((m) => m.itemId === itemId && m.movementType === 'purchase')
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
    if (!latestPur?.createdAt) continue;
    const billQty = Math.abs(Number(latestPur.qtyDelta || 0));
    let runningStock = Number(latestPur.balanceAfter || 0) > 0 ? Number(latestPur.balanceAfter) : billQty;

    if (client) {
      // 1. Any genuine unreversed outbound document (sale, debit_note, manufacturing, etc.)
      const subOut = await client.query(
        `SELECT 1 FROM (
           SELECT document_id, SUM(qty_delta) AS net_delta
           FROM stock_movements
           WHERE business_id = $1 AND item_id = $2 AND created_at > $3
             AND movement_type NOT IN ('transfer_in', 'transfer_out', 'adjustment')
             AND COALESCE(document_id::text, '') <> $4
           GROUP BY document_id
           HAVING SUM(qty_delta) < -0.0001
         ) t
         LIMIT 1`,
        [businessId, itemId, latestPur.createdAt, purchaseDocId]
      );
      if (subOut.rows.length > 0) return true;

      // 2. ERP-U02: Negative manual stock adjustment that consumes into the purchased quantity
      const adjCheck = await client.query(
        `SELECT movement_type, qty_delta FROM stock_movements
         WHERE business_id = $1 AND item_id = $2 AND created_at > $3
           AND movement_type NOT IN ('transfer_in', 'transfer_out')
           AND COALESCE(document_id::text, '') <> $4
         ORDER BY movement_date ASC, created_at ASC, id ASC`,
        [businessId, itemId, latestPur.createdAt, purchaseDocId]
      );
      let hasNegAdj = false;
      for (const r of adjCheck.rows) {
        const d = Number(r.qty_delta || 0);
        if (r.movement_type === 'adjustment' && d < -0.0001) hasNegAdj = true;
        runningStock = Number((runningStock + d).toFixed(4));
        if (hasNegAdj && billQty > 0 && runningStock + 0.0001 < billQty) {
          return true;
        }
      }
    } else {
      const netByDoc = new Map<string, number>();
      const laterMvs = memoryStore.stockMovements
        .filter(
          (m) =>
            m.businessId === businessId &&
            m.itemId === itemId &&
            m.createdAt > latestPur.createdAt! &&
            m.movementType !== 'transfer_in' &&
            m.movementType !== 'transfer_out' &&
            String(m.documentId || '') !== purchaseDocId
        )
        .sort((a, b) => a.movementDate.localeCompare(b.movementDate) || a.createdAt.localeCompare(b.createdAt));

      let hasNegAdj = false;
      for (const m of laterMvs) {
        const d = Number(m.qtyDelta || 0);
        if (m.movementType !== 'adjustment') {
          const k = String(m.documentId || m.id);
          netByDoc.set(k, Number(((netByDoc.get(k) || 0) + d).toFixed(4)));
        } else if (d < -0.0001) {
          hasNegAdj = true;
        }
        runningStock = Number((runningStock + d).toFixed(4));
        if (hasNegAdj && billQty > 0 && runningStock + 0.0001 < billQty) {
          return true;
        }
      }
      for (const net of netByDoc.values()) {
        if (net < -0.0001) return true;
      }
    }
  }
  return false;
}

/**
 * ERP-T01: Pure helper to compute how much of a corrected purchase bill's
 * active COGS adjustment (5060 net debit) was attributable to a specific sale document.
 */
export function computeSaleAttributableCogsAdjustment(params: {
  billCogsNet: number;
  billQtyAtPurchase: number;
  billDocId: string;
  saleDocId: string;
  movements: Array<{
    movementType: string;
    qtyDelta: number;
    documentId?: string | null;
  }>;
}): number {
  const cogsNet = Math.round(Number(params.billCogsNet || 0));
  if (cogsNet === 0) return 0;

  let runningStock = Math.max(0, Number(params.billQtyAtPurchase || 0));
  let totalConsumedQty = 0;
  let saleConsumedQty = 0;
  const relevant = (params.movements || []).filter(
    (m) =>
      m.movementType !== 'transfer_in' &&
      m.movementType !== 'transfer_out' &&
      !(m.movementType === 'void_reversal' && m.documentId === params.billDocId) &&
      !(m.movementType === 'void_reversal' && m.documentId === params.saleDocId)
  );

  // Track fractional consumption ratio attributable to saleDocId vs total bill variance
  // Using exact share proportional to variance consumed by saleDocId out of total consumed variance
  let remainingUnitWeight = runningStock > 0 ? 1 : 0;
  let totalConsumedWeight = 0;
  let saleConsumedWeight = 0;
  const weightByDoc = new Map<string, number>();

  for (const sm of relevant) {
    const d = Number(sm.qtyDelta || 0);
    const mType = String(sm.movementType || '');
    const docId = sm.documentId ? String(sm.documentId) : null;
    if (Math.abs(d) < 0.00001) continue;

    if (d < 0 && runningStock > 0) {
      const sold = Math.min(runningStock, Math.abs(d));
      const w = (remainingUnitWeight * sold) / runningStock;
      remainingUnitWeight -= w;
      totalConsumedWeight += w;
      if (docId) {
        weightByDoc.set(docId, (weightByDoc.get(docId) || 0) + w);
      }
      if (docId === params.saleDocId) {
        saleConsumedWeight += w;
      }
      totalConsumedQty += sold;
      if (docId === params.saleDocId) {
        saleConsumedQty += sold;
      }
      runningStock = Math.max(0, Number((runningStock - sold).toFixed(4)));
    } else if (d > 0) {
      if (mType === 'void_reversal' && docId && weightByDoc.has(docId)) {
        const restored = weightByDoc.get(docId)!;
        remainingUnitWeight += restored;
        totalConsumedWeight = Math.max(0, totalConsumedWeight - restored);
        weightByDoc.delete(docId);
      }
      runningStock = Number((runningStock + d).toFixed(4));
    }
  }

  if (totalConsumedWeight <= 0 || saleConsumedWeight <= 0) return 0;
  return Math.round((cogsNet * saleConsumedWeight) / totalConsumedWeight);
}

/**
 * ERP-Y01 + ERP-Y02: Shared pure helper returning each tracked item's effective taxable value
 * on a purchase_bill (supports multiple items, repeated lines, increases, decreases, and repeated edits).
 */
export function computeEffectivePurchaseValueByItem(
  lines: Array<{
    itemId?: string | null;
    qty?: number;
    rate?: number;
    discount?: number;
    cgst?: number;
    sgst?: number;
    igst?: number;
    lineTotal?: number | null;
  }>
): Map<string, number> {
  const byItem = new Map<string, number>();
  for (const l of lines || []) {
    if (!l.itemId) continue;
    const tax = Number(l.cgst || 0) + Number(l.sgst || 0) + Number(l.igst || 0);
    const lt =
      l.lineTotal !== undefined && l.lineTotal !== null && Number(l.lineTotal) > 0
        ? Math.max(0, Math.round(Number(l.lineTotal) - tax))
        : Math.max(0, Math.round(Number(l.qty || 0) * Number(l.rate || 0) - Number(l.discount || 0)));
    const key = String(l.itemId);
    byItem.set(key, (byItem.get(key) || 0) + lt);
  }
  return byItem;
}

/** Close restored expense allocations when replacing or voiding a purchase posting.
 * The document is already locked. Every close is linked by allocation ID, since
 * purchase IDs survive reposting and the same account can occur in later cycles.
 */
export async function closePurchaseAllocationsTx(params: {
  client: PoolClient;
  businessId: string;
  purchaseDocId: string;
  grn?: boolean;
  origEntryLines: Array<{ accountId: string; debit?: number; credit?: number }>;
  entryDate: string;
  docNo: string;
  branchId?: string | null;
  userId?: string;
  onCommit: (cb: () => void) => void;
}): Promise<Map<string, number>> {
  const cogsAccId = memoryStore.accounts.find((a) => a.businessId === params.businessId && a.code === '5060')?.id;
  const adjAccId = memoryStore.accounts.find((a) => a.businessId === params.businessId && a.code === '5070')?.id;
  let origHas5060 = 0;
  let origHas5070 = 0;
  for (const jl of params.origEntryLines || []) {
    const net = Number(jl.debit || 0) - Number(jl.credit || 0);
    if (cogsAccId && jl.accountId === cogsAccId) origHas5060 += net;
    if (adjAccId && jl.accountId === adjAccId) origHas5070 += net;
  }
  const { rows } = await params.client.query(
    `SELECT id, item_id, expense_account_code, allocated_paise, restored_paise, restored_at
     FROM purchase_cost_allocations pca
     WHERE business_id = $1 AND purchase_doc_id = $2 AND ${activeAllocationSql}
     ORDER BY id FOR UPDATE`,
    [params.businessId, params.purchaseDocId]
  );
  const totals = new Map<string, number>();
  const restored = new Map<string, number>();
  for (const row of rows) {
    if (params.grn && !row.restored_at) continue;
    if (!row.restored_at || Number(row.allocated_paise) !== Number(row.restored_paise)) {
      throw httpErr('Unresolved stock expense on purchase. Reconcile before reposting.', 409, 'OUTSTANDING_PURCHASE_ALLOCATION');
    }
    restored.set(row.item_id, (restored.get(row.item_id) ?? 0) + Number(row.restored_paise));
    const code = row.expense_account_code;
    totals.set(code, (totals.get(code) ?? 0) + Number(row.restored_paise));
  }
  if (!params.grn && ((totals.get('5060') ?? 0) !== origHas5060 || (totals.get('5070') ?? 0) !== origHas5070)) {
    throw httpErr('Purchase journal and allocations disagree. Reconcile before reposting.', 409, 'LEGACY_UNALLOCATED_PURCHASE_CORRECTION');
  }
  for (const row of rows) {
    if (!row.restored_at) continue;
    await postVarianceReclassJournalTx({
      client: params.client, businessId: params.businessId, entryDate: params.entryDate,
      sourceType: 'purchase_allocation_close', sourceId: row.id, branchId: params.branchId,
      narration: 'Reverse restored cost for purchase #' + params.docNo,
      userId: params.userId, onCommit: params.onCommit,
      byAccount: new Map([[row.expense_account_code, -Number(row.restored_paise)]]),
    });
  }
  return restored;
}

/**
 * ST-04: Shared authoritative document line loader from PostgreSQL (never relies on stale memory lines).
 */
export async function loadAuthoritativeDocumentLinesRel(
  client: PoolClient,
  documentId: string
): Promise<any[]> {
  const dlRes = await client.query(
    `SELECT *
     FROM document_lines WHERE document_id = $1 ORDER BY id`,
    [documentId]
  );
  return dlRes.rows.map((lr: any) => ({
    id: lr.id,
    itemId: lr.item_id || null,
    description: lr.description,
    hsnSac: lr.hsn_sac || null,
    unit: lr.unit || 'PCS',
    qty: Number(lr.qty || 0),
    rate: Number(lr.rate || 0),
    discount: Number(lr.discount || 0),
    discountPercent: Number(lr.discount_percent || 0),
    gstRate: Number(lr.gst_rate || 0),
    cgst: Number(lr.cgst || 0),
    sgst: Number(lr.sgst || 0),
    igst: Number(lr.igst || 0),
    lineTotal: Number(lr.line_total || 0),
    sourceLineId: lr.source_line_id || null,
    ...lineAccountingFields(lr),
  }));
}

/**
 * CR-02: FK-Safe Journal Reversal.
 * Strictly inserts the contra-reversal journal entry & lines FIRST,
 * and ONLY THEN updates the original journal's `reversed_by_entry_id`.
 * Never marks the original journal `is_void = true` so financial reports include both entries netting to 0.
 */
export async function createAndPersistJournalReversalTx(params: {
  client: PoolClient | null;
  origJe: any;
  reversalDate: string;
  narration: string;
  sourceType: string;
  sourceId: string;
  userId: string;
  onCommit: (cb: () => void) => void;
}) {
  const { client, origJe, reversalDate, narration, sourceType, sourceId, userId, onCommit } = params;
  if (!origJe) return null;

  if (client) {
    const lockRes = await client.query(
      `SELECT id, is_void, is_reversed, reversed_by_entry_id FROM journal_entries WHERE id = $1 AND business_id = $2 FOR UPDATE`,
      [origJe.id, origJe.businessId]
    );
    const dbRow = lockRes.rows[0];
    if (dbRow && (dbRow.is_void || dbRow.is_reversed || dbRow.reversed_by_entry_id)) {
      throw httpErr('Journal entry is already reversed', 409, 'ALREADY_REVERSED');
    }
  } else if (origJe.isVoid || origJe.isReversed || origJe.reversedByEntryId) {
    throw httpErr('Journal entry is already reversed', 409, 'ALREADY_REVERSED');
  }

  const revJe = memoryStore.createJournalEntry(
    {
      businessId: origJe.businessId,
      entryDate: reversalDate,
      narration,
      sourceType,
      sourceId,
      reversalOf: origJe.id,
      createdBy: userId,
      lines: (origJe.lines || []).map((l: any) => ({
        accountId: l.accountId,
        partyId: l.partyId || null,
        debit: Number(l.credit || 0),
        credit: Number(l.debit || 0),
      })),
    },
    true // stageOnly: do not push to shared memoryStore until COMMIT succeeds
  );

  const voidedAt = new Date().toISOString();

  if (client) {
    // 1. Insert reversal JE and its lines FIRST so reversed_by_entry_id FK target exists
    await insertJournalEntryRel(client, revJe);
    // 2. Update original JE SECOND: retain is_void = false so TB/P&L sum orig + reversal = 0
    await client.query(
      `UPDATE journal_entries
       SET is_void = false, is_reversed = true, reversed_by_entry_id = $1, voided_at = $2
       WHERE id = $3 AND business_id = $4`,
      [revJe.id, voidedAt, origJe.id, origJe.businessId]
    );
  }

  onCommit(() => {
    memoryStore.journalEntries.push(revJe);
    const memOrig = memoryStore.journalEntries.find((e) => e.id === origJe.id) || origJe;
    memOrig.isVoid = false;
    memOrig.isReversed = true;
    memOrig.reversedByEntryId = revJe.id;
    memOrig.voidedAt = voidedAt;
  });

  return revJe;
}

/**
 * CA-01: Shared Transactional Financial Document Posting Service.
 * Used identically by POST /documents/:id/post and Super-Admin draft-to-posted updates.
 * Guarantees deterministic row locks, JE-before-document FK insertion order, and atomic item/warehouse persistence.
 */
export async function postFinancialDocumentTx(params: {
  client: PoolClient | null;
  doc: any;
  user: any;
  overrideCreditLimit?: boolean;
  expectedVersion?: number;
  auditAction?: string;
  draftPatch?: {
    docDate?: string;
    dueDate?: string | undefined;
    docNo?: string;
    partyId?: string;
    subtotal?: number;
    total?: number;
    lines?: any[];
  };
  onCommit: (cb: () => void) => void;
}) {
  const { client, doc, user, overrideCreditLimit = false, expectedVersion, auditAction, draftPatch, onCommit } = params;
  const stagedDoc = {
    ...doc,
    lines: Array.isArray(doc.lines) ? doc.lines.map((l: any) => ({ ...l })) : [],
  };

  if (client) {
    const docLock = await client.query(
      `SELECT status, version, doc_date, due_date, doc_no, party_id, subtotal, tax_total, round_off, total, warehouse_id, entry_id, source_doc_id, source_doc_kind, branch_id, place_of_supply
       FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
      [stagedDoc.id, stagedDoc.businessId]
    );
    const dbRow = docLock.rows[0];
    if (!dbRow) {
      throw httpErr('Document not found in database', 404, 'NOT_FOUND');
    }
    if (dbRow.status !== 'draft') {
      throw httpErr(`Document is already ${dbRow.status}`, 409, 'CONCURRENT_MODIFICATION');
    }
    if (expectedVersion !== undefined && Number(dbRow.version || 1) !== expectedVersion) {
      throw httpErr('Document was modified concurrently.', 409, 'CONCURRENT_MODIFICATION');
    }
    stagedDoc.sourceDocId = dbRow.source_doc_id;
    stagedDoc.sourceDocKind = dbRow.source_doc_kind;
    stagedDoc.branchId = dbRow.branch_id;
    stagedDoc.placeOfSupply = dbRow.place_of_supply;
    stagedDoc.status = dbRow.status;
    stagedDoc.version = Number(dbRow.version || stagedDoc.version || 1);
    stagedDoc.entryId = dbRow.entry_id ?? null;
    if (dbRow.doc_date) {
      stagedDoc.docDate = typeof dbRow.doc_date === 'string' ? dbRow.doc_date.slice(0, 10) : dbRow.doc_date.toISOString().slice(0, 10);
    }
    if (dbRow.doc_no) stagedDoc.docNo = dbRow.doc_no;
    if (dbRow.party_id) stagedDoc.partyId = dbRow.party_id;
    if (dbRow.warehouse_id) stagedDoc.warehouseId = dbRow.warehouse_id;
    stagedDoc.subtotal = Number(dbRow.subtotal ?? stagedDoc.subtotal ?? 0);
    stagedDoc.taxTotal = Number(dbRow.tax_total ?? stagedDoc.taxTotal ?? 0);
    stagedDoc.roundOff = Number(dbRow.round_off ?? stagedDoc.roundOff ?? 0);
    stagedDoc.total = Number(dbRow.total ?? stagedDoc.total ?? 0);

    // RA-12 + ERP-S07: Always treat PostgreSQL document_lines as strictly authoritative (never fall back to stale memory)
    const dbLines = await loadAuthoritativeDocumentLinesRel(client, stagedDoc.id);
    stagedDoc.lines = dbLines;
    if (
      dbLines.length === 0 &&
      ['sales_invoice', 'purchase_bill', 'credit_note', 'debit_note'].includes(stagedDoc.docType)
    ) {
      throw httpErr(
        `Draft ${stagedDoc.docType} #${stagedDoc.docNo} has no lines in PostgreSQL; cannot post safely.`,
        409,
        'MISSING_DOCUMENT_LINES'
      );
    }
  } else if (stagedDoc.status !== 'draft') {
    throw httpErr(`Document is already ${stagedDoc.status}`, 409, 'CONCURRENT_MODIFICATION');
  }

  // FA-01 + ERP-F05: Apply draft edits ONLY AFTER acquiring row lock and confirming status === 'draft';
  // never overwrite authoritative DB lines with stale cached lines on multi-line or taxable documents.
  if (draftPatch) {
    if (draftPatch.docDate && /^\d{4}-\d{2}-\d{2}$/.test(String(draftPatch.docDate))) {
      stagedDoc.docDate = String(draftPatch.docDate);
    }
    if (draftPatch.dueDate !== undefined) stagedDoc.dueDate = draftPatch.dueDate || undefined;
    if (draftPatch.docNo && String(draftPatch.docNo).trim()) stagedDoc.docNo = String(draftPatch.docNo).trim();
    if (draftPatch.partyId) stagedDoc.partyId = draftPatch.partyId;
    if (draftPatch.total !== undefined) {
      const nextTotal = Math.max(0, Math.round(Number(draftPatch.total)));
      // FINAL-08: Only reject/recalculate when the submitted amount actually differs from authoritative DB total
      if (Math.abs(nextTotal - Number(stagedDoc.total || 0)) > 1) {
        if (stagedDoc.lines.length !== 1 || (stagedDoc.taxTotal || 0) !== 0) {
          throw httpErr(
            'Cannot override header amount on a multi-line or taxable draft document during posting.',
            400,
            'AMOUNT_RECALC_REQUIRED'
          );
        }
        stagedDoc.total = nextTotal;
        stagedDoc.subtotal = nextTotal;
        stagedDoc.lines[0].rate = Math.round(nextTotal / (stagedDoc.lines[0].qty || 1));
        stagedDoc.lines[0].lineTotal = nextTotal;
      }
    }
  }

  const lockedUntil = memoryStore.isDateLocked(stagedDoc.businessId, stagedDoc.docDate);
  if (lockedUntil) {
    throw httpErr(`Financial period is locked through ${lockedUntil}.`, 403, 'PERIOD_LOCKED');
  }
  if (
    stagedDoc.warehouseId &&
    !memoryStore.warehouses.some((w) => w.id === stagedDoc.warehouseId && w.businessId === stagedDoc.businessId)
  ) {
    throw httpErr('Selected warehouse does not belong to document business.', 400, 'INVALID_WAREHOUSE');
  }

  await validateReturnTx(client, stagedDoc);
  const stage = await lockBatchDependenciesRel(client, [stagedDoc.businessId], [stagedDoc]);
  stage.docsById!.set(stagedDoc.id, stagedDoc);

  const party = memoryStore.parties.find((p) => p.id === stagedDoc.partyId && p.businessId === stagedDoc.businessId);
  const projectedOutstanding =
    stagedDoc.docType === 'sales_invoice' && party?.creditLimit && party.creditLimit > 0
      ? (stage.partyOutstanding.get(party.id) ?? memoryStore.getPartyOutstanding(stagedDoc.businessId, party.id)) +
        stagedDoc.total
      : 0;

  const updatedDoc = memoryStore.postDocument(stagedDoc.id, user.id, { overrideCreditLimit, stage });
  if (overrideCreditLimit && party?.creditLimit && projectedOutstanding > party.creditLimit) {
    recordAuditLog({
      businessId: stagedDoc.businessId,
      userId: user.id,
      action: 'CREDIT_LIMIT_OVERRIDE',
      entity: 'documents',
      entityId: stagedDoc.id,
      details: {
        docNo: stagedDoc.docNo,
        partyId: party.id,
        creditLimit: party.creditLimit,
        projectedOutstanding,
      },
      client,
    });
  }

  const journalEntry = updatedDoc?.entryId
    ? stage.entries.find((j) => j.id === updatedDoc.entryId) || null
    : null;

  if (client) {
    if (stagedDoc.warehouseId) {
      const wh = memoryStore.warehouses.find((w) => w.id === stagedDoc.warehouseId);
      if (wh) await upsertWarehouseRel(client, wh);
    }
    // CA-01: Insert JE + lines BEFORE updating documents.entry_id FK
    if (journalEntry) await insertJournalEntryRel(client, journalEntry);
    await upsertDocumentRel(client, updatedDoc, expectedVersion);
    for (const it of stage.itemsById.values()) await upsertItemRel(client, it);
    for (const iws of stage.iwsByKey.values()) await upsertItemWarehouseStockRel(client, iws);
    for (const mv of stage.movements) await insertStockMovementRel(client, mv);
  }

  recordAuditLog({
    businessId: stagedDoc.businessId,
    userId: user.id,
    action: auditAction || 'POST_DOCUMENT',
    entity: 'documents',
    entityId: stagedDoc.id,
    details: { docNo: updatedDoc.docNo, journalEntryNo: journalEntry?.entryNo },
    client,
  });

  onCommit(() => {
    Object.assign(doc, updatedDoc);
    if (journalEntry) memoryStore.journalEntries.push(journalEntry);
    for (const it of stage.itemsById.values()) {
      const target = memoryStore.items.find((i) => i.id === it.id);
      if (target) Object.assign(target, it);
    }
    for (const iws of stage.iwsByKey.values()) {
      const target = memoryStore.itemWarehouseStock.find(
        (s) => s.itemId === iws.itemId && s.warehouseId === iws.warehouseId
      );
      if (target) target.qty = iws.qty;
      else memoryStore.itemWarehouseStock.push(iws);
    }
    for (const mv of stage.movements) memoryStore.stockMovements.unshift(mv);
  });

  return { document: updatedDoc, journalEntry };
}

/**
 * CR-03 + CR-02 + CR-06 + CR-07: Unified Document Voiding Service.
 * Used identically by /api/v1/documents/:id/void and Super-Admin /api/v1/admin/transactions voids.
 */
export async function voidFinancialDocumentTx(params: {
  client: PoolClient | null;
  doc: any;
  user: any;
  unallocateAction?: string;
  allowNegativeStock?: boolean;
  auditAction?: string;
  auditReason?: string;
  onCommit: (cb: () => void) => void;
}) {
  const { client, doc, user, unallocateAction, allowNegativeStock, auditAction, auditReason, onCommit } = params;
  const todayStr = new Date().toISOString().split('T')[0];

  if (client) {
    // RC-08: Lock & reload ALL authoritative header fields AND document_lines from PostgreSQL
    const docLock = await client.query(
      `SELECT id, business_id, doc_type, doc_no, doc_date, party_id, warehouse_id, branch_id,
              subtotal, tax_total, round_off, total, paid_amount, status, entry_id, reversal_entry_id,
              source_doc_id, source_doc_kind, version
       FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
      [doc.id, doc.businessId]
    );
    const dbRow = docLock.rows[0];
    if (!dbRow) {
      throw httpErr('Document not found in database', 404, 'NOT_FOUND');
    }
    if (dbRow.status === 'void') {
      throw httpErr('Document is already void', 409, 'ALREADY_VOID');
    }
    doc.status = dbRow.status;
    doc.docType = dbRow.doc_type || doc.docType;
    doc.docNo = dbRow.doc_no || doc.docNo;
    doc.partyId = dbRow.party_id || doc.partyId;
    doc.warehouseId = dbRow.warehouse_id || null;
    doc.branchId = dbRow.branch_id || null;
    doc.subtotal = Number(dbRow.subtotal ?? doc.subtotal ?? 0);
    doc.taxTotal = Number(dbRow.tax_total ?? doc.taxTotal ?? 0);
    doc.roundOff = Number(dbRow.round_off ?? doc.roundOff ?? 0);
    doc.total = Number(dbRow.total ?? doc.total ?? 0);
    doc.paidAmount = Number(dbRow.paid_amount || 0);
    if (dbRow.doc_date) {
      doc.docDate = typeof dbRow.doc_date === 'string' ? dbRow.doc_date.slice(0, 10) : dbRow.doc_date.toISOString().slice(0, 10);
    }
    doc.entryId = dbRow.entry_id ?? null;
    doc.reversalEntryId = dbRow.reversal_entry_id ?? null;
    doc.sourceDocId = dbRow.source_doc_id || null;
    doc.sourceDocKind = dbRow.source_doc_kind || null;
    doc.version = Number(dbRow.version || doc.version);

    // ERP-R07: Always treat PostgreSQL document_lines as strictly authoritative (never fall back to stale memory)
    const dbLines = await loadAuthoritativeDocumentLinesRel(client, doc.id);
    doc.lines = dbLines;
    if (
      dbLines.length === 0 &&
      ['sales_invoice', 'purchase_bill', 'credit_note', 'debit_note'].includes(doc.docType)
    ) {
      throw httpErr(
        `Posted/saved ${doc.docType} #${doc.docNo} has no lines in PostgreSQL; cannot void safely without line reconciliation.`,
        409,
        'MISSING_DOCUMENT_LINES'
      );
    }
  } else if (doc.status === 'void') {
    throw httpErr('Document is already void', 400, 'BAD_REQUEST');
  }

  const lockedUntil =
    memoryStore.isDateLocked(doc.businessId, doc.docDate) ||
    memoryStore.isDateLocked(doc.businessId, todayStr);
  if (lockedUntil) {
    throw httpErr(`Financial period is locked through ${lockedUntil}.`, 403, 'PERIOD_LOCKED');
  }

  // CR-03 + ERP-R03: Block voiding if an active GST E-Invoice IRN exists (query DB directly when available)
  let hasActiveIrn = false;
  if (client) {
    const irnRes = await client.query(
      `SELECT 1 FROM gst_compliance_records
       WHERE business_id = $1 AND document_id = $2
         AND record_type = 'einvoice' AND irn IS NOT NULL AND irn <> ''
         AND status <> 'cancelled'
       LIMIT 1`,
      [doc.businessId, doc.id]
    );
    hasActiveIrn = irnRes.rows.length > 0;
  } else {
    hasActiveIrn = memoryStore.enterprise.gstComplianceRecords.some(
      (g) => g.documentId === doc.id && g.irn && g.status !== 'cancelled'
    );
  }
  if (hasActiveIrn) {
    throw httpErr(
      'Cannot void a posted invoice with an active E-Invoice IRN. Cancel IRN first.',
      409,
      'E_INVOICE_LOCKED'
    );
  }

  // CA-06: Authoritative DB lock & load of all active payment allocations (never rely solely on memoryStore)
  let linkedPayments = memoryStore.payments.filter(
    (p) =>
      p.businessId === doc.businessId &&
      p.status !== 'void' &&
      Array.isArray(p.allocations) &&
      p.allocations.some((a) => a.documentId === doc.id)
  );
  let dbActivePayAllocCount = linkedPayments.length;
  const dbPaymentAllocRows: Array<{ paymentId: string; version: number }> = [];
  if (client) {
    const allocPayRes = await client.query(
      `SELECT p.id AS payment_id, p.version
       FROM payments_received_paid p
       WHERE p.business_id = $2
         AND p.status <> 'void'
         AND EXISTS (
           SELECT 1 FROM payment_allocations pa
           WHERE pa.payment_id = p.id AND pa.document_id = $1
         )
       ORDER BY p.id FOR UPDATE`,
      [doc.id, doc.businessId]
    );
    dbActivePayAllocCount = allocPayRes.rows.length;
    for (const r of allocPayRes.rows) {
      dbPaymentAllocRows.push({ paymentId: r.payment_id, version: Number(r.version || 1) });
    }
  }

  // CR-07: Check active pending or cleared delivery cheque settlements referencing this invoice
  let activeChequeSettlements = 0;
  if (client) {
    const cdCheck = await client.query(
      `SELECT to_regclass('public.cheque_documents') IS NOT NULL AS exists`
    );
    if (cdCheck.rows[0]?.exists) {
      const cdRes = await client.query(
        `SELECT cd.cheque_id, c.status AS chq_status
         FROM cheque_documents cd
         JOIN cheques c ON c.id = cd.cheque_id
         WHERE cd.document_id = $1 AND c.business_id = $2 AND c.status IN ('pending', 'deposited', 'cleared')
         FOR UPDATE OF c`,
        [doc.id, doc.businessId]
      );
      activeChequeSettlements += cdRes.rows.length;
    }
    const delChequeRes = await client.query(
      `SELECT d.cheque_id FROM deliveries d
       JOIN cheques c ON c.id = d.cheque_id
       WHERE d.document_id = $1 AND d.business_id = $2 AND c.business_id = $2 AND c.status IN ('pending', 'deposited', 'cleared')
       FOR UPDATE OF c`,
      [doc.id, doc.businessId]
    );
    activeChequeSettlements += delChequeRes.rows.length;
  } else {
    const delChequeIds = new Set(
      memoryStore.enterprise.deliveries
        .filter((d) => d.businessId === doc.businessId && d.documentId === doc.id && d.chequeId)
        .map((d) => d.chequeId!)
    );
    activeChequeSettlements = memoryStore.cheques.filter(
      (c) => delChequeIds.has(c.id) && (c.status === 'pending' || c.status === 'deposited' || c.status === 'cleared')
    ).length;
  }

  if (activeChequeSettlements > 0) {
    throw httpErr(
      'Document has active pending or cleared delivery cheque settlements. Cancel or bounce linked cheques before voiding.',
      409,
      'ACTIVE_CHEQUE_SETTLEMENTS'
    );
  }

  if ((doc.paidAmount || 0) > 0 || dbActivePayAllocCount > 0) {
    const canUnallocate =
      unallocateAction === 'unallocate' &&
      (hasMenuPermission(user, 'receipts', 'edit') ||
        hasMenuPermission(user, 'payments', 'edit') ||
        hasMenuPermission(user, 'master_governance', 'edit'));
    if (!canUnallocate) {
      throw httpErr(
        'Document has active payment allocations. Void linked payments or pass authorized unallocateAction="unallocate" before voiding.',
        409,
        'ACTIVE_ALLOCATIONS'
      );
    }
  }

  if (client) {
    await lockDocPostDependenciesRel(client, doc);
  }

  // CR-03 + FA-09: Fetch historical stock movements directly from PostgreSQL (never truncated by 5,000 cap)
  let dbDocMovements: Array<StockMovement & { totalCost?: number | null }> | undefined;
  if (client) {
    const mvRes = await client.query(
      `SELECT id, business_id, item_id, warehouse_id, document_id, document_line_id, movement_type,
              qty_delta, unit_cost, total_cost, balance_after, movement_date, reference, created_by, created_at
       FROM stock_movements WHERE document_id = $1`,
      [doc.id]
    );
    if (mvRes.rows.length > 0) {
      dbDocMovements = mvRes.rows.map((r: any) => ({
        id: r.id,
        businessId: r.business_id,
        itemId: r.item_id,
        warehouseId: r.warehouse_id,
        documentId: r.document_id,
        documentLineId: r.document_line_id,
        movementType: r.movement_type,
        qtyDelta: Number(r.qty_delta || 0),
        unitCost: Number(r.unit_cost || 0),
        totalCost: r.total_cost !== null && r.total_cost !== undefined ? Number(r.total_cost) : null,
        balanceAfter: Number(r.balance_after || 0),
        movementDate: typeof r.movement_date === 'string' ? r.movement_date.slice(0, 10) : r.movement_date?.toISOString?.().slice(0, 10),
        reference: r.reference,
        createdBy: r.created_by,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      }));
    }
  }

  // Execute stock reversals on cloned items & warehouse balances first so failures leave memoryStore clean
  const wasPosted = doc.status === 'posted';
  if (wasPosted) await preventOrphanReturns(client, doc);
  const stockReversals: StockMovement[] = [];
  const updatedItems: any[] = [];
  const updatedIws: any[] = [];

  // ERP-T02: Block voiding a purchase_bill whose tracked stock has been genuinely consumed (even if later replenished)
  if (wasPosted && doc.docType === 'purchase_bill') {
    const pbItemIds = Array.from(
      new Set(
        (doc.lines || [])
          .map((l: any) => l.itemId)
          .filter((id: any) => {
            if (!id) return false;
            const it = memoryStore.items.find((i) => i.id === id && i.businessId === doc.businessId);
            return Boolean(it?.trackStock);
          })
      )
    ) as string[];
    const srcMvsCheck = dbDocMovements && dbDocMovements.length > 0
      ? dbDocMovements
      : memoryStore.stockMovements.filter((m) => m.documentId === doc.id);
    if (pbItemIds.length > 0) {
      const consumed = await hasSubsequentPurchaseConsumption({
        client,
        businessId: doc.businessId,
        purchaseDocId: doc.id,
        itemIds: pbItemIds,
        billMovements: srcMvsCheck,
      });
      if (consumed) {
        throw httpErr(
          `Cannot void ${doc.docType} #${doc.docNo}: purchased inventory has already been consumed/sold (even if later replenished).`,
          409,
          'CONSUMED_PURCHASE_VOID_LOCKED'
        );
      }
    }
  }

  // ERP-Y01: Use complete effective purchase value by item (includes unsold inventory variance + restored expense variance)
  const effectivePurchaseValueByItem =
    wasPosted && doc.docType === 'purchase_bill'
      ? computeEffectivePurchaseValueByItem(doc.lines || [])
      : new Map<string, number>();

  // Permanent Fix (ERP-V01, ERP-V02, ERP-V03, ERP-V05):
  // Restore exact durable purchase_cost_allocations rows locked FOR UPDATE (never heuristic reconstruction).
  const restoredAlloc =
    wasPosted && doc.docType === 'sales_invoice'
      ? await restoreOutboundPurchaseCostAllocationsTx({
          client,
          businessId: doc.businessId,
          outboundDocId: doc.id,
        })
      : {
          byItem: new Map<string, number>(),
          byAccount: new Map<'5060' | '5070', number>(),
          totalRestored: 0,
          restoredIds: [] as string[],
        };
  const saleCogsReclassByItem = restoredAlloc.byItem;
  const saleCogsReclassByAccount = restoredAlloc.byAccount;

  if (wasPosted) {
    const sourceMvs = dbDocMovements && dbDocMovements.length > 0
      ? dbDocMovements
      : memoryStore.stockMovements.filter((m) => m.documentId === doc.id);
    const defaultWhId = doc.warehouseId || memoryStore.getDefaultWarehouse(doc.businessId).id;
    const defWhId = memoryStore.getDefaultWarehouse(doc.businessId).id;

    // RC-05: Reuse shared exact-value movement aggregation helper
    const netByKey = aggregateStockMovementsForReversal(sourceMvs, defaultWhId);

    for (const entry of netByKey.values()) {
      if (Math.abs(entry.netDelta) < 0.0001) continue;
      const origItem = memoryStore.items.find((i) => i.id === entry.itemId && i.businessId === doc.businessId);
      if (!origItem || !origItem.trackStock) continue;

      const revDelta = Number((-entry.netDelta).toFixed(3));
      const prevQty = Number(origItem.stockQty || 0);
      const newBal = Number((prevQty + revDelta).toFixed(3));
      const origIws = memoryStore.itemWarehouseStock.find(
        (s) => s.itemId === origItem.id && s.warehouseId === entry.warehouseId
      );
      const whAvail = origIws ? Number(origIws.qty || 0) : (entry.warehouseId === defWhId ? prevQty : 0);
      const whAfter = Number((whAvail + revDelta).toFixed(3));

      if (!allowNegativeStock && revDelta < 0 && (newBal < 0 || whAfter < 0)) {
        throw httpErr(
          `Cannot void ${doc.docType} #${doc.docNo}: ${origItem.name} stock (${Math.min(prevQty, whAvail)}) has already been consumed/sold.`,
          400,
          'INSUFFICIENT_STOCK'
        );
      }

      const nextItem = { ...origItem };
      const origMvVal = Math.round(Math.abs(entry.netValue));
      // ERP-Y01: For purchase_bill voids, remove the COMPLETE effective purchase value (not just origMvVal + restored)
      // while keeping void_reversal.totalCost equal to origMvVal for exact movement-ledger netting.
      const exactRevValForAvg =
        doc.docType === 'purchase_bill' && effectivePurchaseValueByItem.has(origItem.id)
          ? effectivePurchaseValueByItem.get(origItem.id)!
          : doc.docType === 'sales_invoice'
          ? origMvVal + (saleCogsReclassByItem.get(origItem.id) || 0)
          : origMvVal;
      const effRevUnitCost = Math.abs(revDelta) > 0 ? Math.round(origMvVal / Math.abs(revDelta)) : entry.unitCost;
      nextItem.avgCost = computeReversedAvgCost({
        docType: doc.docType,
        prevQty,
        revDelta,
        prevAvgCost: Number(origItem.avgCost ?? origItem.purchasePrice ?? 0),
        purchasePrice: Number(origItem.purchasePrice || 0),
        exactRevVal: exactRevValForAvg,
      });
      nextItem.stockQty = newBal;
      nextItem.version = Number(origItem.version || 1) + 1;
      updatedItems.push({ target: origItem, next: nextItem });

      const nextIws = origIws
        ? { ...origIws, qty: whAfter }
        : { businessId: doc.businessId, itemId: origItem.id, warehouseId: entry.warehouseId, qty: whAfter };
      updatedIws.push({ target: origIws || null, next: nextIws });

      const mv: StockMovement & { totalCost?: number | null } = {
        id: crypto.randomUUID(),
        businessId: doc.businessId,
        itemId: origItem.id,
        itemName: origItem.name,
        warehouseId: entry.warehouseId,
        documentId: doc.id,
        documentLineId: entry.documentLineId,
        movementType: 'void_reversal',
        qtyDelta: revDelta,
        unitCost: effRevUnitCost,
        totalCost: origMvVal,
        balanceAfter: newBal,
        movementDate: todayStr,
        reference: `VOID ${doc.docNo}`,
        createdBy: user.id || null,
        createdAt: new Date().toISOString(),
      };
      stockReversals.push(mv);
    }
  }

  // CA-07: Load & lock physical batch allocations consumed by this document
  const batchUpdates: Array<{ target: any; next: any; deltaQty: number }> = [];
  const reversedBatchAllocIds: string[] = [];
  if (client && wasPosted) {
    const dbaTbl = await client.query(`SELECT to_regclass('public.document_batch_allocations') IS NOT NULL AS ok`);
    if (dbaTbl.rows[0]?.ok) {
      const baRes = await client.query(
        `SELECT id, item_id, warehouse_id, batch_id, qty
         FROM document_batch_allocations
         WHERE document_id = $1 AND business_id = $2 AND reversed_at IS NULL
         ORDER BY id FOR UPDATE`,
        [doc.id, doc.businessId]
      );
      if (baRes.rows.length > 0) {
        const batchIds = Array.from(new Set(baRes.rows.map((r: any) => String(r.batch_id)))).sort();
        const bRes = await client.query(
          `SELECT id, business_id, item_id, warehouse_id, batch_no, expiry_date, mrp, purchase_cost, sale_price, qty, reserved_qty, is_quarantined, received_date
           FROM item_batches WHERE id = ANY($1::uuid[]) AND business_id = $2 ORDER BY id FOR UPDATE`,
          [batchIds, doc.businessId]
        );
        const fmtD = (v: any) =>
          v instanceof Date ? v.toISOString().split('T')[0] : v ? String(v).slice(0, 10) : undefined;
        const dbBatchMap = new Map<string, any>();
        for (const br of bRes.rows) {
          dbBatchMap.set(br.id, {
            id: br.id,
            businessId: br.business_id,
            itemId: br.item_id,
            warehouseId: br.warehouse_id,
            batchNo: br.batch_no,
            expiryDate: fmtD(br.expiry_date),
            mrp: br.mrp !== null && br.mrp !== undefined ? Number(br.mrp) : undefined,
            purchaseCost: Number(br.purchase_cost || 0),
            salePrice: br.sale_price !== null && br.sale_price !== undefined ? Number(br.sale_price) : undefined,
            qty: Number(br.qty || 0),
            reservedQty: Number(br.reserved_qty || 0),
            isQuarantined: Boolean(br.is_quarantined),
            receivedDate: fmtD(br.received_date),
          });
        }
        const dirSign = doc.docType === 'sales_invoice' || doc.docType === 'debit_note' ? 1 : -1;
        for (const allocRow of baRes.rows) {
          const batchObj = dbBatchMap.get(allocRow.batch_id);
          if (!batchObj) continue;
          const delta = Number((dirSign * Number(allocRow.qty || 0)).toFixed(3));
          const nextQty = Number((batchObj.qty + delta).toFixed(3));
          if (!allowNegativeStock && delta < 0 && nextQty < 0) {
            throw httpErr(
              `Cannot void ${doc.docType} #${doc.docNo}: batch ${batchObj.batchNo} stock (${batchObj.qty}) already consumed.`,
              400,
              'INSUFFICIENT_STOCK'
            );
          }
          batchObj.qty = nextQty;
          const memBatch = memoryStore.enterprise.itemBatches.find((b) => b.id === batchObj.id && b.businessId === doc.businessId);
          batchUpdates.push({ target: memBatch || null, next: { ...batchObj }, deltaQty: delta });
          reversedBatchAllocIds.push(allocRow.id);
        }
      }
    }
  } else if (!client && wasPosted && doc.docType === 'sales_invoice' && doc.sourceDocId) {
    // Pure in-memory mode fallback: restore fulfilled reservations' physical batch qty
    for (const res of memoryStore.enterprise.stockReservations.filter(
      (r) => r.orderId === doc.sourceDocId && r.batchId && r.status === 'fulfilled'
    )) {
      const memBatch = memoryStore.enterprise.itemBatches.find((b) => b.id === res.batchId && b.businessId === doc.businessId);
      if (memBatch) {
        const nextBatch = { ...memBatch, qty: Number((Number(memBatch.qty || 0) + Number(res.qty || 0)).toFixed(3)) };
        batchUpdates.push({ target: memBatch, next: nextBatch, deltaQty: Number(res.qty || 0) });
      }
    }
  }

  // CA-06: Unallocate ALL locked active payments cleanly inside PostgreSQL tx & verify none remain
  const payUpdates: Array<{ pay: any; nextAllocs: any[]; nextVer: number }> = [];
  if (unallocateAction === 'unallocate' && (dbActivePayAllocCount > 0 || linkedPayments.length > 0)) {
    if (client) {
      for (const dbPay of dbPaymentAllocRows) {
        await client.query(
          `DELETE FROM payment_allocations WHERE payment_id = $1 AND document_id = $2`,
          [dbPay.paymentId, doc.id]
        );
        const pVerRes = await client.query(
          `UPDATE payments_received_paid SET version = version + 1, updated_at = now()
           WHERE id = $1 AND business_id = $2 RETURNING version`,
          [dbPay.paymentId, doc.businessId]
        );
        const newVer = Number(pVerRes.rows[0]?.version || dbPay.version + 1);
        const memPay = memoryStore.payments.find((p) => p.id === dbPay.paymentId && p.businessId === doc.businessId);
        if (memPay) {
          const nextAllocs = (memPay.allocations || []).filter((a: any) => a.documentId !== doc.id);
          payUpdates.push({ pay: memPay, nextAllocs, nextVer: newVer });
        }
      }
      const remCheck = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM payment_allocations pa
         JOIN payments_received_paid p ON p.id = pa.payment_id
         WHERE pa.document_id = $1 AND p.status <> 'void'`,
        [doc.id]
      );
      if (Number(remCheck.rows[0]?.cnt || 0) > 0) {
        throw httpErr('Active payment allocations remain after unallocation; aborting void.', 409, 'ACTIVE_ALLOCATIONS');
      }
    } else {
      for (const p of linkedPayments) {
        const nextAllocs = (p.allocations || []).filter((a: any) => a.documentId !== doc.id);
        const nextVer = Number(p.version || 1) + 1;
        payUpdates.push({ pay: p, nextAllocs, nextVer });
      }
    }
  }

  // CA-02 + CR-02: Every posted financial document MUST have an intact original JE & lines in DB; reject if missing
  let restoredPurchaseCosts = new Map<string, number>();
  let reversalEntry: any = null;
  if (wasPosted) {
    if (!doc.entryId) {
      throw httpErr(
        `Cannot void posted ${doc.docType} #${doc.docNo}: missing original journal entry reference (entryId). Investigate historical integrity before voiding.`,
        409,
        'MISSING_ORIGINAL_JOURNAL'
      );
    }
    let origEntry: any = null;
    if (client) {
      const jeRes = await client.query(
        `SELECT id, business_id, entry_no, entry_date, narration, source_type, source_id,
                is_void, is_reversed, reversed_by_entry_id, reversal_of, voided_at, created_by, created_at
         FROM journal_entries WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [doc.entryId, doc.businessId]
      );
      const jr = jeRes.rows[0];
      if (!jr) {
        throw httpErr(
          `Original journal entry (${doc.entryId}) not found in PostgreSQL; cannot void without complete accounting reversal.`,
          409,
          'MISSING_ORIGINAL_JOURNAL'
        );
      }
      if (jr.is_reversed || jr.reversed_by_entry_id || jr.is_void) {
        throw httpErr('Original journal entry is already reversed or void.', 409, 'ALREADY_REVERSED');
      }
      // Section 5.1 + RA-14: Require non-null source_id AND source_type matching the document being reversed
      if (!jr.source_id || jr.source_id !== doc.id) {
        throw httpErr(
          `Original journal entry (${doc.entryId}) has missing or mismatched source_id (${jr.source_id || 'NULL'}); cannot void safely.`,
          409,
          'JOURNAL_SOURCE_MISMATCH'
        );
      }
      if (!jr.source_type || jr.source_type !== doc.docType) {
        throw httpErr(
          `Original journal entry (${doc.entryId}) has missing or mismatched source_type (${jr.source_type || 'NULL'}) for document type (${doc.docType}).`,
          409,
          'JOURNAL_SOURCE_MISMATCH'
        );
      }
      const jlRes = await client.query(
        `SELECT id, account_id, party_id, debit, credit FROM journal_lines WHERE entry_id = $1`,
        [jr.id]
      );
      if (jlRes.rows.length === 0) {
        throw httpErr(
          `Original journal entry (${doc.entryId}) has no journal lines in PostgreSQL; cannot void safely.`,
          409,
          'MISSING_ORIGINAL_JOURNAL'
        );
      }
      origEntry = {
        id: jr.id,
        businessId: jr.business_id,
        entryNo: jr.entry_no,
        entryDate: typeof jr.entry_date === 'string' ? jr.entry_date.slice(0, 10) : jr.entry_date?.toISOString?.().slice(0, 10),
        narration: jr.narration,
        sourceType: jr.source_type,
        sourceId: jr.source_id,
        isVoid: Boolean(jr.is_void),
        isReversed: Boolean(jr.is_reversed),
        reversedByEntryId: jr.reversed_by_entry_id || null,
        reversalOf: jr.reversal_of || null,
        voidedAt: jr.voided_at ? new Date(jr.voided_at).toISOString() : undefined,
        createdBy: jr.created_by || undefined,
        createdAt: jr.created_at ? new Date(jr.created_at).toISOString() : undefined,
        lines: jlRes.rows.map((lr: any) => ({
          id: lr.id,
          accountId: lr.account_id,
          partyId: lr.party_id || null,
          debit: Number(lr.debit || 0),
          credit: Number(lr.credit || 0),
        })),
      };
    } else {
      origEntry = memoryStore.journalEntries.find((e) => e.id === doc.entryId && e.businessId === doc.businessId);
      if (!origEntry || !Array.isArray(origEntry.lines) || origEntry.lines.length === 0) {
        throw httpErr(
          `Original journal entry (${doc.entryId}) not found in ledger; cannot void without accounting reversal.`,
          409,
          'MISSING_ORIGINAL_JOURNAL'
        );
      }
    }

    reversalEntry = await createAndPersistJournalReversalTx({
      client,
      origJe: origEntry,
      reversalDate: todayStr,
      narration: `Reversal of voided ${doc.docType} #${doc.docNo}`,
      sourceType: doc.docType,
      sourceId: doc.id,
      userId: user.id,
      onCommit,
    });

    // Permanent Fix (ERP-V01, ERP-V02, ERP-V05): Post exact reclassification JE from durable allocations
    if (doc.docType === 'sales_invoice' && restoredAlloc.totalRestored !== 0) {
      await postVarianceReclassJournalTx({
        client,
        businessId: doc.businessId,
        entryDate: todayStr,
        narration: `COGS/Inventory variance restoration for voided ${doc.docType} #${doc.docNo}`,
        sourceType: doc.docType,
        sourceId: doc.id,
        userId: user.id,
        byAccount: saleCogsReclassByAccount,
        onCommit,
      });
    }

    if (doc.docType === 'purchase_bill' && client) {
      restoredPurchaseCosts = await closePurchaseAllocationsTx({
        grn: doc.sourceDocKind === 'purchase_document',
        client, businessId: doc.businessId, purchaseDocId: doc.id, docNo: doc.docNo, branchId: doc.branchId,
        entryDate: todayStr, userId: user.id, origEntryLines: origEntry.lines, onCommit,
      });
    }
  }

  const voidedAt = new Date().toISOString();
  const nextDoc = {
    ...doc,
    status: 'void' as const,
    voidedAt,
    paidAmount: unallocateAction === 'unallocate' ? 0 : doc.paidAmount,
    reversalEntryId: reversalEntry?.id || doc.reversalEntryId || null,
    version: Number(doc.version || 1) + 1,
  };

  if (client) {
    // FINAL-03: Targeted void update ONLY — preserve original document header & document_lines history
    const nextPaid = unallocateAction === 'unallocate' ? 0 : Number(doc.paidAmount || 0);
    const voidUpd = await client.query(
      `UPDATE documents
       SET status = 'void', voided_at = $1, paid_amount = $2, reversal_entry_id = $3,
           version = version + 1, updated_at = now()
       WHERE id = $4 AND business_id = $5
       RETURNING version`,
      [voidedAt, nextPaid, reversalEntry?.id || doc.reversalEntryId || null, doc.id, doc.businessId]
    );
    if (voidUpd.rowCount !== 1) {
      throw httpErr('Document could not be voided due to concurrent modification.', 409, 'CONCURRENT_MODIFICATION');
    }
    nextDoc.version = Number(voidUpd.rows[0].version);
    for (const itPair of updatedItems) await upsertItemRel(client, itPair.next);
    for (const iwsPair of updatedIws) await upsertItemWarehouseStockRel(client, iwsPair.next);
    for (const bPair of batchUpdates) await upsertItemBatchRel(client, bPair.next);
    if (reversedBatchAllocIds.length > 0) {
      await client.query(
        `UPDATE document_batch_allocations SET reversed_at = now() WHERE id = ANY($1::uuid[])`,
        [reversedBatchAllocIds]
      );
    }
    for (const mv of stockReversals) await insertStockMovementRel(client, mv);
  }

  // ERP-F04 + ERP-F08: Lock & reload source Sales Order / Challan directly from PostgreSQL (never capped memory)
  let salesDocRestore: { target: any; nextLines: any[]; nextStatus: string; nextVer: number } | null = null;
  if (doc.docType === 'sales_invoice' && doc.sourceDocId) {
    let srcOrder: any = null;
    if (client) {
      const sdLock = await client.query(
        `SELECT id, business_id, doc_no, status, lines, version FROM sales_documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [doc.sourceDocId, doc.businessId]
      );
      if (sdLock.rows[0]) {
        const sr = sdLock.rows[0];
        srcOrder = {
          id: sr.id,
          businessId: sr.business_id,
          docNo: sr.doc_no,
          status: sr.status,
          lines: Array.isArray(sr.lines) ? sr.lines : [],
          version: Number(sr.version || 1),
        };
      }
    } else {
      srcOrder = memoryStore.enterprise.salesDocuments.find(
        (s) => s.id === doc.sourceDocId && s.businessId === doc.businessId
      ) || null;
    }

    if (srcOrder) {
      const nextLines = srcOrder.lines.map((ol: any) => ({ ...ol }));
      // FINAL-05: Derive dispatched free qty per exact documentLineId first; use itemId fallback ONLY when unambiguous
      const mvSoldByDocLine = new Map<string, number>();
      const mvSoldByItemNoLine = new Map<string, number>();
      if (dbDocMovements && dbDocMovements.length > 0) {
        for (const mv of dbDocMovements) {
          if (mv.movementType === 'sale') {
            if (mv.documentLineId) {
              mvSoldByDocLine.set(mv.documentLineId, Number(((mvSoldByDocLine.get(mv.documentLineId) || 0) + Math.abs(Number(mv.qtyDelta || 0))).toFixed(4)));
            } else {
              mvSoldByItemNoLine.set(mv.itemId, Number(((mvSoldByItemNoLine.get(mv.itemId) || 0) + Math.abs(Number(mv.qtyDelta || 0))).toFixed(4)));
            }
          }
        }
      }
      const invLineCountByItem = new Map<string, number>();
      const paidByItemNoLine = new Map<string, number>();
      for (const il of doc.lines || []) {
        if (il.itemId) {
          invLineCountByItem.set(il.itemId, (invLineCountByItem.get(il.itemId) || 0) + 1);
          if (!mvSoldByDocLine.has(il.id)) {
            paidByItemNoLine.set(il.itemId, Number(((paidByItemNoLine.get(il.itemId) || 0) + Number(il.qty || 0)).toFixed(4)));
          }
        }
      }
      const derivedFreeRemByItem = new Map<string, number>();
      for (const [itemId, mvQty] of mvSoldByItemNoLine.entries()) {
        if ((invLineCountByItem.get(itemId) || 0) === 1) {
          const diff = Number((mvQty - (paidByItemNoLine.get(itemId) || 0)).toFixed(4));
          if (diff > 0) derivedFreeRemByItem.set(itemId, diff);
        }
      }

      for (const invLine of doc.lines || []) {
        let freeToRestore = Number(invLine.freeQty || 0);
        if (freeToRestore <= 0) {
          const exactMvQty = mvSoldByDocLine.get(invLine.id);
          if (exactMvQty !== undefined) {
            const diff = Number((exactMvQty - Number(invLine.qty || 0)).toFixed(4));
            if (diff > 0) freeToRestore = diff;
          } else if (invLine.itemId && (derivedFreeRemByItem.get(invLine.itemId) || 0) > 0) {
            freeToRestore = derivedFreeRemByItem.get(invLine.itemId)!;
            derivedFreeRemByItem.set(invLine.itemId, 0);
          }
        }
        if (invLine.sourceLineId) {
          const exact: any = nextLines.find((ol: any) => ol.id === invLine.sourceLineId);
          if (!exact) {
            throw httpErr(
              `Source sales line (${invLine.sourceLineId}) missing from ${srcOrder.docNo}; cannot void ${doc.docType} #${doc.docNo} without corrupting fulfillment.`,
              409,
              'MISSING_SOURCE_LINE'
            );
          }
          if (invLine.itemId && exact.itemId && exact.itemId !== invLine.itemId) {
            throw httpErr(
              `Source sales line (${invLine.sourceLineId}) item mismatch; cannot void ${doc.docType} #${doc.docNo}.`,
              409,
              'SOURCE_LINE_ITEM_MISMATCH'
            );
          }
          if (Number(exact.fulfilledQty || 0) + 0.0001 < Number(invLine.qty || 0)) {
            throw httpErr(
              `Source sales line (${invLine.sourceLineId}) fulfilled qty (${exact.fulfilledQty || 0}) is less than invoice qty (${invLine.qty}); aborting void.`,
              409,
              'SOURCE_FULFILLMENT_MISMATCH'
            );
          }
          exact.fulfilledQty = Number(((exact.fulfilledQty || 0) - Number(invLine.qty || 0)).toFixed(4));
          if (exact.fulfilledQty < 0) exact.fulfilledQty = 0;
          if (freeToRestore > 0 && exact.freeQtyFulfilled !== undefined) {
            if (Number(exact.freeQtyFulfilled || 0) + 0.0001 < freeToRestore) {
              throw httpErr(
                `Source sales line (${invLine.sourceLineId}) free fulfilled qty (${exact.freeQtyFulfilled || 0}) is less than invoice free qty (${freeToRestore}); aborting void.`,
                409,
                'SOURCE_FULFILLMENT_MISMATCH'
              );
            }
            exact.freeQtyFulfilled = Number(((exact.freeQtyFulfilled || 0) - freeToRestore).toFixed(4));
            if (exact.freeQtyFulfilled < 0) exact.freeQtyFulfilled = 0;
          }
        } else if (invLine.itemId) {
          let rem = Number(invLine.qty || 0);
          for (const ol of nextLines) {
            if (rem <= 0) break;
            if (ol.itemId === invLine.itemId && (ol.fulfilledQty || 0) > 0) {
              const take = Math.min(rem, Number(ol.fulfilledQty || 0));
              ol.fulfilledQty = Number(((ol.fulfilledQty || 0) - take).toFixed(4));
              rem = Number((rem - take).toFixed(4));
            }
          }
        }
      }
      const anyFulfilled = nextLines.some((ol: any) => (ol.fulfilledQty || 0) > 0);
      const nextStatus = anyFulfilled ? 'partially_converted' : 'open';
      const nextVer = Number(srcOrder.version || 1) + 1;
      if (client) {
        const updSd = await client.query(
          `UPDATE sales_documents SET lines = $1::jsonb, status = $2, version = $3, updated_at = now()
           WHERE id = $4 AND business_id = $5 AND version = $6`,
          [JSON.stringify(nextLines), nextStatus, nextVer, srcOrder.id, doc.businessId, Number(srcOrder.version || 1)]
        );
        if (updSd.rowCount !== 1) {
          throw httpErr('Source sales order was modified concurrently.', 409, 'CONCURRENT_MODIFICATION');
        }
      }
      const memOrder = memoryStore.enterprise.salesDocuments.find(
        (s) => s.id === srcOrder.id && s.businessId === doc.businessId
      );
      if (memOrder) {
        salesDocRestore = { target: memOrder, nextLines, nextStatus, nextVer };
      }
    } else if (doc.sourceDocKind === 'sales_document') {
      throw httpErr(
        `Source sales document (${doc.sourceDocId}) not found in PostgreSQL; cannot void converted ${doc.docType} #${doc.docNo} without restoring fulfillment.`,
        409,
        'MISSING_SOURCE_DOCUMENT'
      );
    }
  }

  // ERP-F04: Lock & reload source GRN directly from PostgreSQL (never capped memory)
  let purchaseDocRestore: { target: any; nextLines: any[]; nextStatus: string; nextVer: number } | null = null;
  if (doc.docType === 'purchase_bill' && doc.sourceDocId && doc.sourceDocKind === 'purchase_document') {
    let srcGrn: any = null;
    if (client) {
      const pdLock = await client.query(
        `SELECT id, business_id, doc_no, status, lines, version FROM purchase_documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [doc.sourceDocId, doc.businessId]
      );
      if (pdLock.rows[0]) {
        const pr = pdLock.rows[0];
        srcGrn = {
          id: pr.id,
          businessId: pr.business_id,
          docNo: pr.doc_no,
          status: pr.status,
          lines: Array.isArray(pr.lines) ? pr.lines : [],
          version: Number(pr.version || 1),
        };
      }
    } else {
      srcGrn = memoryStore.enterprise.purchaseDocuments.find(
        (g) => g.id === doc.sourceDocId && g.businessId === doc.businessId
      ) || null;
    }

    if (srcGrn) {
      const nextLines = srcGrn.lines.map((gl: any) => ({ ...gl }));
      for (const billLine of doc.lines || []) {
        if (billLine.sourceLineId) {
          const exact = nextLines.find((gl: any) => gl.id === billLine.sourceLineId);
          if (!exact) {
            throw httpErr(
              `Source GRN line (${billLine.sourceLineId}) missing from ${srcGrn.docNo}; cannot void ${doc.docType} #${doc.docNo} without corrupting fulfillment.`,
              409,
              'MISSING_SOURCE_LINE'
            );
          }
          if (billLine.itemId && exact.itemId && exact.itemId !== billLine.itemId) {
            throw httpErr(
              `Source GRN line (${billLine.sourceLineId}) item mismatch; cannot void ${doc.docType} #${doc.docNo}.`,
              409,
              'SOURCE_LINE_ITEM_MISMATCH'
            );
          }
          if (Number(exact.fulfilledQty || 0) + 0.0001 < Number(billLine.qty || 0)) {
            throw httpErr(
              `Source GRN line (${billLine.sourceLineId}) fulfilled qty (${exact.fulfilledQty || 0}) is less than bill qty (${billLine.qty}); aborting void.`,
              409,
              'SOURCE_FULFILLMENT_MISMATCH'
            );
          }
          exact.fulfilledQty = Number(((exact.fulfilledQty || 0) - Number(billLine.qty || 0)).toFixed(4));
          if (exact.fulfilledQty < 0) exact.fulfilledQty = 0;
        } else if (billLine.itemId) {
          let rem = Number(billLine.qty || 0);
          for (const gl of nextLines) {
            if (rem <= 0) break;
            if (gl.itemId === billLine.itemId && (gl.fulfilledQty || 0) > 0) {
              const take = Math.min(rem, Number(gl.fulfilledQty || 0));
              gl.fulfilledQty = Number(((gl.fulfilledQty || 0) - take).toFixed(4));
              rem = Number((rem - take).toFixed(4));
            }
          }
        }
      }
      const anyBilled = nextLines.some((gl: any) => (gl.fulfilledQty || 0) > 0);
      const nextStatus = anyBilled ? 'partially_converted' : 'open';
      const nextVer = Number(srcGrn.version || 1) + 1;
      if (client) {
        const updPd = await client.query(
          `UPDATE purchase_documents SET lines = $1::jsonb, status = $2, version = $3, updated_at = now()
           WHERE id = $4 AND business_id = $5 AND version = $6`,
          [JSON.stringify(nextLines), nextStatus, nextVer, srcGrn.id, doc.businessId, Number(srcGrn.version || 1)]
        );
        if (updPd.rowCount !== 1) {
          throw httpErr('Source GRN was modified concurrently.', 409, 'CONCURRENT_MODIFICATION');
        }
      }
      const memGrn = memoryStore.enterprise.purchaseDocuments.find(
        (g) => g.id === srcGrn.id && g.businessId === doc.businessId
      );
      if (memGrn) {
        purchaseDocRestore = { target: memGrn, nextLines, nextStatus, nextVer };
      }
    } else {
      throw httpErr(
        `Source purchase document (${doc.sourceDocId}) not found in PostgreSQL; cannot void converted ${doc.docType} #${doc.docNo} without restoring GRN fulfillment.`,
        409,
        'MISSING_SOURCE_DOCUMENT'
      );
    }
  }

  recordAuditLog({
    businessId: doc.businessId,
    userId: user.id,
    action: auditAction || 'VOID_DOCUMENT',
    entity: 'documents',
    entityId: doc.id,
    details: { docNo: doc.docNo, type: doc.docType, reversalEntryId: reversalEntry?.id || null, reason: auditReason },
    client,
  });

  // FA-02 + RA-02: Reverse authoritative GRN-to-bill inventory price variance adjustments under item locks,
  // AND reclassify any already-sold portion between Inventory Asset (1060) and COGS (5060) so GL matches subledger exactly.
  const ppaItemUpdates: Array<{ itemId: string; avgCost: number; version: number }> = [];
  let ppaReclassJe: any = null;
  if (client && wasPosted && doc.docType === 'purchase_bill') {
    const ppaTbl = await client.query(`SELECT to_regclass('public.purchase_price_adjustments') IS NOT NULL AS ok`);
    if (ppaTbl.rows[0]?.ok) {
      const ppaRes = await client.query(
        `SELECT id, item_id, inv_variance, qty_at_billing, billed_qty, created_at
         FROM purchase_price_adjustments
         WHERE document_id = $1 AND business_id = $2 AND reversed_at IS NULL
         ORDER BY id FOR UPDATE`,
        [doc.id, doc.businessId]
      );
      if (ppaRes.rows.length > 0) {
        const ppaItemIds = Array.from(new Set(ppaRes.rows.map((r: any) => String(r.item_id)))).sort();
        const lockItRes = await client.query(
          `SELECT id, stock_qty, avg_cost FROM items
           WHERE id = ANY($1::uuid[]) AND business_id = $2 ORDER BY id FOR UPDATE`,
          [ppaItemIds, doc.businessId]
        );
        const lockedItemMap = new Map<string, { stockQty: number; avgCost: number }>();
        for (const r of lockItRes.rows) {
          lockedItemMap.set(r.id, { stockQty: Number(r.stock_qty || 0), avgCost: Number(r.avg_cost || 0) });
        }
        let totalConsumedCogsPart = 0;
        for (const pRow of ppaRes.rows) {
          const invVar = Number(pRow.inv_variance || 0);
          const itemId = String(pRow.item_id);
          const cur = lockedItemMap.get(itemId);
          let revInvPart = 0;
          const previouslyRestored = restoredPurchaseCosts.get(itemId) ?? 0;
          restoredPurchaseCosts.delete(itemId);
          if (cur && (invVar !== 0 || previouslyRestored !== 0)) {
            // RC-01: Delegate to pure movement-type-aware explicit monetary variance replay helper
            const subMvsRes = await client.query(
              `SELECT movement_type, qty_delta, document_id FROM stock_movements
               WHERE business_id = $1 AND item_id = $2 AND created_at > $3
               ORDER BY movement_date ASC, created_at ASC, id ASC`,
              [doc.businessId, itemId, pRow.created_at]
            );
            const replay = computePurchaseVarianceReversal({
              invVariance: invVar,
              qtyAtBilling: Number(pRow.qty_at_billing || 0),
              currentStockQty: cur.stockQty,
              billDocId: doc.id,
              movements: subMvsRes.rows.map((sm: any) => ({
                movementType: String(sm.movement_type || ''),
                qtyDelta: Number(sm.qty_delta || 0),
                documentId: sm.document_id ? String(sm.document_id) : null,
              })),
            });
            revInvPart = replay.revInvPart + previouslyRestored;
            if (cur.stockQty > 0 && revInvPart !== 0) {
              const nextAvg = Math.max(0, Math.round(cur.avgCost - revInvPart / cur.stockQty));
              const newVer = await updateItemAvgCostOnlyRel(client, itemId, doc.businessId, nextAvg);
              cur.avgCost = nextAvg;
              ppaItemUpdates.push({ itemId, avgCost: nextAvg, version: newVer });
            }
            totalConsumedCogsPart += replay.consumedCogsPart;
          }
          await client.query(
            `UPDATE purchase_price_adjustments
             SET reversed_at = now(), reversal_journal_id = $2
             WHERE id = $1`,
            [pRow.id, reversalEntry?.id || null]
          );
        }

        if (totalConsumedCogsPart !== 0) {
          const invAcc = await ensureSystemAccount(doc.businessId, '1060', 'Inventory Asset', 'asset', client);
          const cogsAcc = await ensureSystemAccount(doc.businessId, '5060', 'Cost of Goods Sold (COGS)', 'expense', client);
          const absPart = Math.abs(totalConsumedCogsPart);
          ppaReclassJe = memoryStore.createJournalEntry(
            {
              businessId: doc.businessId,
              entryDate: todayStr,
              narration: `COGS/Inventory reclass on voided GRN bill #${doc.docNo} (consumed variance)`,
              sourceType: 'purchase_bill_variance_reclass',
              sourceId: doc.id,
              createdBy: user.id,
              lines:
                totalConsumedCogsPart > 0
                  ? [
                      { accountId: invAcc.id, debit: absPart, credit: 0 },
                      { accountId: cogsAcc.id, debit: 0, credit: absPart },
                    ]
                  : [
                      { accountId: cogsAcc.id, debit: absPart, credit: 0 },
                      { accountId: invAcc.id, debit: 0, credit: absPart },
                    ],
            },
            true
          );
          await insertJournalEntryRel(client, ppaReclassJe);
        }
      }
    }
  }

  // Publish all mutated objects into shared memoryStore ONLY after DB transaction commits
  onCommit(() => {
    Object.assign(doc, nextDoc);
    if (ppaReclassJe) memoryStore.journalEntries.push(ppaReclassJe);
    for (const p of payUpdates) {
      p.pay.allocations = p.nextAllocs;
      p.pay.version = p.nextVer;
    }
    for (const itPair of updatedItems) {
      Object.assign(itPair.target, itPair.next);
    }
    for (const pu of ppaItemUpdates) {
      const target = memoryStore.items.find((i) => i.id === pu.itemId && i.businessId === doc.businessId);
      if (target) {
        target.avgCost = pu.avgCost;
        target.version = pu.version;
      }
    }
    for (const iwsPair of updatedIws) {
      if (iwsPair.target) iwsPair.target.qty = iwsPair.next.qty;
      else memoryStore.itemWarehouseStock.push(iwsPair.next);
    }
    for (const bPair of batchUpdates) {
      if (bPair.target) bPair.target.qty = bPair.next.qty;
      else memoryStore.enterprise.itemBatches.push(bPair.next);
    }
    for (const mv of stockReversals) {
      memoryStore.stockMovements.unshift(mv);
    }
    if (salesDocRestore) {
      salesDocRestore.target.lines = salesDocRestore.nextLines;
      salesDocRestore.target.status = salesDocRestore.nextStatus;
      salesDocRestore.target.version = salesDocRestore.nextVer;
    }
    if (purchaseDocRestore) {
      purchaseDocRestore.target.lines = purchaseDocRestore.nextLines;
      purchaseDocRestore.target.status = purchaseDocRestore.nextStatus;
      purchaseDocRestore.target.version = purchaseDocRestore.nextVer;
    }
  });

  return { doc: nextDoc, reversalEntry, stockReversals, updatedItems: updatedItems.map((p) => p.next) };
}

/**
 * CR-02 + CR-07 + CR-06: Authoritative Cheque Status Transition & Settlement Service.
 * Validates invoice outstanding without Math.min silent capping, tracks cheque_documents rows,
 * maintains FK-safe contra-reversals, and publishes to memoryStore post-commit.
 */
export async function transitionChequeStatusTx(params: {
  client: PoolClient | null;
  chq: any;
  status: ChequeStatus;
  userId: string;
  bounceReason?: string | null;
  bankCharges?: number;
  depositBankAccountId?: string | null;
  expectedVersion?: number;
  onCommit: (cb: () => void) => void;
}) {
  const { client, chq, status, userId, bounceReason, bankCharges = 0, depositBankAccountId, expectedVersion, onCommit } = params;
  const today = new Date().toISOString().split('T')[0];

  const allowedTransitions: Record<string, string[]> = {
    pending: ['deposited', 'cleared', 'bounced', 'cancelled'],
    deposited: ['cleared', 'bounced', 'cancelled'],
    cleared: ['bounced'],
    bounced: [],
    cancelled: [],
    stale: ['cancelled'],
  };

  let curStatus = chq.status;
  let curVer = Number(chq.version || 1);
  if (client) {
    const lockRes = await client.query(`SELECT status, version FROM cheques WHERE id = $1 AND business_id = $2 FOR UPDATE`, [chq.id, chq.businessId]);
    const row = lockRes.rows[0];
    if (row) {
      curStatus = row.status;
      curVer = Number(row.version || 1);
    }
  }
  if (expectedVersion !== undefined && curVer !== expectedVersion) {
    throw httpErr('Cheque was modified concurrently.', 409, 'CONCURRENT_MODIFICATION');
  }
  if (curStatus === status) {
    throw httpErr(`Cheque is already ${status}.`, 409, `ALREADY_${status.toUpperCase()}`);
  }
  if (!(allowedTransitions[curStatus] || []).includes(status)) {
    throw httpErr(`Cannot transition cheque from ${curStatus} to ${status}.`, 400, 'INVALID_STATUS_TRANSITION');
  }

  const lockCheckDate = chq.txnDate || chq.chequeDate || today;
  const lockedUntil = memoryStore.isDateLocked(chq.businessId, lockCheckDate) || memoryStore.isDateLocked(chq.businessId, today);
  if (lockedUntil) {
    throw httpErr(`Financial period is locked through ${lockedUntil}.`, 403, 'PERIOD_LOCKED');
  }

  const findAccountByCode = (code: string) => memoryStore.accounts.find((a) => a.businessId === chq.businessId && a.code === code);
  const resolvedBankId = depositBankAccountId || chq.bankAccountId || null;
  const bankAccount = resolvedBankId
    ? memoryStore.accounts.find((a) => a.id === resolvedBankId && a.businessId === chq.businessId)
    : findAccountByCode('1020');
  if (depositBankAccountId && !bankAccount) {
    throw httpErr('Deposit bank account does not belong to this business.', 403, 'FORBIDDEN');
  }

  const chequesInHand = findAccountByCode('1040');
  const arAccount = findAccountByCode('1030');
  const apAccount = findAccountByCode('2010');
  const chequesIssuedAccount = findAccountByCode('2020');
  const bankChargesAccount = findAccountByCode('5040');

  const linkedDel = memoryStore.enterprise.deliveries.find(
    (d) => d.businessId === chq.businessId && d.chequeId === chq.id
  );
  // Also query DB cheque_documents / deliveries in case of partial hydration
  let linkedDocId: string | null = linkedDel?.documentId || null;
  let linkedDocAmount = Number(chq.amount || 0);
  if (client && !linkedDocId) {
    const cdCheck = await client.query(`SELECT to_regclass('public.cheque_documents') IS NOT NULL AS exists`);
    if (cdCheck.rows[0]?.exists) {
      const cdRow = await client.query(
        `SELECT document_id, amount FROM cheque_documents WHERE cheque_id = $1 AND business_id = $2 LIMIT 1 FOR UPDATE`,
        [chq.id, chq.businessId]
      );
      if (cdRow.rows[0]) {
        linkedDocId = cdRow.rows[0].document_id;
        linkedDocAmount = Number(cdRow.rows[0].amount || chq.amount);
      }
    }
    if (!linkedDocId) {
      const dlRow = await client.query(
        `SELECT document_id FROM deliveries WHERE business_id = $1 AND cheque_id = $2 LIMIT 1 FOR UPDATE`,
        [chq.businessId, chq.id]
      );
      if (dlRow.rows[0]) linkedDocId = dlRow.rows[0].document_id;
    }
  }

  let createdJe: any = null;
  const docPaidUpdates: Array<{ doc: any; nextPaid: number; nextVer: number }> = [];
  const payVoidUpdates: Array<{ pay: any; nextVer: number }> = [];
  let nextDelStatus: string | null = null;

  if (status === 'cleared') {
    if (linkedDocId) {
      const doc = memoryStore.documents.find((d) => d.id === linkedDocId && d.businessId === chq.businessId);
      if (doc) {
        let authTotal = Number(doc.total || 0);
        let authPaid = Number(doc.paidAmount || 0);
        let authVer = Number(doc.version || 1);
        if (client) {
          const dLock = await client.query(
            `SELECT total, paid_amount, status, version FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
            [doc.id, chq.businessId]
          );
          if (dLock.rows[0]) {
            if (dLock.rows[0].status !== 'posted') {
              throw httpErr('Linked invoice is not posted and cannot settle cheque', 409, 'INVALID_INVOICE_STATUS');
            }
            authTotal = Number(dLock.rows[0].total || 0);
            authPaid = Number(dLock.rows[0].paid_amount || 0);
            authVer = Number(dLock.rows[0].version || 1);
          }
        }
        const remaining = Math.max(0, authTotal - authPaid);
        // CR-07: Reject excess settlement instead of silently capping with Math.min
        if (linkedDocAmount > remaining) {
          throw httpErr(
            `Cheque clearance amount (${linkedDocAmount}) exceeds remaining unpaid invoice balance (${remaining}).`,
            409,
            'OVERPAYMENT_BLOCKED'
          );
        }
        const nextPaid = authPaid + linkedDocAmount;
        if (client) {
          const persistedVer = await updateDocumentPaidAmountRel(client, doc.id, nextPaid, authVer);
          docPaidUpdates.push({ doc, nextPaid, nextVer: persistedVer });
          await upsertChequeDocumentRel(client, {
            chequeId: chq.id,
            documentId: doc.id,
            businessId: chq.businessId,
            amount: linkedDocAmount,
            status: 'settled',
            deliveryId: linkedDel?.id || null,
            settledAt: new Date().toISOString(),
          });
        } else {
          docPaidUpdates.push({ doc, nextPaid, nextVer: authVer + 1 });
        }
      }
    }

    if (chq.direction === 'received' && bankAccount && chequesInHand) {
      createdJe = memoryStore.createJournalEntry(
        {
          businessId: chq.businessId,
          entryDate: today,
          narration: `Cheque #${chq.chequeNo} cleared in bank`,
          sourceType: 'cheque',
          sourceId: chq.id,
          createdBy: userId,
          lines: [
            { accountId: bankAccount.id, debit: chq.amount, credit: 0 },
            { accountId: chequesInHand.id, debit: 0, credit: chq.amount },
          ],
        },
        true
      );
    } else if (chq.direction === 'issued' && bankAccount && chequesIssuedAccount) {
      createdJe = memoryStore.createJournalEntry(
        {
          businessId: chq.businessId,
          entryDate: today,
          narration: `Issued Cheque #${chq.chequeNo} presented and cleared`,
          sourceType: 'cheque',
          sourceId: chq.id,
          createdBy: userId,
          lines: [
            { accountId: chequesIssuedAccount.id, debit: chq.amount, credit: 0 },
            { accountId: bankAccount.id, debit: 0, credit: chq.amount },
          ],
        },
        true
      );
    }
    if (linkedDel) nextDelStatus = 'settled';
  } else if (status === 'cancelled') {
    const activeJes = memoryStore.journalEntries.filter(
      (j) =>
        j.businessId === chq.businessId &&
        j.sourceType === 'cheque' &&
        j.sourceId === chq.id &&
        !j.isVoid &&
        !j.isReversed &&
        !j.reversalOf
    );
    for (const origJe of activeJes) {
      await createAndPersistJournalReversalTx({
        client,
        origJe,
        reversalDate: today,
        narration: `REVERSAL (Cancelled Cheque #${chq.chequeNo}): ${origJe.narration}`,
        sourceType: 'cheque',
        sourceId: chq.id,
        userId,
        onCommit,
      });
    }

    const linkedPays = memoryStore.payments.filter(
      (p) => p.businessId === chq.businessId && p.chequeId === chq.id && p.status !== 'void'
    );
    for (const lp of linkedPays) {
      const nextLpVer = Number(lp.version || 1) + 1;
      const clonedLp = { ...lp, status: 'void' as const, voidedAt: new Date().toISOString(), version: nextLpVer };
      for (const alloc of lp.allocations || []) {
        const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === chq.businessId);
        if (doc) {
          let curPaid = Number(doc.paidAmount || 0);
          let curDVer = Number(doc.version || 1);
          if (client) {
            const dLock = await client.query(`SELECT paid_amount, version FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`, [doc.id, chq.businessId]);
            if (dLock.rows[0]) {
              curPaid = Number(dLock.rows[0].paid_amount || 0);
              curDVer = Number(dLock.rows[0].version || 1);
            }
          }
          const nextPaid = Math.max(0, curPaid - Number(alloc.amount || 0));
          const persistedVer = client ? await updateDocumentPaidAmountRel(client, doc.id, nextPaid, curDVer) : curDVer + 1;
          docPaidUpdates.push({ doc, nextPaid, nextVer: persistedVer });
        }
      }
      if (client) await insertPaymentRel(client, clonedLp);
      payVoidUpdates.push({ pay: lp, nextVer: nextLpVer });
    }

    if (linkedDocId && client) {
      await upsertChequeDocumentRel(client, {
        chequeId: chq.id,
        documentId: linkedDocId,
        businessId: chq.businessId,
        amount: linkedDocAmount,
        status: 'cancelled',
        deliveryId: linkedDel?.id || null,
        reversedAt: new Date().toISOString(),
      });
    }
    if (linkedDel) nextDelStatus = 'cancelled';
  } else if (status === 'bounced') {
    if (chq.direction === 'received' && arAccount && chequesInHand) {
      const creditAccount = curStatus === 'cleared' && bankAccount ? bankAccount : chequesInHand;
      const lines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [
        { accountId: arAccount.id, partyId: chq.partyId, debit: chq.amount, credit: 0 },
        { accountId: creditAccount.id, debit: 0, credit: chq.amount },
      ];
      if (bankCharges > 0 && bankChargesAccount && bankAccount) {
        lines.push({ accountId: bankChargesAccount.id, debit: bankCharges, credit: 0 });
        lines.push({ accountId: bankAccount.id, debit: 0, credit: bankCharges });
      }
      createdJe = memoryStore.createJournalEntry(
        {
          businessId: chq.businessId,
          entryDate: today,
          narration: `Cheque #${chq.chequeNo} BOUNCED: ${bounceReason || 'Insufficient funds'}. Reopened receivable.`,
          sourceType: 'cheque',
          sourceId: chq.id,
          createdBy: userId,
          lines,
        },
        true
      );
    } else if (chq.direction === 'issued' && apAccount && chequesIssuedAccount) {
      const debitAccount = curStatus === 'cleared' && bankAccount ? bankAccount : chequesIssuedAccount;
      const lines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [
        { accountId: debitAccount.id, debit: chq.amount, credit: 0 },
        { accountId: apAccount.id, partyId: chq.partyId, debit: 0, credit: chq.amount },
      ];
      if (bankCharges > 0 && bankChargesAccount && bankAccount) {
        lines.push({ accountId: bankChargesAccount.id, debit: bankCharges, credit: 0 });
        lines.push({ accountId: bankAccount.id, debit: 0, credit: bankCharges });
      }
      createdJe = memoryStore.createJournalEntry(
        {
          businessId: chq.businessId,
          entryDate: today,
          narration: `Issued Cheque #${chq.chequeNo} BOUNCED: ${bounceReason || 'Returned'}. Reopened payable.`,
          sourceType: 'cheque',
          sourceId: chq.id,
          createdBy: userId,
          lines,
        },
        true
      );
    }

    const reversedLinkedDocIds = new Set<string>();
    const linkedPays = memoryStore.payments.filter(
      (p) => p.businessId === chq.businessId && p.chequeId === chq.id && p.status !== 'void'
    );
    for (const lp of linkedPays) {
      const nextLpVer = Number(lp.version || 1) + 1;
      const clonedLp = { ...lp, status: 'void' as const, voidedAt: new Date().toISOString(), version: nextLpVer };
      for (const alloc of lp.allocations || []) {
        reversedLinkedDocIds.add(alloc.documentId);
        const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === chq.businessId);
        if (doc) {
          let curPaid = Number(doc.paidAmount || 0);
          let curDVer = Number(doc.version || 1);
          if (client) {
            const dLock = await client.query(`SELECT paid_amount, version FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`, [doc.id, chq.businessId]);
            if (dLock.rows[0]) {
              curPaid = Number(dLock.rows[0].paid_amount || 0);
              curDVer = Number(dLock.rows[0].version || 1);
            }
          }
          const nextPaid = Math.max(0, curPaid - Number(alloc.amount || 0));
          const persistedVer = client ? await updateDocumentPaidAmountRel(client, doc.id, nextPaid, curDVer) : curDVer + 1;
          docPaidUpdates.push({ doc, nextPaid, nextVer: persistedVer });
        }
      }
      if (client) await insertPaymentRel(client, clonedLp);
      payVoidUpdates.push({ pay: lp, nextVer: nextLpVer });
    }

    if (linkedDocId && curStatus === 'cleared' && !reversedLinkedDocIds.has(linkedDocId)) {
      const doc = memoryStore.documents.find((d) => d.id === linkedDocId && d.businessId === chq.businessId);
      if (doc) {
        let curPaid = Number(doc.paidAmount || 0);
        let curDVer = Number(doc.version || 1);
        if (client) {
          const dLock = await client.query(`SELECT paid_amount, version FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`, [doc.id, chq.businessId]);
          if (dLock.rows[0]) {
            curPaid = Number(dLock.rows[0].paid_amount || 0);
            curDVer = Number(dLock.rows[0].version || 1);
          }
        }
        const nextPaid = Math.max(0, curPaid - linkedDocAmount);
        const persistedVer = client ? await updateDocumentPaidAmountRel(client, doc.id, nextPaid, curDVer) : curDVer + 1;
        docPaidUpdates.push({ doc, nextPaid, nextVer: persistedVer });
      }
    }

    if (linkedDocId && client) {
      await upsertChequeDocumentRel(client, {
        chequeId: chq.id,
        documentId: linkedDocId,
        businessId: chq.businessId,
        amount: linkedDocAmount,
        status: 'bounced',
        deliveryId: linkedDel?.id || null,
        reversedAt: new Date().toISOString(),
      });
    }
    if (linkedDel) nextDelStatus = 'bounced';
  }

  const nextChq = {
    ...chq,
    status,
    bounceReason: bounceReason || chq.bounceReason,
    bankCharges: bankCharges || chq.bankCharges,
    version: curVer + 1,
  };

  if (client) {
    if (createdJe) await insertJournalEntryRel(client, createdJe);
    await upsertChequeRel(client, nextChq, curVer);
    if (linkedDel && nextDelStatus) {
      await upsertDeliveryRel(client, { ...linkedDel, settlementStatus: nextDelStatus as any });
    }
  }

  recordAuditLog({
    businessId: chq.businessId,
    userId,
    action: 'UPDATE_CHEQUE_STATUS',
    entity: 'cheques',
    entityId: chq.id,
    details: { oldStatus: curStatus, newStatus: status, bounceReason, bankCharges },
    client,
  });

  onCommit(() => {
    Object.assign(chq, nextChq);
    if (createdJe) memoryStore.journalEntries.push(createdJe);
    for (const d of docPaidUpdates) {
      d.doc.paidAmount = d.nextPaid;
      d.doc.version = d.nextVer;
    }
    for (const p of payVoidUpdates) {
      p.pay.status = 'void';
      p.pay.voidedAt = new Date().toISOString();
      p.pay.version = p.nextVer;
    }
    if (linkedDel && nextDelStatus) {
      linkedDel.settlementStatus = nextDelStatus as any;
    }
  });

  return nextChq;
}

/**
 * CR-08: Revoke all active refresh tokens for a user in both PostgreSQL & memoryStore.
 */
export async function revokeUserRefreshTokensTx(
  client: PoolClient | null,
  userId: string,
  reason: string,
  onCommit?: (cb: () => void) => void
) {
  if (client) {
    const hasReason = await client.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'refresh_tokens' AND column_name = 'revoked_reason'`
    );
    if (hasReason.rows.length > 0) {
      await client.query(
        `UPDATE refresh_tokens SET revoked = true, revoked_at = now(), revoked_reason = $2 WHERE user_id = $1 AND revoked = false`,
        [userId, reason]
      );
    } else {
      await client.query(`UPDATE refresh_tokens SET revoked = true WHERE user_id = $1 AND revoked = false`, [userId]);
    }
  }
  const applyMem = () => {
    for (const rt of memoryStore.refreshTokens) {
      if (rt.userId === userId) rt.revoked = true;
    }
  };
  if (onCommit) onCommit(applyMem);
  else applyMem();
}
