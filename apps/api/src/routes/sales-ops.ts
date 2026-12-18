import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  SalesDocument,
  SalesDocKind,
  StockReservation,
  PriceList,
  PromoScheme,
  calculateLineTax,
  calculateRoundOff,
} from '@bizledger/shared';
import {
  upsertSalesDocRel,
  upsertStockReservationRel,
  upsertPriceListRel,
  upsertPromoSchemeRel,
  upsertItemBatchRel,
  upsertApprovalRequestRel,
} from '../db-enterprise';
import {
  upsertDocumentRel,
  insertJournalEntryRel,
  upsertItemRel,
  upsertWarehouseRel,
  upsertItemWarehouseStockRel,
  insertStockMovementRel,
  allocateNextDocNoRel,
} from '../db-relational';
import {
  resolveEffectiveBusinessId,
  resolveEffectiveBranchId,
  assertBranchAccess,
  withEntityLock,
  isGlobalSuperAdmin,
  filterByTenantAndBranch,
  allocateEntDocNo,
  getOrCreateDefaultWarehouse,
  resolveEffectivePrice,
  computeOrderTotals,
  ensureSystemAccount,
  lockDocPostDependenciesRel,
} from '../enterprise-utils';

const salesOps = new Hono<AppContext>();
salesOps.use('/*', authMiddleware);

const DOC_PREFIX: Record<SalesDocKind, string> = {
  quotation: 'QTN',
  proforma: 'PI',
  sales_order: 'SO',
  pick_list: 'PICK',
  delivery_challan: 'DC',
};

// GET /sales-ops/documents?kind=sales_order|quotation|proforma|pick_list|delivery_challan
salesOps.get(
  '/documents',
  requireAnyPermission([['sales_orders', 'view'], ['sales_invoices', 'view'], ['reports', 'view']]),
  (c) => {
    const kind = c.req.query('kind') as SalesDocKind | undefined;
    let list = filterByTenantAndBranch(memoryStore.enterprise.salesDocuments, c);
    if (kind) list = list.filter((d) => d.docKind === kind);
    const enriched = list.map((d) => ({
      ...d,
      partyName: memoryStore.parties.find((p) => p.id === d.partyId)?.name || 'Customer',
      branchName: d.branchId ? memoryStore.enterprise.branches.find((b) => b.id === d.branchId)?.name : null,
      reservations: memoryStore.enterprise.stockReservations.filter((r) => r.orderId === d.id && r.status === 'active'),
    }));
    return c.json({ documents: enriched });
  }
);

