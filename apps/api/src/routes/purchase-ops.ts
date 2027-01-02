import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { computeDetailedPurchaseCorrection, type PurchaseCostAllocationEntry } from '../domain-services';
import { recordAuditLog } from '../audit';
import {
  PurchaseDocument,
  PurchaseDocKind,
  LandedCostAdjustment,
  calculateLineTax,
  calculateRoundOff,
} from '@bizledger/shared';
import { upsertPurchaseDocRel, upsertApprovalRequestRel, upsertLandedCostAdjustmentRel } from '../db-enterprise';
import { upsertDocumentRel, insertJournalEntryRel, allocateNextDocNoRel, upsertItemRel, updateItemAvgCostOnlyRel, insertPurchasePriceAdjustmentRel } from '../db-relational';
import {
  resolveEffectiveBusinessId,
  resolveEffectiveBranchId,
  assertBranchAccess,
  withEntityLock,
  isGlobalSuperAdmin,
  filterByTenantAndBranch,
  allocateEntDocNo,
  getOrCreateDefaultWarehouse,
  adjustStockAndBatch,
  computeOrderTotals,
  ensureSystemAccount,
} from '../enterprise-utils';

// Called under the source GRN row lock. A supplier price override changes the
// bill's taxable amount, never the portion already released from account 1090.
export function priorGrnAccruals(rows: Array<{
  bill: string; source: string; qty: number; amount: number; cleared: number;
}>) {
  const totals = new Map<string, { qty: number; amount: number }>();
  const outstanding = new Map<string, number>();
  for (const row of rows) {
    if (!row.source || !Number.isSafeInteger(row.amount) || row.amount < 0 || !(row.qty > 0)) {
      throw accrualMismatch();
    }
    outstanding.set(row.bill, (outstanding.get(row.bill) ?? row.cleared) - row.amount);
    const total = totals.get(row.source) ?? { qty: 0, amount: 0 };
    total.qty += row.qty;
    total.amount += row.amount;
    totals.set(row.source, total);
  }
  if ([...outstanding.values()].some(amount => amount !== 0)) throw accrualMismatch();
  return totals;
}

function accrualMismatch() {
  return Object.assign(new Error('Prior GRN bills do not reconcile to receipt quantities and account 1090.'), {
    status: 409, code: 'GRN_ACCRUAL_MISMATCH',
  });
}

const purchaseOps = new Hono<AppContext>();
purchaseOps.use('/*', authMiddleware);

const PO_PREFIX: Record<PurchaseDocKind, string> = {
  requisition: 'PR',
  rfq: 'RFQ',
  purchase_order: 'PO',
  grn: 'GRN',
};

// RE-AUD-03: Single canonical net receipt valuation helper shared by GRN receipt, reversal, and billing
function grnLineNetValue(line: { qty?: number; rate: number; discountPercent?: number }, qty?: number): number {
  const q = qty !== undefined ? Number(qty) : Number(line.qty || 0);
  const gross = Math.round(q * Number(line.rate));
  const discPct = Number(line.discountPercent || 0);
  const discAmt = discPct > 0 ? Math.round((gross * discPct) / 100) : 0;
  return gross - discAmt;
}

function grnEffectiveUnitCost(line: { rate: number; discountPercent?: number }): number {
  const discPct = Number(line.discountPercent || 0);
  return discPct > 0 ? Number((Number(line.rate) * (1 - discPct / 100)).toFixed(4)) : Number(line.rate);
}

// GET /purchase-ops/documents?kind=requisition|rfq|purchase_order|grn
purchaseOps.get(
  '/documents',
  requireAnyPermission([['purchase_orders', 'view'], ['purchase_bills', 'view'], ['reports', 'view']]),
  (c) => {
    const kind = c.req.query('kind') as PurchaseDocKind | undefined;
    let list = filterByTenantAndBranch(memoryStore.enterprise.purchaseDocuments, c);
    if (kind) list = list.filter((d) => d.docKind === kind);
    const enriched = list.map((d) => ({
      ...d,
      partyName: d.partyId ? (memoryStore.parties.find((p) => p.id === d.partyId)?.name || 'Vendor') : null,
      branchName: d.branchId ? memoryStore.enterprise.branches.find((b) => b.id === d.branchId)?.name : null,
    }));
    return c.json({ documents: enriched });
  }
);

