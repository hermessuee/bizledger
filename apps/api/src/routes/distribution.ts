import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission, hasMenuPermission } from '../middleware/permissions';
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
  KpiConfig,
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
  upsertChequeDocumentRel,
  updateDocumentPaidAmountRel,
  upsertBusinessRel,
} from '../db-relational';
import {
  resolveEffectiveBusinessId,
  resolveEffectiveBranchId,
  assertBranchAccess,
  withEntityLock,
  isGlobalSuperAdmin,
  isBranchRestrictedUser,
  filterByTenantAndBranch,
  allocateEntDocNo,
  getOrCreateDefaultWarehouse,
  adjustStockAndBatch,
  ensureSystemAccount,
} from '../enterprise-utils';

const DEFAULT_KPI_CONFIG: KpiConfig = {
  dgpMode: 'delivered_invoices',
  sbdMode: 'billed_retailers_pct',
  sbdTargetOutlets: 0,
  srnMode: 'net_deduct_from_dse',
  volumeUnit: 'inr',
  periodDays: 30,
};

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

// BL-072, BL-V3-005 & BL-V4-004 Van Loading, Warehouse Stock Locking & Settlement Integrity
distribution.get('/van-loads', requirePermission('distribution', 'view'), (c) => {
  const user = c.get('user');
  const loads = filterByTenantAndBranch(memoryStore.enterprise.vanLoads, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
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
  const user = c.get('user');
  const vehicle = memoryStore.enterprise.vehicles.find((v) => v.id === body.vehicleId && v.businessId === businessId);
  if (!vehicle) return c.json({ error: { code: 'VEHICLE_NOT_FOUND', message: 'Vehicle not found' } }, 404);
  if (vehicle.branchId) assertBranchAccess(c, vehicle.branchId);
  const branchId = resolveEffectiveBranchId(c, body.branchId || vehicle.branchId);

  const rawItems: Array<{ itemId: string; description?: string; loadedQty: number; returnedQty?: number }> =
    Array.isArray(body.items) ? body.items : [];

  let computedWeightKg = 0;
  let allItemsHaveWeight = rawItems.length > 0;
  const aggLoadedByItem = new Map<string, number>();
  for (const li of rawItems) {
    const qty = Number(li.loadedQty || 0);
    if (!Number.isFinite(qty) || qty <= 0) {
      return c.json({ error: { code: 'INVALID_QTY', message: 'Loaded item quantity must be > 0' } }, 400);
    }
    const item = memoryStore.items.find((it) => it.id === li.itemId && it.businessId === businessId);
    if (!item) {
      return c.json({ error: { code: 'ITEM_NOT_FOUND', message: 'Loaded item does not belong to this business' } }, 400);
    }
    aggLoadedByItem.set(li.itemId, Number(((aggLoadedByItem.get(li.itemId) || 0) + qty).toFixed(4)));
    if (item.unitWeightKg !== null && item.unitWeightKg !== undefined && Number(item.unitWeightKg) > 0) {
      computedWeightKg += qty * Number(item.unitWeightKg);
    } else {
      allItemsHaveWeight = false;
    }
  }

  const explicitWeight = body.measuredWeightKg !== undefined && body.measuredWeightKg !== null
    ? Number(body.measuredWeightKg)
    : body.totalWeightKg !== undefined && body.totalWeightKg !== null
      ? Number(body.totalWeightKg)
      : null;

  if (rawItems.length > 0 && !allItemsHaveWeight && explicitWeight === null) {
    return c.json({
      error: {
        code: 'MISSING_ITEM_WEIGHT',
        message: 'One or more loaded items lack unitWeightKg in Item Master; provide measuredWeightKg or set item weights.',
      },
    }, 400);
  }
  if (rawItems.length > 0 && allItemsHaveWeight && explicitWeight !== null && computedWeightKg > 0) {
    const variancePct = Math.abs(explicitWeight - computedWeightKg) / computedWeightKg;
    const canApproveVariance = user.role === 'owner' || user.role === 'super_admin' || hasMenuPermission(user, 'distribution', 'delete');
    if (variancePct > 0.05 && !(body.weightVarianceApproved && canApproveVariance && body.discrepancyNotes)) {
      return c.json({
        error: {
          code: 'WEIGHT_VARIANCE_UNAUTHORIZED',
          message: `Measured weight (${explicitWeight} kg) differs >5% from calculated SKU weight (${computedWeightKg.toFixed(2)} kg) without manager approval & notes.`,
        },
      }, 403);
    }
  }

  const totalWeightKg = explicitWeight !== null ? explicitWeight : computedWeightKg;
  if (totalWeightKg > vehicle.capacityKg) {
    return c.json({ error: { code: 'CAPACITY_EXCEEDED', message: `Load (${totalWeightKg} kg) exceeds vehicle capacity (${vehicle.capacityKg} kg)` } }, 400);
  }
  if (rawItems.length === 0) {
    return c.json({ error: { code: 'EMPTY_VAN_LOAD', message: 'At least one item must be loaded onto the van' } }, 400);
  }

  const whId = body.warehouseId || getOrCreateDefaultWarehouse(businessId).id;
  if (!memoryStore.warehouses.some((w) => w.id === whId && w.businessId === businessId)) {
    return c.json({ error: { code: 'WAREHOUSE_NOT_FOUND', message: 'Selected warehouse does not belong to this business' } }, 404);
  }

  // Validate linked posted invoices & line quantities when documentIds are supplied
  const docIds: string[] = Array.isArray(body.documentIds) ? body.documentIds : [];
  const hasLinkedInvoices = docIds.length > 0;
  if (hasLinkedInvoices) {
    const invoicedQtyByItem = new Map<string, number>();
    for (const dId of docIds) {
      const invDoc = memoryStore.documents.find((d) => d.id === dId && d.businessId === businessId && d.docType === 'sales_invoice' && d.status === 'posted');
      if (!invDoc) {
        return c.json({ error: { code: 'INVALID_LINKED_INVOICE', message: `Linked invoice ${dId} not found or not posted` } }, 400);
      }
      if (isBranchRestrictedUser(user)) assertBranchAccess(c, invDoc.branchId);
      for (const l of invDoc.lines || []) {
        if (l.itemId) {
          invoicedQtyByItem.set(l.itemId, Number(((invoicedQtyByItem.get(l.itemId) || 0) + Number(l.qty || 0)).toFixed(4)));
        }
      }
    }
    for (const [itemIdKey, loadedQty] of aggLoadedByItem.entries()) {
      const billedQty = invoicedQtyByItem.get(itemIdKey) || 0;
      if (loadedQty > billedQty + 0.0001) {
        return c.json({
          error: {
            code: 'VAN_INVOICE_QTY_MISMATCH',
            message: `Loaded qty (${loadedQty}) exceeds linked invoice billed qty (${billedQty}) for item ${itemIdKey}`,
          },
        }, 400);
      }
    }
  }

  const loadDate = body.loadDate || new Date().toISOString().split('T')[0];

  const vanLoad = await withEntityLock(`warehouse_van:${whId}`, () =>
    memoryStore.runAtomic(async (client) => {
      if (!hasLinkedInvoices) {
        for (const [itemIdKey, neededQty] of aggLoadedByItem.entries()) {
          const item = memoryStore.items.find((it) => it.id === itemIdKey && it.businessId === businessId);
          if (!item?.trackStock) continue;
          let whAvail = memoryStore.itemWarehouseStock.find((s) => s.itemId === itemIdKey && s.warehouseId === whId)?.qty ?? 0;
          if (client) {
            const whLockRes = await client.query(
              `SELECT qty FROM item_warehouse_stock WHERE item_id = $1 AND warehouse_id = $2 FOR UPDATE`,
              [itemIdKey, whId]
            );
            if (whLockRes.rowCount && whLockRes.rows[0]) {
              whAvail = Number(whLockRes.rows[0].qty || 0);
            }
          }
          if (whAvail < neededQty) {
            throw Object.assign(
              new Error(`Insufficient stock in selected warehouse for ${item.name}: available ${whAvail}, requested ${neededQty}`),
              { status: 400, code: 'INSUFFICIENT_WAREHOUSE_STOCK' }
            );
          }
        }
      }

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
        discrepancyNotes: body.discrepancyNotes || null,
        discrepancyApprovedBy: body.weightVarianceApproved ? user.id : null,
        items: rawItems.map((i) => ({
          itemId: i.itemId,
          itemName: i.description || memoryStore.items.find((it) => it.id === i.itemId)?.name || 'Item',
          loadedQty: Number(i.loadedQty || 0),
          deliveredQty: 0,
          returnedQty: Number(i.returnedQty || 0),
          damagedQty: 0,
        })),
        documentIds: docIds,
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
              unitCost: item.avgCost ?? item.purchasePrice ?? 0,
              refType: 'van_load',
              refId: vl.id,
              notes: `Van dispatch ${vl.loadNo}`,
              client,
            });
          }
        }
      }

      recordAuditLog({ businessId, userId: user.id, action: 'VAN_LOAD_DISPATCHED', entity: 'van_loads', entityId: vl.id, details: { loadNo: vl.loadNo, vehicle: vehicle.regNo, warehouseId: whId, totalWeightKg }, client });
      return vl;
    })
  );

  return c.json({ vanLoad }, 201);
});

