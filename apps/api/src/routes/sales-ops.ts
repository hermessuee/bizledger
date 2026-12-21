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
  insertDocumentBatchAllocationRel,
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
    const defWhId = getOrCreateDefaultWarehouse(businessId).id;
    const createdReservations: StockReservation[] = [];

    try {
      await withEntityLock(`sales_doc_reserve:${businessId}`, () =>
        memoryStore.runAtomic(async (client) => {
          // RA-05: Lock authoritative sales order row first
          if (client) {
            const sdLock = await client.query(
              `SELECT status, approval_status, lines, warehouse_id FROM sales_documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
              [doc.id, businessId]
            );
            const sRow = sdLock.rows[0];
            if (!sRow) {
              throw Object.assign(new Error('Order not found'), { status: 404, code: 'NOT_FOUND' });
            }
            doc.status = sRow.status;
            doc.approvalStatus = sRow.approval_status || doc.approvalStatus;
            doc.lines = Array.isArray(sRow.lines) ? sRow.lines : doc.lines;
            if (sRow.warehouse_id) doc.warehouseId = sRow.warehouse_id;
          }
          if (doc.approvalStatus === 'pending') {
            throw Object.assign(new Error('Order must be approved before reserving stock'), { status: 400, code: 'APPROVAL_REQUIRED' });
          }
          if (doc.status === 'cancelled' || doc.status === 'converted') {
            throw Object.assign(new Error(`Cannot reserve stock on ${doc.status} order`), { status: 400, code: 'INVALID_STATUS' });
          }

          const effWhId = doc.warehouseId || whId;
          // RA-05: Collect & aggregate demand across ALL lines of this order (including repeated items & freeQty)
          const itemIdsSet = new Set<string>();
          const batchIdsSet = new Set<string>();
          const demandByItem = new Map<string, number>();
          const demandByItemWh = new Map<string, number>();
          const demandByBatch = new Map<string, number>();
          const lineSpecs: Array<{ line: any; qtyToReserve: number; lineWhId: string }> = [];

          for (const line of doc.lines) {
            // ERP-F08: Subtract both paid fulfilledQty AND cumulative freeQtyFulfilled when re-reserving
            const paidRem = Math.max(0, Number(line.qty || 0) - Number(line.fulfilledQty || 0));
            const freeRem = Math.max(0, Number(line.freeQty || 0) - Number((line as any).freeQtyFulfilled || 0));
            const qtyToReserve = Number((paidRem + freeRem).toFixed(4));
            if (!line.itemId || qtyToReserve <= 0) continue;
            itemIdsSet.add(line.itemId);
            const lineWhId = line.batchId
              ? (memoryStore.enterprise.itemBatches.find((b) => b.id === line.batchId)?.warehouseId || effWhId)
              : effWhId;
            if (line.batchId) batchIdsSet.add(line.batchId);
            demandByItem.set(line.itemId, Number(((demandByItem.get(line.itemId) || 0) + qtyToReserve).toFixed(4)));
            const iwKey = `${line.itemId}::${lineWhId}`;
            demandByItemWh.set(iwKey, Number(((demandByItemWh.get(iwKey) || 0) + qtyToReserve).toFixed(4)));
            if (line.batchId) {
              demandByBatch.set(line.batchId, Number(((demandByBatch.get(line.batchId) || 0) + qtyToReserve).toFixed(4)));
            }
            lineSpecs.push({ line, qtyToReserve, lineWhId });
          }

          const sortedItemIds = Array.from(itemIdsSet).sort();
          const sortedBatchIds = Array.from(batchIdsSet).sort();

          // Authoritative DB locks in deterministic order: items -> item_warehouse_stock -> item_batches -> stock_reservations
          const itemAuth = new Map<string, { name: string; trackStock: boolean; stockQty: number }>();
          const whAuth = new Map<string, number>();
          const batchAuth = new Map<string, { batchNo: string; itemId: string; warehouseId: string; qty: number; reservedQty: number }>();
          const otherReservedByItem = new Map<string, number>();
          const otherReservedByItemWh = new Map<string, number>();
          const otherReservedByBatch = new Map<string, number>();
          const existingOrderResRows: Array<{ id: string; batchId: string | null; qty: number }> = [];

          if (client && sortedItemIds.length > 0) {
            const itLock = await client.query(
              `SELECT id, name, track_stock, stock_qty FROM items WHERE business_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
              [businessId, sortedItemIds]
            );
            for (const r of itLock.rows) {
              itemAuth.set(r.id, { name: r.name, trackStock: Boolean(r.track_stock), stockQty: Number(r.stock_qty || 0) });
              const memIt = memoryStore.items.find((i) => i.id === r.id);
              if (memIt) memIt.stockQty = Number(r.stock_qty || 0);
            }

            const iwsLock = await client.query(
              `SELECT item_id, warehouse_id, qty FROM item_warehouse_stock
               WHERE business_id = $1 AND item_id = ANY($2::uuid[]) ORDER BY item_id, warehouse_id FOR UPDATE`,
              [businessId, sortedItemIds]
            );
            for (const r of iwsLock.rows) {
              whAuth.set(`${r.item_id}::${r.warehouse_id}`, Number(r.qty || 0));
            }

            if (sortedBatchIds.length > 0) {
              const bLock = await client.query(
                `SELECT id, batch_no, item_id, warehouse_id, qty, reserved_qty FROM item_batches
                 WHERE business_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
                [businessId, sortedBatchIds]
              );
              for (const r of bLock.rows) {
                batchAuth.set(r.id, {
                  batchNo: r.batch_no,
                  itemId: r.item_id,
                  warehouseId: r.warehouse_id,
                  qty: Number(r.qty || 0),
                  reservedQty: Number(r.reserved_qty || 0),
                });
                const memB = memoryStore.enterprise.itemBatches.find((b) => b.id === r.id);
                if (memB) {
                  memB.qty = Number(r.qty || 0);
                  memB.reservedQty = Number(r.reserved_qty || 0);
                }
              }
            }

            const srLock = await client.query(
              `SELECT id, order_id, item_id, warehouse_id, batch_id, qty
               FROM stock_reservations
               WHERE business_id = $1 AND status = 'active' AND (item_id = ANY($2::uuid[]) OR order_id = $3)
               ORDER BY id FOR UPDATE`,
              [businessId, sortedItemIds, doc.id]
            );
            for (const r of srLock.rows) {
              const rQty = Number(r.qty || 0);
              if (r.order_id === doc.id) {
                existingOrderResRows.push({ id: r.id, batchId: r.batch_id || null, qty: rQty });
              } else {
                otherReservedByItem.set(r.item_id, Number(((otherReservedByItem.get(r.item_id) || 0) + rQty).toFixed(4)));
                if (r.warehouse_id) {
                  const k = `${r.item_id}::${r.warehouse_id}`;
                  otherReservedByItemWh.set(k, Number(((otherReservedByItemWh.get(k) || 0) + rQty).toFixed(4)));
                }
                if (r.batch_id) {
                  otherReservedByBatch.set(r.batch_id, Number(((otherReservedByBatch.get(r.batch_id) || 0) + rQty).toFixed(4)));
                }
              }
            }
          } else {
            for (const itemId of sortedItemIds) {
              const it = memoryStore.items.find((i) => i.id === itemId && i.businessId === businessId);
              if (it) itemAuth.set(it.id, { name: it.name, trackStock: Boolean(it.trackStock), stockQty: Number(it.stockQty || 0) });
            }
            for (const bId of sortedBatchIds) {
              const b = memoryStore.enterprise.itemBatches.find((bat) => bat.id === bId && bat.businessId === businessId);
              if (b) batchAuth.set(b.id, { batchNo: b.batchNo, itemId: b.itemId, warehouseId: b.warehouseId || effWhId, qty: Number(b.qty || 0), reservedQty: Number(b.reservedQty || 0) });
            }
            for (const r of memoryStore.enterprise.stockReservations.filter((x) => x.businessId === businessId && x.status === 'active')) {
              if (r.orderId === doc.id) {
                existingOrderResRows.push({ id: r.id, batchId: r.batchId || null, qty: Number(r.qty || 0) });
              } else {
                otherReservedByItem.set(r.itemId, Number(((otherReservedByItem.get(r.itemId) || 0) + Number(r.qty || 0)).toFixed(4)));
                if (r.warehouseId) {
                  const k = `${r.itemId}::${r.warehouseId}`;
                  otherReservedByItemWh.set(k, Number(((otherReservedByItemWh.get(k) || 0) + Number(r.qty || 0)).toFixed(4)));
                }
                if (r.batchId) {
                  otherReservedByBatch.set(r.batchId, Number(((otherReservedByBatch.get(r.batchId) || 0) + Number(r.qty || 0)).toFixed(4)));
                }
              }
            }
          }

          // Validate aggregate demand per item, per warehouse, and per batch
          for (const [itemId, needed] of demandByItem.entries()) {
            const it = itemAuth.get(itemId);
            if (!it || !it.trackStock) continue;
            const otherRes = otherReservedByItem.get(itemId) || 0;
            const avail = Number((it.stockQty - otherRes).toFixed(4));
            if (avail < needed) {
              throw Object.assign(
                new Error(`Insufficient free stock for ${it.name}. Available: ${avail}, Needed: ${needed}`),
                { status: 400, code: 'INSUFFICIENT_AVAILABLE_STOCK' }
              );
            }
          }
          for (const [iwKey, needed] of demandByItemWh.entries()) {
            const [itemId, lineWhId] = iwKey.split('::');
            const it = itemAuth.get(itemId);
            if (!it || !it.trackStock) continue;
            const memIws = memoryStore.itemWarehouseStock.find((s) => s.itemId === itemId && s.warehouseId === lineWhId);
            const rawWhQty = whAuth.has(iwKey) ? whAuth.get(iwKey)! : (memIws ? Number(memIws.qty || 0) : (lineWhId === defWhId ? it.stockQty : 0));
            const otherWhRes = otherReservedByItemWh.get(iwKey) || 0;
            const availWh = Number((rawWhQty - otherWhRes).toFixed(4));
            if (availWh < needed) {
              throw Object.assign(
                new Error(`Insufficient warehouse free stock for ${it.name}. Available: ${availWh}, Needed: ${needed}`),
                { status: 400, code: 'INSUFFICIENT_AVAILABLE_STOCK' }
              );
            }
          }
          for (const [batchId, needed] of demandByBatch.entries()) {
            const b = batchAuth.get(batchId);
            // ERP-F07 + FINAL-04: Reject missing batch records and validate EVERY source line referencing this batch
            if (!b) {
              throw Object.assign(new Error(`Selected batch (${batchId}) not found for this business.`), {
                status: 400,
                code: 'BATCH_NOT_FOUND',
              });
            }
            for (const ls of lineSpecs) {
              if (ls.line.batchId !== batchId) continue;
              if (b.itemId !== ls.line.itemId) {
                throw Object.assign(new Error(`Batch ${b.batchNo} does not belong to the requested item.`), {
                  status: 400,
                  code: 'BATCH_MISMATCH',
                });
              }
              if (b.warehouseId && b.warehouseId !== ls.lineWhId) {
                throw Object.assign(new Error(`Batch ${b.batchNo} belongs to a different warehouse.`), {
                  status: 400,
                  code: 'BATCH_WAREHOUSE_MISMATCH',
                });
              }
            }
            const otherBRes = otherReservedByBatch.get(batchId) || 0;
            const availB = Number((b.qty - otherBRes).toFixed(4));
            if (availB < needed) {
              throw Object.assign(
                new Error(`Insufficient batch free stock (${b.batchNo}). Available: ${availB}, Needed: ${needed}`),
                { status: 400, code: 'INSUFFICIENT_AVAILABLE_STOCK' }
              );
            }
          }

          // Clear previous active reservations for this order to remain idempotent
          for (const ex of existingOrderResRows) {
            if (client) {
              await client.query(`UPDATE stock_reservations SET status = 'released' WHERE id = $1 AND business_id = $2`, [ex.id, businessId]);
            }
            const memRes = memoryStore.enterprise.stockReservations.find((r) => r.id === ex.id);
            if (memRes) memRes.status = 'released';
            if (ex.batchId) {
              const b = memoryStore.enterprise.itemBatches.find((bat) => bat.id === ex.batchId);
              if (b) {
                b.reservedQty = Math.max(0, Number((Number(b.reservedQty || 0) - ex.qty).toFixed(4)));
                if (client) await upsertItemBatchRel(client, b);
              }
            }
          }

          for (const { line, qtyToReserve, lineWhId } of lineSpecs) {
            const it = itemAuth.get(line.itemId);
            if (!it || !it.trackStock) continue;
            const res: StockReservation = {
              id: crypto.randomUUID(),
              businessId,
              orderId: doc.id,
              sourceLineId: line.id,
              itemId: line.itemId,
              warehouseId: lineWhId,
              batchId: line.batchId || null,
              qty: qtyToReserve,
              status: 'active',
              createdAt: new Date().toISOString(),
            };
            if (res.batchId) {
              const b = memoryStore.enterprise.itemBatches.find((bat) => bat.id === res.batchId);
              if (b) {
                b.reservedQty = Number((Number(b.reservedQty || 0) + qtyToReserve).toFixed(4));
                if (client) await upsertItemBatchRel(client, b);
              }
            }
            memoryStore.enterprise.stockReservations.push(res);
            createdReservations.push(res);
            if (client) await upsertStockReservationRel(client, res);
          }

          recordAuditLog({ businessId, userId: user.id, action: 'STOCK_RESERVED', entity: 'sales_documents', entityId: doc.id, details: { docNo: doc.docNo, count: createdReservations.length }, client });
        })
      );
    } catch (err: any) {
      if (err?.status) {
        return c.json({ error: { code: err.code || 'RESERVATION_FAILED', message: err.message } }, err.status);
      }
      throw err;
    }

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
            `SELECT status, approval_status, lines, version FROM sales_documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
            [doc.id, businessId]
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
        const lineAdjustments: Array<{ lineIndex: number; sourceLineId: string; invoiceLineId: string; itemId: string; qtyBilled: number; freeQtyAllocated: number }> = [];
        const consumedReqIndices = new Set<number>();

        doc.lines.forEach((line, idx) => {
          const remaining = Math.max(0, Number(line.qty || 0) - Number(line.fulfilledQty || 0));
          if (remaining <= 0) return;

          let billQty = remaining;
          if (requestedLines) {
            // FA-03: Match strictly by sourceLineId/lineId when provided; only fall back to itemId if caller sent no line IDs
            let matchIdx = requestedLines.findIndex(
              (r, rIdx) => !consumedReqIndices.has(rIdx) && (r.sourceLineId === line.id || r.lineId === line.id)
            );
            if (matchIdx === -1) {
              matchIdx = requestedLines.findIndex(
                (r, rIdx) => !consumedReqIndices.has(rIdx) && !r.sourceLineId && !r.lineId && r.itemId === line.itemId
              );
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

          // RA-13: Track cumulative freeQtyFulfilled per line so partial dispatches never drop promo free units
          const totalOrderQty = Math.max(1, Number(line.qty || 1));
          const totalFree = Number(line.freeQty || 0);
          const alreadyFreeFulfilled = Number((line as any).freeQtyFulfilled || 0);
          const remainingFree = Math.max(0, totalFree - alreadyFreeFulfilled);
          const freeQtyAllocated =
            billQty >= remaining
              ? remainingFree
              : Math.min(remainingFree, Math.floor((totalFree * billQty) / totalOrderQty));

          const discAmt = Math.round((billQty * line.rate * (line.discountPercent || 0)) / 100);
          const taxablePaise = Math.max(0, billQty * line.rate - discAmt);
          const taxCalc = calculateLineTax({
            taxableAmount: BigInt(taxablePaise),
            gstRate: line.gstRate || 0,
            isInterState: isInterstate,
          });
          const invLineId = crypto.randomUUID();
          invoiceLines.push({
            id: invLineId,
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
            invoiceLineId: invLineId,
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
        let stockAlreadyDeductedByChallan = false;
        if (doc.docKind === 'delivery_challan') {
          if (client) {
            const mvChk = await client.query(
              `SELECT 1 FROM stock_movements WHERE business_id = $1 AND (document_id = $2 OR reference LIKE $3) LIMIT 1`,
              [businessId, doc.id, `%${doc.docNo}%`]
            );
            stockAlreadyDeductedByChallan = (mvChk.rowCount || 0) > 0;
          } else {
            stockAlreadyDeductedByChallan = memoryStore.stockMovements.some(
              (m) => m.businessId === businessId && (m.documentId === doc.id || (m.reference || '').includes(doc.docNo))
            );
          }
        }

        let cogsTotal = 0;
        const wh = memoryStore.warehouses.find((w) => w.id === newInv.warehouseId) || getOrCreateDefaultWarehouse(businessId);
        if (client) await upsertWarehouseRel(client, wh);

        // RA-06: Load ALL active reservations for this order directly from PostgreSQL under FOR UPDATE (never rely on capped memory)
        let activeOrderReservations: StockReservation[];
        if (client) {
          const srRes = await client.query(
            `SELECT id, business_id, order_id, source_line_id, item_id, warehouse_id, batch_id, qty, status, created_at
             FROM stock_reservations
             WHERE business_id = $1 AND order_id = $2 AND status = 'active'
             ORDER BY id FOR UPDATE`,
            [businessId, doc.id]
          );
          activeOrderReservations = srRes.rows.map((r: any) => ({
            id: r.id,
            businessId: r.business_id,
            orderId: r.order_id,
            sourceLineId: r.source_line_id || null,
            itemId: r.item_id,
            warehouseId: r.warehouse_id || null,
            batchId: r.batch_id || null,
            qty: Number(r.qty || 0),
            status: r.status,
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
          }));
          // Refresh memoryStore cache entries for loaded reservations
          for (const ar of activeOrderReservations) {
            const idx = memoryStore.enterprise.stockReservations.findIndex((x) => x.id === ar.id);
            if (idx >= 0) memoryStore.enterprise.stockReservations[idx] = ar;
            else memoryStore.enterprise.stockReservations.push(ar);
          }
        } else {
          activeOrderReservations = memoryStore.enterprise.stockReservations.filter(
            (r) => r.orderId === doc.id && r.status === 'active'
          );
        }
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
          }
        }

        // FA-03: Plan exact per-line reservation-to-batch consumption BEFORE deducting stock or inserting journals
        const plannedBatchConsumptions: Array<{
          res: StockReservation;
          invoiceLineId: string;
          takeQty: number;
          warehouseId: string;
        }> = [];
        {
          const remainingResQty = new Map<string, number>(
            activeOrderReservations.map((r) => [r.id, Number(r.qty || 0)])
          );
          for (const adj of lineAdjustments) {
            let need = Number(adj.qtyBilled || 0) + Number(adj.freeQtyAllocated || 0);
            if (!adj.itemId || need <= 0) continue;
            const srcLineObj = doc.lines[adj.lineIndex];
            const requiredBatchId: string | null = srcLineObj?.batchId || null;
            // Strict exact sourceLineId match first; legacy null-sourceLineId fallback only after exact match
            // FINAL-04: If source line explicitly requires a batch, ONLY matching batchId reservations may satisfy it
            const exactMatches = activeOrderReservations.filter(
              (r) =>
                r.sourceLineId &&
                r.sourceLineId === adj.sourceLineId &&
                (!requiredBatchId || r.batchId === requiredBatchId) &&
                (remainingResQty.get(r.id) || 0) > 0
            );
            const fallbackMatches = exactMatches.length > 0
              ? []
              : activeOrderReservations.filter(
                  (r) =>
                    !r.sourceLineId &&
                    r.itemId === adj.itemId &&
                    (!requiredBatchId || r.batchId === requiredBatchId) &&
                    (remainingResQty.get(r.id) || 0) > 0
                );
            for (const res of [...exactMatches, ...fallbackMatches]) {
              if (need <= 0) break;
              const availRes = remainingResQty.get(res.id) || 0;
              const takeQty = Math.min(availRes, need);
              if (takeQty <= 0) continue;
              // ERP-F07: Validate batch-item & batch-warehouse agreement before planning consumption
              if (res.batchId) {
                const bat = memoryStore.enterprise.itemBatches.find((b) => b.id === res.batchId && b.businessId === businessId);
                if (!bat) {
                  throw Object.assign(new Error(`Reserved batch (${res.batchId}) not found.`), {
                    status: 400,
                    code: 'BATCH_NOT_FOUND',
                  });
                }
                if (bat.itemId !== adj.itemId) {
                  throw Object.assign(new Error(`Reserved batch (${bat.batchNo}) belongs to a different item.`), {
                    status: 400,
                    code: 'BATCH_MISMATCH',
                  });
                }
                if (bat.warehouseId && bat.warehouseId !== wh.id) {
                  throw Object.assign(new Error(`Reserved batch (${bat.batchNo}) belongs to a different warehouse than the invoice.`), {
                    status: 400,
                    code: 'BATCH_WAREHOUSE_MISMATCH',
                  });
                }
              }
              remainingResQty.set(res.id, Number((availRes - takeQty).toFixed(4)));
              need = Number((need - takeQty).toFixed(4));
              plannedBatchConsumptions.push({
                res,
                invoiceLineId: adj.invoiceLineId,
                takeQty,
                warehouseId: wh.id,
              });
            }
            // ERP-F07 + FINAL-04: If the source order line explicitly requires a batch, reject incomplete exact-batch allocation
            if (requiredBatchId && need > 0.0001) {
              throw Object.assign(
                new Error(`Incomplete batch allocation for ${srcLineObj.description}: ${need} unit(s) lack an active reservation for designated batch ${requiredBatchId}.`),
                { status: 400, code: 'INCOMPLETE_BATCH_ALLOCATION' }
              );
            }
          }
        }

        // Validate cumulative physical batch demand across ALL planned consumptions before committing
        if (!stockAlreadyDeductedByChallan && !body.allowNegativeStock && plannedBatchConsumptions.length > 0) {
          const demandByBatch = new Map<string, number>();
          for (const pc of plannedBatchConsumptions) {
            if (!pc.res.batchId) continue;
            demandByBatch.set(pc.res.batchId, Number(((demandByBatch.get(pc.res.batchId) || 0) + pc.takeQty).toFixed(4)));
          }
          for (const [batchId, needed] of demandByBatch.entries()) {
            const batch = memoryStore.enterprise.itemBatches.find((b) => b.id === batchId && b.businessId === businessId);
            if (batch && Number(batch.qty || 0) < needed) {
              throw Object.assign(
                new Error(`Insufficient batch stock (${batch.batchNo}): available ${batch.qty}, requested ${needed}`),
                { status: 400, code: 'INSUFFICIENT_STOCK' }
              );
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
                documentLineId: l.id,
                movementType: 'sale' as const,
                qtyDelta: -dispatchQty,
                unitCost,
                totalCost: Math.round(unitCost * dispatchQty),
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
          const srcLine: any = doc.lines[adj.lineIndex];
          srcLine.fulfilledQty = Number((srcLine.fulfilledQty || 0) + adj.qtyBilled);
          if (adj.freeQtyAllocated > 0) {
            srcLine.freeQtyFulfilled = Number((srcLine.freeQtyFulfilled || 0) + adj.freeQtyAllocated);
          }
        }
        const allDone = doc.lines.every((l) => (l.fulfilledQty || 0) >= l.qty);
        doc.status = allDone ? 'converted' : 'partially_converted';
        doc.version += 1;
        if (client) await upsertSalesDocRel(client, doc);

        // FA-03 + Section 6: Deduct exact planned batches without silent clamping & persist document_line_id
        const touchedResIds = new Set<string>();
        for (const pc of plannedBatchConsumptions) {
          const { res, takeQty, invoiceLineId, warehouseId } = pc;
          const remaining = Number((res.qty - takeQty).toFixed(4));
          if (remaining > 0 && !allDone) {
            res.qty = remaining;
          } else {
            res.status = 'fulfilled';
          }
          touchedResIds.add(res.id);
          if (res.batchId) {
            const b = memoryStore.enterprise.itemBatches.find((bat) => bat.id === res.batchId);
            if (b) {
              if (!body.allowNegativeStock && Number(b.qty || 0) < takeQty) {
                throw Object.assign(
                  new Error(`Insufficient batch stock (${b.batchNo}): available ${b.qty}, requested ${takeQty}`),
                  { status: 400, code: 'INSUFFICIENT_STOCK' }
                );
              }
              b.reservedQty = Math.max(0, Number((b.reservedQty - takeQty).toFixed(4)));
              b.qty = Number((Number(b.qty || 0) - takeQty).toFixed(4));
              if (client) {
                await upsertItemBatchRel(client, b);
                await insertDocumentBatchAllocationRel(client, {
                  businessId,
                  documentId: newInv.id,
                  documentLineId: invoiceLineId,
                  itemId: res.itemId,
                  warehouseId,
                  batchId: res.batchId,
                  qty: takeQty,
                });
              }
            }
          }
        }
        if (client) {
          for (const resId of touchedResIds) {
            const r = activeOrderReservations.find((x) => x.id === resId);
            if (r) await upsertStockReservationRel(client, r);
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
