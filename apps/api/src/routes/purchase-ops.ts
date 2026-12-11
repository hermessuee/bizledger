import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  PurchaseDocument,
  PurchaseDocKind,
  calculateLineTax,
  calculateRoundOff,
} from '@bizledger/shared';
import { upsertPurchaseDocRel, upsertApprovalRequestRel } from '../db-enterprise';
import { upsertDocumentRel, insertJournalEntryRel, allocateNextDocNoRel } from '../db-relational';
import {
  resolveEffectiveBusinessId,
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
    const businessId = resolveEffectiveBusinessId(c);
    const user = c.get('user');
    const kind = (body.docKind || 'purchase_order') as PurchaseDocKind;
    if (!PO_PREFIX[kind]) {
      return c.json({ error: { code: 'INVALID_KIND', message: 'Invalid purchase document kind' } }, 400);
    }

    const rawLines = Array.isArray(body.lines) ? body.lines : [];
    if (rawLines.length === 0) {
      return c.json({ error: { code: 'EMPTY_LINES', message: 'At least one line item is required' } }, 400);
    }

    const docDate = body.docDate || new Date().toISOString().split('T')[0];
    const resolvedLines = rawLines.map((l: any) => {
      const item = memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId);
      return {
        itemId: l.itemId,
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
    const branchId = body.branchId || user.branchId || null;

    const matchingRules = memoryStore.enterprise.approvalRules.filter(
      (r) => r.businessId === businessId && r.module === 'purchase_order' && r.isActive && computed.total >= r.minAmount
    );
    const needsApproval = Boolean(kind === 'purchase_order' && matchingRules.length > 0);

    // Prevent duplicate GRN for fully received PO
    if (kind === 'grn' && body.sourceDocId) {
      const po = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === body.sourceDocId && d.businessId === businessId);
      if (po) {
        if (po.approvalStatus === 'pending') {
          return c.json({ error: { code: 'APPROVAL_REQUIRED', message: 'Purchase Order must be approved before receiving GRN' } }, 400);
        }
        if (po.status === 'converted') {
          return c.json({ error: { code: 'ALREADY_RECEIVED', message: 'Purchase Order is already completely received' } }, 400);
        }
      }
    }

    const createdDoc = await memoryStore.runAtomic(async (client) => {
      const docNo = body.docNo || await allocateEntDocNo(businessId, PO_PREFIX[kind], docDate, client);
      const whId = body.warehouseId || getOrCreateDefaultWarehouse(businessId).id;
      const doc: PurchaseDocument = {
        id: crypto.randomUUID(),
        businessId,
        branchId,
        docKind: kind,
        docNo,
        docDate,
        expectedDate: body.expectedDate || null,
        partyId: body.partyId || null,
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

      if (doc.sourceDocId) {
        const src = memoryStore.enterprise.purchaseDocuments.find((s) => s.id === doc.sourceDocId && s.businessId === businessId);
        if (src && kind === 'purchase_order') {
          src.status = 'converted';
          src.version += 1;
          if (client) await upsertPurchaseDocRel(client, src);
        }
        if (src && kind === 'grn') {
          for (const gLine of doc.lines) {
            const poLine = src.lines.find((pl) => pl.itemId === gLine.itemId);
            if (poLine) {
              poLine.fulfilledQty = (poLine.fulfilledQty || 0) + gLine.qty;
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
          branchId,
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
    });

    return c.json({ document: createdDoc }, 201);
  }
);

// POST /purchase-ops/documents/:id/rfq-quote - Add vendor quote & select winner on RFQ
purchaseOps.post('/documents/:id/rfq-quote', requirePermission('purchase_orders', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const doc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === id && d.businessId === businessId && d.docKind === 'rfq');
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
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const doc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === id && d.businessId === businessId);
  if (!doc) return c.json({ error: { code: 'NOT_FOUND', message: 'Purchase document not found' } }, 404);
  if (doc.createdBy && doc.createdBy === user.id && user.role !== 'super_admin' && user.role !== 'owner') {
    return c.json({ error: { code: 'SELF_APPROVAL_BLOCKED', message: 'Maker-checker prevents self-approval' } }, 403);
  }
  await memoryStore.runAtomic(async (client) => {
    doc.approvalStatus = 'approved';
    doc.approvedBy = user.id;
    doc.status = 'open';
    doc.version += 1;
    if (client) await upsertPurchaseDocRel(client, doc);
    const req = memoryStore.enterprise.approvalRequests.find((r) => r.entityId === doc.id && r.status === 'pending');
    if (req) {
      req.status = 'approved';
      req.decisions.push({ level: req.currentLevel, userId: user.id, decision: 'approved', note: 'Approved', decidedAt: new Date().toISOString() });
      if (client) await upsertApprovalRequestRel(client, req);
    }
  });
  return c.json({ document: doc });
});

// POST /purchase-ops/three-way-match - Validate PO vs GRN vs Bill quantities and rates before billing
purchaseOps.post('/three-way-match', requirePermission('purchase_orders', 'view'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const grn = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === body.grnId && d.businessId === businessId && d.docKind === 'grn');
  if (!grn) return c.json({ error: { code: 'GRN_NOT_FOUND', message: 'GRN not found' } }, 404);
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
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const grn = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === id && d.businessId === businessId && d.docKind === 'grn');
  if (!grn) return c.json({ error: { code: 'NOT_FOUND', message: 'GRN not found' } }, 404);
  if (grn.status === 'converted') return c.json({ error: { code: 'ALREADY_BILLED', message: 'GRN already converted to Purchase Bill' } }, 400);

  const partyId = body.partyId || grn.partyId;
  const party = memoryStore.parties.find((p) => p.id === partyId && p.businessId === businessId);
  if (!party) return c.json({ error: { code: 'PARTY_NOT_FOUND', message: 'Vendor not found' } }, 404);

  const biz = memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business;
  const bizState = biz.stateCode || '32';
  const partyState = party.gstin ? party.gstin.slice(0, 2) : bizState;
  const isInterstate = partyState !== bizState;
  const overrideLines: Array<{ itemId: string; qty: number; rate: number }> | undefined = Array.isArray(body.lines) ? body.lines : undefined;

  // Enforce 3-way match unless overrideConfirmed is true
  const po = grn.sourceDocId ? memoryStore.enterprise.purchaseDocuments.find((p) => p.id === grn.sourceDocId) : null;
  if (overrideLines && !body.overrideConfirmed) {
    for (const ol of overrideLines) {
      const gl = grn.lines.find((l) => l.itemId === ol.itemId);
      const pl = po?.lines.find((l) => l.itemId === ol.itemId);
      if (!gl || ol.qty > gl.qty - (gl.fulfilledQty || 0)) {
        return c.json({ error: { code: 'THREE_WAY_MATCH_FAILED', message: `Bill qty exceeds received GRN qty for item ${ol.itemId}` } }, 400);
      }
      const refRate = pl ? pl.rate : gl.rate;
      if (refRate > 0 && Math.abs(ol.rate - refRate) / refRate > 0.05) {
        return c.json({ error: { code: 'THREE_WAY_MATCH_FAILED', message: `Bill rate deviates >5% from PO/GRN rate for item ${ol.itemId}` } }, 400);
      }
    }
  }

  const billLines = grn.lines.map((l) => {
    const ov = overrideLines?.find((o) => o.itemId === l.itemId);
    const qty = ov ? ov.qty : Math.max(0, l.qty - (l.fulfilledQty || 0));
    const rate = ov ? ov.rate : l.rate;
    const taxCalc = calculateLineTax({
      taxableAmount: BigInt(Math.round(qty * rate)),
      gstRate: l.gstRate || 0,
      isInterState: isInterstate,
    });
    return {
      id: crypto.randomUUID(),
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
    };
  }).filter((l) => l.qty > 0);

  if (billLines.length === 0) {
    return c.json({ error: { code: 'NOTHING_TO_BILL', message: 'No unbilled GRN lines remain' } }, 400);
  }

  const docDate = body.docDate || new Date().toISOString().split('T')[0];
  const subtotal = billLines.reduce((s, l) => s + l.qty * l.rate, 0);
  const cgstTotal = billLines.reduce((s, l) => s + l.cgst, 0);
  const sgstTotal = billLines.reduce((s, l) => s + l.sgst, 0);
  const igstTotal = billLines.reduce((s, l) => s + l.igst, 0);
  const taxTotal = cgstTotal + sgstTotal + igstTotal;
  const roRes = calculateRoundOff(BigInt(subtotal + taxTotal));
  const roundOff = Number(roRes.roundOff);
  const grandTotal = Number(roRes.finalTotal);

  const createdBill = await memoryStore.runAtomic(async (client) => {
    const fy = memoryStore.getFinancialYear(docDate);
    const seqNo = client ? await allocateNextDocNoRel(client, businessId, 'purchase_bill', fy) : 0;
    const docNo = client
      ? memoryStore.formatDocNo('purchase_bill', fy, seqNo)
      : memoryStore.getNextDocNo('purchase_bill', fy, businessId);
    if (client) memoryStore.docCounters[`${businessId}_purchase_bill_${fy}`] = seqNo;

    const newBill: any = {
      id: crypto.randomUUID(),
      businessId,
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
    const inCgst = await ensureSystemAccount(businessId, '1050', 'Input CGST', 'asset', client);
    const inSgst = await ensureSystemAccount(businessId, '1051', 'Input SGST', 'asset', client);
    const inIgst = await ensureSystemAccount(businessId, '1052', 'Input IGST', 'asset', client);

    const jeLines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [
      { accountId: accrualAcc.id, partyId: party.id, debit: subtotal, credit: 0 },
      { accountId: apAcc.id, partyId: party.id, debit: 0, credit: grandTotal },
    ];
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
      const matched = billLines.find((b) => b.itemId === l.itemId);
      if (matched) l.fulfilledQty = (l.fulfilledQty || 0) + matched.qty;
    });
    grn.status = grn.lines.every((l) => (l.fulfilledQty || 0) >= l.qty) ? 'converted' : 'partially_converted';
    grn.version += 1;
    if (client) await upsertPurchaseDocRel(client, grn);

    recordAuditLog({ businessId, userId: user.id, action: 'GRN_CONVERTED_TO_BILL', entity: 'documents', entityId: newBill.id, details: { grnNo: grn.docNo, billNo: docNo }, client });
    return newBill;
  });

  return c.json({ bill: createdBill, grn }, 201);
});

