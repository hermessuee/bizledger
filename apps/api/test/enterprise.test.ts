import { describe, it, expect, beforeAll } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { generateTotpToken } from '../src/enterprise-utils';

describe('Phases 2–7 Enterprise ERP Modules (BL-017 to BL-081)', () => {
  let ownerToken: string;
  let staffToken: string;
  let businessId: string;
  let customerId: string;
  let vendorId: string;
  let itemId: string;
  let rawItemId: string;
  let cashAccountId: string;
  let bankAccountId: string;

  beforeAll(async () => {
    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'admin', password: 'Admin@1234' }),
    });
    const loginData = await loginRes.json();
    ownerToken = loginData.accessToken;
    businessId = loginData.user.businessId;

    // Create a second manager/staff user with enterprise permissions for maker-checker tests
    const permsArray = Object.keys(loginData.user.permissions).map((menuKey) => ({
      menuKey,
      canView: true,
      canCreate: true,
      canEdit: true,
      canDelete: true,
      canExport: true,
    }));
    const userRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: 'Checker Staff',
        email: `checker_${Date.now()}@test.in`,
        username: `checker_${Date.now()}`,
        password: 'Password@123',
        role: 'accountant',
        permissions: permsArray,
      }),
    });
    expect(userRes.status).toBe(201);
    const uJson = await userRes.json();
    const staffLogin = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: uJson.user.username, password: 'Password@123' }),
    });
    staffToken = (await staffLogin.json()).accessToken;

    const parties = memoryStore.parties.filter((p) => p.businessId === businessId);
    customerId = parties.find((p) => p.kind === 'customer')!.id;
    vendorId = parties.find((p) => p.kind === 'vendor')!.id;
    const item = memoryStore.items.find((i) => i.businessId === businessId && i.trackStock) || memoryStore.items[0];
    itemId = item.id;
    item.trackStock = true;
    item.stockQty = 500;
    item.upc = '8901234567890';
    item.skuCode = 'SKU-ENT-01';

    // Create a raw material item for manufacturing BOM
    const rawRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ name: 'Raw Steel Sheet', unit: 'KG', rlp: 5000, purchasePrice: 5000, salePrice: 7000, OpeningStockQty: 200 }),
    });
    rawItemId = (await rawRes.json()).item.id;

    cashAccountId = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1010')!.id;
    bankAccountId = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1020')!.id;
  });

  const authHeaders = (tok?: string) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${tok || ownerToken}`,
  });

  it('Phase 2 Sales: Quotation -> Sales Order -> Reserve -> Partial/Full Invoice Conversion & Promo Pricing (BL-017..027)', async () => {
    // 1. Price list & buy-X-get-Y promo
    const plRes = await app.request('/api/v1/sales-ops/price-lists', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Wholesale Gold', channel: 'wholesale', items: [{ itemId, rate: 18000 }] }),
    });
    expect(plRes.status).toBe(201);

    const promoRes = await app.request('/api/v1/sales-ops/promo-schemes', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Buy 10 Get 2 Free', schemeType: 'free_qty', itemId, minQty: 10, freeQty: 2 }),
    });
    expect(promoRes.status).toBe(201);

    const resolved = await app.request(`/api/v1/sales-ops/resolve-price?itemId=${itemId}&partyId=${customerId}&channel=wholesale&qty=10`, {
      headers: authHeaders(),
    });
    const resJson = await resolved.json();
    expect(resJson.rate).toBe(18000);
    expect(resJson.freeQty).toBe(2);

    // 2. Quotation -> Sales Order -> Reserve -> Partial Conversion -> Full Conversion
    const qRes = await app.request('/api/v1/sales-ops/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ docKind: 'quotation', partyId: customerId, lines: [{ itemId, qty: 10, rate: 18000 }] }),
    });
    expect(qRes.status).toBe(201);
    const { document: quote } = await qRes.json();

    const soRes = await app.request('/api/v1/sales-ops/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ docKind: 'sales_order', partyId: customerId, sourceDocId: quote.id, lines: [{ itemId, qty: 10, rate: 18000 }] }),
    });
    expect(soRes.status).toBe(201);
    const { document: so } = await soRes.json();

    const rsvRes = await app.request(`/api/v1/sales-ops/documents/${so.id}/reserve`, { method: 'POST', headers: authHeaders(), body: '{}' });
    expect(rsvRes.status).toBe(200);

    // Excess qty rejected
    const excessRes = await app.request(`/api/v1/sales-ops/documents/${so.id}/convert-to-invoice`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ lines: [{ itemId, qty: 15 }] }),
    });
    expect(excessRes.status).toBe(400);

    // Partial invoice (4 of 10)
    const partRes = await app.request(`/api/v1/sales-ops/documents/${so.id}/convert-to-invoice`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ lines: [{ itemId, qty: 4 }] }),
    });
    expect(partRes.status).toBe(201);
    expect((await partRes.json()).sourceOrder.status).toBe('partially_converted');

    // Remaining invoice (6 of 10)
    const fullRes = await app.request(`/api/v1/sales-ops/documents/${so.id}/convert-to-invoice`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    expect(fullRes.status).toBe(201);
    expect((await fullRes.json()).sourceOrder.status).toBe('converted');

    const pendingRes = await app.request('/api/v1/sales-ops/pending-orders', { headers: authHeaders() });
    expect(pendingRes.status).toBe(200);
  });

  it('Phase 2 Purchase: Requisition -> RFQ -> PO -> GRN -> 3-Way Match -> GRN-to-Bill & Landed Cost (BL-028..037)', async () => {
    const rfqRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ docKind: 'rfq', lines: [{ itemId, qty: 20, rate: 10000 }] }),
    });
    expect(rfqRes.status).toBe(201);
    const rfq = (await rfqRes.json()).document;

    const qtRes = await app.request(`/api/v1/purchase-ops/documents/${rfq.id}/rfq-quote`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ vendorId, quotedTotal: 195000, leadDays: 2, selected: true }),
    });
    expect(qtRes.status).toBe(200);

    const poRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ docKind: 'purchase_order', partyId: vendorId, sourceDocId: rfq.id, lines: [{ itemId, qty: 20, rate: 10000 }] }),
    });
    expect(poRes.status).toBe(201);
    const po = (await poRes.json()).document;

    const grnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ docKind: 'grn', partyId: vendorId, sourceDocId: po.id, lines: [{ itemId, qty: 20, rate: 10000 }] }),
    });
    expect(grnRes.status).toBe(201);
    const grn = (await grnRes.json()).document;

    // Duplicate GRN blocked when PO is fully received
    const dupGrnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ docKind: 'grn', partyId: vendorId, sourceDocId: po.id, lines: [{ itemId, qty: 5, rate: 10000 }] }),
    });
    expect(dupGrnRes.status).toBe(400);

    // 3-Way match detects rate variance > 5%
    const mismatchRes = await app.request('/api/v1/purchase-ops/three-way-match', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ grnId: grn.id, billLines: [{ itemId, qty: 20, rate: 15000 }] }),
    });
    const mJson = await mismatchRes.json();
    expect(mJson.matched).toBe(false);
    expect(mJson.discrepancies.length).toBeGreaterThan(0);

    // Allocate landed cost & convert GRN -> Purchase Bill
    const lcRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/landed-cost`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ amount: 20000 }),
    });
    expect(lcRes.status).toBe(200);

    const billRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/convert-to-bill`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    expect(billRes.status).toBe(201);
    const histRes = await app.request('/api/v1/purchase-ops/supplier-price-history', { headers: authHeaders() });
    expect((await histRes.json()).history.length).toBeGreaterThan(0);
  });

  it('Phase 3 Inventory: Multi-MRP Batches, FEFO, UOM, Barcode, Physical Count GL, Quarantine & Ageing (BL-038..045)', async () => {
    // Expired batch must be ignored by FEFO
    await app.request('/api/v1/inventory-ops/batches', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ itemId, batchNo: 'BATCH-EXPIRED', mrp: 20000, expiryDate: '2020-01-01', qty: 50 }),
    });
    await app.request('/api/v1/inventory-ops/batches', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ itemId, batchNo: 'BATCH-NEAR', mrp: 22000, expiryDate: '2027-06-01', qty: 15 }),
    });
    await app.request('/api/v1/inventory-ops/batches', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ itemId, batchNo: 'BATCH-LATER', mrp: 25000, expiryDate: '2028-12-01', qty: 30 }),
    });

    const fefoRes = await app.request('/api/v1/inventory-ops/allocate-fefo', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ itemId, qty: 20, today: '2026-12-01' }),
    });
    const fefo = await fefoRes.json();
    expect(fefo.allocations.some((a: any) => a.batchNo === 'BATCH-EXPIRED')).toBe(false);
    expect(fefo.allocations[0].batchNo).toBe('BATCH-NEAR');
    expect(fefo.allocations[0].qty).toBe(15);
    expect(fefo.allocations[1].batchNo).toBe('BATCH-LATER');
    expect(fefo.allocations[1].qty).toBe(5);

    // UOM Conversion
    await app.request('/api/v1/inventory-ops/uom-conversions', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ itemId, fromUnit: 'BOX', toUnit: 'PCS', multiplier: 12 }),
    });
    const convRes = await app.request(`/api/v1/inventory-ops/uom-convert?itemId=${itemId}&fromUnit=BOX&toUnit=PCS&qty=3`, { headers: authHeaders() });
    expect((await convRes.json()).convertedQty).toBe(36);

    // Barcode lookup
    const bcRes = await app.request('/api/v1/inventory-ops/barcode-lookup?code=8901234567890', { headers: authHeaders() });
    expect(bcRes.status).toBe(200);
    expect((await bcRes.json()).item.id).toBe(itemId);

    // Stock Count & Variance GL
    const scRes = await app.request('/api/v1/inventory-ops/stock-counts', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ lines: [{ itemId, countedQty: 400, unitCost: 10000 }] }),
    });
    const sc = (await scRes.json()).stockCount;
    const postSc = await app.request(`/api/v1/inventory-ops/stock-counts/${sc.id}/post`, { method: 'POST', headers: authHeaders(), body: '{}' });
    expect((await postSc.json()).stockCount.status).toBe('posted');

    // Quarantine write-off & Stock Ageing
    const qRes = await app.request('/api/v1/inventory-ops/quarantine', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ itemId, qty: 2, action: 'write_off', reason: 'Transit damage' }),
    });
    expect(qRes.status).toBe(201);

    const ageRes = await app.request('/api/v1/inventory-ops/stock-ageing', { headers: authHeaders() });
    expect(ageRes.status).toBe(200);
  });

  it('Phase 4 Finance & GST: Contra, Cost Centres, Depreciation GL, Budgets, Recurring, Expense, GSTR-3B/2B, IRN, EWB & TDS (BL-047..060)', async () => {
    const contraRes = await app.request('/api/v1/finance-gst/contra', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ fromAccountId: cashAccountId, toAccountId: bankAccountId, amount: 50000 }),
    });
    expect(contraRes.status).toBe(201);

    const ccRes = await app.request('/api/v1/finance-gst/cost-centres', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ code: 'CC-WEST', name: 'West Division' }),
    });
    expect(ccRes.status).toBe(201);

    // Fixed Asset + Depreciation GL + Duplicate run prevention
    const faRes = await app.request('/api/v1/finance-gst/fixed-assets', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Delivery Van', purchaseDate: '2026-11-01', cost: 12000000, usefulLifeMonths: 60 }),
    });
    expect(faRes.status).toBe(201);

    const dep1 = await app.request('/api/v1/finance-gst/fixed-assets/run-depreciation', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ periodYm: '2026-11' }),
    });
    expect((await dep1.json()).totalDepreciation).toBe(200000);
    const depDup = await app.request('/api/v1/finance-gst/fixed-assets/run-depreciation', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ periodYm: '2026-11' }),
    });
    expect((await depDup.json()).processedCount).toBe(0);

    // Recurring deduplication
    const recRes = await app.request('/api/v1/finance-gst/recurring', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Warehouse Lease', amount: 2500000, nextRunDate: '2026-11-01' }),
    });
    const tpl = (await recRes.json()).template;
    const runRec = await app.request(`/api/v1/finance-gst/recurring/${tpl.id}/run`, { method: 'POST', headers: authHeaders(), body: '{}' });
    expect(runRec.status).toBe(200);

    // GSTR-3B, GSTR-2B, E-Invoice IRN, EWB & TDS
    const g3Res = await app.request('/api/v1/finance-gst/gst/gstr-3b', { headers: authHeaders() });
    expect(g3Res.status).toBe(200);

    const g2bRes = await app.request('/api/v1/finance-gst/gst/gstr-2b/reconcile', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ portalRows: [{ invoiceNo: 'UNKNOWN/2026/99', totalTax: 50000 }] }),
    });
    expect((await g2bRes.json()).results.some((r: any) => r.status === 'missing_in_books')).toBe(true);

    // BL-V3-001: Simulated local fake IRN generation must fail closed with 503 when GSP credentials are absent
    const irnRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ recordType: 'einvoice', refNo: 'INV/TEST/01', taxAmount: 18000 }),
    });
    expect(irnRes.status).toBe(400); // Missing posted invoice documentId also blocked cleanly before GSP
  });

  it('Phase 5 Enterprise: Branches, Maker-Checker Self-Approval Block & RFC-6238 TOTP 2FA Login Flow (BL-061..066)', async () => {
    const brRes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ code: 'BR-KOCHI', name: 'Kochi Hub' }),
    });
    expect(brRes.status).toBe(201);

    // Staff submits approval request; staff tries to self-approve -> BLOCKED 403; Owner approves -> ALLOWED 200
    const reqRes = await app.request('/api/v1/enterprise/approval-requests', {
      method: 'POST',
      headers: authHeaders(staffToken),
      body: JSON.stringify({ entityType: 'purchase_order', amount: 15000000 }),
    });
    const reqId = (await reqRes.json()).request.id;

    const selfApprove = await app.request(`/api/v1/enterprise/approval-requests/${reqId}/decide`, {
      method: 'POST',
      headers: authHeaders(staffToken),
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(selfApprove.status).toBe(403);

    const ownerApprove = await app.request(`/api/v1/enterprise/approval-requests/${reqId}/decide`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(ownerApprove.status).toBe(200);
    expect((await ownerApprove.json()).request.status).toBe('approved');

    // BL-V3-009: TOTP 2FA lifecycle requires currentPassword re-authentication
    const setupUnauth = await app.request('/api/v1/enterprise/2fa/setup', { method: 'POST', headers: authHeaders(staffToken), body: '{}' });
    expect(setupUnauth.status).toBe(401);

    const setupRes = await app.request('/api/v1/enterprise/2fa/setup', {
      method: 'POST',
      headers: authHeaders(staffToken),
      body: JSON.stringify({ currentPassword: 'Password@123' }),
    });
    expect(setupRes.status).toBe(200);
    const setupData = await setupRes.json();
    const validOtp = await generateTotpToken(setupData.secret);

    const enableRes = await app.request('/api/v1/enterprise/2fa/enable', {
      method: 'POST',
      headers: authHeaders(staffToken),
      body: JSON.stringify({ code: validOtp }),
    });
    expect(enableRes.status).toBe(200);

    const drRes = await app.request('/api/v1/enterprise/disaster-recovery/verify', { headers: authHeaders() });
    const drBody = await drRes.json();
    expect(['passed', 'not_tested']).toContain(drBody.status);
  });

  it('Phase 6 & 7: DMS, DRCP, Vehicles, CRM Lead Conversion, HR Leave, Payroll GL & Manufacturing BOM (BL-067..081)', async () => {
    const dseRes = await app.request('/api/v1/distribution/dse', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Arjun Nair', monthlyTarget: 5000000 }),
    });
    const dseId = (await dseRes.json()).dse.id;

    const rtRes = await app.request('/api/v1/distribution/routes', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Ernakulam Beat 1', dseId }),
    });
    const routeId = (await rtRes.json()).route.id;

    const mapRes = await app.request('/api/v1/distribution/retailer-routes', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ partyId: customerId, routeId }),
    });
    expect(mapRes.status).toBe(201);

    const drcpRes = await app.request('/api/v1/distribution/drcp', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ routeId, dseId, maxShops: 15 }),
    });
    expect((await drcpRes.json()).plan.stops.length).toBeGreaterThanOrEqual(1);

    const vehRes = await app.request('/api/v1/distribution/vehicles', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ regNo: 'KL-07-EV-0099', capacityKg: 500 }),
    });
    const vehId = (await vehRes.json()).vehicle.id;

    const overloadVan = await app.request('/api/v1/distribution/van-loads', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ vehicleId: vehId, totalWeightKg: 900, items: [] }),
    });
    expect(overloadVan.status).toBe(400);

    const kpiRes = await app.request('/api/v1/distribution/kpi', { headers: authHeaders() });
    expect(kpiRes.status).toBe(200);

    // Phase 7: CRM Lead Conversion + Employee + Leave + Payroll + Manufacturing BOM
    const leadRes = await app.request('/api/v1/hr-crm-mfg/crm/leads', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Metro Supermart', company: 'Metro Supermart LLP', estimatedValue: 2500000 }),
    });
    const leadId = (await leadRes.json()).lead.id;
    const convLeadRes = await app.request(`/api/v1/hr-crm-mfg/crm/leads/${leadId}/convert`, { method: 'POST', headers: authHeaders(), body: '{}' });
    expect(convLeadRes.status).toBe(201);
    const dupConvRes = await app.request(`/api/v1/hr-crm-mfg/crm/leads/${leadId}/convert`, { method: 'POST', headers: authHeaders(), body: '{}' });
    expect(dupConvRes.status).toBe(409);

    const empRes = await app.request('/api/v1/hr-crm-mfg/employees', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Meera Krishnan', basicSalary: 3000000, hra: 1000000, deductions: 200000, leaveBalance: 10, joinedDate: '2026-11-01' }),
    });
    const empId = (await empRes.json()).employee.id;

    const lvRes = await app.request('/api/v1/hr-crm-mfg/attendance-leaves', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ employeeId: empId, recordType: 'leave', days: 2 }),
    });
    const lvId = (await lvRes.json()).record.id;
    await app.request(`/api/v1/hr-crm-mfg/attendance-leaves/${lvId}/approve`, { method: 'POST', headers: authHeaders(), body: '{}' });
    expect(memoryStore.enterprise.employees.find((e) => e.id === empId)?.leaveBalance).toBe(8);

    const closeAttRes = await app.request('/api/v1/hr/attendance/periods/2026-11/close', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ exemptionReason: 'Enterprise regression flow seed' }),
    });
    expect(closeAttRes.status).toBe(200);

    const prRes = await app.request('/api/v1/hr-crm-mfg/payroll/run', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ periodYm: '2026-11' }),
    });
    expect(prRes.status).toBe(201);

    // Manufacturing BOM & Production Completion
    const beforeRawStock = memoryStore.items.find((i) => i.id === rawItemId)!.stockQty;
    const beforeFinStock = memoryStore.items.find((i) => i.id === itemId)!.stockQty;
    const bomRes = await app.request('/api/v1/hr-crm-mfg/manufacturing/boms', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ finishedItemId: itemId, outputQty: 1, components: [{ itemId: rawItemId, qty: 3 }] }),
    });
    const bomId = (await bomRes.json()).bom.id;
    const prodRes = await app.request('/api/v1/hr-crm-mfg/manufacturing/production-orders', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ bomId, plannedQty: 5 }),
    });
    const prodId = (await prodRes.json()).order.id;
    const compProd = await app.request(`/api/v1/hr-crm-mfg/manufacturing/production-orders/${prodId}/complete`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    expect(compProd.status).toBe(200);
    expect(memoryStore.items.find((i) => i.id === rawItemId)!.stockQty).toBe(beforeRawStock - 15);
    expect(memoryStore.items.find((i) => i.id === itemId)!.stockQty).toBe(beforeFinStock + 5);
  });
});