// POST /sales-ops/documents - Create Quotation / Proforma / Sales Order / Pick List / Delivery Challan
salesOps.post(
  '/documents',
  requireAnyPermission([['sales_orders', 'create'], ['sales_invoices', 'create']]),
  async (c) => {
    const body = await c.req.json();
    const businessId = resolveEffectiveBusinessId(c, body);
    const user = c.get('user');
    const kind = (body.docKind || 'sales_order') as SalesDocKind;
    if (!DOC_PREFIX[kind]) {
      return c.json({ error: { code: 'INVALID_KIND', message: 'Invalid sales document kind' } }, 400);
    }
    const party = memoryStore.parties.find((p) => p.id === body.partyId && p.businessId === businessId);
    if (!party) {
      return c.json({ error: { code: 'PARTY_NOT_FOUND', message: 'Customer not found' } }, 404);
    }

    const rawLines = Array.isArray(body.lines) ? body.lines : [];
    if (rawLines.length === 0) {
      return c.json({ error: { code: 'EMPTY_LINES', message: 'At least one line item is required' } }, 400);
    }

    const docDate = body.docDate || new Date().toISOString().split('T')[0];
    const resolvedLines = rawLines.map((l: any) => {
      const item = memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId);
      const eff = l.rate !== undefined && l.rate !== null
        ? { rate: Number(l.rate), freeQty: Number(l.freeQty || 0), discountPercent: Number(l.discountPercent || 0) }
        : resolveEffectivePrice({
            businessId,
            itemId: l.itemId,
            partyId: party.id,
            channel: body.channel || null,
            qty: Number(l.qty || 1),
            dateStr: docDate,
          });
      return {
        itemId: l.itemId,
        description: l.description || item?.name || 'Item',
        hsnSac: l.hsnSac ?? item?.hsnSac ?? null,
        unit: l.unit || item?.unit || 'PCS',
        qty: Number(l.qty || 1),
        freeQty: eff.freeQty,
        rate: eff.rate,
        discountPercent: l.discountPercent !== undefined ? Number(l.discountPercent) : eff.discountPercent,
        gstRate: l.gstRate !== undefined ? Number(l.gstRate) : (item?.gstRate || 0),
        batchId: l.batchId || null,
      };
    });

    const computed = computeOrderTotals(resolvedLines);
    const branchId = resolveEffectiveBranchId(c, body.branchId);
    if (body.sourceDocId) {
      const existingSrc = memoryStore.enterprise.salesDocuments.find((s) => s.id === body.sourceDocId && s.businessId === businessId);
      if (!existingSrc) {
        return c.json({ error: { code: 'SOURCE_DOC_NOT_FOUND', message: 'Referenced source sales document not found' } }, 404);
      }
      assertBranchAccess(c, existingSrc.branchId);
    }

    // Check approval rule or credit limit breach on Sales Orders
    const matchingRules = memoryStore.enterprise.approvalRules.filter(
      (r) => r.businessId === businessId && r.module === 'sales_order' && r.isActive && computed.total >= r.minAmount
    );
    const overCredit = Boolean(
      kind === 'sales_order' &&
      party.creditLimit &&
      party.creditLimit > 0 &&
      (party.currentBalance || 0) + computed.total > party.creditLimit
    );
    const needsApproval = Boolean(kind === 'sales_order' && (matchingRules.length > 0 || overCredit));

    const createdDoc = await memoryStore.runAtomic(async (client) => {
      const docNo = body.docNo || await allocateEntDocNo(businessId, DOC_PREFIX[kind], docDate, client);
      const doc: SalesDocument = {
        id: crypto.randomUUID(),
        businessId,
        branchId,
        docKind: kind,
        docNo,
        docDate,
        validUntil: body.validUntil || null,
        partyId: party.id,
        warehouseId: body.warehouseId || getOrCreateDefaultWarehouse(businessId).id,
        priceListId: body.priceListId || null,
        sourceDocId: body.sourceDocId || null,
        dseId: body.dseId || null,
        status: needsApproval ? 'pending_approval' : 'open',
        approvalStatus: needsApproval ? 'pending' : 'approved',
        approvedBy: needsApproval ? null : user.id,
        subtotal: computed.subtotal,
        taxTotal: computed.taxTotal,
        total: computed.total,
        lines: computed.lines,
        notes: body.notes || (overCredit ? 'Auto-flagged: exceeds party credit limit' : null),
        createdBy: user.id,
        version: 1,
      };
      memoryStore.enterprise.salesDocuments.push(doc);
      if (client) await upsertSalesDocRel(client, doc);

      // Update source doc status if converted (e.g. Quote -> Order, Order -> Pick List / Delivery Challan)
      if (doc.sourceDocId) {
        const src = memoryStore.enterprise.salesDocuments.find((s) => s.id === doc.sourceDocId && s.businessId === businessId);
        if (src && (kind === 'sales_order' || kind === 'proforma')) {
          src.status = 'converted';
          src.version += 1;
          if (client) await upsertSalesDocRel(client, src);
        }
      }

      if (needsApproval) {
        const req = {
          id: crypto.randomUUID(),
          businessId,
          branchId,
          entityType: 'sales_order' as const,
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
        action: `SALES_DOC_CREATED_${kind.toUpperCase()}`,
        entity: 'sales_documents',
        entityId: doc.id,
        details: { docNo: doc.docNo, total: doc.total, needsApproval },
        client,
      });

      return doc;
    });

    return c.json({ document: createdDoc }, 201);
  }
);

