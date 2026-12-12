import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  SalesPerson,
  RouteItem,
  RetailerRoute,
  DrcpPlan,
  Vehicle,
  VanLoad,
  DeliveryRecord,
} from '@bizledger/shared';
import {
  upsertSalesPersonRel,
  upsertRouteRel,
  upsertRetailerRouteRel,
  upsertDrcpPlanRel,
  upsertVehicleRel,
  upsertVanLoadRel,
  upsertDeliveryRel,
} from '../db-enterprise';
import {
  insertJournalEntryRel,
  insertPaymentRel,
  upsertDocumentRel,
  upsertChequeRel,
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
  adjustStockAndBatch,
  ensureSystemAccount,
} from '../enterprise-utils';

const distribution = new Hono<AppContext>();
distribution.use('/*', authMiddleware);

// BL-067 DSE / Salesperson Master
distribution.get('/dse', requireAnyPermission([['distribution', 'view'], ['sales_orders', 'view'], ['reports', 'view']]), (c) => {
  return c.json({ dses: filterByTenantAndBranch(memoryStore.enterprise.salesPersons, c) });
});

distribution.post('/dse', requirePermission('distribution', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const dse: SalesPerson = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId),
    code: (body.code || `DSE-${Date.now().toString().slice(-4)}`).trim().toUpperCase(),
    name: body.name || 'Sales Executive',
    phone: body.phone || null,
    territory: body.territory || null,
    monthlyTarget: Number(body.monthlyTarget || 0),
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.salesPersons.push(dse);
    if (client) await upsertSalesPersonRel(client, dse);
  });
  return c.json({ dse }, 201);
});

// BL-068 Route Master
distribution.get('/routes', requirePermission('distribution', 'view'), (c) => {
  const dseId = c.req.query('dseId');
  let list = filterByTenantAndBranch(memoryStore.enterprise.routes, c);
  if (dseId) list = list.filter((r) => r.dseId === dseId);
  return c.json({
    routes: list.map((r) => ({
      ...r,
      dseName: r.dseId ? (memoryStore.enterprise.salesPersons.find((s) => s.id === r.dseId)?.name || 'Unassigned') : 'Unassigned',
    })),
  });
});

distribution.post('/routes', requirePermission('distribution', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const route: RouteItem = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId),
    code: (body.code || `RT-${Date.now().toString().slice(-4)}`).trim().toUpperCase(),
    name: body.name || 'City Beat',
    dseId: body.dseId || null,
    visitDays: body.visitDays || 'Mon,Thu',
    frequency: body.frequency || 'weekly',
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.routes.push(route);
    if (client) await upsertRouteRel(client, route);
  });
  return c.json({ route }, 201);
});

// BL-069 Retailer Route Mapping (prevents duplicate active route for same retailer)
distribution.get('/retailer-routes', requirePermission('distribution', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const list = memoryStore.enterprise.retailerRoutes.filter((rr) => isAll || rr.businessId === businessId);
  return c.json({
    mappings: list.map((m) => ({
      ...m,
      partyName: memoryStore.parties.find((p) => p.id === m.partyId)?.name || 'Retailer',
      routeName: memoryStore.enterprise.routes.find((r) => r.id === m.routeId)?.name || 'Route',
    })),
  });
});

distribution.post('/retailer-routes', requirePermission('distribution', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.partyId || !body.routeId) {
    return c.json({ error: { code: 'MISSING_FIELDS', message: 'partyId and routeId are required' } }, 400);
  }
  if (!memoryStore.parties.some((p) => p.id === body.partyId && p.businessId === businessId)) {
    return c.json({ error: { code: 'PARTY_NOT_FOUND', message: 'Retailer does not belong to this business' } }, 404);
  }
  if (!memoryStore.enterprise.routes.some((r) => r.id === body.routeId && r.businessId === businessId)) {
    return c.json({ error: { code: 'ROUTE_NOT_FOUND', message: 'Route does not belong to this business' } }, 404);
  }
  const today = body.effectiveFrom || new Date().toISOString().split('T')[0];

  const mapping = await memoryStore.runAtomic(async (client) => {
    // Deactivate previous active route mappings for this retailer cleanly to preserve history without duplicates
    for (const prev of memoryStore.enterprise.retailerRoutes.filter((r) => r.businessId === businessId && r.partyId === body.partyId && r.isActive)) {
      prev.isActive = false;
      prev.effectiveTo = today;
      if (client) await upsertRetailerRouteRel(client, prev);
    }

    const rr: RetailerRoute = {
      id: crypto.randomUUID(),
      businessId,
      partyId: body.partyId,
      routeId: body.routeId,
      effectiveFrom: today,
      effectiveTo: null,
      sequenceNo: Number(body.sequenceNo || 1),
      isActive: true,
    };
    memoryStore.enterprise.retailerRoutes.push(rr);
    if (client) await upsertRetailerRouteRel(client, rr);
    return rr;
  });

  return c.json({ mapping }, 201);
});

