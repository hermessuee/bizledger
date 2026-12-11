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
  resolveEffectiveBusinessId,
  filterByTenantAndBranch,
  allocateEntDocNo,
} from '../enterprise-utils';

const distribution = new Hono<AppContext>();
distribution.use('/*', authMiddleware);

// BL-067 DSE / Salesperson Master
distribution.get('/dse', requireAnyPermission([['distribution', 'view'], ['sales_orders', 'view'], ['reports', 'view']]), (c) => {
  return c.json({ dses: filterByTenantAndBranch(memoryStore.enterprise.salesPersons, c) });
});

distribution.post('/dse', requirePermission('distribution', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const dse: SalesPerson = {
    id: crypto.randomUUID(),
    businessId,
    branchId: body.branchId || c.get('user').branchId || null,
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
  const businessId = resolveEffectiveBusinessId(c);
  const route: RouteItem = {
    id: crypto.randomUUID(),
    businessId,
    branchId: body.branchId || c.get('user').branchId || null,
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
  const businessId = resolveEffectiveBusinessId(c);
  const list = memoryStore.enterprise.retailerRoutes.filter((rr) => rr.businessId === businessId);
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
  const businessId = resolveEffectiveBusinessId(c);
  if (!body.partyId || !body.routeId) {
    return c.json({ error: { code: 'MISSING_FIELDS', message: 'partyId and routeId are required' } }, 400);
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
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ plans: memoryStore.enterprise.drcpPlans.filter((p) => p.businessId === businessId) });
});

distribution.post('/drcp', requirePermission('distribution', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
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
  const businessId = resolveEffectiveBusinessId(c);
  const vehicle: Vehicle = {
    id: crypto.randomUUID(),
    businessId,
    branchId: body.branchId || c.get('user').branchId || null,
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

// BL-072 Van Loading & Dispatch Sheet
distribution.get('/van-loads', requirePermission('distribution', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const loads = memoryStore.enterprise.vanLoads.filter((v) => v.businessId === businessId);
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
  const businessId = resolveEffectiveBusinessId(c);
  const vehicle = memoryStore.enterprise.vehicles.find((v) => v.id === body.vehicleId && v.businessId === businessId);
  if (!vehicle) return c.json({ error: { code: 'VEHICLE_NOT_FOUND', message: 'Vehicle not found' } }, 404);

  const items: Array<{ itemId: string; description: string; loadedQty: number; soldQty: number; returnedQty: number }> =
    Array.isArray(body.items) ? body.items : [];
  const totalWeightKg = Number(body.totalWeightKg || items.reduce((s, i) => s + Number(i.loadedQty || 0), 0));
  if (totalWeightKg > vehicle.capacityKg) {
    return c.json({ error: { code: 'CAPACITY_EXCEEDED', message: `Load (${totalWeightKg}) exceeds vehicle capacity (${vehicle.capacityKg} kg)` } }, 400);
  }

  const loadDate = body.loadDate || new Date().toISOString().split('T')[0];
  const vanLoad = await memoryStore.runAtomic(async (client) => {
    const loadNo = body.loadNo || await allocateEntDocNo(businessId, 'VAN', loadDate, client);
    const vl: VanLoad = {
      id: crypto.randomUUID(),
      businessId,
      loadNo,
      loadDate,
      vehicleId: vehicle.id,
      routeId: body.routeId || null,
      dseId: body.dseId || null,
      status: 'dispatched',
      items: items.map((i) => ({
        itemId: i.itemId,
        itemName: i.description || memoryStore.items.find((it) => it.id === i.itemId)?.name || 'Item',
        loadedQty: Number(i.loadedQty || 0),
        returnedQty: Number(i.returnedQty || 0),
      })),
      documentIds: Array.isArray(body.documentIds) ? body.documentIds : [],
    };
    memoryStore.enterprise.vanLoads.push(vl);
    if (client) await upsertVanLoadRel(client, vl);
    recordAuditLog({ businessId, userId: c.get('user').id, action: 'VAN_LOAD_DISPATCHED', entity: 'van_loads', entityId: vl.id, details: { loadNo: vl.loadNo, vehicle: vehicle.regNo }, client });
    return vl;
  });

  return c.json({ vanLoad }, 201);
});

// BL-073 & BL-074 Delivery POD Tracking & Sales Remittance Reconciliation
distribution.get('/deliveries', requirePermission('distribution', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const deliveries = memoryStore.enterprise.deliveries.filter((d) => d.businessId === businessId);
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
  const businessId = resolveEffectiveBusinessId(c);
  const del: DeliveryRecord = {
    id: crypto.randomUUID(),
    businessId,
    documentId: body.documentId,
    vanLoadId: body.vanLoadId || null,
    vehicleId: body.vehicleId || null,
    status: body.status || 'delivered',
    collectedCash: Number(body.collectedCash || 0),
    collectedCheque: Number(body.collectedCheque || 0),
    collectedUpi: Number(body.collectedUpi || 0),
    podNote: body.podNote || null,
    failureReason: body.failureReason || null,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.deliveries.push(del);
    if (client) await upsertDeliveryRel(client, del);
  });
  return c.json({ delivery: del }, 201);
});

// BL-075 Salesperson Target & Productivity KPI Dashboard (DGP, SRN, SBD)
distribution.get('/kpi', requireAnyPermission([['distribution', 'view'], ['reports', 'view'], ['dashboard', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const fromDate = c.req.query('fromDate') || '2000-01-01';
  const toDate = c.req.query('toDate') || '2099-12-31';

  const invoices = memoryStore.documents.filter(
    (d) => d.businessId === businessId && d.docType === 'sales_invoice' && d.status !== 'void' && d.docDate >= fromDate && d.docDate <= toDate
  );
  const returns = memoryStore.documents.filter(
    (d) => d.businessId === businessId && d.docType === 'credit_note' && d.status !== 'void' && d.docDate >= fromDate && d.docDate <= toDate
  );

  const totalSales = invoices.reduce((s, d) => s + d.total, 0);
  const totalReturns = returns.reduce((s, d) => s + d.total, 0);
  const netSales = totalSales - totalReturns;
  const distinctBilledRetailers = new Set(invoices.map((d) => d.partyId)).size;
  const totalCustomers = memoryStore.parties.filter((p) => p.businessId === businessId && p.kind === 'customer').length || 1;
  const deliveredCount = memoryStore.enterprise.deliveries.filter((d) => d.businessId === businessId && d.status === 'delivered').length;
  const dseList = memoryStore.enterprise.salesPersons.filter((s) => s.businessId === businessId);

  const dseBreakdown = dseList.map((dse) => {
    const orders = memoryStore.enterprise.salesDocuments.filter(
      (sd) => sd.businessId === businessId && sd.dseId === dse.id && sd.docDate >= fromDate && sd.docDate <= toDate
    );
    const achieved = orders.reduce((s, o) => s + o.total, 0);
    return {
      dseId: dse.id,
      name: dse.name,
      territory: dse.territory || 'General',
      monthlyTarget: dse.monthlyTarget,
      achieved,
      attainmentPct: dse.monthlyTarget > 0 ? Number(((achieved / dse.monthlyTarget) * 100).toFixed(1)) : 0,
      orderCount: orders.length,
    };
  });

  return c.json({
    metrics: {
      totalSales,
      totalReturns,
      netSales,
      invoiceCount: invoices.length,
      billedRetailers: distinctBilledRetailers,
      sbdCoveragePct: Number(((distinctBilledRetailers / totalCustomers) * 100).toFixed(1)),
      srnReturnRatePct: totalSales > 0 ? Number(((totalReturns / totalSales) * 100).toFixed(2)) : 0,
      dgpDeliveredCount: deliveredCount,
    },
    dseBreakdown,
  });
});

export { distribution as distributionRoutes };