// POST /sales-ops/documents/:id/approve - Approve pending sales order (maker-checker safe)
salesOps.post(
  '/documents/:id/approve',
  requireAnyPermission([['sales_orders', 'edit'], ['enterprise_admin', 'edit']]),
  async (c) => {
    const id = c.req.param('id');
    const isAll = isGlobalSuperAdmin(c);
    const reqBizId = resolveEffectiveBusinessId(c);
    const user = c.get('user');
    const doc = memoryStore.enterprise.salesDocuments.find((d) => d.id === id && (isAll || d.businessId === reqBizId));
    if (!doc) return c.json({ error: { code: 'NOT_FOUND', message: 'Sales document not found' } }, 404);
    assertBranchAccess(c, doc.branchId);
    const businessId = doc.businessId;
    if (doc.approvalStatus !== 'pending') {
      return c.json({ error: { code: 'ALREADY_DECIDED', message: `Sales document is already ${doc.approvalStatus}` } }, 409);
    }
    if (doc.createdBy && doc.createdBy === user.id && user.role !== 'super_admin' && user.role !== 'owner') {
      return c.json({ error: { code: 'SELF_APPROVAL_BLOCKED', message: 'Maker-checker rule prevents creator from approving own order' } }, 403);
    }

    const req = memoryStore.enterprise.approvalRequests.find((r) => r.entityId === doc.id && r.status === 'pending');
    if (req && user.role !== 'super_admin' && req.decisions.some((d) => d.userId === user.id && d.decision === 'approved')) {
      return c.json({ error: { code: 'DUPLICATE_APPROVER', message: 'Same user cannot approve multiple levels of this workflow' } }, 403);
    }

    await memoryStore.runAtomic(async (client) => {
      let fullyApproved = true;
      if (req) {
        const rules = memoryStore.enterprise.approvalRules
          .filter((r) => r.businessId === businessId && r.module === req.entityType && r.isActive && req.amount >= r.minAmount)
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
        if (doc.status === 'pending_approval' || doc.status === 'draft') doc.status = 'open';
      }
      doc.version += 1;
      if (client) await upsertSalesDocRel(client, doc);

      recordAuditLog({
        businessId,
        userId: user.id,
        action: fullyApproved ? 'SALES_DOC_APPROVED' : 'SALES_DOC_LEVEL_APPROVED',
        entity: 'sales_documents',
        entityId: doc.id,
        details: { docNo: doc.docNo, fullyApproved, level: req?.currentLevel || 1 },
        client,
      });
    });

    return c.json({ document: doc });
  }
);

// POST /sales-ops/documents/:id/reserve - Reserve stock for an approved Sales Order
salesOps.post(
  '/documents/:id/reserve',
  requireAnyPermission([['sales_orders', 'edit'], ['inventory_ops', 'edit']]),
  async (c) => {
    const id = c.req.param('id');
    const isAll = isGlobalSuperAdmin(c);
    const reqBizId = resolveEffectiveBusinessId(c);
    const user = c.get('user');
    const doc = memoryStore.enterprise.salesDocuments.find((d) => d.id === id && (isAll || d.businessId === reqBizId));
    if (!doc) return c.json({ error: { code: 'NOT_FOUND', message: 'Order not found' } }, 404);
    assertBranchAccess(c, doc.branchId);
    const businessId = doc.businessId;
    if (doc.approvalStatus === 'pending') {
      return c.json({ error: { code: 'APPROVAL_REQUIRED', message: 'Order must be approved before reserving stock' } }, 400);
    }

    const whId = doc.warehouseId || getOrCreateDefaultWarehouse(businessId).id;
    const createdReservations: StockReservation[] = [];

    // Pre-validate available stock across warehouse + batches minus active reservations
    for (const line of doc.lines) {
      if (!line.itemId) continue;
      const item = memoryStore.items.find((i) => i.id === line.itemId && i.businessId === businessId);
      if (!item || !item.trackStock) continue;
      const totalAlreadyReserved = memoryStore.enterprise.stockReservations
        .filter((r) => r.businessId === businessId && r.itemId === line.itemId && r.status === 'active' && r.orderId !== doc.id)
        .reduce((sum, r) => sum + r.qty, 0);
      const avail = (item.stockQty || 0) - totalAlreadyReserved;
      const needed = Math.max(0, line.qty + (line.freeQty || 0) - (line.fulfilledQty || 0));
      if (avail < needed) {
        return c.json({
          error: {
            code: 'INSUFFICIENT_AVAILABLE_STOCK',
            message: `Insufficient free stock for ${item.name}. Available: ${avail}, Needed: ${needed}`,
          },
        }, 400);
      }
    }

    await memoryStore.runAtomic(async (client) => {
      // Clear previous active reservations for this order to remain idempotent
      for (const existing of memoryStore.enterprise.stockReservations.filter((r) => r.orderId === doc.id && r.status === 'active')) {
        existing.status = 'released';
        if (existing.batchId) {
          const b = memoryStore.enterprise.itemBatches.find((bat) => bat.id === existing.batchId);
          if (b) {
            b.reservedQty = Math.max(0, b.reservedQty - existing.qty);
            if (client) await upsertItemBatchRel(client, b);
          }
        }
        if (client) await upsertStockReservationRel(client, existing);
      }

      for (const line of doc.lines) {
        const qtyToReserve = Math.max(0, line.qty + (line.freeQty || 0) - (line.fulfilledQty || 0));
        if (!line.itemId || qtyToReserve <= 0) continue;
        const res: StockReservation = {
          id: crypto.randomUUID(),
          businessId,
          orderId: doc.id,
          itemId: line.itemId,
          warehouseId: line.batchId
            ? (memoryStore.enterprise.itemBatches.find((b) => b.id === line.batchId)?.warehouseId || whId)
            : whId,
          batchId: line.batchId || null,
          qty: qtyToReserve,
          status: 'active',
          createdAt: new Date().toISOString(),
        };
        if (res.batchId) {
          const b = memoryStore.enterprise.itemBatches.find((bat) => bat.id === res.batchId);
          if (b) {
            b.reservedQty += qtyToReserve;
            if (client) await upsertItemBatchRel(client, b);
          }
        }
        memoryStore.enterprise.stockReservations.push(res);
        createdReservations.push(res);
        if (client) await upsertStockReservationRel(client, res);
      }

      recordAuditLog({ businessId, userId: user.id, action: 'STOCK_RESERVED', entity: 'sales_documents', entityId: doc.id, details: { docNo: doc.docNo, count: createdReservations.length }, client });
    });

    return c.json({ reservations: createdReservations });
  }
);