// BL-070 DRCP (Daily Route Call Plan) Generator
distribution.get('/drcp', requirePermission('distribution', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ plans: memoryStore.enterprise.drcpPlans.filter((p) => isAll || p.businessId === businessId) });
});

distribution.post('/drcp', requirePermission('distribution', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const route = memoryStore.enterprise.routes.find((r) => r.id === body.routeId && r.businessId === businessId);
  if (!route) return c.json({ error: { code: 'ROUTE_NOT_FOUND', message: 'Route not found' } }, 404);
  const maxShops = Math.max(1, Number(body.maxShops || 25));

  const mappedStops = memoryStore.enterprise.retailerRoutes
    .filter((rr) => rr.businessId === businessId && rr.routeId === route.id && rr.isActive)
    .sort((a, b) => a.sequenceNo - b.sequenceNo)
    .slice(0, maxShops)
    .map((rr) => {
      const party = memoryStore.parties.find((p) => p.id === rr.partyId);
      return {
        partyId: rr.partyId,
        partyName: party?.name || 'Retailer',
        sequenceNo: rr.sequenceNo,
        visited: false,
      };
    });

  const plan: DrcpPlan = {
    id: crypto.randomUUID(),
    businessId,
    planDate: body.planDate || new Date().toISOString().split('T')[0],
    routeId: route.id,
    dseId: body.dseId || route.dseId || null,
    maxShops,
    stops: mappedStops,
    status: 'planned',
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.drcpPlans.push(plan);
    if (client) await upsertDrcpPlanRel(client, plan);
  });
  return c.json({ plan }, 201);
});

// BL-071 Vehicle Master
distribution.get('/vehicles', requirePermission('distribution', 'view'), (c) => {
  return c.json({ vehicles: filterByTenantAndBranch(memoryStore.enterprise.vehicles, c) });
});

distribution.post('/vehicles', requirePermission('distribution', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const vehicle: Vehicle = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId),
    regNo: (body.regNo || 'KL-07-AB-1234').trim().toUpperCase(),
    driverName: body.driverName || null,
    capacityKg: Number(body.capacityKg || 1000),
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.vehicles.push(vehicle);
    if (client) await upsertVehicleRel(client, vehicle);
  });
  return c.json({ vehicle }, 201);
});

// BL-072 + BL-V3-005 Van Loading, Weight Capacity & Warehouse Stock Reconciliation
distribution.get('/van-loads', requirePermission('distribution', 'view'), (c) => {
  const loads = filterByTenantAndBranch(memoryStore.enterprise.vanLoads, c, { allowUnassignedBranch: true });
  return c.json({
    vanLoads: loads.map((vl) => ({
      ...vl,
      vehicleReg: memoryStore.enterprise.vehicles.find((vh) => vh.id === vl.vehicleId)?.regNo || 'Vehicle',
      routeName: vl.routeId ? (memoryStore.enterprise.routes.find((r) => r.id === vl.routeId)?.name || 'Route') : null,
    })),
  });
});