// POST /purchase-ops/documents - Create Requisition, RFQ, Purchase Order, or GRN
purchaseOps.post(
  '/documents',
  requireAnyPermission([['purchase_orders', 'create'], ['purchase_bills', 'create']]),
  async (c) => {
    const body = await c.req.json();
    const businessId = resolveEffectiveBusinessId(c, body);
    const user = c.get('user');
    const kind = (body.docKind || 'purchase_order') as PurchaseDocKind;
    if (!PO_PREFIX[kind]) {
      return c.json({ error: { code: 'INVALID_KIND', message: 'Invalid purchase document kind' } }, 400);
    }

    if (body.partyId && !memoryStore.parties.some((p) => p.id === body.partyId && p.businessId === businessId)) {
      return c.json({ error: { code: 'PARTY_NOT_FOUND', message: 'Selected vendor does not belong to this business' } }, 400);
    }

    const rawLines = Array.isArray(body.lines) ? body.lines : [];
    if (rawLines.length === 0) {
      return c.json({ error: { code: 'EMPTY_LINES', message: 'At least one line item is required' } }, 400);
    }

    const docDate = body.docDate || new Date().toISOString().split('T')[0];
    const lockedUntil = memoryStore.isDateLocked(businessId, docDate);
    if (lockedUntil) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
    }

    // AUD-02: Validate warehouse and EVERY line strictly BEFORE normalization, numbering, or mutation (standalone & linked)
    if (body.warehouseId && !memoryStore.warehouses.some((w) => w.id === body.warehouseId && w.businessId === businessId && w.isActive !== false)) {
      return c.json({ error: { code: 'INVALID_WAREHOUSE', message: 'Selected warehouse does not belong to this business or is inactive' } }, 400);
    }

    const resolvedLines: any[] = [];
    for (const l of rawLines) {
      if (l?.qty === undefined || l?.qty === null || l?.qty === '') {
        return c.json({ error: { code: 'INVALID_QTY', message: 'Explicit line quantity is required and must be greater than zero' } }, 400);
      }
      const parsedQty = Number(l.qty);
      if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
        return c.json({ error: { code: 'INVALID_QTY', message: 'Line quantity must be a finite number greater than zero' } }, 400);
      }
      const item = l.itemId ? memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId) : undefined;
      if (l.itemId && !item) {
        return c.json({ error: { code: 'ITEM_NOT_FOUND', message: 'Selected item does not belong to this business' } }, 400);
      }
      if (kind === 'grn' && !item) {
        return c.json({ error: { code: 'ITEM_REQUIRED', message: 'Valid itemId belonging to this business is required for GRN lines' } }, 400);
      }
      if (kind === 'grn' && item && !item.trackStock) {
        return c.json({ error: { code: 'NON_STOCK_GRN_ITEM', message: `GRN physical stock receipts only support stock-tracked items (${item.name} has trackStock disabled).` } }, 400);
      }
      const parsedRate = l.rate !== undefined && l.rate !== null && l.rate !== '' ? Number(l.rate) : (item?.purchasePrice ?? 0);
      if (!Number.isFinite(parsedRate) || parsedRate < 0) {
        return c.json({ error: { code: 'INVALID_RATE', message: 'Line rate must be a finite nonnegative number' } }, 400);
      }
      const parsedDisc = l.discountPercent !== undefined && l.discountPercent !== null && l.discountPercent !== '' ? Number(l.discountPercent) : 0;
      if (!Number.isFinite(parsedDisc) || parsedDisc < 0 || parsedDisc > 100) {
        return c.json({ error: { code: 'INVALID_DISCOUNT', message: 'Discount percentage must be between 0 and 100' } }, 400);
      }
      const parsedGst = l.gstRate !== undefined && l.gstRate !== null && l.gstRate !== '' ? Number(l.gstRate) : (item?.gstRate ?? 0);
      if (!Number.isFinite(parsedGst) || parsedGst < 0 || parsedGst > 100) {
        return c.json({ error: { code: 'INVALID_GST_RATE', message: 'GST rate must be between 0 and 100' } }, 400);
      }
      if (l.batchId) {
        const b = memoryStore.enterprise.itemBatches.find((x) => x.id === l.batchId && x.businessId === businessId);
        if (!b) {
          return c.json({ error: { code: 'BATCH_NOT_FOUND', message: 'Selected batch does not belong to this business' } }, 400);
        }
        if (item && b.itemId !== item.id) {
          return c.json({ error: { code: 'BATCH_ITEM_MISMATCH', message: 'Selected batch does not belong to selected item' } }, 400);
        }
        if (body.warehouseId && b.warehouseId && b.warehouseId !== body.warehouseId) {
          return c.json({ error: { code: 'BATCH_WAREHOUSE_MISMATCH', message: 'Selected batch does not belong to selected warehouse' } }, 400);
        }
      }
      resolvedLines.push({
        itemId: l.itemId,
        sourceLineId: l.sourceLineId || l.lineId || null,
        description: l.description || item?.name || 'Item',
        hsnSac: l.hsnSac ?? item?.hsnSac ?? null,
        unit: l.unit || item?.unit || 'PCS',
        qty: parsedQty,
        rate: parsedRate,
        discountPercent: parsedDisc,
        gstRate: parsedGst,
        batchId: l.batchId || null,
      });
    }
    const computed = computeOrderTotals(resolvedLines);
    resolvedLines.forEach((rl: any, idx: number) => {
      if (rl.sourceLineId) (computed.lines[idx] as any).sourceLineId = rl.sourceLineId;
    });
    const branchId = resolveEffectiveBranchId(c, body.branchId);

    const matchingRules = memoryStore.enterprise.approvalRules.filter(
      (r) => r.businessId === businessId && r.module === 'purchase_order' && r.isActive && computed.total >= r.minAmount
    );
    const needsApproval = Boolean(kind === 'purchase_order' && matchingRules.length > 0);

    const lockKey = body.sourceDocId ? `purchase_doc:${body.sourceDocId}` : `purchase_new:${businessId}:${kind}`;
    const createdDoc = await withEntityLock(lockKey, () =>
      memoryStore.runAtomic(async (client) => {
        let src: PurchaseDocument | undefined = undefined;
        if (body.sourceDocId) {
          src = memoryStore.enterprise.purchaseDocuments.find((s) => s.id === body.sourceDocId && s.businessId === businessId);
          if (!src) {
            throw Object.assign(new Error('Referenced source purchase document not found'), { status: 404, code: 'SOURCE_NOT_FOUND' });
          }
          assertBranchAccess(c, src.branchId);
          if (client) {
            const lockRes = await client.query(
              `SELECT party_id, branch_id, warehouse_id, status, approval_status, lines, version FROM purchase_documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
              [src.id, businessId]
            );
            if (lockRes.rowCount && lockRes.rows[0]) {
              const r = lockRes.rows[0];
              src.status = r.status;
              src.approvalStatus = r.approval_status || src.approvalStatus;
              src.lines = Array.isArray(r.lines) ? r.lines : src.lines;
              src.version = Number(r.version || src.version);
            }
          }
          if (kind === 'grn') {
            if (src.docKind !== 'purchase_order') {
              throw Object.assign(new Error('GRN can only reference a Purchase Order'), { status: 400, code: 'INVALID_SOURCE_KIND' });
            }
            if (src.approvalStatus !== 'approved') {
              throw Object.assign(new Error('Purchase Order must be approved before receiving GRN'), { status: 400, code: 'APPROVAL_REQUIRED' });
            }
            if (src.status === 'converted' || src.status === 'cancelled') {
              throw Object.assign(new Error('Purchase Order is already completely received or cancelled'), { status: 400, code: 'ALREADY_RECEIVED' });
            }
            if (body.partyId && src.partyId && body.partyId !== src.partyId) {
              throw Object.assign(new Error('GRN vendor does not match Purchase Order vendor'), { status: 400, code: 'VENDOR_MISMATCH' });
            }
            // Validate every GRN line strictly against remaining open PO quantity
            const consumedPoLineIds = new Set<string>();
            for (const gLine of computed.lines) {
              if (gLine.qty <= 0) {
                throw Object.assign(new Error('GRN quantity must be greater than zero'), { status: 400, code: 'INVALID_QTY' });
              }
              const reqSourceLineId = (gLine as any).sourceLineId;
              const poLine =
                src.lines.find((pl) => pl.id === reqSourceLineId && !consumedPoLineIds.has(pl.id)) ||
                src.lines.find((pl) => pl.itemId === gLine.itemId && !consumedPoLineIds.has(pl.id) && Math.max(0, pl.qty - (pl.fulfilledQty || 0)) > 0);
              if (!poLine) {
                throw Object.assign(new Error(`Item ${gLine.description} has no remaining open quantity on PO ${src.docNo}`), {
                  status: 400,
                  code: 'EXCESS_GRN_QTY',
                });
              }
              const remaining = Math.max(0, Number(poLine.qty || 0) - Number(poLine.fulfilledQty || 0));
              if (gLine.qty > remaining) {
                throw Object.assign(
                  new Error(`GRN qty (${gLine.qty}) exceeds remaining PO qty (${remaining}) for ${gLine.description}`),
                  { status: 400, code: 'EXCESS_GRN_QTY' }
                );
              }
              consumedPoLineIds.add(poLine.id);
              (gLine as any).sourceLineId = poLine.id;
            }
          }
        }

        const docNo = body.docNo || await allocateEntDocNo(businessId, PO_PREFIX[kind], docDate, client);
        const whId = body.warehouseId || src?.warehouseId || getOrCreateDefaultWarehouse(businessId).id;
        const doc: PurchaseDocument = {
          id: crypto.randomUUID(),
          businessId,
          branchId: branchId || src?.branchId || null,
          docKind: kind,
          docNo,
          docDate,
          expectedDate: body.expectedDate || null,
          partyId: body.partyId || src?.partyId || null,
          warehouseId: whId,
          sourceDocId: body.sourceDocId || null,
          landedCostTotal: Number(body.landedCostTotal || 0),
          status: needsApproval ? 'pending_approval' : 'open',
          approvalStatus: needsApproval ? 'pending' : 'approved',
          approvedBy: needsApproval ? null : user.id,
          subtotal: computed.subtotal,
          taxTotal: computed.taxTotal,
          total: computed.total,
          lines: computed.lines,
          quotes: Array.isArray(body.quotes) ? body.quotes : [],
          notes: body.notes || null,
          createdBy: user.id,
          version: 1,
        };
        memoryStore.enterprise.purchaseDocuments.push(doc);
        if (client && kind !== 'grn') await upsertPurchaseDocRel(client, doc);

        if (src) {
          if (kind === 'purchase_order') {
            src.status = 'converted';
            src.version += 1;
            if (client) await upsertPurchaseDocRel(client, src);
          } else if (kind === 'grn') {
            for (const gLine of doc.lines) {
              const gSrcLineId = (gLine as any).sourceLineId;
              const poLine = src.lines.find((pl) => pl.id === gSrcLineId || (!gSrcLineId && pl.itemId === gLine.itemId));
              if (poLine) {
                poLine.fulfilledQty = Number(((poLine.fulfilledQty || 0) + gLine.qty).toFixed(4));
              }
            }
            const allRec = src.lines.every((pl) => (pl.fulfilledQty || 0) >= pl.qty);
            src.status = allRec ? 'converted' : 'partially_converted';
            src.version += 1;
            if (client) await upsertPurchaseDocRel(client, src);
          }
        }

        // GRN receives physical stock & books Unbilled GRN Accrual (Dr Inventory 1060 / Cr 1090 Unbilled GRN Accrual)
        if (kind === 'grn') {
          const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
          const accrualAcc = await ensureSystemAccount(businessId, '1090', 'Unbilled GRN Accrual', 'liability', client);
          let receiptValue = 0;
          for (const l of doc.lines) {
            const effUnitCost = grnEffectiveUnitCost(l);
            const receiptMovementId = await adjustStockAndBatch({
              businessId,
              itemId: l.itemId || '',
              warehouseId: whId,
              batchId: l.batchId || null,
              deltaQty: l.qty,
              unitCost: effUnitCost,
              updateAvgCost: true,
              movementDate: docDate,
              refType: 'grn',
              refId: doc.id,
              notes: `GRN ${doc.docNo}`,
              client,
            });
            if (receiptMovementId) Object.assign(l, { receiptMovementId });
            receiptValue += grnLineNetValue(l);
          }
          if (client) await upsertPurchaseDocRel(client, doc);
          if (receiptValue > 0) {
            const je = memoryStore.createJournalEntry({
              businessId,
              entryDate: docDate,
              narration: `GRN Receipt Accrual ${doc.docNo}`,
              sourceType: 'grn',
              sourceId: doc.id,
              createdBy: user.id,
              lines: [
                { accountId: invAcc.id, debit: receiptValue, credit: 0 },
                { accountId: accrualAcc.id, partyId: doc.partyId || null, debit: 0, credit: receiptValue },
              ],
            });
            if (client) await insertJournalEntryRel(client, je);
          }
        }

        if (needsApproval) {
          const req = {
            id: crypto.randomUUID(),
            businessId,
            branchId: doc.branchId || null,
            entityType: 'purchase_order' as const,
            entityId: doc.id,
            amount: doc.total,
            requestedBy: user.id,
            currentLevel: 1,
            status: 'pending' as const,
            decisions: [],
          };
          memoryStore.enterprise.approvalRequests.push(req);
          if (client) await upsertApprovalRequestRel(client, req);
        }

        recordAuditLog({
          businessId,
          userId: user.id,
          action: `PURCHASE_DOC_CREATED_${kind.toUpperCase()}`,
          entity: 'purchase_documents',
          entityId: doc.id,
          details: { docNo: doc.docNo, total: doc.total },
          client,
        });
        return doc;
      })
    );

    return c.json({ document: createdDoc }, 201);
  }
);

// POST /purchase-ops/documents/:id/reverse-grn - Reverse unbilled GRN stock, 1090 accrual GL, and restore PO open qty
purchaseOps.post(
  '/documents/:id/reverse-grn',
  requireAnyPermission([['purchase_orders', 'edit'], ['purchase_orders', 'delete']]),
  async (c) => {
    const id = c.req.param('id');
    const isAll = isGlobalSuperAdmin(c);
    const reqBizId = resolveEffectiveBusinessId(c);
    const user = c.get('user');
    const grn = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === id && (isAll || d.businessId === reqBizId) && d.docKind === 'grn');
    if (!grn) return c.json({ error: { code: 'NOT_FOUND', message: 'GRN not found' } }, 404);
    assertBranchAccess(c, grn.branchId);
    const businessId = grn.businessId;

    if (grn.status === 'cancelled') {
      return c.json({ error: { code: 'ALREADY_REVERSED', message: 'GRN is already cancelled/reversed' } }, 400);
    }
    if (grn.status === 'converted' || grn.status === 'partially_converted' || grn.lines.some((l) => (l.fulfilledQty || 0) > 0)) {
      return c.json({ error: { code: 'GRN_ALREADY_BILLED', message: 'Cannot reverse a GRN that has already been billed' } }, 400);
    }
    const todayIso = new Date().toISOString().split('T')[0];
    const lockedUntil = memoryStore.isDateLocked(businessId, grn.docDate) || memoryStore.isDateLocked(businessId, todayIso);
    if (lockedUntil) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
    }

    const whId = grn.warehouseId || getOrCreateDefaultWarehouse(businessId).id;
    let result: any;
    try {
      result = await withEntityLock(`purchase_doc:${grn.id}`, () =>
        memoryStore.runAtomic(async (client) => {
          // CA-08: Lock GRN row in PostgreSQL FIRST and reload authoritative status & lines
          if (client) {
            const lockGrnRes = await client.query(
              `SELECT status, lines, version, source_doc_id FROM purchase_documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
              [grn.id, businessId]
            );
            if (!lockGrnRes.rows[0]) {
              throw Object.assign(new Error('GRN not found in database'), { status: 404, code: 'NOT_FOUND' });
            }
            grn.status = lockGrnRes.rows[0].status;
            grn.lines = Array.isArray(lockGrnRes.rows[0].lines) ? lockGrnRes.rows[0].lines : grn.lines;
            grn.version = Number(lockGrnRes.rows[0].version || grn.version);
          }

          if (grn.status === 'cancelled') {
            throw Object.assign(new Error('GRN is already cancelled/reversed'), { status: 409, code: 'ALREADY_REVERSED' });
          }
          if (grn.status === 'converted' || grn.status === 'partially_converted' || grn.lines.some((l) => (l.fulfilledQty || 0) > 0)) {
            throw Object.assign(new Error('Cannot reverse a GRN that has already been billed'), { status: 409, code: 'GRN_ALREADY_BILLED' });
          }

          let lockedPo: any = null;
          if (grn.sourceDocId) {
            lockedPo = memoryStore.enterprise.purchaseDocuments.find((p) => p.id === grn.sourceDocId && p.businessId === businessId) || null;
            if (client) {
              const lockPoRes = await client.query(
                `SELECT status, lines, version FROM purchase_documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
                [grn.sourceDocId, businessId]
              );
              if (lockPoRes.rows[0] && lockedPo) {
                lockedPo.status = lockPoRes.rows[0].status;
                lockedPo.lines = Array.isArray(lockPoRes.rows[0].lines) ? lockPoRes.rows[0].lines : lockedPo.lines;
                lockedPo.version = Number(lockPoRes.rows[0].version || lockedPo.version);
              }
            }
          }

          const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
          const accrualAcc = await ensureSystemAccount(businessId, '1090', 'Unbilled GRN Accrual', 'liability', client);
          let reversalValue = 0;

          // RE-AUD-02 & FINAL-06: Compute NET outbound consumption after GRN receipt (and protect legacy GRNs lacking receiptMovementId).
          const hasUnreversedConsumption = (
            movements: Array<{ id?: string; documentId?: string | null; movementType?: string; qtyDelta: number; reference?: string | null }>,
            grnId: string,
            grnDocNo: string
          ) => {
            const netByDoc = new Map<string, number>();
            let ungroupedNetOut = 0;
            const grnRef = `GRN ${grnDocNo}`;
            const revRef = `Reverse GRN ${grnDocNo}`;
            for (const m of movements) {
              const mt = String(m.movementType || '').toLowerCase();
              // Exclude this GRN's own movements and internal transfers (net 0 across warehouses)
              if (m.documentId === grnId || m.reference === grnRef || m.reference === revRef) continue;
              if (mt === 'transfer_out' || mt === 'transfer_in') continue;
              if (m.documentId) {
                netByDoc.set(m.documentId, Number(((netByDoc.get(m.documentId) || 0) + Number(m.qtyDelta || 0)).toFixed(4)));
              } else if (Number(m.qtyDelta) < 0) {
                ungroupedNetOut += Math.abs(Number(m.qtyDelta));
              }
            }
            for (const net of netByDoc.values()) {
              if (net < -0.0001) return true;
            }
            return ungroupedNetOut > 0.0001;
          };

          // STAB-03: Strict validation of every supplied receiptMovementId before any mutation;
          // never treat a missing or mismatched modern movement as zero consumption or fall back to legacy.
          const validateReceiptMovement = (
            mv: {
              id: string;
              businessId: string;
              itemId: string;
              warehouseId?: string | null;
              batchId?: string | null;
              documentId?: string | null;
              movementType?: string | null;
              qtyDelta: number;
              reference?: string | null;
            } | null | undefined,
            line: any,
            grnDoc: any
          ) => {
            if (!mv) {
              throw Object.assign(
                new Error(`Cannot reverse GRN ${grnDoc.docNo}: referenced receipt movement (${line.receiptMovementId}) was not found.`),
                { status: 409, code: 'MISSING_GRN_RECEIPT_MOVEMENT' }
              );
            }
            if (mv.businessId !== grnDoc.businessId) {
              throw Object.assign(new Error(`GRN receipt movement business mismatch.`), { status: 409, code: 'INVALID_GRN_RECEIPT_MOVEMENT' });
            }
            if (mv.itemId !== line.itemId) {
              throw Object.assign(new Error(`GRN receipt movement item mismatch.`), { status: 409, code: 'INVALID_GRN_RECEIPT_MOVEMENT' });
            }
            if (grnDoc.warehouseId && (!mv.warehouseId || String(mv.warehouseId) !== String(grnDoc.warehouseId))) {
              throw Object.assign(new Error(`GRN receipt movement warehouse mismatch or missing.`), { status: 409, code: 'INVALID_GRN_RECEIPT_MOVEMENT' });
            }
            if (line.batchId && (!mv.batchId || String(mv.batchId) !== String(line.batchId))) {
              throw Object.assign(new Error(`GRN receipt movement batch mismatch or missing.`), { status: 409, code: 'INVALID_GRN_RECEIPT_MOVEMENT' });
            }
            if (Number(mv.qtyDelta) <= 0 || Math.abs(Number(mv.qtyDelta) - Number(line.qty)) > 0.0001) {
              throw Object.assign(
                new Error(`GRN receipt movement qty (${mv.qtyDelta}) does not match GRN line qty (${line.qty}).`),
                { status: 409, code: 'INVALID_GRN_RECEIPT_MOVEMENT' }
              );
            }
            if (mv.documentId && String(mv.documentId) !== String(grnDoc.id)) {
              throw Object.assign(new Error(`GRN receipt movement belongs to another document.`), { status: 409, code: 'INVALID_GRN_RECEIPT_MOVEMENT' });
            }
            if (!mv.documentId) {
              const mvRef = String(mv.reference || '');
              const validRef = mvRef === `GRN ${grnDoc.docNo}` || mvRef === `grn:${grnDoc.id}`;
              const validType = mv.movementType === 'purchase' || mv.movementType === 'adjustment';
              if (!validRef || !validType) {
                throw Object.assign(
                  new Error(`GRN receipt movement origin/reference does not match GRN ${grnDoc.docNo}.`),
                  { status: 409, code: 'INVALID_GRN_RECEIPT_MOVEMENT' }
                );
              }
            }
          };

          const grnItemIds = Array.from(new Set(grn.lines.map((l) => l.itemId).filter((x): x is string => Boolean(x)))).sort();
          if (client && grnItemIds.length > 0) {
            await client.query(
              `SELECT id FROM items WHERE id = ANY($1::uuid[]) AND business_id = $2 ORDER BY id FOR UPDATE`,
              [grnItemIds, businessId]
            );
            for (const l of grn.lines) {
              if (!l.itemId) continue;
              const receiptMvId = (l as any).receiptMovementId;
              let subRows: any[] = [];
              if (receiptMvId) {
                const recMvRes = await client.query(
                  `SELECT id, business_id, item_id, warehouse_id, batch_id, document_id, movement_type, qty_delta, reference, created_at
                   FROM stock_movements WHERE id = $1`,
                  [receiptMvId]
                );
                const r = recMvRes.rows[0];
                validateReceiptMovement(
                  r
                    ? {
                        id: r.id,
                        businessId: r.business_id,
                        itemId: r.item_id,
                        warehouseId: r.warehouse_id,
                        batchId: r.batch_id,
                        documentId: r.document_id,
                        movementType: r.movement_type,
                        qtyDelta: Number(r.qty_delta || 0),
                        reference: r.reference,
                      }
                    : null,
                  l,
                  grn
                );
                subRows = (
                  await client.query(
                    `SELECT id, document_id, movement_type, qty_delta, reference
                     FROM stock_movements
                     WHERE business_id = $1 AND item_id = $2 AND created_at > $3`,
                    [businessId, l.itemId, r.created_at]
                  )
                ).rows;
              } else {
                // Genuine legacy GRN without receiptMovementId — check movements on or after grn.docDate
                subRows = (
                  await client.query(
                    `SELECT id, document_id, movement_type, qty_delta, reference
                     FROM stock_movements
                     WHERE business_id = $1 AND item_id = $2 AND movement_date >= $3`,
                    [businessId, l.itemId, grn.docDate]
                  )
                ).rows;
              }
              const mapped = subRows.map((r: any) => ({
                id: r.id,
                documentId: r.document_id,
                movementType: r.movement_type,
                qtyDelta: Number(r.qty_delta || 0),
                reference: r.reference,
              }));
              if (hasUnreversedConsumption(mapped, grn.id, grn.docNo)) {
                throw Object.assign(
                  new Error(`Cannot reverse GRN ${grn.docNo}: unreversed stock consumption occurred after receipt.`),
                  { status: 409, code: 'CONSUMED_GRN_REVERSAL_BLOCKED' }
                );
              }
            }
          } else {
            for (const l of grn.lines) {
              if (!l.itemId) continue;
              const receiptMvId = (l as any).receiptMovementId;
              let recMv: any = undefined;
              if (receiptMvId) {
                recMv = memoryStore.stockMovements.find((m) => m.id === receiptMvId);
                validateReceiptMovement(recMv || null, l, grn);
              }
              const subMvs = memoryStore.stockMovements
                .filter((m) => {
                  if (m.businessId !== businessId || m.itemId !== l.itemId) return false;
                  return recMv ? m.createdAt > recMv.createdAt : m.movementDate >= grn.docDate;
                })
                .map((m) => ({
                  id: m.id,
                  documentId: m.documentId || null,
                  movementType: m.movementType,
                  qtyDelta: Number(m.qtyDelta || 0),
                  reference: m.reference || null,
                }));
              if (hasUnreversedConsumption(subMvs, grn.id, grn.docNo)) {
                throw Object.assign(
                  new Error(`Cannot reverse GRN ${grn.docNo}: unreversed stock consumption occurred after receipt.`),
                  { status: 409, code: 'CONSUMED_GRN_REVERSAL_BLOCKED' }
                );
              }
            }
          }

          for (const l of grn.lines) {
            const lineVal = grnLineNetValue(l);
            await adjustStockAndBatch({
              businessId,
              itemId: l.itemId || '',
              warehouseId: whId,
              batchId: l.batchId || null,
              deltaQty: -l.qty,
              unitCost: grnEffectiveUnitCost(l),
              reverseReceiptValue: lineVal,
              refType: 'grn_reversal',
              refId: grn.id,
              notes: `Reverse GRN ${grn.docNo}`,
              client,
            });
            reversalValue += lineVal;
          }

          let reversalEntry: any = null;
          if (reversalValue > 0) {
            reversalEntry = memoryStore.createJournalEntry({
              businessId,
              entryDate: new Date().toISOString().split('T')[0],
              narration: `GRN Reversal ${grn.docNo}`,
              sourceType: 'grn_reversal',
              sourceId: grn.id,
              createdBy: user.id,
              lines: [
                { accountId: accrualAcc.id, partyId: grn.partyId || null, debit: reversalValue, credit: 0 },
                { accountId: invAcc.id, debit: 0, credit: reversalValue },
              ],
            });
            if (client) await insertJournalEntryRel(client, reversalEntry);
          }

          if (lockedPo) {
            for (const gLine of grn.lines) {
              const gSrcLineId = (gLine as any).sourceLineId;
              const poLine = lockedPo.lines.find((pl: any) => pl.id === gSrcLineId || (!gSrcLineId && pl.itemId === gLine.itemId));
              if (poLine) {
                poLine.fulfilledQty = Math.max(0, Number(((poLine.fulfilledQty || 0) - gLine.qty).toFixed(4)));
              }
            }
            const anyReceived = lockedPo.lines.some((pl: any) => (pl.fulfilledQty || 0) > 0);
            lockedPo.status = anyReceived ? 'partially_converted' : 'open';
            lockedPo.version += 1;
            if (client) await upsertPurchaseDocRel(client, lockedPo);
          }

          grn.status = 'cancelled';
          grn.version += 1;
          if (client) await upsertPurchaseDocRel(client, grn);
          recordAuditLog({ businessId, userId: user.id, action: 'GRN_REVERSED', entity: 'purchase_documents', entityId: grn.id, details: { docNo: grn.docNo, reversalValue }, client });
          return { grn, reversalEntry };
        })
      );
    } catch (err: any) {
      if (err?.status) {
        return c.json({ error: { code: err.code || 'GRN_REVERSE_ERROR', message: err.message } }, err.status);
      }
      throw err;
    }

    return c.json(result);
  }
);

// POST /purchase-ops/documents/:id/rfq-quote - Add vendor quote & select winner on RFQ
purchaseOps.post('/documents/:id/rfq-quote', requirePermission('purchase_orders', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const doc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === id && (isAll || d.businessId === reqBizId) && d.docKind === 'rfq');
  if (!doc) return c.json({ error: { code: 'NOT_FOUND', message: 'RFQ not found' } }, 404);

  await memoryStore.runAtomic(async (client) => {
    const quotes = Array.isArray(doc.quotes) ? [...doc.quotes] : [];
    quotes.push({
      vendorId: body.vendorId,
      vendorName: memoryStore.parties.find((p) => p.id === body.vendorId)?.name || body.vendorName || 'Vendor',
      quotedTotal: Number(body.quotedTotal ?? body.totalAmount ?? 0),
      leadDays: Number(body.leadDays ?? body.leadTimeDays ?? 3),
      notes: body.notes || '',
      selected: Boolean(body.selected),
    });
    if (body.selected) {
      quotes.forEach((q, idx) => { q.selected = idx === quotes.length - 1; });
      doc.partyId = body.vendorId;
    }
    doc.quotes = quotes;
    doc.version += 1;
    if (client) await upsertPurchaseDocRel(client, doc);
  });

  return c.json({ document: doc });
});

// POST /purchase-ops/documents/:id/approve - Approve pending PO
purchaseOps.post('/documents/:id/approve', requireAnyPermission([['purchase_orders', 'edit'], ['enterprise_admin', 'edit']]), async (c) => {
  const id = c.req.param('id');
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const doc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === id && (isAll || d.businessId === reqBizId));
  if (!doc) return c.json({ error: { code: 'NOT_FOUND', message: 'Purchase document not found' } }, 404);
  assertBranchAccess(c, doc.branchId);
  if (doc.approvalStatus !== 'pending') {
    return c.json({ error: { code: 'ALREADY_DECIDED', message: `Purchase document is already ${doc.approvalStatus}` } }, 409);
  }
  if (doc.createdBy && doc.createdBy === user.id && user.role !== 'super_admin' && user.role !== 'owner') {
    return c.json({ error: { code: 'SELF_APPROVAL_BLOCKED', message: 'Maker-checker prevents self-approval' } }, 403);
  }
  const req = memoryStore.enterprise.approvalRequests.find((r) => r.entityId === doc.id && r.status === 'pending');
  if (req && user.role !== 'super_admin' && req.decisions.some((d) => d.userId === user.id && d.decision === 'approved')) {
    return c.json({ error: { code: 'DUPLICATE_APPROVER', message: 'Same user cannot approve multiple levels of this workflow' } }, 403);
  }

  await memoryStore.runAtomic(async (client) => {
    let fullyApproved = true;
    if (req) {
      const rules = memoryStore.enterprise.approvalRules
        .filter((r) => r.businessId === doc.businessId && r.module === req.entityType && r.isActive && req.amount >= r.minAmount)
        .sort((a, b) => a.level - b.level);
      const maxLevel = rules.length > 0 ? Math.max(...rules.map((r) => r.level)) : 1;
      req.decisions.push({ level: req.currentLevel, userId: user.id, decision: 'approved', note: 'Approved', decidedAt: new Date().toISOString() });
      if (req.currentLevel >= maxLevel) {
        req.status = 'approved';
        fullyApproved = true;
      } else {
        req.currentLevel += 1;
        fullyApproved = false;
      }
      if (client) await upsertApprovalRequestRel(client, req);
    }

    if (fullyApproved) {
      doc.approvalStatus = 'approved';
      doc.approvedBy = user.id;
      doc.status = 'open';
    }
    doc.version += 1;
    if (client) await upsertPurchaseDocRel(client, doc);
    recordAuditLog({
      businessId: doc.businessId,
      userId: user.id,
      action: fullyApproved ? 'PURCHASE_DOC_APPROVED' : 'PURCHASE_DOC_LEVEL_APPROVED',
      entity: 'purchase_documents',
      entityId: doc.id,
      details: { docNo: doc.docNo, fullyApproved, level: req?.currentLevel || 1 },
      client,
    });
  });
  return c.json({ document: doc });
});

// POST /purchase-ops/three-way-match - Validate PO vs GRN vs Bill quantities and rates before billing
purchaseOps.post('/three-way-match', requirePermission('purchase_orders', 'view'), async (c) => {
  const body = await c.req.json();
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const grn = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === body.grnId && (isAll || d.businessId === reqBizId) && d.docKind === 'grn');
  if (!grn) return c.json({ error: { code: 'GRN_NOT_FOUND', message: 'GRN not found' } }, 404);
  const businessId = grn.businessId;
  const po = grn.sourceDocId
    ? memoryStore.enterprise.purchaseDocuments.find((d) => d.id === grn.sourceDocId && d.businessId === businessId && d.docKind === 'purchase_order')
    : null;
  const billLines: Array<{ itemId: string; qty: number; rate: number }> = Array.isArray(body.billLines) ? body.billLines : [];
  const discrepancies: Array<{ itemId: string; issue: string }> = [];

  for (const bl of billLines) {
    const grnLine = grn.lines.find((l) => l.itemId === bl.itemId);
    const poLine = po?.lines.find((l) => l.itemId === bl.itemId);
    if (!grnLine) {
      discrepancies.push({ itemId: bl.itemId, issue: 'Item not present in GRN' });
      continue;
    }
    const maxBillableQty = grnLine.qty - (grnLine.fulfilledQty || 0);
    if (bl.qty > maxBillableQty) {
      discrepancies.push({ itemId: bl.itemId, issue: `Bill qty (${bl.qty}) exceeds unbilled GRN qty (${maxBillableQty})` });
    }
    const refRate = poLine ? poLine.rate : grnLine.rate;
    const rateDiffPct = refRate > 0 ? Math.abs(bl.rate - refRate) / refRate : 0;
    if (rateDiffPct > 0.05) {
      discrepancies.push({ itemId: bl.itemId, issue: `Rate variance ${(rateDiffPct * 100).toFixed(1)}% exceeds 5% PO/GRN tolerance` });
    }
  }

  return c.json({
    matched: discrepancies.length === 0,
    poNo: po?.docNo || null,
    grnNo: grn.docNo,
    discrepancies,
  });
});

// POST /purchase-ops/documents/:id/convert-to-bill - GRN -> Purchase Bill (clears 1090 accrual & credits Vendor AP 2010)
purchaseOps.post('/documents/:id/convert-to-bill', requirePermission('purchase_bills', 'create'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const grn = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === id && (isAll || d.businessId === reqBizId) && d.docKind === 'grn');
  if (!grn) return c.json({ error: { code: 'NOT_FOUND', message: 'GRN not found' } }, 404);
  assertBranchAccess(c, grn.branchId);
  const businessId = grn.businessId;
  if (grn.status === 'converted' || grn.status === 'cancelled') {
    return c.json({ error: { code: 'ALREADY_BILLED', message: 'GRN already converted to Purchase Bill or cancelled' } }, 400);
  }

  const partyId = body.partyId || grn.partyId;
  const party = memoryStore.parties.find((p) => p.id === partyId && p.businessId === businessId);
  if (!party) return c.json({ error: { code: 'PARTY_NOT_FOUND', message: 'Vendor not found' } }, 404);

  const biz = memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business;
  const bizState = biz.stateCode || '32';
  const partyState = party.gstin ? party.gstin.slice(0, 2) : bizState;
  const isInterstate = partyState !== bizState;
  const overrideLines: Array<{ sourceLineId?: string; grnLineId?: string; itemId: string; qty: number; rate: number }> | undefined =
    Array.isArray(body.lines) ? body.lines : undefined;
  const docDate = body.docDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, docDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${memoryStore.businesses.find((b) => b.id === businessId)?.lockedUntilDate}.` } }, 403);
  }
  const po = grn.sourceDocId ? memoryStore.enterprise.purchaseDocuments.find((p) => p.id === grn.sourceDocId) : null;

  let createdBill!: any;
  try {
    createdBill = await withEntityLock(`purchase_doc:${grn.id}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const lockRes = await client.query(`SELECT status, lines, version FROM purchase_documents WHERE id = $1 AND business_id = $2 FOR UPDATE`, [grn.id, businessId]);
          if (!lockRes.rows[0]) throw Object.assign(new Error('GRN not found'), { status: 404, code: 'NOT_FOUND' });
          if (lockRes.rows[0]) {
            grn.status = lockRes.rows[0].status;
            grn.lines = Array.isArray(lockRes.rows[0].lines) ? lockRes.rows[0].lines : grn.lines;
            grn.version = Number(lockRes.rows[0].version || grn.version);
          }
        }
        if (grn.status === 'converted' || grn.status === 'cancelled') {
          throw Object.assign(new Error('GRN already billed or cancelled'), { status: 400, code: 'ALREADY_BILLED' });
        }

        // ERP-019/020 + FINAL-10 + RC-09: Strict non-negotiable integrity validation BEFORE matching or override confirmation
        if (overrideLines) {
          const seenExplicitIds = new Set<string>();
          for (const ol of overrideLines) {
            const qtyNum = Number(ol.qty);
            const rateNum = Number(ol.rate);
            if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
              throw Object.assign(new Error(`Invalid bill quantity (${ol.qty}) for item ${ol.itemId}`), {
                status: 400,
                code: 'INVALID_QUANTITY',
              });
            }
            if (!Number.isFinite(rateNum) || rateNum < 0) {
              throw Object.assign(new Error(`Invalid bill rate (${ol.rate}) for item ${ol.itemId}`), {
                status: 400,
                code: 'INVALID_RATE',
              });
            }
            if (ol.sourceLineId && ol.grnLineId && ol.sourceLineId !== ol.grnLineId) {
              throw Object.assign(
                new Error(`Conflicting sourceLineId (${ol.sourceLineId}) and grnLineId (${ol.grnLineId})`),
                { status: 400, code: 'CONFLICTING_SOURCE_LINE' }
              );
            }
            const explicitId = ol.sourceLineId || ol.grnLineId;
            if (explicitId) {
              if (seenExplicitIds.has(explicitId)) {
                throw Object.assign(new Error(`Duplicate GRN line override requested for ${explicitId}`), {
                  status: 400,
                  code: 'DUPLICATE_SOURCE_LINE',
                });
              }
              seenExplicitIds.add(explicitId);
              const matchedLine = grn.lines.find((l) => l.id === explicitId);
              if (!matchedLine) {
                throw Object.assign(new Error(`GRN line ${explicitId} does not exist on GRN ${grn.docNo}`), {
                  status: 400,
                  code: 'INVALID_SOURCE_LINE',
                });
              }
              if (ol.itemId && matchedLine.itemId && ol.itemId !== matchedLine.itemId) {
                throw Object.assign(new Error(`Item ID (${ol.itemId}) does not match GRN line ${explicitId}`), {
                  status: 400,
                  code: 'ITEM_LINE_MISMATCH',
                });
              }
              const openQty = Math.max(0, Number(matchedLine.qty || 0) - Number(matchedLine.fulfilledQty || 0));
              if (qtyNum > openQty) {
                throw Object.assign(new Error(`Bill qty (${qtyNum}) exceeds open GRN qty (${openQty}) for ${matchedLine.description}`), {
                  status: 400,
                  code: 'EXCESS_BILL_QTY',
                });
              }
            } else if (ol.itemId) {
              const matchingOpen = grn.lines.filter(
                (l) => l.itemId === ol.itemId && Math.max(0, Number(l.qty || 0) - Number(l.fulfilledQty || 0)) > 0
              );
              if (matchingOpen.length > 1) {
                throw Object.assign(
                  new Error(`Ambiguous item-only override for ${ol.itemId}: multiple open GRN lines exist. Specify sourceLineId.`),
                  { status: 400, code: 'AMBIGUOUS_ITEM_LINE' }
                );
              }
            }
          }
        }
        if (overrideLines && !body.overrideConfirmed) {
          for (const ol of overrideLines) {
            const explicitId = ol.sourceLineId || ol.grnLineId;
            const gl = explicitId
              ? grn.lines.find((l) => l.id === explicitId)
              : grn.lines.find((l) => l.itemId === ol.itemId);
            const pl = gl?.sourceLineId
              ? po?.lines.find((l) => l.id === gl.sourceLineId)
              : po?.lines.find((l) => l.itemId === ol.itemId);
            if (!gl || ol.qty <= 0 || ol.qty > gl.qty - (gl.fulfilledQty || 0)) {
              throw Object.assign(new Error(`Bill qty exceeds received GRN qty for item ${ol.itemId}`), {
                status: 400,
                code: 'THREE_WAY_MATCH_FAILED',
              });
            }
            const refRate = pl ? pl.rate : gl.rate;
            if (refRate > 0 && Math.abs(ol.rate - refRate) / refRate > 0.05) {
              throw Object.assign(new Error(`Bill rate deviates >5% from PO/GRN rate for item ${ol.itemId}`), {
                status: 400,
                code: 'THREE_WAY_MATCH_FAILED',
              });
            }
          }
        }

        // CA-03: Lock & reload authoritative stock_qty and avg_cost for all GRN item lines before price-variance calc
        const billItemIds = Array.from(new Set(grn.lines.map((l) => l.itemId).filter(Boolean) as string[])).sort();
        const dbItemLockMap = new Map<string, { stockQty: number; avgCost: number; purchasePrice: number; trackStock: boolean }>();
        if (client && billItemIds.length > 0) {
          const itLockRes = await client.query(
            `SELECT id, stock_qty, avg_cost, purchase_price, track_stock
             FROM items WHERE id = ANY($1::uuid[]) AND business_id = $2 ORDER BY id FOR UPDATE`,
            [billItemIds, businessId]
          );
          for (const ir of itLockRes.rows) {
            dbItemLockMap.set(ir.id, {
              stockQty: Number(ir.stock_qty || 0),
              avgCost: Number(ir.avg_cost ?? ir.purchase_price ?? 0),
              purchasePrice: Number(ir.purchase_price || 0),
              trackStock: Boolean(ir.track_stock),
            });
          }
        }

        const consumedOverrideIdx = new Set<number>();
        const billLines: any[] = [];
        const pendingPriceAdjustments: Array<{
          grnLineId: string;
          itemId: string;
          origValue: number;
          billedValue: number;
          invVariance: number;
          expenseVariance: number;
          qtyAtBilling: number;
          billedQty: number;
        }> = [];
        // Use actual posted bills, including those written by another API instance.
        // For older rows without allocation metadata, recover the receipt value
        // from the price adjustment, or the net line value for unchanged prices.
        const prior = client ? priorGrnAccruals((await client.query(
          `SELECT d.id AS bill, dl.source_line_id AS source, dl.qty,
                  COALESCE((to_jsonb(dl)->>'allocated_accrual')::bigint, p.orig_value,
                           dl.line_total - dl.cgst - dl.sgst - dl.igst) AS amount,
                  (SELECT SUM(jl.debit - jl.credit) FROM journal_lines jl
                     JOIN accounts a ON a.id = jl.account_id
                    WHERE jl.entry_id = d.entry_id AND a.business_id = d.business_id AND a.code = '1090') AS cleared
             FROM documents d JOIN document_lines dl ON dl.document_id = d.id
             LEFT JOIN purchase_price_adjustments p ON p.business_id = d.business_id
               AND p.document_id = d.id AND p.grn_line_id = dl.source_line_id AND p.reversed_at IS NULL
            WHERE d.business_id = $1 AND d.source_doc_id = $2
              AND d.doc_type = 'purchase_bill' AND d.status = 'posted'`,
          [businessId, grn.id]
        )).rows.map(r => ({
          bill: r.bill, source: r.source, qty: Number(r.qty), amount: Number(r.amount),
          cleared: r.cleared == null ? NaN : Number(r.cleared),
        }))) : priorGrnAccruals(memoryStore.documents
          .filter(d => d.businessId === businessId && d.docType === 'purchase_bill' &&
            d.status === 'posted' && d.sourceDocId === grn.id)
          .flatMap(d => {
            const account = memoryStore.accounts.find(a => a.businessId === businessId && a.code === '1090');
            const cleared = memoryStore.journalEntries.find(j => j.id === d.entryId)?.lines
              .filter(j => j.accountId === account?.id).reduce((sum, j) => sum + j.debit - j.credit, 0);
            return d.lines.map(l => ({
              bill: d.id, source: l.sourceLineId || '', qty: l.qty, cleared: cleared ?? NaN,
              amount: l.allocatedAccrual ?? (l.lineTotal - l.cgst - l.sgst - l.igst),
            }));
          }));
        let accrualClearTotal = 0;
        let invVariance = 0;
        let expenseVariance = 0;
        const soldCosts: Array<PurchaseCostAllocationEntry & { itemId: string; id: string }> = [];

        for (const l of grn.lines) {
          const openQty = Math.max(0, Number(l.qty || 0) - Number(l.fulfilledQty || 0));
          if (openQty <= 0) continue;

          let ovIdx = -1;
          if (overrideLines) {
            // ERP-F06: Match explicit sourceLineId/grnLineId strictly; only allow itemId fallback when NO explicit line ID is provided
            ovIdx = overrideLines.findIndex(
              (o, i) => !consumedOverrideIdx.has(i) && (o.sourceLineId === l.id || o.grnLineId === l.id)
            );
            if (ovIdx === -1) {
              ovIdx = overrideLines.findIndex(
                (o, i) => !consumedOverrideIdx.has(i) && !o.sourceLineId && !o.grnLineId && o.itemId === l.itemId
              );
            }
            if (ovIdx === -1) continue;
            consumedOverrideIdx.add(ovIdx);
          }

          const ov = ovIdx !== -1 ? overrideLines![ovIdx] : undefined;
          const qty = ov ? Number(ov.qty) : openQty;
          if (qty <= 0) continue;
          if (qty > openQty) {
            throw Object.assign(new Error(`Bill qty (${qty}) exceeds open GRN qty (${openQty}) for ${l.description}`), {
              status: 400,
              code: 'EXCESS_BILL_QTY',
            });
          }

          const rate = ov ? Number(ov.rate) : l.rate;
          // FINAL-01 & STAB-04: Exact cumulative accrual allocation so partial discounted bills clear
          // Account 1090 to EXACTLY zero (handles non-sequential voids & rebills without rounding residuals).
          const prevQty = Number(l.fulfilledQty || 0);
          const nextQty = Number((prevQty + qty).toFixed(4));
          const isFinalQty = Math.abs(nextQty - Number(l.qty)) <= 0.0001;
          const origLineTotalAccrual = grnLineNetValue(l, Number(l.qty));

          const previous = prior.get(l.id) ?? { qty: 0, amount: 0 };
          if (Math.abs(previous.qty - prevQty) > 0.0001) throw accrualMismatch();
          const remaining = origLineTotalAccrual - previous.amount;
          if (remaining < 0) throw accrualMismatch();
          const lineAccrual = isFinalQty ? remaining
            : Math.min(remaining, grnLineNetValue(l, nextQty) - grnLineNetValue(l, prevQty));

          const lineGross = Math.round(qty * rate);
          const lineDiscPct = ov ? 0 : Number(l.discountPercent || 0);
          const lineBilled = ov ? Math.round(qty * rate) : lineAccrual;
          const lineDisc = ov ? 0 : Math.max(0, lineGross - lineBilled);
          const taxCalc = calculateLineTax({
            taxableAmount: BigInt(lineBilled),
            gstRate: l.gstRate || 0,
            isInterState: isInterstate,
          });
          billLines.push({
            id: crypto.randomUUID(),
            sourceLineId: l.id,
            allocatedAccrual: lineAccrual,
            itemId: l.itemId,
            description: l.description,
            hsnSac: l.hsnSac || null,
            unit: l.unit || 'PCS',
            qty,
            rate,
            discount: lineDisc,
            discountPercent: lineDiscPct,
            gstRate: l.gstRate || 0,
            cgst: Number(taxCalc.cgst),
            sgst: Number(taxCalc.sgst),
            igst: Number(taxCalc.igst),
            lineTotal: Number(taxCalc.lineTotal),
          });

          accrualClearTotal += lineAccrual;
          const lineVar = lineBilled - lineAccrual;
          if (lineVar !== 0) {
            const it = l.itemId ? memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId) : null;
            const dbIt = it ? dbItemLockMap.get(it.id) : undefined;
            const authStockQty = dbIt ? dbIt.stockQty : Number(it?.stockQty || 0);
            const authAvgCost = dbIt ? dbIt.avgCost : Number(it?.avgCost ?? it?.purchasePrice ?? l.rate);
            const isTracked = dbIt ? dbIt.trackStock : Boolean(it?.trackStock);
            if (it && isTracked) {
              // Only the server-recorded receipt can establish which outbound movements
              // consumed this GRN before billing. Preserve legacy split for older receipts.
              const receiptId = (l as typeof l & { receiptMovementId?: string }).receiptMovementId;
              let invPart = Math.round(lineVar * Math.min(1, Math.max(0, authStockQty) / qty));
              if (client && receiptId) {
                const receipt = await client.query(
                  `SELECT balance_after, created_at FROM stock_movements
                   WHERE id=$1 AND business_id=$2 AND item_id=$3 AND qty_delta > 0`, [receiptId, businessId, it.id]);
                if (!receipt.rows.length) throw Object.assign(new Error('Missing GRN receipt movement'), {status: 409, code: 'MISSING_GRN_MOVEMENT'});
                const history = await client.query(
                  `SELECT id, movement_type, qty_delta, document_id FROM stock_movements
                   WHERE business_id=$1 AND item_id=$2 AND created_at > $3 ORDER BY created_at, id`,
                  [businessId, it.id, receipt.rows[0].created_at]);
                const correction = computeDetailedPurchaseCorrection({
                  oldValue: lineAccrual, newValue: lineBilled, currentStockQty: authStockQty,
                  qtyAtPurchase: Number(receipt.rows[0].balance_after), currentAvgCost: authAvgCost,
                  billDocId: grn.id,
                  movements: history.rows.map((r: any) => ({ id: r.id, movementType: r.movement_type,
                    qtyDelta: Number(r.qty_delta), documentId: r.document_id })),
                });
                invPart = correction.invDelta;
                for (const part of correction.allocations) {
                  soldCosts.push({ ...part, itemId: it.id, id: crypto.randomUUID() });
                }
              } else {
                expenseVariance += lineVar - invPart;
              }
              const expPart = lineVar - invPart;
              invVariance += invPart;
              if (authStockQty > 0 && invPart !== 0) {
                const nextAvgCost = Math.max(0, Math.round(authAvgCost + invPart / authStockQty));
                it.stockQty = authStockQty;
                it.avgCost = nextAvgCost;
                if (dbIt) dbIt.avgCost = nextAvgCost;
                if (client) it.version = await updateItemAvgCostOnlyRel(client, it.id, businessId, nextAvgCost);
              }
              pendingPriceAdjustments.push({
                grnLineId: l.id,
                itemId: it.id,
                origValue: lineAccrual,
                billedValue: lineBilled,
                invVariance: invPart,
                expenseVariance: expPart,
                qtyAtBilling: authStockQty,
                billedQty: qty,
              });
            } else {
              expenseVariance += lineVar;
            }
          }
        }

        // FINAL-10: Require every submitted override line to have been consumed exactly once
        if (overrideLines && consumedOverrideIdx.size !== overrideLines.length) {
          throw Object.assign(
            new Error('One or more requested GRN override lines could not be matched to an open GRN line.'),
            { status: 400, code: 'INVALID_SOURCE_LINE' }
          );
        }

        if (billLines.length === 0) {
          throw Object.assign(new Error('No unbilled GRN lines remain'), { status: 400, code: 'NOTHING_TO_BILL' });
        }

        const subtotal = billLines.reduce((s, l) => s + Math.round(l.qty * l.rate) - Number(l.discount || 0), 0);
        const cgstTotal = billLines.reduce((s, l) => s + l.cgst, 0);
        const sgstTotal = billLines.reduce((s, l) => s + l.sgst, 0);
        const igstTotal = billLines.reduce((s, l) => s + l.igst, 0);
        const taxTotal = cgstTotal + sgstTotal + igstTotal;
        const roRes = calculateRoundOff(BigInt(subtotal + taxTotal));
        const roundOff = Number(roRes.roundOff);
        const grandTotal = Number(roRes.finalTotal);

        const fy = memoryStore.getCompanyFinancialYear(businessId, docDate);
        const seqNo = client ? await allocateNextDocNoRel(client, businessId, 'purchase_bill', fy) : 0;
        const docNo = client
          ? memoryStore.formatDocNo('purchase_bill', fy, seqNo)
          : memoryStore.getNextDocNo('purchase_bill', fy, businessId);
        if (client) memoryStore.docCounters[`${businessId}_purchase_bill_${fy}`] = seqNo;

        const newBill: any = {
          id: crypto.randomUUID(),
          businessId,
          branchId: grn.branchId || null,
          sourceDocId: grn.id,
          sourceDocKind: 'purchase_document',
          docType: 'purchase_bill' as const,
          docNo,
          docDate,
          partyId: party.id,
          placeOfSupply: partyState,
          status: 'posted' as const,
          subtotal,
          taxTotal,
          roundOff,
          total: grandTotal,
          paidAmount: 0,
          warehouseId: grn.warehouseId || getOrCreateDefaultWarehouse(businessId).id,
          version: 1,
          lines: billLines,
        };

        const accrualAcc = await ensureSystemAccount(businessId, '1090', 'Unbilled GRN Accrual', 'liability', client);
        const apAcc = await ensureSystemAccount(businessId, '2010', 'Accounts Payable (Sundry Creditors)', 'liability', client);
        const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
        const cogsAcc = await ensureSystemAccount(businessId, '5060', 'Cost of Goods Sold (COGS)', 'expense', client);
        const inCgst = await ensureSystemAccount(businessId, '1050', 'Input CGST', 'asset', client);
        const inSgst = await ensureSystemAccount(businessId, '1051', 'Input SGST', 'asset', client);
        const inIgst = await ensureSystemAccount(businessId, '1052', 'Input IGST', 'asset', client);

        const jeLines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [
          { accountId: accrualAcc.id, partyId: party.id, debit: accrualClearTotal, credit: 0 },
          { accountId: apAcc.id, partyId: party.id, debit: 0, credit: grandTotal },
        ];
        if (invVariance > 0) jeLines.push({ accountId: invAcc.id, debit: invVariance, credit: 0 });
        else if (invVariance < 0) jeLines.push({ accountId: invAcc.id, debit: 0, credit: Math.abs(invVariance) });
        if (expenseVariance > 0) jeLines.push({ accountId: cogsAcc.id, debit: expenseVariance, credit: 0 });
        else if (expenseVariance < 0) jeLines.push({ accountId: cogsAcc.id, debit: 0, credit: Math.abs(expenseVariance) });
        for (const part of soldCosts) {
          const account = part.expenseAccountCode === '5060' ? cogsAcc
            : await ensureSystemAccount(businessId, '5070', 'Inventory Adjustment / Shrinkage', 'expense', client);
          const line = { id: part.id, accountId: account.id, debit: Math.max(0, part.amountPaise), credit: Math.max(0, -part.amountPaise) };
          jeLines.push(line);
        }
        if (cgstTotal > 0) jeLines.push({ accountId: inCgst.id, debit: cgstTotal, credit: 0 });
        if (sgstTotal > 0) jeLines.push({ accountId: inSgst.id, debit: sgstTotal, credit: 0 });
        if (igstTotal > 0) jeLines.push({ accountId: inIgst.id, debit: igstTotal, credit: 0 });
        if (roundOff !== 0) {
          const roAcc = await ensureSystemAccount(businessId, '5050', 'Round Off Expense / Adjustment', 'expense', client);
          jeLines.push({ accountId: roAcc.id, debit: roundOff > 0 ? roundOff : 0, credit: roundOff < 0 ? Math.abs(roundOff) : 0 });
        }

        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: docDate,
          narration: `Purchase Bill ${docNo} clearing GRN ${grn.docNo}`,
          sourceType: 'purchase_bill',
          sourceId: newBill.id,
          createdBy: user.id,
          lines: jeLines,
        });
        newBill.entryId = je.id;
        memoryStore.documents.push(newBill);
        if (client) {
          await insertJournalEntryRel(client, je);
          await upsertDocumentRel(client, newBill);
          for (const part of soldCosts) {
            await client.query(
              `INSERT INTO purchase_cost_allocations
               (id,business_id,purchase_doc_id,item_id,outbound_doc_id,outbound_movement_id,
                outbound_movement_type,expense_account_code,allocated_paise,created_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
              [part.id, businessId, newBill.id, part.itemId, part.outboundDocId, part.outboundMovementId,
               part.movementType, part.expenseAccountCode, part.amountPaise, user.id]);
          }
          // FA-02: Persist authoritative GRN-to-bill valuation adjustments for accurate reversal on void
          for (const adj of pendingPriceAdjustments) {
            await insertPurchasePriceAdjustmentRel(client, {
              businessId,
              documentId: newBill.id,
              grnId: grn.id,
              grnLineId: adj.grnLineId,
              itemId: adj.itemId,
              origValue: adj.origValue,
              billedValue: adj.billedValue,
              invVariance: adj.invVariance,
              expenseVariance: adj.expenseVariance,
              qtyAtBilling: adj.qtyAtBilling,
              billedQty: adj.billedQty,
              journalId: je.id,
            });
          }
        }

        grn.lines.forEach((l) => {
          const matched = billLines.find((b) => b.sourceLineId === l.id || (!b.sourceLineId && b.itemId === l.itemId));
          if (matched) l.fulfilledQty = (l.fulfilledQty || 0) + matched.qty;
        });
        grn.status = grn.lines.every((l) => (l.fulfilledQty || 0) >= l.qty) ? 'converted' : 'partially_converted';
        grn.version += 1;
        if (client) await upsertPurchaseDocRel(client, grn);

        recordAuditLog({ businessId, userId: user.id, action: 'GRN_CONVERTED_TO_BILL', entity: 'documents', entityId: newBill.id, details: { grnNo: grn.docNo, billNo: docNo }, client });
        return newBill;
      })
    );
  } catch (err: any) {
    if (err?.status) {
      return c.json({ error: { code: err.code || 'GRN_BILL_ERROR', message: err.message } }, err.status);
    }
    throw err;
  }

  return c.json({ bill: createdBill, grn }, 201);
});