// POST /sales-ops/documents/:id/convert-to-invoice - Partial or Full Order/Quote/Challan -> Sales Invoice (FOR UPDATE locked + atomically posted)
salesOps.post(
  '/documents/:id/convert-to-invoice',
  requirePermission('sales_invoices', 'create'),
  async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const isAll = isGlobalSuperAdmin(c);
    const reqBizId = resolveEffectiveBusinessId(c);
    const user = c.get('user');
    const initialDoc = memoryStore.enterprise.salesDocuments.find((d) => d.id === id && (isAll || d.businessId === reqBizId));
    if (!initialDoc) return c.json({ error: { code: 'NOT_FOUND', message: 'Source sales document not found' } }, 404);
    assertBranchAccess(c, initialDoc.branchId);
    const businessId = initialDoc.businessId;

    const party = memoryStore.parties.find((p) => p.id === initialDoc.partyId && p.businessId === businessId);
    const biz = memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business;
    if (!party) return c.json({ error: { code: 'PARTY_NOT_FOUND', message: 'Customer not found' } }, 404);

    const docDate = body.docDate || new Date().toISOString().split('T')[0];
    const lockedUntil = memoryStore.isDateLocked(businessId, docDate);
    if (lockedUntil) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
    }

    const requestedLines: Array<{ sourceLineId?: string; lineId?: string; itemId?: string; qty: number }> | undefined =
      Array.isArray(body.lines) ? body.lines : undefined;
    const overrideCreditLimit = Boolean(body.overrideCreditLimit) && (user.role === 'owner' || user.role === 'super_admin');

    let result!: { createdInvoice: any; doc: any };
    try {
      result = await withEntityLock(`sales_doc:${initialDoc.id}`, () =>
      memoryStore.runAtomic(async (client) => {
        const doc = initialDoc;
        if (client) {
          const lockRes = await client.query(
            `SELECT status, approval_status, lines, version FROM sales_documents WHERE id = $1 FOR UPDATE`,
            [doc.id]
          );
          if (lockRes.rowCount && lockRes.rows[0]) {
            const row = lockRes.rows[0];
            doc.status = row.status;
            doc.approvalStatus = row.approval_status || doc.approvalStatus;
            doc.lines = Array.isArray(row.lines) ? row.lines : doc.lines;
            doc.version = Number(row.version || doc.version);
          }
        }

        if (!['quotation', 'proforma', 'sales_order', 'pick_list', 'delivery_challan'].includes(doc.docKind)) {
          throw Object.assign(new Error(`Document kind ${doc.docKind} cannot be converted to invoice`), { status: 400, code: 'INVALID_DOC_KIND' });
        }
        if (doc.status === 'cancelled' || doc.approvalStatus === 'rejected') {
          throw Object.assign(new Error('Cancelled or rejected sales document cannot be invoiced'), { status: 400, code: 'INVALID_STATUS' });
        }
        if (doc.approvalStatus !== 'approved') {
          throw Object.assign(new Error('Pending approval order cannot be invoiced'), { status: 400, code: 'APPROVAL_REQUIRED' });
        }

        const bizState = biz.stateCode || '32';
        const partyState = party.gstin ? party.gstin.slice(0, 2) : bizState;
        const isInterstate = partyState !== bizState;

        const invoiceLines: any[] = [];
        const lineAdjustments: Array<{ lineIndex: number; sourceLineId: string; itemId: string; qtyBilled: number; freeQtyAllocated: number }> = [];
        const consumedReqIndices = new Set<number>();

        doc.lines.forEach((line, idx) => {
          const remaining = Math.max(0, Number(line.qty || 0) - Number(line.fulfilledQty || 0));
          if (remaining <= 0) return;

          let billQty = remaining;
          if (requestedLines) {
            let matchIdx = requestedLines.findIndex(
              (r, rIdx) => !consumedReqIndices.has(rIdx) && (r.sourceLineId === line.id || r.lineId === line.id)
            );
            if (matchIdx === -1) {
              matchIdx = requestedLines.findIndex((r, rIdx) => !consumedReqIndices.has(rIdx) && r.itemId === line.itemId);
            }
            if (matchIdx !== -1) {
              consumedReqIndices.add(matchIdx);
              billQty = Number(requestedLines[matchIdx].qty || 0);
            } else {
              billQty = 0;
            }
          }
          if (billQty <= 0) return;
          if (billQty > remaining) {
            throw Object.assign(new Error(`Excess qty requested for ${line.description}: remaining ${remaining}, requested ${billQty}`), {
              status: 400,
              code: 'EXCESS_QTY',
            });
          }

          // Proportional promo freeQty dispatch if order specifies freeQty
          const totalOrderQty = Math.max(1, Number(line.qty || 1));
          const alreadyBilledFraction = Number(line.fulfilledQty || 0) / totalOrderQty;
          const totalFree = Number(line.freeQty || 0);
          const remainingFree = Math.max(0, Math.round(totalFree * (1 - alreadyBilledFraction)));
          const freeQtyAllocated = billQty >= remaining ? remainingFree : Math.floor((totalFree * billQty) / totalOrderQty);

          const discAmt = Math.round((billQty * line.rate * (line.discountPercent || 0)) / 100);
          const taxablePaise = Math.max(0, billQty * line.rate - discAmt);
          const taxCalc = calculateLineTax({
            taxableAmount: BigInt(taxablePaise),
            gstRate: line.gstRate || 0,
            isInterState: isInterstate,
          });
          invoiceLines.push({
            id: crypto.randomUUID(),
            sourceLineId: line.id,
            itemId: line.itemId,
            description: line.description,
            hsnSac: line.hsnSac || null,
            unit: line.unit || 'PCS',
            qty: billQty,
            freeQty: freeQtyAllocated,
            rate: line.rate,
            discount: discAmt,
            discountPercent: line.discountPercent || 0,
            gstRate: line.gstRate || 0,
            cgst: Number(taxCalc.cgst),
            sgst: Number(taxCalc.sgst),
            igst: Number(taxCalc.igst),
            lineTotal: Number(taxCalc.lineTotal),
          });
          lineAdjustments.push({
            lineIndex: idx,
            sourceLineId: line.id,
            itemId: line.itemId || '',
            qtyBilled: billQty,
            freeQtyAllocated,
          });
        });

        if (invoiceLines.length === 0) {
          throw Object.assign(new Error('All quantities on this document are already invoiced'), { status: 400, code: 'NOTHING_TO_INVOICE' });
        }

        const subtotal = invoiceLines.reduce((s, l) => s + (l.qty * l.rate - l.discount), 0);
        const cgstTotal = invoiceLines.reduce((s, l) => s + l.cgst, 0);
        const sgstTotal = invoiceLines.reduce((s, l) => s + l.sgst, 0);
        const igstTotal = invoiceLines.reduce((s, l) => s + l.igst, 0);
        const taxTotal = cgstTotal + sgstTotal + igstTotal;
        const exactTotal = subtotal + taxTotal;
        const roRes = calculateRoundOff(BigInt(exactTotal));
        const roundOff = Number(roRes.roundOff);
        const grandTotal = Number(roRes.finalTotal);

        const effWhId = doc.warehouseId || getOrCreateDefaultWarehouse(businessId).id;
        if (client) {
          await lockDocPostDependenciesRel(client, {
            businessId,
            partyId: party.id,
            docType: 'sales_invoice',
            docDate,
            warehouseId: effWhId,
            lines: invoiceLines,
          });
        }

        if (party.blockOnCreditLimit && party.creditLimit && party.creditLimit > 0 && !overrideCreditLimit) {
          const openBalance = typeof (party as any)._dbOutstanding === 'number'
            ? (party as any)._dbOutstanding
            : memoryStore.getPartyOutstanding(businessId, party.id);
          const projected = openBalance + grandTotal;
          if (projected > party.creditLimit) {
            throw Object.assign(
              new Error(`Credit limit exceeded for ${party.name}: limit ${party.creditLimit}, projected ${projected}`),
              { status: 403, code: 'CREDIT_LIMIT_EXCEEDED' }
            );
          }
        }
        delete (party as any)._dbOutstanding;
        delete (party as any)._dbHasOverdue;

        const fy = memoryStore.getCompanyFinancialYear(businessId, docDate);
        const seqNo = client ? await allocateNextDocNoRel(client, businessId, 'sales_invoice', fy) : 0;
        const docNo = client
          ? memoryStore.formatDocNo('sales_invoice', fy, seqNo)
          : memoryStore.getNextDocNo('sales_invoice', fy, businessId);
        if (client) memoryStore.docCounters[`${businessId}_sales_invoice_${fy}`] = seqNo;

        const effBranchId = doc.branchId || resolveEffectiveBranchId(c, body.branchId);
        const newInv: any = {
          id: crypto.randomUUID(),
          businessId,
          branchId: effBranchId,
          sourceDocId: doc.id,
          sourceDocKind: 'sales_document',
          docType: 'sales_invoice' as const,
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
          notes: `Converted from ${doc.docKind.toUpperCase()} ${doc.docNo}`,
          warehouseId: doc.warehouseId || getOrCreateDefaultWarehouse(businessId).id,
          version: 1,
          lines: invoiceLines,
        };

        const arAcc = await ensureSystemAccount(businessId, '1030', 'Accounts Receivable (Sundry Debtors)', 'asset', client);
        const salesAcc = await ensureSystemAccount(businessId, '4010', 'Sales Income', 'income', client);
        const cgstAcc = await ensureSystemAccount(businessId, '2030', 'Output CGST', 'liability', client);
        const sgstAcc = await ensureSystemAccount(businessId, '2031', 'Output SGST', 'liability', client);
        const igstAcc = await ensureSystemAccount(businessId, '2032', 'Output IGST', 'liability', client);
        const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
        const cogsAcc = await ensureSystemAccount(businessId, '5060', 'Cost of Goods Sold (COGS)', 'expense', client);

        const jeLines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [
          { accountId: arAcc.id, partyId: party.id, debit: grandTotal, credit: 0 },
          { accountId: salesAcc.id, debit: 0, credit: subtotal },
        ];
        if (cgstTotal > 0) jeLines.push({ accountId: cgstAcc.id, debit: 0, credit: cgstTotal });
        if (sgstTotal > 0) jeLines.push({ accountId: sgstAcc.id, debit: 0, credit: sgstTotal });
        if (igstTotal > 0) jeLines.push({ accountId: igstAcc.id, debit: 0, credit: igstTotal });
        if (roundOff !== 0) {
          const roAcc = await ensureSystemAccount(businessId, '5050', 'Round Off Expense / Adjustment', 'expense', client);
          jeLines.push({ accountId: roAcc.id, debit: roundOff < 0 ? Math.abs(roundOff) : 0, credit: roundOff > 0 ? roundOff : 0 });
        }

        // Prevent double stock deduction when converting a Delivery Challan that already deducted stock
        const stockAlreadyDeductedByChallan =
          doc.docKind === 'delivery_challan' &&
          memoryStore.stockMovements.some((m) => m.businessId === businessId && (m.documentId === doc.id || (m.reference || '').includes(doc.docNo)));

        let cogsTotal = 0;
        const wh = memoryStore.warehouses.find((w) => w.id === newInv.warehouseId) || getOrCreateDefaultWarehouse(businessId);
        if (client) await upsertWarehouseRel(client, wh);

        // ERP-009 & ERP-010: Validate item, warehouse, and allocated batch stock under locks before deducting
        const activeOrderReservations = memoryStore.enterprise.stockReservations.filter(
          (r) => r.orderId === doc.id && r.status === 'active'
        );
        if (!stockAlreadyDeductedByChallan) {
          const demandByItem = new Map<string, number>();
          for (const l of invoiceLines) {
            const dQty = Number(l.qty || 0) + Number(l.freeQty || 0);
            if (!l.itemId || dQty <= 0) continue;
            const it = memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId);
            if (it && it.trackStock) {
              demandByItem.set(it.id, (demandByItem.get(it.id) || 0) + dQty);
            }
          }
          const batchIds = Array.from(
            new Set(activeOrderReservations.map((r) => r.batchId).filter((bId): bId is string => Boolean(bId)))
          ).sort();
          if (client && batchIds.length > 0) {
            const bLockRes = await client.query(
              `SELECT id, qty, reserved_qty FROM item_batches WHERE business_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
              [businessId, batchIds]
            );
            for (const row of bLockRes.rows) {
              const b = memoryStore.enterprise.itemBatches.find((bat) => bat.id === row.id);
              if (b) {
                b.qty = Number(row.qty || 0);
                b.reservedQty = Number(row.reserved_qty || 0);
              }
            }
          }
          if (!body.allowNegativeStock) {
            const defWh = getOrCreateDefaultWarehouse(businessId);
            for (const [itemId, needed] of demandByItem.entries()) {
              const it = memoryStore.items.find((i) => i.id === itemId && i.businessId === businessId)!;
              const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === itemId && s.warehouseId === wh.id);
              const whAvail = iws ? Number(iws.qty || 0) : (wh.id === defWh.id ? Number(it.stockQty || 0) : 0);
              if (Number(it.stockQty || 0) < needed || whAvail < needed) {
                throw Object.assign(
                  new Error(`Insufficient stock for ${it.name}: available ${Math.min(Number(it.stockQty || 0), whAvail)}, requested ${needed}`),
                  { status: 400, code: 'INSUFFICIENT_STOCK' }
                );
              }
            }
            for (const res of activeOrderReservations) {
              if (!res.batchId) continue;
              const adj = lineAdjustments.find((a) => a.itemId === res.itemId);
              const billed = adj ? adj.qtyBilled + adj.freeQtyAllocated : 0;
              if (billed <= 0) continue;
              const batch = memoryStore.enterprise.itemBatches.find((b) => b.id === res.batchId && b.businessId === businessId);
              if (batch && Number(batch.qty || 0) < billed) {
                throw Object.assign(
                  new Error(`Insufficient batch stock (${batch.batchNo}): available ${batch.qty}, requested ${billed}`),
                  { status: 400, code: 'INSUFFICIENT_STOCK' }
                );
              }
            }
          }
        }

        const newStockMovements: any[] = [];
        if (!stockAlreadyDeductedByChallan) {
          for (const l of invoiceLines) {
            const item = memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId);
            const dispatchQty = Number(l.qty || 0) + Number(l.freeQty || 0);
            if (item && item.trackStock && dispatchQty > 0) {
              const prevItemQty = Number(item.stockQty || 0);
              item.stockQty = Number((prevItemQty - dispatchQty).toFixed(4));
              if (client) await upsertItemRel(client, item);
              let iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === wh.id);
              const defWh = getOrCreateDefaultWarehouse(businessId);
              if (!iws) {
                iws = { businessId, itemId: item.id, warehouseId: wh.id, qty: wh.id === defWh.id ? prevItemQty : 0 };
                memoryStore.itemWarehouseStock.push(iws);
              }
              iws.qty = Number((iws.qty - dispatchQty).toFixed(4));
              if (client) await upsertItemWarehouseStockRel(client, iws);
              const unitCost = item.avgCost || item.purchasePrice || 0;
              cogsTotal += Math.round(unitCost * dispatchQty);
              const mv = {
                id: crypto.randomUUID(),
                businessId,
                itemId: item.id,
                warehouseId: wh.id,
                documentId: newInv.id,
                movementType: 'sale' as const,
                qtyDelta: -dispatchQty,
                unitCost,
                balanceAfter: item.stockQty,
                movementDate: docDate,
                reference: `Order Conversion ${doc.docNo} -> ${docNo}`,
                createdAt: new Date().toISOString(),
              };
              memoryStore.stockMovements.push(mv);
              newStockMovements.push(mv);
            }
          }
        }
        if (cogsTotal > 0) {
          jeLines.push({ accountId: cogsAcc.id, debit: cogsTotal, credit: 0 });
          jeLines.push({ accountId: invAcc.id, debit: 0, credit: cogsTotal });
        }

        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: docDate,
          narration: `Sales Invoice ${docNo} from ${doc.docNo}`,
          sourceType: 'sales_invoice',
          sourceId: newInv.id,
          createdBy: user.id,
          lines: jeLines,
        });
        newInv.entryId = je.id;
        memoryStore.documents.push(newInv);
        if (client) {
          await insertJournalEntryRel(client, je);
          await upsertDocumentRel(client, newInv);
          for (const mv of newStockMovements) {
            await insertStockMovementRel(client, mv);
          }
        }

        for (const adj of lineAdjustments) {
          doc.lines[adj.lineIndex].fulfilledQty = Number((doc.lines[adj.lineIndex].fulfilledQty || 0) + adj.qtyBilled);
        }
        const allDone = doc.lines.every((l) => (l.fulfilledQty || 0) >= l.qty);
        doc.status = allDone ? 'converted' : 'partially_converted';
        doc.version += 1;
        if (client) await upsertSalesDocRel(client, doc);

        for (const res of memoryStore.enterprise.stockReservations.filter((r) => r.orderId === doc.id && r.status === 'active')) {
          const adj = lineAdjustments.find((a) => a.itemId === res.itemId);
          const billed = adj ? adj.qtyBilled + adj.freeQtyAllocated : 0;
          if (billed > 0) {
            const remaining = Number((res.qty - billed).toFixed(4));
            if (remaining > 0 && !allDone) {
              res.qty = remaining;
            } else {
              res.status = 'fulfilled';
            }
            if (res.batchId) {
              const b = memoryStore.enterprise.itemBatches.find((bat) => bat.id === res.batchId);
              if (b) {
                b.reservedQty = Math.max(0, b.reservedQty - billed);
                b.qty = Math.max(0, b.qty - billed);
                if (client) await upsertItemBatchRel(client, b);
              }
            }
            if (client) await upsertStockReservationRel(client, res);
          }
        }

        recordAuditLog({
          businessId,
          userId: user.id,
          action: 'ORDER_CONVERTED_TO_INVOICE',
          entity: 'documents',
          entityId: newInv.id,
          details: { sourceOrder: doc.docNo, invoiceNo: newInv.docNo, grandTotal },
          client,
        });
        return { createdInvoice: newInv, doc };
      })
    );
    } catch (err: any) {
      if (err?.status) {
        return c.json({ error: { code: err.code || 'CONVERSION_FAILED', message: err.message } }, err.status);
      }
      throw err;
    }

    return c.json({ invoice: result.createdInvoice, sourceOrder: result.doc }, 201);
  }
);

// GET /sales-ops/pending-orders - Pending sales orders fulfilment report
salesOps.get(
  '/pending-orders',
  requireAnyPermission([['sales_orders', 'view'], ['reports', 'view']]),
  (c) => {
    const orders = filterByTenantAndBranch(memoryStore.enterprise.salesDocuments, c).filter(
      (d) => d.docKind === 'sales_order' && d.status !== 'converted' && d.status !== 'cancelled'
    );
    const rows = orders.map((o) => {
      const orderedQty = o.lines.reduce((s, l) => s + l.qty, 0);
      const invoicedQty = o.lines.reduce((s, l) => s + (l.fulfilledQty || 0), 0);
      return {
        id: o.id,
        docNo: o.docNo,
        docDate: o.docDate,
        partyName: memoryStore.parties.find((p) => p.id === o.partyId)?.name || 'Customer',
        orderedQty,
        invoicedQty,
        pendingQty: Math.max(0, orderedQty - invoicedQty),
        total: o.total,
        status: o.status,
      };
    });
    return c.json({ rows });
  }
);

// Price Lists & Promo Schemes
salesOps.get('/price-lists', requirePermission('sales_orders', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({
    priceLists: memoryStore.enterprise.priceLists.filter((p) => isAll || p.businessId === businessId),
    promoSchemes: memoryStore.enterprise.promoSchemes.filter((s) => isAll || s.businessId === businessId),
  });
});

salesOps.post('/price-lists', requirePermission('sales_orders', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const pl: PriceList = {
    id: crypto.randomUUID(),
    businessId,
    name: body.name || 'Standard Price List',
    channel: body.channel || 'general',
    partyId: body.partyId || null,
    effectiveFrom: body.effectiveFrom || null,
    effectiveTo: body.effectiveTo || null,
    isActive: body.isActive !== false,
    items: Array.isArray(body.items) ? body.items : [],
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.priceLists.push(pl);
    if (client) await upsertPriceListRel(client, pl);
  });
  return c.json({ priceList: pl }, 201);
});

salesOps.post('/promo-schemes', requirePermission('sales_orders', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const scheme: PromoScheme = {
    id: crypto.randomUUID(),
    businessId,
    name: body.name || 'Promo Scheme',
    schemeType: body.schemeType === 'discount_percent' ? 'percent' : (body.schemeType === 'buy_x_get_y' ? 'free_qty' : (body.schemeType === 'volume_slab' ? 'slab' : (body.schemeType || 'free_qty'))),
    itemId: body.itemId || null,
    partyId: body.partyId || null,
    minQty: Number(body.minQty || 1),
    freeQty: Number(body.freeQty || 0),
    discountPercent: Number(body.discountPercent || 0),
    effectiveFrom: body.effectiveFrom || null,
    effectiveTo: body.effectiveTo || null,
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.promoSchemes.push(scheme);
    if (client) await upsertPromoSchemeRel(client, scheme);
  });
  return c.json({ promoScheme: scheme }, 201);
});

salesOps.get('/resolve-price', requireAnyPermission([['sales_orders', 'view'], ['sales_invoices', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const itemId = c.req.query('itemId') || '';
  const partyId = c.req.query('partyId') || null;
  const channel = c.req.query('channel') || null;
  const qty = Number(c.req.query('qty') || 1);
  return c.json(resolveEffectivePrice({ businessId, itemId, partyId, channel, qty }));
});

export { salesOps as salesOpsRoutes };