distribution.post('/van-loads', requirePermission('distribution', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const vehicle = memoryStore.enterprise.vehicles.find((v) => v.id === body.vehicleId && v.businessId === businessId);
  if (!vehicle) return c.json({ error: { code: 'VEHICLE_NOT_FOUND', message: 'Vehicle not found' } }, 404);
  assertBranchAccess(c, vehicle.branchId);
  const branchId = resolveEffectiveBranchId(c, body.branchId || vehicle.branchId);

  const rawItems: Array<{ itemId: string; description?: string; loadedQty: number; returnedQty?: number }> =
    Array.isArray(body.items) ? body.items : [];

  let computedWeightKg = 0;
  let missingItemWeight = false;
  for (const li of rawItems) {
    const qty = Number(li.loadedQty || 0);
    if (qty <= 0) {
      return c.json({ error: { code: 'INVALID_QTY', message: 'Loaded item quantity must be > 0' } }, 400);
    }
    const item = memoryStore.items.find((it) => it.id === li.itemId && it.businessId === businessId);
    if (!item) {
      return c.json({ error: { code: 'ITEM_NOT_FOUND', message: 'Loaded item does not belong to this business' } }, 400);
    }
    if (item.unitWeightKg !== null && item.unitWeightKg !== undefined && Number(item.unitWeightKg) > 0) {
      computedWeightKg += qty * Number(item.unitWeightKg);
    } else {
      missingItemWeight = true;
    }
  }

  const explicitWeight = body.measuredWeightKg !== undefined && body.measuredWeightKg !== null
    ? Number(body.measuredWeightKg)
    : body.totalWeightKg !== undefined && body.totalWeightKg !== null
      ? Number(body.totalWeightKg)
      : null;

  if (rawItems.length > 0 && missingItemWeight && explicitWeight === null) {
    return c.json({
      error: {
        code: 'MISSING_ITEM_WEIGHT',
        message: 'One or more loaded items lack unitWeightKg in Item Master; provide measuredWeightKg or set item weights.',
      },
    }, 400);
  }
  const totalWeightKg = explicitWeight !== null ? explicitWeight : computedWeightKg;
  if (totalWeightKg > vehicle.capacityKg) {
    return c.json({ error: { code: 'CAPACITY_EXCEEDED', message: `Load (${totalWeightKg} kg) exceeds vehicle capacity (${vehicle.capacityKg} kg)` } }, 400);
  }
  if (rawItems.length === 0) {
    return c.json({ error: { code: 'EMPTY_VAN_LOAD', message: 'At least one item must be loaded onto the van' } }, 400);
  }

  const loadDate = body.loadDate || new Date().toISOString().split('T')[0];
  const whId = body.warehouseId || getOrCreateDefaultWarehouse(businessId).id;

  // Validate warehouse stock before loading unless explicitly referencing pre-invoiced documentIds
  const hasLinkedInvoices = Array.isArray(body.documentIds) && body.documentIds.length > 0;
  if (!hasLinkedInvoices) {
    for (const li of rawItems) {
      const item = memoryStore.items.find((it) => it.id === li.itemId && it.businessId === businessId);
      if (item?.trackStock && (item.stockQty || 0) < Number(li.loadedQty || 0)) {
        return c.json({
          error: {
            code: 'INSUFFICIENT_STOCK',
            message: `Insufficient stock for ${item.name}: available ${item.stockQty || 0}, requested ${li.loadedQty}`,
          },
        }, 400);
      }
    }
  }

  const vanLoad = await memoryStore.runAtomic(async (client) => {
    const loadNo = body.loadNo || await allocateEntDocNo(businessId, 'VAN', loadDate, client);
    const vl: VanLoad = {
      id: crypto.randomUUID(),
      businessId,
      branchId,
      loadNo,
      loadDate,
      vehicleId: vehicle.id,
      routeId: body.routeId || null,
      dseId: body.dseId || null,
      status: 'dispatched',
      measuredWeightKg: Number(totalWeightKg.toFixed(4)),
      settledAt: null,
      discrepancyNotes: null,
      items: rawItems.map((i) => ({
        itemId: i.itemId,
        itemName: i.description || memoryStore.items.find((it) => it.id === i.itemId)?.name || 'Item',
        loadedQty: Number(i.loadedQty || 0),
        deliveredQty: 0,
        returnedQty: Number(i.returnedQty || 0),
        damagedQty: 0,
      })),
      documentIds: Array.isArray(body.documentIds) ? body.documentIds : [],
    };
    memoryStore.enterprise.vanLoads.push(vl);
    if (client) await upsertVanLoadRel(client, vl);

    if (!hasLinkedInvoices) {
      for (const li of vl.items) {
        const item = memoryStore.items.find((it) => it.id === li.itemId && it.businessId === businessId);
        if (item?.trackStock) {
          await adjustStockAndBatch({
            businessId,
            itemId: li.itemId,
            warehouseId: whId,
            deltaQty: -li.loadedQty,
            unitCost: item.avgCost || item.purchasePrice || 0,
            refType: 'van_load',
            refId: vl.id,
            notes: `Van dispatch ${vl.loadNo}`,
            client,
          });
        }
      }
    }

    recordAuditLog({ businessId, userId: c.get('user').id, action: 'VAN_LOAD_DISPATCHED', entity: 'van_loads', entityId: vl.id, details: { loadNo: vl.loadNo, vehicle: vehicle.regNo, totalWeightKg }, client });
    return vl;
  });

  return c.json({ vanLoad }, 201);
});