// POST /purchase-ops/documents/:id/landed-cost - Allocate freight/customs landed cost across GRN lines
purchaseOps.post('/documents/:id/landed-cost', requirePermission('purchase_orders', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const amount = Number(body.amount || 0);
  if (amount <= 0) return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Landed cost must be > 0' } }, 400);
  const doc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === id && d.businessId === businessId);
  if (!doc) return c.json({ error: { code: 'NOT_FOUND', message: 'Purchase document not found' } }, 404);

  const totalLineVal = doc.lines.reduce((s, l) => s + l.qty * l.rate, 0) || 1;
  await memoryStore.runAtomic(async (client) => {
    doc.landedCostTotal = (doc.landedCostTotal || 0) + amount;
    const allocations = doc.lines.map((l) => {
      const share = Math.round((amount * (l.qty * l.rate)) / totalLineVal);
      const perUnitAdd = l.qty > 0 ? Math.round(share / l.qty) : 0;
      l.rate += perUnitAdd;
      l.lineTotal = l.qty * l.rate;
      return { itemId: l.itemId, description: l.description, allocatedCost: share, newUnitRate: l.rate };
    });
    doc.subtotal = doc.lines.reduce((s, l) => s + l.qty * l.rate, 0);
    doc.total = doc.subtotal + doc.taxTotal;
    doc.version += 1;
    if (client) await upsertPurchaseDocRel(client, doc);
    recordAuditLog({ businessId, userId: c.get('user').id, action: 'LANDED_COST_ALLOCATED', entity: 'purchase_documents', entityId: doc.id, details: { amount, allocations }, client });
  });

  return c.json({ document: doc });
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
  const businessId = resolveEffectiveBusinessId(c);
  const itemIdFilter = c.req.query('itemId');
  const rows: Array<{ date: string; docNo: string; vendorName: string; itemId: string; itemName: string; rate: number; qty: number }> = [];

  for (const bill of memoryStore.documents.filter((d) => d.businessId === businessId && d.docType === 'purchase_bill' && d.status !== 'void')) {
    const vName = memoryStore.parties.find((p) => p.id === bill.partyId)?.name || 'Vendor';
    for (const l of bill.lines || []) {
      if (itemIdFilter && l.itemId !== itemIdFilter) continue;
      rows.push({ date: bill.docDate, docNo: bill.docNo, vendorName: vName, itemId: l.itemId || '', itemName: l.description, rate: l.rate, qty: l.qty });
    }
  }
  for (const pd of memoryStore.enterprise.purchaseDocuments.filter((d) => d.businessId === businessId && (d.docKind === 'purchase_order' || d.docKind === 'grn'))) {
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