distribution.post('/van-loads/:id/settle', requirePermission('distribution', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const vl = memoryStore.enterprise.vanLoads.find((v) => v.id === id && (isAll || v.businessId === reqBizId));
  if (!vl) return c.json({ error: { code: 'NOT_FOUND', message: 'Van load not found' } }, 404);
  if (vl.branchId || isBranchRestrictedUser(user)) assertBranchAccess(c, vl.branchId);

  const settledLines: Array<{ itemId: string; deliveredQty: number; returnedQty: number; damagedQty?: number }> =
    Array.isArray(body.items) ? body.items : [];
  if (settledLines.length === 0) {
    return c.json({ error: { code: 'EXPLICIT_SETTLEMENT_REQUIRED', message: 'Explicit settlement item quantities (deliveredQty, returnedQty, damagedQty) are required.' } }, 400);
  }
  const whId = body.warehouseId || getOrCreateDefaultWarehouse(vl.businessId).id;
  if (!memoryStore.warehouses.some((w) => w.id === whId && w.businessId === vl.businessId)) {
    return c.json({ error: { code: 'WAREHOUSE_NOT_FOUND', message: 'Selected warehouse does not belong to this business' } }, 404);
  }

  await withEntityLock(`van_load:${vl.id}`, () =>
    memoryStore.runAtomic(async (client) => {
      if (client) {
        const lockRes = await client.query(`SELECT status, items FROM van_loads WHERE id = $1 FOR UPDATE`, [vl.id]);
        if (lockRes.rowCount && lockRes.rows[0]) {
          vl.status = lockRes.rows[0].status;
          vl.items = Array.isArray(lockRes.rows[0].items) ? lockRes.rows[0].items : vl.items;
        }
      }
      if (vl.status === 'settled') {
        throw Object.assign(new Error('Van load already settled'), { status: 400, code: 'ALREADY_SETTLED' });
      }

      const canApproveDiscrepancy = user.role === 'owner' || user.role === 'super_admin' || hasMenuPermission(user, 'distribution', 'delete');
      let hasDiscrepancy = false;

      for (const loaded of vl.items) {
        const sLine = settledLines.find((s) => s.itemId === loaded.itemId);
        if (!sLine || sLine.deliveredQty === undefined || sLine.returnedQty === undefined) {
          throw Object.assign(
            new Error(`Missing explicit settlement quantities for item ${loaded.itemName}`),
            { status: 400, code: 'EXPLICIT_SETTLEMENT_REQUIRED' }
          );
        }
        const delivered = Number(sLine.deliveredQty);
        const returned = Number(sLine.returnedQty);
        const damaged = Number(sLine.damagedQty || 0);
        if (delivered < 0 || returned < 0 || damaged < 0 || !Number.isFinite(delivered + returned + damaged)) {
          throw Object.assign(new Error('Settlement quantities must be valid non-negative numbers'), { status: 400, code: 'INVALID_QTY' });
        }
        const totalAccounted = Number((delivered + returned + damaged).toFixed(4));
        if (Math.abs(totalAccounted - loaded.loadedQty) > 0.0001) {
          hasDiscrepancy = true;
          if (!body.discrepancyNotes || !canApproveDiscrepancy) {
            throw Object.assign(
              new Error(`Quantity mismatch for ${loaded.itemName} (loaded ${loaded.loadedQty}, accounted ${totalAccounted}): authorized discrepancy approval & notes required.`),
              { status: canApproveDiscrepancy ? 400 : 403, code: 'DISCREPANCY_APPROVAL_REQUIRED' }
            );
          }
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
              unitCost: item.avgCost ?? item.purchasePrice ?? 0,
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
      vl.discrepancyApprovedBy = hasDiscrepancy ? user.id : null;
      if (client) await upsertVanLoadRel(client, vl);
      recordAuditLog({ businessId: vl.businessId, userId: user.id, action: 'VAN_LOAD_SETTLED', entity: 'van_loads', entityId: vl.id, details: { loadNo: vl.loadNo, hasDiscrepancy, discrepancyNotes: vl.discrepancyNotes }, client });
    })
  );

  return c.json({ vanLoad: vl });
});

// BL-073, BL-074, BL-V3-006 & BL-V4-001 Delivery POD Tracking & Row-Locked AR Receipt / PDC Posting
distribution.get('/deliveries', requirePermission('distribution', 'view'), (c) => {
  const user = c.get('user');
  const deliveries = filterByTenantAndBranch(memoryStore.enterprise.deliveries, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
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
  if (doc.branchId || isBranchRestrictedUser(user)) assertBranchAccess(c, doc.branchId);
  if (doc.docType !== 'sales_invoice' || doc.status !== 'posted') {
    return c.json({ error: { code: 'POSTED_INVOICE_REQUIRED', message: 'Delivery collection requires a posted Sales Invoice' } }, 400);
  }
  if (body.vanLoadId) {
    const vl = memoryStore.enterprise.vanLoads.find((v) => v.id === body.vanLoadId && v.businessId === businessId);
    if (!vl) return c.json({ error: { code: 'VAN_LOAD_NOT_FOUND', message: 'vanLoadId does not belong to this business' } }, 400);
    if (isBranchRestrictedUser(user)) assertBranchAccess(c, vl.branchId);
  }
  if (body.vehicleId) {
    const veh = memoryStore.enterprise.vehicles.find((v) => v.id === body.vehicleId && v.businessId === businessId);
    if (!veh) return c.json({ error: { code: 'VEHICLE_NOT_FOUND', message: 'vehicleId does not belong to this business' } }, 400);
    if (veh.branchId && isBranchRestrictedUser(user)) assertBranchAccess(c, veh.branchId);
  }

  const collectedCash = Math.round(Number(body.collectedCash || 0));
  const collectedCheque = Math.round(Number(body.collectedCheque || 0));
  const collectedUpi = Math.round(Number(body.collectedUpi || 0));
  if (!Number.isFinite(collectedCash + collectedCheque + collectedUpi) || collectedCash < 0 || collectedCheque < 0 || collectedUpi < 0) {
    return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Collection amounts must be non-negative' } }, 400);
  }

  const idemKey = String(body.idempotencyKey || c.req.header('Idempotency-Key') || '').trim();
  if (!idemKey) {
    return c.json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'An Idempotency-Key header or body.idempotencyKey is required for delivery collection.' } }, 400);
  }

  const collectionDate = body.collectionDate || new Date().toISOString().split('T')[0];
  const deliveredAt = body.deliveredAt || collectionDate;
  if (memoryStore.isDateLocked(businessId, collectionDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period locked through ${memoryStore.businesses.find((b) => b.id === businessId)?.lockedUntilDate}` } }, 403);
  }

  let result: { delivery: any; postedReceipts: any[]; createdCheque: any; idempotentReplay: boolean };
  try {
    result = await withEntityLock(`invoice_payment:${doc.id}`, () =>
      memoryStore.runIsolatedTx(async (client, onCommit) => {
        if (client) {
          const dbDup = await client.query(
            `SELECT id FROM deliveries WHERE business_id = $1 AND idempotency_key = $2`,
            [businessId, idemKey]
          );
          if (dbDup.rowCount && dbDup.rows[0]) {
            const existingMem = memoryStore.enterprise.deliveries.find((d) => d.id === dbDup.rows[0].id);
            if (existingMem) return { delivery: existingMem, postedReceipts: [], createdCheque: null, idempotentReplay: true };
          }
        }
        const dup = memoryStore.enterprise.deliveries.find((d) => d.businessId === businessId && d.idempotencyKey === idemKey);
        if (dup) return { delivery: dup, postedReceipts: [], createdCheque: null, idempotentReplay: true };

        // Row-lock the invoice and reload authoritative total / paidAmount inside transaction (BL-V4-001 & CR-07)
        let authTotal = Number(doc.total || 0);
        let authPaid = Number(doc.paidAmount || 0);
        let authVer = Number(doc.version || 1);
        if (client) {
          const invLock = await client.query(
            `SELECT total, paid_amount, status, version FROM documents WHERE id = $1 FOR UPDATE`,
            [doc.id]
          );
          if (!invLock.rowCount || !invLock.rows[0]) {
            throw Object.assign(new Error('Invoice not found inside transaction'), { statusCode: 404, code: 'DOCUMENT_NOT_FOUND' });
          }
          const row = invLock.rows[0];
          if (row.status !== 'posted') {
            throw Object.assign(new Error('Invoice is no longer posted'), { statusCode: 400, code: 'POSTED_INVOICE_REQUIRED' });
          }
          authTotal = Number(row.total || doc.total);
          authPaid = Number(row.paid_amount || 0);
          authVer = Number(row.version || doc.version);
        }

        // CR-07: Calculate authoritative pending uncleared cheque exposure from PostgreSQL (cheque_documents + deliveries)
        let pendingChequeExposure = 0;
        if (client) {
          const pendingByCheque = new Map<string, number>();
          const cdCheck = await client.query(`SELECT to_regclass('public.cheque_documents') IS NOT NULL AS exists`);
          if (cdCheck.rows[0]?.exists) {
            const cdRes = await client.query(
              `SELECT cd.cheque_id, COALESCE(cd.amount, c.amount) AS amt
               FROM cheque_documents cd
               JOIN cheques c ON c.id = cd.cheque_id
               WHERE cd.document_id = $1 AND c.status IN ('pending', 'deposited')
               FOR UPDATE OF c`,
              [doc.id]
            );
            for (const r of cdRes.rows) {
              pendingByCheque.set(r.cheque_id, Number(r.amt || 0));
            }
          }
          const delChqRes = await client.query(
            `SELECT c.id AS cheque_id, c.amount AS amt
             FROM deliveries d
             JOIN cheques c ON c.id = d.cheque_id
             WHERE d.business_id = $1 AND d.document_id = $2 AND c.status IN ('pending', 'deposited')
             FOR UPDATE OF c`,
            [businessId, doc.id]
          );
          for (const r of delChqRes.rows) {
            if (!pendingByCheque.has(r.cheque_id)) {
              pendingByCheque.set(r.cheque_id, Number(r.amt || 0));
            }
          }
          for (const amt of pendingByCheque.values()) pendingChequeExposure += amt;
        } else {
          const linkedDeliveryChequeIds = new Set(
            memoryStore.enterprise.deliveries
              .filter((d) => d.businessId === businessId && d.documentId === doc.id && d.chequeId)
              .map((d) => d.chequeId!)
          );
          pendingChequeExposure = memoryStore.cheques
            .filter((ch) => linkedDeliveryChequeIds.has(ch.id) && (ch.status === 'pending' || ch.status === 'deposited'))
            .reduce((s, ch) => s + Number(ch.amount || 0), 0);
        }

        const remainingUnpaid = Math.max(0, authTotal - authPaid);
        const cashUpiTotal = collectedCash + collectedUpi;
        if (cashUpiTotal > remainingUnpaid) {
          throw Object.assign(
            new Error(`Cash+UPI collection (${cashUpiTotal}) exceeds remaining unpaid invoice balance (${remainingUnpaid})`),
            { statusCode: 400, code: 'OVERPAYMENT_BLOCKED' }
          );
        }
        if (cashUpiTotal + collectedCheque + pendingChequeExposure > remainingUnpaid) {
          throw Object.assign(
            new Error(
              `Combined collection (${cashUpiTotal + collectedCheque}) plus pending cheques (${pendingChequeExposure}) exceeds remaining unpaid balance (${remainingUnpaid})`
            ),
            { statusCode: 400, code: 'OVERPAYMENT_WITH_PENDING_CHEQUES' }
          );
        }

        const arAcc = await ensureSystemAccount(businessId, '1030', 'Accounts Receivable (Sundry Debtors)', 'asset', client);
        const cashAcc = await ensureSystemAccount(businessId, '1010', 'Cash in Hand', 'asset', client);
        const bankAcc = await ensureSystemAccount(businessId, '1020', 'Primary Bank Current A/c', 'asset', client);

        const receipts: any[] = [];
        const stagedJes: any[] = [];
        const postReceipt = async (mode: 'cash' | 'upi', amt: number, accId: string) => {
          if (amt <= 0) return;
          const payId = crypto.randomUUID();
          const je = memoryStore.createJournalEntry(
            {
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
            },
            true
          );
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
          stagedJes.push(je);
          receipts.push(payment);
          if (client) {
            await insertJournalEntryRel(client, je);
            await insertPaymentRel(client, payment);
          }
        };

        await postReceipt('cash', collectedCash, cashAcc.id);
        await postReceipt('upi', collectedUpi, bankAcc.id);

        let nextPaidAmount = authPaid;
        let nextDocVersion = authVer;
        if (cashUpiTotal > 0) {
          nextPaidAmount = authPaid + cashUpiTotal;
          if (client) {
            nextDocVersion = await updateDocumentPaidAmountRel(client, doc.id, nextPaidAmount, authVer);
          } else {
            nextDocVersion = authVer + 1;
          }
        }

        let chqRecord: any = null;
        let chqJe: any = null;
        if (collectedCheque > 0) {
          const pdcAcc = await ensureSystemAccount(businessId, '1040', 'Cheques in Hand (PDC Received)', 'asset', client);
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
          chqJe = memoryStore.createJournalEntry(
            {
              businessId,
              entryDate: collectionDate,
              narration: `Delivery PDC #${chqRecord.chequeNo} for ${doc.docNo}`,
              sourceType: 'cheque',
              sourceId: chqRecord.id,
              createdBy: user.id,
              lines: [
                { accountId: pdcAcc.id, debit: collectedCheque, credit: 0 },
                { accountId: arAcc.id, partyId: doc.partyId, debit: 0, credit: collectedCheque },
              ],
            },
            true
          );
          stagedJes.push(chqJe);
          if (client) {
            await insertJournalEntryRel(client, chqJe);
            await upsertChequeRel(client, chqRecord);
          }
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
          settlementStatus: collectedCheque > 0 ? 'pdc_pending' : cashUpiTotal > 0 ? 'receipt_posted' : 'settled',
          idempotencyKey: idemKey,
          deliveredAt,
          podNote: body.podNote || null,
          failureReason: body.failureReason || null,
        };
        if (client) {
          await upsertDeliveryRel(client, del);
          if (chqRecord) {
            await upsertChequeDocumentRel(client, {
              chequeId: chqRecord.id,
              documentId: doc.id,
              businessId,
              amount: collectedCheque,
              status: 'pending',
              deliveryId: del.id,
            });
          }
        }

        recordAuditLog({
          businessId,
          userId: user.id,
          action: 'DELIVERY_RECORDED',
          entity: 'deliveries',
          entityId: del.id,
          details: { docNo: doc.docNo, collectedCash, collectedUpi, collectedCheque, receiptIds: receipts.map((r) => r.id), chequeId: chqRecord?.id || null },
          client,
        });

        onCommit(() => {
          for (const je of stagedJes) memoryStore.journalEntries.push(je);
          for (const p of receipts) memoryStore.payments.push(p);
          if (cashUpiTotal > 0) {
            doc.paidAmount = nextPaidAmount;
            doc.version = nextDocVersion;
          }
          if (chqRecord) memoryStore.cheques.push(chqRecord);
          memoryStore.enterprise.deliveries.push(del);
        });

        return { delivery: del, postedReceipts: receipts, createdCheque: chqRecord, idempotentReplay: false };
      })
    );
  } catch (err: any) {
    if (err?.statusCode || err?.status) {
      return c.json({ error: { code: err.code || 'DELIVERY_ERROR', message: err.message } }, err.statusCode || err.status);
    }
    throw err;
  }

  const { delivery, postedReceipts, createdCheque, idempotentReplay } = result;

  if (idempotentReplay) {
    return c.json({ delivery, idempotentReplay: true }, 200);
  }
  return c.json({ delivery, receipts: postedReceipts, cheque: createdCheque }, 201);
});