distribution.post('/van-loads/:id/settle', requirePermission('distribution', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const vl = memoryStore.enterprise.vanLoads.find((v) => v.id === id && (isAll || v.businessId === reqBizId));
  if (!vl) return c.json({ error: { code: 'NOT_FOUND', message: 'Van load not found' } }, 404);
  assertBranchAccess(c, vl.branchId);
  if (vl.status === 'settled') return c.json({ error: { code: 'ALREADY_SETTLED', message: 'Van load already settled' } }, 400);

  const settledLines: Array<{ itemId: string; deliveredQty: number; returnedQty: number; damagedQty?: number }> =
    Array.isArray(body.items) ? body.items : [];
  const whId = body.warehouseId || getOrCreateDefaultWarehouse(vl.businessId).id;

  await memoryStore.runAtomic(async (client) => {
    for (const loaded of vl.items) {
      const sLine = settledLines.find((s) => s.itemId === loaded.itemId);
      const delivered = sLine ? Number(sLine.deliveredQty || 0) : loaded.loadedQty;
      const returned = sLine ? Number(sLine.returnedQty || 0) : 0;
      const damaged = sLine ? Number(sLine.damagedQty || 0) : 0;
      if (delivered < 0 || returned < 0 || damaged < 0) {
        throw Object.assign(new Error('Settlement quantities cannot be negative'), { status: 400, code: 'INVALID_QTY' });
      }
      const totalAccounted = Number((delivered + returned + damaged).toFixed(4));
      if (Math.abs(totalAccounted - loaded.loadedQty) > 0.0001 && !body.discrepancyNotes) {
        throw Object.assign(
          new Error(`Quantity mismatch for ${loaded.itemName}: loaded ${loaded.loadedQty}, accounted ${totalAccounted}. Provide discrepancyNotes.`),
          { status: 400, code: 'RECONCILIATION_MISMATCH' }
        );
      }
      loaded.deliveredQty = delivered;
      loaded.returnedQty = returned;
      loaded.damagedQty = damaged;

      if (returned > 0 && vl.documentIds.length === 0) {
        const item = memoryStore.items.find((it) => it.id === loaded.itemId && it.businessId === vl.businessId);
        if (item?.trackStock) {
          await adjustStockAndBatch({
            businessId: vl.businessId,
            itemId: loaded.itemId,
            warehouseId: whId,
            deltaQty: returned,
            unitCost: item.avgCost || item.purchasePrice || 0,
            refType: 'van_return',
            refId: vl.id,
            notes: `Van return ${vl.loadNo}`,
            client,
          });
        }
      }
    }

    vl.status = 'settled';
    vl.settledAt = new Date().toISOString();
    vl.discrepancyNotes = body.discrepancyNotes || null;
    if (client) await upsertVanLoadRel(client, vl);
    recordAuditLog({ businessId: vl.businessId, userId: c.get('user').id, action: 'VAN_LOAD_SETTLED', entity: 'van_loads', entityId: vl.id, details: { loadNo: vl.loadNo, discrepancyNotes: vl.discrepancyNotes }, client });
  });

  return c.json({ vanLoad: vl });
});

