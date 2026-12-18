import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  PurchaseDocument,
  PurchaseDocKind,
  LandedCostAdjustment,
  calculateLineTax,
  calculateRoundOff,
} from '@bizledger/shared';
import { upsertPurchaseDocRel, upsertApprovalRequestRel, upsertLandedCostAdjustmentRel } from '../db-enterprise';
import { upsertDocumentRel, insertJournalEntryRel, allocateNextDocNoRel, upsertItemRel } from '../db-relational';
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

const purchaseOps = new Hono<AppContext>();
purchaseOps.use('/*', authMiddleware);

const PO_PREFIX: Record<PurchaseDocKind, string> = {
  requisition: 'PR',
  rfq: 'RFQ',
  purchase_order: 'PO',
  grn: 'GRN',
};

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

    const resolvedLines = rawLines.map((l: any) => {
      const item = memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId);
      if (l.itemId && !item) {
        throw Object.assign(new Error('Selected item does not belong to this business'), { status: 400 });
      }
      return {
        itemId: l.itemId,
        sourceLineId: l.sourceLineId || l.lineId || null,
        description: l.description || item?.name || 'Item',
        hsnSac: l.hsnSac ?? item?.hsnSac ?? null,
        unit: l.unit || item?.unit || 'PCS',
        qty: Number(l.qty || 1),
        rate: l.rate !== undefined ? Number(l.rate) : (item?.purchasePrice || 0),
        discountPercent: Number(l.discountPercent || 0),
        gstRate: l.gstRate !== undefined ? Number(l.gstRate) : (item?.gstRate || 0),
        batchId: l.batchId || null,
      };
    });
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
              `SELECT party_id, branch_id, warehouse_id, status, approval_status, lines, version FROM purchase_documents WHERE id = $1 FOR UPDATE`,
              [src.id]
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
        if (client) await upsertPurchaseDocRel(client, doc);

        if (src) {
          if (kind === 'purchase_order') {
            src.status = 'converted';
            src.version += 1;
            if (client) await upsertPurchaseDocRel(client, src);
          } else if (kind === 'grn') {
            for (const gLine of doc.lines) {
              const poLine = src.lines.find((pl) => pl.id === (gLine as any).sourceLineId || pl.itemId === gLine.itemId);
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
            await adjustStockAndBatch({
              businessId,
              itemId: l.itemId || '',
              warehouseId: whId,
              batchId: l.batchId || null,
              deltaQty: l.qty,
              unitCost: l.rate,
              updateAvgCost: true,
              movementDate: docDate,
              refType: 'grn',
              refId: doc.id,
              notes: `GRN ${doc.docNo}`,
              client,
            });
            receiptValue += Math.round(l.qty * l.rate);
          }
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
    const lockedUntil = memoryStore.isDateLocked(businessId, grn.docDate);
    if (lockedUntil) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
    }

    const whId = grn.warehouseId || getOrCreateDefaultWarehouse(businessId).id;
    const result = await withEntityLock(`purchase_doc:${grn.sourceDocId || grn.id}`, () =>
      memoryStore.runAtomic(async (client) => {
        const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
        const accrualAcc = await ensureSystemAccount(businessId, '1090', 'Unbilled GRN Accrual', 'liability', client);
        let reversalValue = 0;

        for (const l of grn.lines) {
          await adjustStockAndBatch({
            businessId,
            itemId: l.itemId || '',
            warehouseId: whId,
            batchId: l.batchId || null,
            deltaQty: -l.qty,
            unitCost: l.rate,
            refType: 'grn_reversal',
            refId: grn.id,
            notes: `Reverse GRN ${grn.docNo}`,
            client,
          });
          reversalValue += Math.round(l.qty * l.rate);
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

        if (grn.sourceDocId) {
          const po = memoryStore.enterprise.purchaseDocuments.find((p) => p.id === grn.sourceDocId && p.businessId === businessId);
          if (po) {
            for (const gLine of grn.lines) {
              const poLine = po.lines.find((pl) => pl.id === (gLine as any).sourceLineId || pl.itemId === gLine.itemId);
              if (poLine) {
                poLine.fulfilledQty = Math.max(0, Number(((poLine.fulfilledQty || 0) - gLine.qty).toFixed(4)));
              }
            }
            const anyReceived = po.lines.some((pl) => (pl.fulfilledQty || 0) > 0);
            po.status = anyReceived ? 'partially_converted' : 'open';
            po.version += 1;
            if (client) await upsertPurchaseDocRel(client, po);
          }
        }

        grn.status = 'cancelled';
        grn.version += 1;
        if (client) await upsertPurchaseDocRel(client, grn);
        recordAuditLog({ businessId, userId: user.id, action: 'GRN_REVERSED', entity: 'purchase_documents', entityId: grn.id, details: { docNo: grn.docNo, reversalValue }, client });
        return { grn, reversalEntry };
      })
    );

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
          const lockRes = await client.query(`SELECT status, lines, version FROM purchase_documents WHERE id = $1 FOR UPDATE`, [grn.id]);
          if (lockRes.rowCount && lockRes.rows[0]) {
            grn.status = lockRes.rows[0].status;
            grn.lines = Array.isArray(lockRes.rows[0].lines) ? lockRes.rows[0].lines : grn.lines;
            grn.version = Number(lockRes.rows[0].version || grn.version);
          }
        }
        if (grn.status === 'converted' || grn.status === 'cancelled') {
          throw Object.assign(new Error('GRN already billed or cancelled'), { status: 400, code: 'ALREADY_BILLED' });
        }

        // ERP-019/020: Re-validate 3-way match & remaining open GRN quantities strictly INSIDE row lock
        if (overrideLines && !body.overrideConfirmed) {
          for (const ol of overrideLines) {
            const gl = grn.lines.find((l) => l.id === (ol.sourceLineId || ol.grnLineId)) || grn.lines.find((l) => l.itemId === ol.itemId);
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

        const consumedOverrideIdx = new Set<number>();
        const billLines: any[] = [];
        let accrualClearTotal = 0;
        let invVariance = 0;
        let expenseVariance = 0;

        for (const l of grn.lines) {
          const openQty = Math.max(0, Number(l.qty || 0) - Number(l.fulfilledQty || 0));
          if (openQty <= 0) continue;

          let ovIdx = -1;
          if (overrideLines) {
            ovIdx = overrideLines.findIndex(
              (o, i) => !consumedOverrideIdx.has(i) && (o.sourceLineId === l.id || o.grnLineId === l.id)
            );
            if (ovIdx === -1) {
              ovIdx = overrideLines.findIndex((o, i) => !consumedOverrideIdx.has(i) && o.itemId === l.itemId);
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
          const taxCalc = calculateLineTax({
            taxableAmount: BigInt(Math.round(qty * rate)),
            gstRate: l.gstRate || 0,
            isInterState: isInterstate,
          });
          billLines.push({
            id: crypto.randomUUID(),
            sourceLineId: l.id,
            itemId: l.itemId,
            description: l.description,
            hsnSac: l.hsnSac || null,
            unit: l.unit || 'PCS',
            qty,
            rate,
            discount: 0,
            discountPercent: 0,
            gstRate: l.gstRate || 0,
            cgst: Number(taxCalc.cgst),
            sgst: Number(taxCalc.sgst),
            igst: Number(taxCalc.igst),
            lineTotal: Number(taxCalc.lineTotal),
          });

          const lineAccrual = Math.round(qty * l.rate);
          const lineBilled = Math.round(qty * rate);
          accrualClearTotal += lineAccrual;
          const lineVar = lineBilled - lineAccrual;
          if (lineVar !== 0) {
            const it = l.itemId ? memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId) : null;
            if (it && it.trackStock && Number(it.stockQty || 0) > 0) {
              const ratio = Math.min(1, Number(it.stockQty || 0) / qty);
              const invPart = Math.round(lineVar * ratio);
              invVariance += invPart;
              expenseVariance += lineVar - invPart;
              const curStock = Math.max(1, Number(it.stockQty || 0));
              it.avgCost = Math.max(0, Math.round(Number(it.avgCost ?? it.purchasePrice ?? l.rate) + invPart / curStock));
              if (client) await upsertItemRel(client, it);
            } else {
              expenseVariance += lineVar;
            }
          }
        }

        if (billLines.length === 0) {
          throw Object.assign(new Error('No unbilled GRN lines remain'), { status: 400, code: 'NOTHING_TO_BILL' });
        }

        const subtotal = billLines.reduce((s, l) => s + Math.round(l.qty * l.rate), 0);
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
      const lineQty = Math.max(0.0001, Number(l.qty || 0));
      const whBatches = memoryStore.enterprise.itemBatches.filter(
        (b) => b.businessId === businessId && b.itemId === l.itemId && (!doc.warehouseId || b.warehouseId === doc.warehouseId) && !b.isQuarantined && Number(b.qty || 0) - Number(b.reservedQty || 0) > 0
      );
      const whBatchAvail = whBatches.reduce((s, b) => s + Math.max(0, Number(b.qty || 0) - Number(b.reservedQty || 0)), 0);
      const rawInStock = whBatches.length > 0 ? Math.min(whBatchAvail, Number(item?.stockQty || 0)) : Number(item?.stockQty || 0);
      const qtyInStockAtPosting = item && item.trackStock ? Math.min(lineQty, Math.max(0, rawInStock)) : 0;
      const inStockRatio = item && item.trackStock ? Math.min(1, qtyInStockAtPosting / lineQty) : 0;
      const inventoryPortion = Math.round(share * inStockRatio);
      const cogsPortion = share - inventoryPortion;
      totalInventoryAmount += inventoryPortion;
      totalCogsAmount += cogsPortion;

      if (item && inventoryPortion > 0 && (item.stockQty || 0) > 0) {
        const currentStockVal = Number(item.avgCost ?? item.purchasePrice ?? 0) * Number(item.stockQty || 0);
        item.avgCost = Math.round((currentStockVal + inventoryPortion) / Number(item.stockQty || 1));
        if (client) await upsertItemRel(client, item);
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
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const lockRes = await client.query(`SELECT id, status FROM landed_cost_adjustments WHERE id = $1 FOR UPDATE`, [adj.id]);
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

        let totalInvReversed = 0;
        let totalCogsReversed = 0;

        for (const alloc of adj.allocations || []) {
          const origInv = Number(alloc.inventoryPortion || 0);
          const origCogs = Number(alloc.cogsPortion || 0);
          const item = alloc.itemId ? memoryStore.items.find((i) => i.id === alloc.itemId && i.businessId === adj.businessId) : null;
          const currentStock = Math.max(0, Number(item?.stockQty || 0));
          const origQtyInStock = Number(alloc.qtyInStockAtPosting ?? currentStock);
          const stillInStockRatio =
            item && item.trackStock && origInv > 0 && origQtyInStock > 0 ? Math.min(1, currentStock / origQtyInStock) : 0;
          const invRev = origInv > 0 ? Math.round(origInv * stillInStockRatio) : 0;
          const soldAfterPostingCogsRev = origInv - invRev;
          totalInvReversed += invRev;
          totalCogsReversed += origCogs + soldAfterPostingCogsRev;

          if (item && invRev > 0 && currentStock > 0) {
            const curStockVal = Number(item.avgCost ?? item.purchasePrice ?? 0) * currentStock;
            item.avgCost = Math.max(0, Math.round((curStockVal - invRev) / currentStock));
            if (client) await upsertItemRel(client, item);
          }
        }

        // Preserve exact total amount reconciliation if rounding left a minor difference
        const computedTotal = totalInvReversed + totalCogsReversed;
        if (computedTotal !== adj.totalAmount) {
          totalCogsReversed += adj.totalAmount - computedTotal;
        }

        const origJe = adj.journalId ? memoryStore.journalEntries.find((j) => j.id === adj.journalId) : null;
        const revLines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [
          { accountId: payableAcc.id, debit: adj.totalAmount, credit: 0 },
        ];
        if (totalInvReversed > 0) revLines.push({ accountId: invAcc.id, debit: 0, credit: totalInvReversed });
        if (totalCogsReversed > 0) revLines.push({ accountId: cogsAcc.id, debit: 0, credit: totalCogsReversed });

        const rev = memoryStore.createJournalEntry({
          businessId: adj.businessId,
          entryDate: reversalDate,
          narration: `Reversal of Landed Cost ${adj.id}`,
          sourceType: 'landed_cost_reversal',
          sourceId: adj.id,
          createdBy: user.id,
          lines: revLines,
        });
        if (origJe) {
          (rev as any).reversalOf = origJe.id;
          (origJe as any).isReversed = true;
          (origJe as any).reversedByEntryId = rev.id;
          (origJe as any).voidedAt = new Date().toISOString();
          if (client) await insertJournalEntryRel(client, origJe);
        }
        if (client) await insertJournalEntryRel(client, rev);

        adj.status = 'reversed';
        adj.reversalJournalId = rev.id;
        if (client) await upsertLandedCostAdjustmentRel(client, adj);
        const srcDoc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === adj.sourceDocId);
        if (srcDoc) {
          srcDoc.landedCostTotal = Math.max(0, Number(srcDoc.landedCostTotal || 0) - adj.totalAmount);
          srcDoc.version += 1;
          if (client) await upsertPurchaseDocRel(client, srcDoc);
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