// GET /purchase-ops/landed-cost - List separate landed cost adjustment records
purchaseOps.get('/landed-cost', requireAnyPermission([['purchase_orders', 'view'], ['reports', 'view']]), (c) => {
  const adjustments = filterByTenantAndBranch(memoryStore.enterprise.landedCostAdjustments, c);
  return c.json({ adjustments });
});

// POST /purchase-ops/documents/:id/landed-cost - Immutable Landed Cost Adjustment (Inventory 1060 vs COGS 5060 GL split)
purchaseOps.post('/documents/:id/landed-cost', requirePermission('purchase_orders', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const amount = Math.round(Number(body.amount || 0));
  if (amount <= 0) return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Landed cost must be > 0' } }, 400);
  const doc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === id && (isAll || d.businessId === reqBizId));
  if (!doc) return c.json({ error: { code: 'NOT_FOUND', message: 'Purchase document not found' } }, 404);
  assertBranchAccess(c, doc.branchId);
  if (doc.status === 'cancelled') return c.json({ error: { code: 'INVALID_STATUS', message: 'Cannot apply landed cost to a cancelled document' } }, 400);
  if (!doc.lines || doc.lines.length === 0) return c.json({ error: { code: 'EMPTY_LINES', message: 'Document has no lines' } }, 400);

  const businessId = doc.businessId;
  const adjustmentDate = body.adjustmentDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, adjustmentDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${memoryStore.businesses.find((b) => b.id === businessId)?.lockedUntilDate}.` } }, 403);
  }
  const basis = (['value', 'qty', 'weight'].includes(body.allocationBasis) ? body.allocationBasis : 'value') as 'value' | 'qty' | 'weight';

  const weights = doc.lines.map((l) => {
    if (basis === 'qty') return Math.max(0, Number(l.qty || 0));
    if (basis === 'weight') {
      const it = memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId);
      return Math.max(0, Number(l.qty || 0) * Number(it?.unitWeightKg || 1));
    }
    return Math.max(0, Number(l.qty || 0) * Number(l.rate || 0));
  });
  const totalWeight = weights.reduce((s, w) => s + w, 0) || doc.lines.length;

  const { adjustment, journalEntry } = await memoryStore.runAtomic(async (client) => {
    const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
    const cogsAcc = await ensureSystemAccount(businessId, '5060', 'Cost of Goods Sold (COGS)', 'expense', client);
    const payableAcc = body.payableAccountId
      ? memoryStore.accounts.find((a) => a.id === body.payableAccountId && a.businessId === businessId)
      : await ensureSystemAccount(businessId, '2055', 'Freight & Landed Cost Payable', 'liability', client);
    if (!payableAcc) {
      throw Object.assign(new Error('Selected payableAccountId does not belong to this business'), { status: 400, code: 'ACCOUNT_NOT_FOUND' });
    }

    // CA-03: Lock affected items in sorted order inside PostgreSQL & reload authoritative stock_qty/avg_cost
    const lcItemIds = Array.from(new Set(doc.lines.map((l) => l.itemId).filter(Boolean) as string[])).sort();
    const lcItemMap = new Map<string, { stockQty: number; avgCost: number; purchasePrice: number; trackStock: boolean }>();
    if (client && lcItemIds.length > 0) {
      const itRes = await client.query(
        `SELECT id, stock_qty, avg_cost, purchase_price, track_stock
         FROM items WHERE id = ANY($1::uuid[]) AND business_id = $2 ORDER BY id FOR UPDATE`,
        [lcItemIds, businessId]
      );
      for (const ir of itRes.rows) {
        lcItemMap.set(ir.id, {
          stockQty: Number(ir.stock_qty || 0),
          avgCost: Number(ir.avg_cost ?? ir.purchase_price ?? 0),
          purchasePrice: Number(ir.purchase_price || 0),
          trackStock: Boolean(ir.track_stock),
        });
      }
      await client.query(
        `SELECT id FROM item_batches WHERE business_id = $1 AND item_id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
        [businessId, lcItemIds]
      );
    }

    let remainingToAllocate = amount;
    let totalInventoryAmount = 0;
    let totalCogsAmount = 0;

    const allocations: LandedCostAdjustment['allocations'] = [];
    for (let idx = 0; idx < doc.lines.length; idx++) {
      const l = doc.lines[idx];
      const isLast = idx === doc.lines.length - 1;
      const w = weights.reduce((s, x) => s + x, 0) > 0 ? weights[idx] : 1;
      const share = isLast ? remainingToAllocate : Math.round((amount * w) / totalWeight);
      remainingToAllocate -= share;

      const item = memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId);
      const dbIt = item ? lcItemMap.get(item.id) : undefined;
      const authStock = dbIt ? dbIt.stockQty : Number(item?.stockQty || 0);
      const authAvg = dbIt ? dbIt.avgCost : Number(item?.avgCost ?? item?.purchasePrice ?? 0);
      const isTracked = dbIt ? dbIt.trackStock : Boolean(item?.trackStock);

      const lineQty = Math.max(0.0001, Number(l.qty || 0));
      const whBatches = memoryStore.enterprise.itemBatches.filter(
        (b) => b.businessId === businessId && b.itemId === l.itemId && (!doc.warehouseId || b.warehouseId === doc.warehouseId) && !b.isQuarantined && Number(b.qty || 0) - Number(b.reservedQty || 0) > 0
      );
      const whBatchAvail = whBatches.reduce((s, b) => s + Math.max(0, Number(b.qty || 0) - Number(b.reservedQty || 0)), 0);
      const rawInStock = whBatches.length > 0 ? Math.min(whBatchAvail, authStock) : authStock;
      const qtyInStockAtPosting = item && isTracked ? Math.min(lineQty, Math.max(0, rawInStock)) : 0;
      const inStockRatio = item && isTracked ? Math.min(1, qtyInStockAtPosting / lineQty) : 0;
      const inventoryPortion = Math.round(share * inStockRatio);
      const cogsPortion = share - inventoryPortion;
      totalInventoryAmount += inventoryPortion;
      totalCogsAmount += cogsPortion;

      if (item && inventoryPortion > 0 && authStock > 0) {
        const currentStockVal = authAvg * authStock;
        const nextAvgCost = Math.round((currentStockVal + inventoryPortion) / authStock);
        item.stockQty = authStock;
        item.avgCost = nextAvgCost;
        if (dbIt) dbIt.avgCost = nextAvgCost;
        if (client) {
          item.version = await updateItemAvgCostOnlyRel(client, item.id, businessId, nextAvgCost);
        }
      }

      allocations.push({
        itemId: l.itemId || '',
        description: l.description,
        allocatedAmount: share,
        inventoryPortion,
        cogsPortion,
        qtyInStockAtPosting: Number(qtyInStockAtPosting.toFixed(4)),
      });
    }

    const jeLines: Array<{ accountId: string; debit: number; credit: number }> = [];
    if (totalInventoryAmount > 0) jeLines.push({ accountId: invAcc.id, debit: totalInventoryAmount, credit: 0 });
    if (totalCogsAmount > 0) jeLines.push({ accountId: cogsAcc.id, debit: totalCogsAmount, credit: 0 });
    jeLines.push({ accountId: payableAcc.id, debit: 0, credit: amount });

    const adjId = crypto.randomUUID();
    const je = memoryStore.createJournalEntry({
      businessId,
      entryDate: adjustmentDate,
      narration: `Landed Cost Allocation (${basis}) for ${doc.docNo}`,
      sourceType: 'landed_cost',
      sourceId: adjId,
      createdBy: user.id,
      lines: jeLines,
    });
    if (client) await insertJournalEntryRel(client, je);

    const adj: LandedCostAdjustment = {
      id: adjId,
      businessId,
      branchId: doc.branchId || null,
      sourceDocType: doc.docKind,
      sourceDocId: doc.id,
      adjustmentDate,
      allocationBasis: basis,
      payableAccountId: payableAcc.id,
      totalAmount: amount,
      inventoryAmount: totalInventoryAmount,
      cogsAmount: totalCogsAmount,
      allocations,
      journalId: je.id,
      reversalJournalId: null,
      status: 'posted',
      createdBy: user.id,
      createdAt: new Date().toISOString(),
    };
    memoryStore.enterprise.landedCostAdjustments.push(adj);
    if (client) await upsertLandedCostAdjustmentRel(client, adj);

    // Track landedCostTotal without altering historical line rates/subtotals
    doc.landedCostTotal = Number(doc.landedCostTotal || 0) + amount;
    doc.version += 1;
    if (client) await upsertPurchaseDocRel(client, doc);

    recordAuditLog({
      businessId,
      userId: user.id,
      action: 'LANDED_COST_ALLOCATED',
      entity: 'landed_cost_adjustments',
      entityId: adj.id,
      details: { sourceDocNo: doc.docNo, amount, inventoryAmount: totalInventoryAmount, cogsAmount: totalCogsAmount, basis },
      client,
    });
    return { adjustment: adj, journalEntry: je };
  });

  return c.json({ adjustment, document: doc, journalEntry });
});