// BL-073, BL-074 & BL-V3-006 Delivery POD Tracking & Integrated AR Receipt / PDC Posting
distribution.get('/deliveries', requirePermission('distribution', 'view'), (c) => {
  const deliveries = filterByTenantAndBranch(memoryStore.enterprise.deliveries, c, { allowUnassignedBranch: true });
  const totalCash = deliveries.reduce((s, d) => s + d.collectedCash, 0);
  const totalCheque = deliveries.reduce((s, d) => s + d.collectedCheque, 0);
  const totalUpi = deliveries.reduce((s, d) => s + d.collectedUpi, 0);
  return c.json({
    deliveries: deliveries.map((d) => {
      const doc = memoryStore.documents.find((x) => x.id === d.documentId);
      return {
        ...d,
        docNo: doc?.docNo || 'Invoice',
        docTotal: doc?.total || 0,
      };
    }),
    remittanceSummary: {
      totalCash,
      totalCheque,
      totalUpi,
      totalCollected: totalCash + totalCheque + totalUpi,
    },
  });
});

distribution.post('/deliveries', requirePermission('distribution', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');

  const doc = body.documentId ? memoryStore.documents.find((d) => d.id === body.documentId && d.businessId === businessId) : null;
  if (!doc) {
    return c.json({ error: { code: 'DOCUMENT_NOT_FOUND', message: 'Valid invoice documentId for business is required' } }, 404);
  }
  assertBranchAccess(c, doc.branchId);
  if (doc.docType !== 'sales_invoice' || doc.status !== 'posted') {
    return c.json({ error: { code: 'POSTED_INVOICE_REQUIRED', message: 'Delivery collection requires a posted Sales Invoice' } }, 400);
  }
  if (body.vanLoadId && !memoryStore.enterprise.vanLoads.some((v) => v.id === body.vanLoadId && v.businessId === businessId)) {
    return c.json({ error: { code: 'VAN_LOAD_NOT_FOUND', message: 'vanLoadId does not belong to this business' } }, 400);
  }
  if (body.vehicleId && !memoryStore.enterprise.vehicles.some((v) => v.id === body.vehicleId && v.businessId === businessId)) {
    return c.json({ error: { code: 'VEHICLE_NOT_FOUND', message: 'vehicleId does not belong to this business' } }, 400);
  }

  const collectedCash = Math.round(Number(body.collectedCash || 0));
  const collectedCheque = Math.round(Number(body.collectedCheque || 0));
  const collectedUpi = Math.round(Number(body.collectedUpi || 0));
  if (collectedCash < 0 || collectedCheque < 0 || collectedUpi < 0) {
    return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Collection amounts cannot be negative' } }, 400);
  }

  const idemKey = String(body.idempotencyKey || c.req.header('Idempotency-Key') || '').trim() || null;
  if (idemKey) {
    const existing = memoryStore.enterprise.deliveries.find((d) => d.businessId === businessId && d.idempotencyKey === idemKey);
    if (existing) {
      return c.json({ delivery: existing, idempotentReplay: true }, 200);
    }
  }

  const collectionDate = body.collectionDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, collectionDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period locked through ${memoryStore.businesses.find((b) => b.id === businessId)?.lockedUntilDate}` } }, 403);
  }

  const cashUpiTotal = collectedCash + collectedUpi;
  const remainingUnpaid = Math.max(0, Number(doc.total || 0) - Number(doc.paidAmount || 0));
  if (cashUpiTotal > remainingUnpaid) {
    return c.json({
      error: {
        code: 'OVERPAYMENT_BLOCKED',
        message: `Cash+UPI collection (${cashUpiTotal}) exceeds remaining unpaid invoice balance (${remainingUnpaid})`,
      },
    }, 400);
  }

  const { delivery, postedReceipts, createdCheque } = await withEntityLock(`delivery:${doc.id}`, () =>
    memoryStore.runAtomic(async (client) => {
      if (idemKey) {
        const dup = memoryStore.enterprise.deliveries.find((d) => d.businessId === businessId && d.idempotencyKey === idemKey);
        if (dup) return { delivery: dup, postedReceipts: [], createdCheque: null };
      }

      const arAcc = await ensureSystemAccount(businessId, '1030', 'Accounts Receivable (Sundry Debtors)', 'asset', client);
      const cashAcc = await ensureSystemAccount(businessId, '1010', 'Cash in Hand', 'asset', client);
      const bankAcc = await ensureSystemAccount(businessId, '1020', 'Primary Bank Current A/c', 'asset', client);

      const receipts: any[] = [];
      const postReceipt = async (mode: 'cash' | 'upi', amt: number, accId: string) => {
        if (amt <= 0) return;
        const payId = crypto.randomUUID();
        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: collectionDate,
          narration: `Delivery Receipt (${mode.toUpperCase()}) for ${doc.docNo}`,
          sourceType: 'receipt',
          sourceId: payId,
          createdBy: user.id,
          lines: [
            { accountId: accId, debit: amt, credit: 0 },
            { accountId: arAcc.id, partyId: doc.partyId, debit: 0, credit: amt },
          ],
        });
        const payment = {
          id: payId,
          businessId,
          kind: 'receipt' as const,
          partyId: doc.partyId,
          payDate: collectionDate,
          mode,
          bankAccountId: accId,
          chequeId: null,
          amount: amt,
          reference: body.podNote || `DEL-${doc.docNo}`,
          entryId: je.id,
          status: 'posted' as const,
          allocations: [{ documentId: doc.id, amount: amt }],
        };
        memoryStore.payments.push(payment);
        receipts.push(payment);
        if (client) {
          await insertJournalEntryRel(client, je);
          await insertPaymentRel(client, payment);
        }
      };

      await postReceipt('cash', collectedCash, cashAcc.id);
      await postReceipt('upi', collectedUpi, bankAcc.id);

      if (cashUpiTotal > 0) {
        doc.paidAmount = Math.min(doc.total, Number(doc.paidAmount || 0) + cashUpiTotal);
        doc.version = Number(doc.version || 1) + 1;
        if (client) await upsertDocumentRel(client, doc);
      }

      let chqRecord: any = null;
      if (collectedCheque > 0) {
        chqRecord = {
          id: crypto.randomUUID(),
          businessId,
          direction: 'received' as const,
          partyId: doc.partyId,
          chequeNo: String(body.chequeNo || `DEL-${doc.docNo.slice(-4)}`),
          bankName: String(body.bankName || 'Customer Bank'),
          branch: body.bankBranch || null,
          bankAccountId: bankAcc.id,
          amount: collectedCheque,
          chequeDate: body.chequeDate || collectionDate,
          txnDate: collectionDate,
          status: 'pending' as const,
          bounceReason: null,
          bankCharges: 0,
          snoozedUntil: null,
          remarks: `Collected on delivery of ${doc.docNo}`,
          version: 1,
          createdAt: new Date().toISOString(),
        };
        memoryStore.cheques.push(chqRecord);
        if (client) await upsertChequeRel(client, chqRecord);
      }

      const del: DeliveryRecord = {
        id: crypto.randomUUID(),
        businessId,
        branchId: doc.branchId || resolveEffectiveBranchId(c, body.branchId),
        partyId: doc.partyId,
        documentId: doc.id,
        vanLoadId: body.vanLoadId || null,
        vehicleId: body.vehicleId || null,
        status: body.status || 'delivered',
        collectedCash,
        collectedCheque,
        collectedUpi,
        receiptId: receipts[0]?.id || null,
        chequeId: chqRecord?.id || null,
        settlementStatus: cashUpiTotal > 0 ? 'receipt_posted' : collectedCheque > 0 ? 'pdc_pending' : 'settled',
        idempotencyKey: idemKey,
        podNote: body.podNote || null,
        failureReason: body.failureReason || null,
      };
      memoryStore.enterprise.deliveries.push(del);
      if (client) await upsertDeliveryRel(client, del);

      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'DELIVERY_RECORDED',
        entity: 'deliveries',
        entityId: del.id,
        details: { docNo: doc.docNo, collectedCash, collectedUpi, collectedCheque, receiptIds: receipts.map((r) => r.id), chequeId: chqRecord?.id || null },
        client,
      });
      return { delivery: del, postedReceipts: receipts, createdCheque: chqRecord };
    })
  );

  return c.json({ delivery, receipts: postedReceipts, cheque: createdCheque }, 201);
});

// BL-075 & BL-V3-016 Salesperson Target & Productivity KPI Dashboard (Strictly Posted + Date/Branch Filtered)
distribution.get('/kpi', requireAnyPermission([['distribution', 'view'], ['reports', 'view'], ['dashboard', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const fromDate = c.req.query('fromDate') || '2000-01-01';
  const toDate = c.req.query('toDate') || '2099-12-31';

  const branchDocs = filterByTenantAndBranch(memoryStore.documents, c, { allowUnassignedBranch: true });
  const invoices = branchDocs.filter(
    (d) => d.businessId === businessId && d.docType === 'sales_invoice' && d.status === 'posted' && d.docDate >= fromDate && d.docDate <= toDate
  );
  const returns = branchDocs.filter(
    (d) => d.businessId === businessId && d.docType === 'credit_note' && d.status === 'posted' && d.docDate >= fromDate && d.docDate <= toDate
  );

  const totalSales = invoices.reduce((s, d) => s + d.total, 0);
  const totalReturns = returns.reduce((s, d) => s + d.total, 0);
  const netSales = totalSales - totalReturns;
  const distinctBilledRetailers = new Set(invoices.map((d) => d.partyId)).size;
  const totalCustomers = memoryStore.parties.filter((p) => p.businessId === businessId && p.kind === 'customer' && p.isActive !== false).length;

  const docDateMap = new Map(memoryStore.documents.map((d) => [d.id, d.docDate]));
  const vanLoadDateMap = new Map(memoryStore.enterprise.vanLoads.map((vl) => [vl.id, vl.loadDate]));
  const deliveries = filterByTenantAndBranch(memoryStore.enterprise.deliveries, c, { allowUnassignedBranch: true });
  const deliveredCount = deliveries.filter((d) => {
    if (d.businessId !== businessId || d.status !== 'delivered') return false;
    const refDate = (d.vanLoadId ? vanLoadDateMap.get(d.vanLoadId) : null) || docDateMap.get(d.documentId) || '';
    if (!refDate) return true;
    return refDate >= fromDate && refDate <= toDate;
  }).length;

  // Map posted invoices to DSE via sourceDocId -> sales_documents.dseId
  const salesDocDseMap = new Map<string, string>();
  for (const sd of memoryStore.enterprise.salesDocuments) {
    if (sd.businessId === businessId && sd.dseId) salesDocDseMap.set(sd.id, sd.dseId);
  }

  const dseList = filterByTenantAndBranch(memoryStore.enterprise.salesPersons, c, { allowUnassignedBranch: true });
  const dseBreakdown = dseList.map((dse) => {
    const dseInvoices = invoices.filter((inv) => inv.sourceDocId && salesDocDseMap.get(inv.sourceDocId) === dse.id);
    const achieved = dseInvoices.reduce((s, inv) => s + inv.total, 0);
    return {
      dseId: dse.id,
      name: dse.name,
      territory: dse.territory || 'General',
      monthlyTarget: dse.monthlyTarget,
      achieved,
      attainmentPct: dse.monthlyTarget > 0 ? Number(((achieved / dse.monthlyTarget) * 100).toFixed(1)) : 0,
      invoiceCount: dseInvoices.length,
    };
  });

  return c.json({
    period: { fromDate, toDate },
    metrics: {
      totalSales,
      totalReturns,
      netSales,
      invoiceCount: invoices.length,
      billedRetailers: distinctBilledRetailers,
      sbdCoveragePct: totalCustomers > 0 ? Number(((distinctBilledRetailers / totalCustomers) * 100).toFixed(1)) : 0,
      srnReturnRatePct: totalSales > 0 ? Number(((totalReturns / totalSales) * 100).toFixed(2)) : 0,
      dgpDeliveredCount: deliveredCount,
    },
    formulaConfirmationPending: ['DGP', 'SBD'],
    dseBreakdown,
  });
});

export { distribution as distributionRoutes };