// BL-V4-008 Configurable FMCG KPI Master Settings
distribution.get('/kpi-config', requireAnyPermission([['distribution', 'view'], ['settings', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const biz = memoryStore.businesses.find((b) => b.id === businessId);
  const cfg: KpiConfig = { ...DEFAULT_KPI_CONFIG, ...(biz?.settings?.kpiConfig || {}) };
  return c.json({ kpiConfig: cfg });
});

distribution.put('/kpi-config', requireAnyPermission([['distribution', 'edit'], ['settings', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const biz = memoryStore.businesses.find((b) => b.id === businessId);
  if (!biz) return c.json({ error: { code: 'NOT_FOUND', message: 'Business not found' } }, 404);

  const nextCfg: KpiConfig = {
    dgpMode: body.dgpMode === 'productive_calls' ? 'productive_calls' : 'delivered_invoices',
    sbdMode: body.sbdMode === 'target_outlets' ? 'target_outlets' : 'billed_retailers_pct',
    sbdTargetOutlets: Math.max(0, Number(body.sbdTargetOutlets || 0)),
    srnMode: body.srnMode === 'value_pct' ? 'value_pct' : 'net_deduct_from_dse',
    volumeUnit: ['qty', 'kg'].includes(body.volumeUnit) ? body.volumeUnit : 'inr',
    periodDays: Math.max(1, Math.min(366, Number(body.periodDays || 30))),
  };

  await memoryStore.runAtomic(async (client) => {
    biz.settings = { ...(biz.settings || {}), kpiConfig: nextCfg };
    biz.version = Number(biz.version || 1) + 1;
    if (client) await upsertBusinessRel(client, biz);
    recordAuditLog({ businessId, userId: c.get('user').id, action: 'KPI_CONFIG_UPDATED', entity: 'businesses', entityId: biz.id, details: nextCfg, client });
  });

  return c.json({ kpiConfig: nextCfg });
});

// BL-075, BL-V3-016 & BL-V4-008 Salesperson Target & Configurable FMCG KPI Dashboard
distribution.get('/kpi', requireAnyPermission([['distribution', 'view'], ['reports', 'view'], ['dashboard', 'view']]), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const fromDate = c.req.query('fromDate') || '2000-01-01';
  const toDate = c.req.query('toDate') || '2099-12-31';
  const biz = memoryStore.businesses.find((b) => b.id === businessId);
  const cfg: KpiConfig = { ...DEFAULT_KPI_CONFIG, ...(biz?.settings?.kpiConfig || {}) };

  const branchDocs = filterByTenantAndBranch(memoryStore.documents, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
  const invoices = branchDocs.filter(
    (d) => d.businessId === businessId && d.docType === 'sales_invoice' && d.status === 'posted' && d.docDate >= fromDate && d.docDate <= toDate
  );
  const returns = branchDocs.filter(
    (d) => d.businessId === businessId && d.docType === 'credit_note' && d.status === 'posted' && d.docDate >= fromDate && d.docDate <= toDate
  );

  const totalSales = invoices.reduce((s, d) => s + d.total, 0);
  const totalReturns = returns.reduce((s, d) => s + d.total, 0);
  const netSales = totalSales - totalReturns;

  // Configurable Sales Volume measurement (INR paise, unit QTY, or weight KG)
  const itemMap = new Map(memoryStore.items.filter((i) => i.businessId === businessId).map((i) => [i.id, i]));
  let totalVolume = netSales;
  if (cfg.volumeUnit === 'qty') {
    totalVolume = invoices.reduce((s, d) => s + (d.lines || []).reduce((ls, l) => ls + Number(l.qty || 0), 0), 0);
  } else if (cfg.volumeUnit === 'kg') {
    totalVolume = invoices.reduce(
      (s, d) =>
        s +
        (d.lines || []).reduce((ls, l) => {
          const wt = l.itemId ? Number(itemMap.get(l.itemId)?.unitWeightKg || 0) : 0;
          return ls + Number(l.qty || 0) * wt;
        }, 0),
      0
    );
  }

  const distinctBilledRetailers = new Set(invoices.map((d) => d.partyId)).size;
  const activeCustomers = memoryStore.parties.filter((p) => p.businessId === businessId && p.kind === 'customer' && p.isActive !== false).length;
  const sbdDenominator = cfg.sbdMode === 'target_outlets' && (cfg.sbdTargetOutlets || 0) > 0 ? Number(cfg.sbdTargetOutlets) : activeCustomers;
  const sbdCoveragePct = sbdDenominator > 0 ? Number(((distinctBilledRetailers / sbdDenominator) * 100).toFixed(1)) : 0;

  // Productivity = productive posted calls / planned DRCP calls in period
  const plannedStops = memoryStore.enterprise.drcpPlans
    .filter((dp) => dp.businessId === businessId && dp.planDate >= fromDate && dp.planDate <= toDate)
    .reduce((s, dp) => s + (dp.stops?.length || 0), 0);
  const productiveCalls = distinctBilledRetailers;
  const productivityPct = plannedStops > 0 ? Number(((productiveCalls / plannedStops) * 100).toFixed(1)) : 0;

  const docDateMap = new Map(memoryStore.documents.map((d) => [d.id, d.docDate]));
  const vanLoadDateMap = new Map(memoryStore.enterprise.vanLoads.map((vl) => [vl.id, vl.loadDate]));
  const deliveries = filterByTenantAndBranch(memoryStore.enterprise.deliveries, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
  const deliveredCount = deliveries.filter((d) => {
    if (d.businessId !== businessId || d.status !== 'delivered') return false;
    const actualDate = d.deliveredAt || (d.vanLoadId ? vanLoadDateMap.get(d.vanLoadId) : null) || docDateMap.get(d.documentId) || '';
    if (!actualDate) return true;
    return actualDate >= fromDate && actualDate <= toDate;
  }).length;
  const dgpScore = cfg.dgpMode === 'productive_calls' ? productiveCalls : deliveredCount;

  // Map posted invoices & returns to DSE via sourceDocId -> sales_documents.dseId & originalDocId
  const salesDocDseMap = new Map<string, string>();
  for (const sd of memoryStore.enterprise.salesDocuments) {
    if (sd.businessId === businessId && sd.dseId) salesDocDseMap.set(sd.id, sd.dseId);
  }
  const invoiceDseByDocId = new Map<string, string>();
  for (const inv of invoices) {
    if (inv.sourceDocId && salesDocDseMap.has(inv.sourceDocId)) {
      invoiceDseByDocId.set(inv.id, salesDocDseMap.get(inv.sourceDocId)!);
    }
  }

  // Reporting period target proration
  let periodDays = cfg.periodDays || 30;
  const msDiff = Date.parse(toDate) - Date.parse(fromDate);
  if (Number.isFinite(msDiff) && msDiff >= 0 && msDiff <= 366 * 86400000) {
    periodDays = Math.max(1, Math.round(msDiff / 86400000) + 1);
  }

  const dseList = filterByTenantAndBranch(memoryStore.enterprise.salesPersons, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
  const dseBreakdown = dseList.map((dse) => {
    const dseInvoices = invoices.filter((inv) => invoiceDseByDocId.get(inv.id) === dse.id);
    const grossAchieved = dseInvoices.reduce((s, inv) => s + inv.total, 0);
    const dseReturns = returns
      .filter((cn: any) => invoiceDseByDocId.get(cn.sourceDocKind === 'return' ? cn.sourceDocId : cn.originalDocId) === dse.id)
      .reduce((s, cn) => s + cn.total, 0);
    const netAchieved = cfg.srnMode === 'net_deduct_from_dse' ? grossAchieved - dseReturns : grossAchieved;
    const proratedTarget = Math.round((dse.monthlyTarget * periodDays) / 30);
    return {
      dseId: dse.id,
      name: dse.name,
      territory: dse.territory || 'General',
      monthlyTarget: dse.monthlyTarget,
      proratedTarget,
      grossAchieved,
      returnsDeducted: dseReturns,
      achieved: netAchieved,
      attainmentPct: proratedTarget > 0 ? Number(((netAchieved / proratedTarget) * 100).toFixed(1)) : 0,
      invoiceCount: dseInvoices.length,
    };
  });

  return c.json({
    period: { fromDate, toDate, periodDays },
    kpiConfig: cfg,
    metrics: {
      totalSales,
      totalReturns,
      netSales,
      volumeTotal: Number(totalVolume.toFixed(2)),
      volumeUnit: cfg.volumeUnit,
      invoiceCount: invoices.length,
      billedRetailers: distinctBilledRetailers,
      sbdDenominator,
      sbdCoveragePct,
      srnReturnRatePct: totalSales > 0 ? Number(((totalReturns / totalSales) * 100).toFixed(2)) : 0,
      dgpDeliveredCount: deliveredCount,
      dgpScore,
      plannedStops,
      productiveCalls,
      productivityPct,
    },
    dseBreakdown,
  });
});

export { distribution as distributionRoutes };