purchaseOps.post('/landed-cost/:adjId/reverse', requirePermission('purchase_orders', 'edit'), async (c) => {
  const adjId = c.req.param('adjId');
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const adj = memoryStore.enterprise.landedCostAdjustments.find((a) => a.id === adjId && (isAll || a.businessId === reqBizId));
  if (!adj) return c.json({ error: { code: 'NOT_FOUND', message: 'Landed cost adjustment not found' } }, 404);
  assertBranchAccess(c, adj.branchId);
  const reversalDate = body.reversalDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(adj.businessId, reversalDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${memoryStore.businesses.find((b) => b.id === adj.businessId)?.lockedUntilDate}.` } }, 403);
  }
  if (adj.status === 'reversed') return c.json({ error: { code: 'ALREADY_REVERSED', message: 'Landed cost adjustment already reversed' } }, 400);

  let reversalEntry: any = null;
  try {
    reversalEntry = await withEntityLock(`landed_cost:${adj.id}`, async () =>
      memoryStore.runIsolatedTx(async (client, onCommit) => {
        if (client) {
          const lockRes = await client.query(`SELECT id, status FROM landed_cost_adjustments WHERE id = $1 AND business_id = $2 FOR UPDATE`, [adj.id, adj.businessId]);
          if (lockRes.rows[0]?.status === 'reversed') {
            throw Object.assign(new Error('Landed cost adjustment already reversed'), { statusCode: 409, code: 'ALREADY_REVERSED' });
          }
        }
        if (adj.status === 'reversed') {
          throw Object.assign(new Error('Landed cost adjustment already reversed'), { statusCode: 409, code: 'ALREADY_REVERSED' });
        }

        const invAcc = await ensureSystemAccount(adj.businessId, '1060', 'Inventory Asset', 'asset', client);
        const cogsAcc = await ensureSystemAccount(adj.businessId, '5060', 'Cost of Goods Sold (COGS)', 'expense', client);
        const payableAcc =
          memoryStore.accounts.find((a) => a.id === adj.payableAccountId && a.businessId === adj.businessId) ||
          (await ensureSystemAccount(adj.businessId, '2055', 'Freight & Landed Cost Payable', 'liability', client));

        const allocItemIds = Array.from(
          new Set((adj.allocations || []).map((al: any) => al.itemId).filter(Boolean))
        ).sort() as string[];
        const dbItemState = new Map<string, { stockQty: number; avgCost: number; purchasePrice: number }>();
        if (client && allocItemIds.length > 0) {
          const itRes = await client.query(
            `SELECT id, stock_qty, avg_cost, purchase_price FROM items WHERE id = ANY($1::uuid[]) AND business_id = $2 ORDER BY id FOR UPDATE`,
            [allocItemIds, adj.businessId]
          );
          for (const r of itRes.rows) {
            dbItemState.set(r.id, {
              stockQty: Number(r.stock_qty || 0),
              avgCost: Number(r.avg_cost ?? r.purchase_price ?? 0),
              purchasePrice: Number(r.purchase_price || 0),
            });
          }
        }

        let totalInvReversed = 0;
        let totalCogsReversed = 0;
        const itemUpdates: Array<{ item: any; nextAvgCost: number }> = [];

        for (const alloc of adj.allocations || []) {
          const origInv = Number(alloc.inventoryPortion || 0);
          const origCogs = Number(alloc.cogsPortion || 0);
          const item = alloc.itemId ? memoryStore.items.find((i) => i.id === alloc.itemId && i.businessId === adj.businessId) : null;
          const dbSt = item ? dbItemState.get(item.id) : undefined;
          const currentStock = Math.max(0, dbSt ? dbSt.stockQty : Number(item?.stockQty || 0));
          const curAvg = dbSt ? dbSt.avgCost : Number(item?.avgCost ?? item?.purchasePrice ?? 0);
          const origQtyInStock = Number(alloc.qtyInStockAtPosting ?? currentStock);
          const stillInStockRatio =
            item && item.trackStock && origInv > 0 && origQtyInStock > 0 ? Math.min(1, currentStock / origQtyInStock) : 0;
          const invRev = origInv > 0 ? Math.round(origInv * stillInStockRatio) : 0;
          const soldAfterPostingCogsRev = origInv - invRev;
          totalInvReversed += invRev;
          totalCogsReversed += origCogs + soldAfterPostingCogsRev;

          if (item && invRev > 0 && currentStock > 0) {
            const curStockVal = curAvg * currentStock;
            const nextAvgCost = Math.max(0, Math.round((curStockVal - invRev) / currentStock));
            itemUpdates.push({ item, nextAvgCost });
            if (client) {
              item.version = await updateItemAvgCostOnlyRel(client, item.id, adj.businessId, nextAvgCost);
            }
          }
        }

        // Preserve exact total amount reconciliation if rounding left a minor difference
        const computedTotal = totalInvReversed + totalCogsReversed;
        if (computedTotal !== adj.totalAmount) {
          totalCogsReversed += adj.totalAmount - computedTotal;
        }

        const origJe = adj.journalId ? memoryStore.journalEntries.find((j) => j.id === adj.journalId) : null;
        if (client && origJe) {
          const jeLock = await client.query(`SELECT id, is_reversed FROM journal_entries WHERE id = $1 AND business_id = $2 FOR UPDATE`, [origJe.id, adj.businessId]);
          if (jeLock.rows[0]?.is_reversed) {
            throw Object.assign(new Error('Landed cost journal already reversed'), { statusCode: 409, code: 'ALREADY_REVERSED' });
          }
        }

        const revLines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [
          { accountId: payableAcc.id, debit: adj.totalAmount, credit: 0 },
        ];
        if (totalInvReversed > 0) revLines.push({ accountId: invAcc.id, debit: 0, credit: totalInvReversed });
        if (totalCogsReversed > 0) revLines.push({ accountId: cogsAcc.id, debit: 0, credit: totalCogsReversed });

        const rev = memoryStore.createJournalEntry(
          {
            businessId: adj.businessId,
            entryDate: reversalDate,
            narration: `Reversal of Landed Cost ${adj.id}`,
            sourceType: 'landed_cost_reversal',
            sourceId: adj.id,
            createdBy: user.id,
            lines: revLines,
          },
          true
        );
        const voidedAtIso = new Date().toISOString();
        if (origJe) {
          (rev as any).reversalOf = origJe.id;
        }
        // CR-02: Insert reversal journal FIRST before updating origJe.reversed_by_entry_id FK
        if (client) await insertJournalEntryRel(client, rev);
        if (origJe && client) {
          await client.query(
            `UPDATE journal_entries SET is_reversed = true, reversed_by_entry_id = $1, voided_at = $2 WHERE id = $3 AND business_id = $4`,
            [rev.id, voidedAtIso, origJe.id, adj.businessId]
          );
        }

        const nextAdj = { ...adj, status: 'reversed' as const, reversalJournalId: rev.id };
        if (client) await upsertLandedCostAdjustmentRel(client, nextAdj);
        const srcDoc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === adj.sourceDocId);
        const nextLandedTotal = srcDoc ? Math.max(0, Number(srcDoc.landedCostTotal || 0) - adj.totalAmount) : 0;
        const nextDocVer = srcDoc ? Number(srcDoc.version || 0) + 1 : 0;
        if (srcDoc && client) {
          await upsertPurchaseDocRel(client, { ...srcDoc, landedCostTotal: nextLandedTotal, version: nextDocVer });
        }
        recordAuditLog({
          businessId: adj.businessId,
          userId: user.id,
          action: 'LANDED_COST_REVERSED',
          entity: 'landed_cost_adjustments',
          entityId: adj.id,
          details: { totalAmount: adj.totalAmount, inventoryReversed: totalInvReversed, cogsReversed: totalCogsReversed },
          client,
        });

        onCommit(() => {
          for (const upd of itemUpdates) {
            upd.item.avgCost = upd.nextAvgCost;
          }
          memoryStore.journalEntries.push(rev);
          if (origJe) {
            (origJe as any).isReversed = true;
            (origJe as any).reversedByEntryId = rev.id;
            (origJe as any).voidedAt = voidedAtIso;
          }
          adj.status = 'reversed';
          adj.reversalJournalId = rev.id;
          if (srcDoc) {
            srcDoc.landedCostTotal = nextLandedTotal;
            srcDoc.version = nextDocVer;
          }
        });
        return rev;
      })
    );
  } catch (err: any) {
    if (err?.statusCode === 409) return c.json({ error: { code: err.code || 'CONFLICT', message: err.message } }, 409);
    throw err;
  }

  return c.json({ adjustment: adj, reversalEntry });
});

// GET /purchase-ops/pending-pos
purchaseOps.get('/pending-pos', requireAnyPermission([['purchase_orders', 'view'], ['reports', 'view']]), (c) => {
  const pos = filterByTenantAndBranch(memoryStore.enterprise.purchaseDocuments, c).filter(
    (d) => d.docKind === 'purchase_order' && d.status !== 'converted' && d.status !== 'cancelled'
  );
  const rows = pos.map((po) => {
    const orderedQty = po.lines.reduce((s, l) => s + l.qty, 0);
    const receivedQty = po.lines.reduce((s, l) => s + (l.fulfilledQty || 0), 0);
    return {
      id: po.id,
      docNo: po.docNo,
      docDate: po.docDate,
      vendorName: po.partyId ? (memoryStore.parties.find((p) => p.id === po.partyId)?.name || 'Vendor') : 'Unassigned',
      orderedQty,
      receivedQty,
      pendingQty: Math.max(0, orderedQty - receivedQty),
      total: po.total,
      status: po.status,
    };
  });
  return c.json({ rows });
});

// GET /purchase-ops/supplier-price-history
purchaseOps.get('/supplier-price-history', requireAnyPermission([['purchase_orders', 'view'], ['reports', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const itemIdFilter = c.req.query('itemId');
  const rows: Array<{ date: string; docNo: string; vendorName: string; itemId: string; itemName: string; rate: number; qty: number }> = [];

  for (const bill of memoryStore.documents.filter((d) => (isAll || d.businessId === businessId) && d.docType === 'purchase_bill' && d.status !== 'void')) {
    const vName = memoryStore.parties.find((p) => p.id === bill.partyId)?.name || 'Vendor';
    for (const l of bill.lines || []) {
      if (itemIdFilter && l.itemId !== itemIdFilter) continue;
      rows.push({ date: bill.docDate, docNo: bill.docNo, vendorName: vName, itemId: l.itemId || '', itemName: l.description, rate: l.rate, qty: l.qty });
    }
  }
  for (const pd of memoryStore.enterprise.purchaseDocuments.filter((d) => (isAll || d.businessId === businessId) && (d.docKind === 'purchase_order' || d.docKind === 'grn'))) {
    const vName = pd.partyId ? (memoryStore.parties.find((p) => p.id === pd.partyId)?.name || 'Vendor') : 'Vendor';
    for (const l of pd.lines) {
      if (itemIdFilter && l.itemId !== itemIdFilter) continue;
      rows.push({ date: pd.docDate, docNo: pd.docNo, vendorName: vName, itemId: l.itemId || '', itemName: l.description, rate: l.rate, qty: l.qty });
    }
  }
  rows.sort((a, b) => b.date.localeCompare(a.date));
  return c.json({ history: rows });
});

export { purchaseOps as purchaseOpsRoutes };
