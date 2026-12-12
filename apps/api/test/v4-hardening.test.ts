import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import workerEntry, { app } from '../src/index';
import { memoryStore } from '../src/store';

describe('Version 4 Security, Accounting, Concurrency & Compliance Hardening (BL-V4-001..008)', () => {
  let ownerToken: string;
  let businessId: string;
  let branchAId: string;
  let branchBId: string;
  let branchAToken: string;
  let branchStaffToken: string;
  let customerId: string;
  let vendorId: string;
  let cashAccId: string;
  let whAId: string;
  let whBId: string;
  let itemId: string;

  const h = (tok = ownerToken) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` });

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-v4-hardening-secret-key-at-least-32-chars!!';
    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'admin', password: 'Admin@1234' }),
    });
    const loginData = await loginRes.json();
    ownerToken = loginData.accessToken;
    businessId = loginData.user.businessId;

    const biz = memoryStore.businesses.find((b) => b.id === businessId)!;
    biz.gstin = '32AAACG1234F1Z5';
    biz.stateCode = '32';

    const parties = memoryStore.parties.filter((p) => p.businessId === businessId);
    customerId = parties.find((p) => p.kind === 'customer')!.id;
    vendorId = parties.find((p) => p.kind === 'vendor')!.id;
    cashAccId = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1010')!.id;

    // Branches A & B
    const brARes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: 'V4-A', name: 'V4 Branch A' }),
    });
    branchAId = (await brARes.json()).branch.id;

    const brBRes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: 'V4-B', name: 'V4 Branch B' }),
    });
    branchBId = (await brBRes.json()).branch.id;

    // Warehouses A & B
    const whARes = await app.request('/api/v1/warehouses', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: `WH-A-${Date.now().toString().slice(-4)}`, name: 'Warehouse A' }),
    });
    expect(whARes.status).toBe(201);
    whAId = (await whARes.json()).warehouse.id;

    const whBRes = await app.request('/api/v1/warehouses', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: `WH-B-${Date.now().toString().slice(-4)}`, name: 'Warehouse B' }),
    });
    expect(whBRes.status).toBe(201);
    whBId = (await whBRes.json()).warehouse.id;

    // Branch A Accountant (branch-pinned) & Branch A Staff (non-delete for discrepancy checks)
    const uARes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'V4 Branch A Clerk',
        email: `v4_bra_${Date.now()}@test.in`,
        username: `v4_bra_${Date.now()}`,
        password: 'Password@123',
        role: 'accountant',
        permissions: [
          { menuKey: 'sales_invoices', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: true },
          { menuKey: 'receipts', canView: true, canCreate: true, canEdit: false, canDelete: false, canExport: false },
          { menuKey: 'reports', canView: true, canCreate: false, canEdit: false, canDelete: false, canExport: true },
          { menuKey: 'inventory_ops', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: false },
        ],
      }),
    });
    const uA = (await uARes.json()).user;
    await app.request(`/api/v1/enterprise/users/${uA.id}/assign-branch`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ branchId: branchAId }),
    });
    branchAToken = (
      await (
        await app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usernameOrEmail: uA.username, password: 'Password@123' }),
        })
      ).json()
    ).accessToken;

    const uSRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'V4 Van Staff',
        email: `v4_staff_${Date.now()}@test.in`,
        username: `v4_staff_${Date.now()}`,
        password: 'Password@123',
        role: 'staff',
        permissions: [
          { menuKey: 'distribution', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: false },
        ],
      }),
    });
    const uS = (await uSRes.json()).user;
    branchStaffToken = (
      await (
        await app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usernameOrEmail: uS.username, password: 'Password@123' }),
        })
      ).json()
    ).accessToken;

    // Create item seeded ONLY into Warehouse A (qty 100 @ ₹100 = 10000 paise)
    const itRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: `V4_OIL_${Date.now()}`,
        unit: 'KG',
        hsnCode: '15121110',
        rlp: 15000,
        purchasePrice: 10000,
        OpeningStockQty: 0,
        unitWeightKg: 10,
      }),
    });
    itemId = (await itRes.json()).item.id;
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    delete process.env.GST_GSP_API_URL;
    delete process.env.GST_GSP_CLIENT_ID;
    delete process.env.GST_GSP_CLIENT_SECRET;
    delete process.env.GST_GSP_ENV;
  });

  it('BL-V4-001: prevents overpayment across concurrent delivery collection + normal receipt & counts pending cheques', async () => {
    const invRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-11-20',
        partyId: customerId,
        placeOfSupply: '32',
        subtotal: 100000,
        taxTotal: 0,
        roundOff: 0,
        total: 100000,
        autoPost: true,
        lines: [{ description: 'Concur Test', hsnSac: '15121110', qty: 1, rate: 100000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 100000 }],
      }),
    });
    const inv = (await invRes.json()).document;

    // 1. Missing idempotencyKey must fail cleanly
    const missingKeyRes = await app.request('/api/v1/distribution/deliveries', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ documentId: inv.id, collectedCash: 50000 }),
    });
    expect(missingKeyRes.status).toBe(400);
    expect((await missingKeyRes.json()).error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // 2. Concurrent delivery collection (80000) + direct receipt voucher (80000) against 100000 invoice -> AT MOST 1 succeeds!
    const [delRes, payRes] = await Promise.all([
      app.request('/api/v1/distribution/deliveries', {
        method: 'POST',
        headers: h(),
        body: JSON.stringify({ documentId: inv.id, collectedCash: 80000, idempotencyKey: `v4-del-${inv.id}` }),
      }),
      app.request('/api/v1/payments', {
        method: 'POST',
        headers: h(),
        body: JSON.stringify({
          kind: 'receipt',
          partyId: customerId,
          payDate: '2026-11-20',
          amount: 80000,
          mode: 'cash',
          accountId: cashAccId,
          allocations: [{ documentId: inv.id, amount: 80000 }],
        }),
      }),
    ]);

    const statuses = [delRes.status, payRes.status];
    expect(statuses.filter((s) => s === 201).length).toBe(1);
    expect(statuses.some((s) => s === 400 || s === 409)).toBe(true);
    expect(memoryStore.documents.find((d) => d.id === inv.id)!.paidAmount).toBe(80000);

    // 3. Pending cheque (15000) leaves only 5000 collectable via normal receipt
    const chqDelRes = await app.request('/api/v1/distribution/deliveries', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        documentId: inv.id,
        collectedCheque: 15000,
        chequeNo: '998811',
        idempotencyKey: `v4-chq-${inv.id}`,
      }),
    });
    expect(chqDelRes.status).toBe(201);

    const excessReceipt = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        kind: 'receipt',
        partyId: customerId,
        payDate: '2026-11-20',
        amount: 10000,
        mode: 'cash',
        accountId: cashAccId,
        allocations: [{ documentId: inv.id, amount: 10000 }],
      }),
    });
    expect(excessReceipt.status).toBe(400);
    expect((await excessReceipt.json()).error.code).toBe('OVER_ALLOCATION');
  });

  it('BL-V4-002: validates GSP IRN/EWB response formats & separates sandbox vs production on print payloads', async () => {
    const invRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-11-20',
        partyId: customerId,
        placeOfSupply: '32',
        subtotal: 50000,
        taxTotal: 9000,
        roundOff: 0,
        total: 59000,
        autoPost: true,
        lines: [{ description: 'GST Oil', hsnSac: '15121110', qty: 1, rate: 50000, discount: 0, gstRate: 18, cgst: 4500, sgst: 4500, igst: 0, lineTotal: 59000 }],
      }),
    });
    const inv = (await invRes.json()).document;

    process.env.GST_GSP_API_URL = 'https://mock-gsp.test';
    process.env.GST_GSP_CLIENT_ID = 'cid';
    process.env.GST_GSP_CLIENT_SECRET = 'sec';
    process.env.GST_GSP_ENV = 'sandbox';

    // 1. E-way bill without distanceKm / vehicle must fail
    const badEwb = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ recordType: 'ewaybill', documentId: inv.id }),
    });
    expect(badEwb.status).toBe(400);
    expect((await badEwb.json()).error.code).toBe('INVALID_EWB_TRANSPORT');

    // 2. GSP returns malformed short IRN -> 502 INVALID_GSP_RESPONSE
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ irn: 'SHORT-FAKE-IRN', ackNo: '123', signedQrCode: 'qr' }), { status: 200 }))
    );
    const badIrn = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ recordType: 'einvoice', documentId: inv.id }),
    });
    expect(badIrn.status).toBe(502);
    expect((await badIrn.json()).error.code).toBe('INVALID_GSP_RESPONSE');

    // 3. Valid 64-hex sandbox IRN -> verified in sandbox, but STRIPPED from official pdf-data!
    const valid64HexIrn = 'a'.repeat(64);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ irn: valid64HexIrn, ackNo: 'ACK9988', signedQrCode: 'SIGNED_QR_TOKEN' }), { status: 200 }))
    );
    const okSandbox = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ recordType: 'einvoice', documentId: inv.id }),
    });
    expect(okSandbox.status).toBe(201);
    const sbRec = (await okSandbox.json()).record;
    expect(sbRec.gspEnvironment).toBe('sandbox');

    const pdfSandbox = await (await app.request(`/api/v1/documents/${inv.id}/pdf-data`, { headers: h() })).json();
    expect(pdfSandbox.einvoice).toBeNull();

    // 4. Mixing production on doc with active sandbox record -> 409 ENVIRONMENT_MISMATCH
    process.env.GST_GSP_ENV = 'production';
    const mixRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ recordType: 'ewaybill', documentId: inv.id, vehicleNo: 'KL07AB1234', distanceKm: 45 }),
    });
    expect(mixRes.status).toBe(409);
    expect((await mixRes.json()).error.code).toBe('ENVIRONMENT_MISMATCH');
  });

  it('BL-V4-003: landed cost reversal restores avgCost and splits Inventory vs COGS when partial stock sold after posting', async () => {
    // Post Purchase Bill / GRN for 100 units @ ₹100 (10000 paise) into Warehouse A
    const grnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        docKind: 'grn',
        docDate: '2026-11-20',
        partyId: vendorId,
        warehouseId: whAId,
        branchId: branchAId,
        lines: [{ itemId, description: 'Sunflower Oil', hsnSac: '15121110', qty: 100, unit: 'KG', rate: 10000, gstRate: 0 }],
      }),
    });
    expect(grnRes.status).toBe(201);
    const grn = (await grnRes.json()).document;

    await app.request(`/api/v1/purchase-ops/documents/${grn.id}/post-grn`, { method: 'POST', headers: h(), body: '{}' });
    const item = memoryStore.items.find((i) => i.id === itemId)!;
    item.avgCost = 10000;
    expect(item.stockQty).toBe(100);

    // Apply ₹1000 (100000 paise) freight -> avgCost becomes 10000 + 1000 = 11000 paise (₹110)
    const lcRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/landed-cost`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ amount: 100000, allocationBasis: 'qty', adjustmentDate: '2026-11-20' }),
    });
    expect(lcRes.status).toBe(200);
    const lcBody = await lcRes.json();
    expect(lcBody.adjustment.inventoryAmount).toBe(100000);
    expect(item.avgCost).toBe(11000);

    // Sell 40 units after landed cost posting (leaving 60 units in stock)
    const saleRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-11-21',
        partyId: customerId,
        warehouseId: whAId,
        branchId: branchAId,
        placeOfSupply: '32',
        subtotal: 600000,
        taxTotal: 0,
        roundOff: 0,
        total: 600000,
        autoPost: true,
        lines: [{ itemId, description: 'Sunflower Oil', hsnSac: '15121110', qty: 40, rate: 15000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 600000 }],
      }),
    });
    expect(saleRes.status).toBe(201);
    expect(item.stockQty).toBe(60);

    // Reverse Landed Cost -> 60% (60000) credited to Inventory 1060, 40% (40000) credited to COGS 5060, avgCost returns to 10000!
    const [rev1, rev2] = await Promise.all([
      app.request(`/api/v1/purchase-ops/landed-cost/${lcBody.adjustment.id}/reverse`, { method: 'POST', headers: h(), body: JSON.stringify({ reversalDate: '2026-11-21' }) }),
      app.request(`/api/v1/purchase-ops/landed-cost/${lcBody.adjustment.id}/reverse`, { method: 'POST', headers: h(), body: JSON.stringify({ reversalDate: '2026-11-21' }) }),
    ]);
    const revStatuses = [rev1.status, rev2.status].sort((a, b) => a - b);
    expect(revStatuses[0]).toBe(200);
    expect([400, 409]).toContain(revStatuses[1]);
    const revBody = rev1.status === 200 ? await rev1.json() : await rev2.json();
    const invAcc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1060')!;
    const cogsAcc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '5060')!;
    const invLine = revBody.reversalEntry.lines.find((l: any) => l.accountId === invAcc.id);
    const cogsLine = revBody.reversalEntry.lines.find((l: any) => l.accountId === cogsAcc.id);
    expect(invLine.credit).toBe(60000);
    expect(cogsLine.credit).toBe(40000);
    expect(item.avgCost).toBe(10000);
  });

  it('BL-V4-004: checks selected warehouse stock, weight variance authorization & explicit van settlement approval', async () => {
    const vehRes = await app.request('/api/v1/distribution/vehicles', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ regNo: 'KL-07-V4-9999', capacityKg: 1000 }),
    });
    const vehicleId = (await vehRes.json()).vehicle.id;

    // 1. Warehouse B has 0 stock even though Warehouse A has 60 -> REJECTED!
    const wrongWh = await app.request('/api/v1/distribution/van-loads', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ vehicleId, warehouseId: whBId, items: [{ itemId, loadedQty: 5 }] }),
    });
    expect(wrongWh.status).toBe(400);
    expect((await wrongWh.json()).error.code).toBe('INSUFFICIENT_WAREHOUSE_STOCK');

    // 2. Weight override >5% without weightVarianceApproved -> REJECTED (403)!
    const unauthWt = await app.request('/api/v1/distribution/van-loads', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ vehicleId, warehouseId: whAId, measuredWeightKg: 500, items: [{ itemId, loadedQty: 5 }] }),
    });
    expect(unauthWt.status).toBe(403);
    expect((await unauthWt.json()).error.code).toBe('WEIGHT_VARIANCE_UNAUTHORIZED');

    // 3. Valid load of 5 units from Warehouse A
    const vlRes = await app.request('/api/v1/distribution/van-loads', {
      method: 'POST',
      headers: h(branchStaffToken),
      body: JSON.stringify({ vehicleId, warehouseId: whAId, items: [{ itemId, loadedQty: 5 }] }),
    });
    expect(vlRes.status).toBe(201);
    const vl = (await vlRes.json()).vanLoad;

    // 4. Settlement omitting line items -> REJECTED (no silent default)
    const missingLine = await app.request(`/api/v1/distribution/van-loads/${vl.id}/settle`, {
      method: 'POST',
      headers: h(branchStaffToken),
      body: JSON.stringify({ items: [] }),
    });
    expect(missingLine.status).toBe(400);
    expect((await missingLine.json()).error.code).toBe('EXPLICIT_SETTLEMENT_REQUIRED');

    // 5. Settlement with mismatching sum as non-approver staff -> 403 DISCREPANCY_APPROVAL_REQUIRED
    const unauthMismatch = await app.request(`/api/v1/distribution/van-loads/${vl.id}/settle`, {
      method: 'POST',
      headers: h(branchStaffToken),
      body: JSON.stringify({ discrepancyNotes: '1 fell off', items: [{ itemId, deliveredQty: 3, returnedQty: 1, damagedQty: 0 }] }),
    });
    expect(unauthMismatch.status).toBe(403);
    expect((await unauthMismatch.json()).error.code).toBe('DISCREPANCY_APPROVAL_REQUIRED');

    // 6. Owner approves exact settlement (3 delivered, 2 returned -> 2 restored to warehouse A)
    const settleOk = await app.request(`/api/v1/distribution/van-loads/${vl.id}/settle`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ items: [{ itemId, deliveredQty: 3, returnedQty: 2, damagedQty: 0 }] }),
    });
    expect(settleOk.status).toBe(200);
    expect(memoryStore.items.find((i) => i.id === itemId)!.stockQty).toBe(57);
  });

  it('BL-V4-005: hides unassigned docs & blocks cross-branch financial reports for branch-pinned users', async () => {
    // Create an unassigned-branch document (should NOT appear for Branch A user!)
    const unassRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-11-22',
        partyId: customerId,
        placeOfSupply: '32',
        subtotal: 25000,
        taxTotal: 0,
        roundOff: 0,
        total: 25000,
        autoPost: true,
        lines: [{ description: 'HO Secret Sale', hsnSac: '15121110', qty: 1, rate: 25000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 25000 }],
      }),
    });
    const unassDoc = (await unassRes.json()).document;
    expect(unassDoc.branchId).toBeNull();

    // Branch A user listing documents must NOT see unassigned HO doc
    const brList = await (await app.request('/api/v1/documents', { headers: h(branchAToken) })).json();
    expect(brList.documents.some((d: any) => d.id === unassDoc.id)).toBe(false);

    // Branch A user accessing Branch B report via ?branchId= must receive 403
    const crossRep = await app.request(`/api/v1/reports/detailed-trading?branchId=${branchBId}`, { headers: h(branchAToken) });
    expect(crossRep.status).toBe(403);

    // Branch A detailed-trading report must exclude unassigned HO doc
    const brRep = await (await app.request('/api/v1/reports/detailed-trading', { headers: h(branchAToken) })).json();
    expect(brRep.entries.some((e: any) => e.docId === unassDoc.id)).toBe(false);
  });

  it('BL-V4-006: retries transient cheque reminder failures & only deduplicates delivered reminders', async () => {
    const tomorrow = new Date(Date.now() + 86400000).toISOString().split('T')[0];
    const chqRes = await app.request('/api/v1/cheques', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        direction: 'received',
        partyId: customerId,
        chequeNo: `V4-${Date.now().toString().slice(-5)}`,
        bankName: 'SBI',
        amount: 50000,
        chequeDate: tomorrow,
        txnDate: '2026-11-22',
      }),
    });
    const chq = (await chqRes.json()).cheque;

    // 1. Run with 503 failure -> fails 3 attempts, does NOT poison memoryStore.reminderLogs!
    const failFetch = vi.fn(async () => new Response('Upstream Unavailable', { status: 503 }));
    vi.stubGlobal('fetch', failFetch);
    const prevLogLen = memoryStore.reminderLogs.length;

    await workerEntry.scheduled(
      {} as any,
      { RESEND_API_KEY: 're_v4_test', JWT_SECRET: process.env.JWT_SECRET!, DATABASE_URL: '' } as any,
      {} as any
    );
    expect(failFetch.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(memoryStore.reminderLogs.filter((l) => l.chequeId === chq.id).length).toBe(0);
    expect(memoryStore.reminderLogs.length).toBe(prevLogLen);

    // 2. Subsequent run succeeds -> marks sent & deduplicates on 3rd run
    const okFetch = vi.fn(async () => new Response(JSON.stringify({ id: 'msg_v4_ok' }), { status: 200 }));
    vi.stubGlobal('fetch', okFetch);
    await workerEntry.scheduled(
      {} as any,
      { RESEND_API_KEY: 're_v4_test', JWT_SECRET: process.env.JWT_SECRET!, DATABASE_URL: '' } as any,
      {} as any
    );
    expect(okFetch.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(memoryStore.reminderLogs.filter((l) => l.chequeId === chq.id).length).toBeGreaterThanOrEqual(1);

    okFetch.mockClear();
    await workerEntry.scheduled(
      {} as any,
      { RESEND_API_KEY: 're_v4_test', JWT_SECRET: process.env.JWT_SECRET!, DATABASE_URL: '' } as any,
      {} as any
    );
    expect(okFetch.mock.calls.filter((c: any[]) => String(c[0]).includes('resend')).length).toBe(0);
  });

  it('BL-V4-007: honestly reports checksum calculated_only vs verified match', async () => {
    const payload = JSON.stringify({
      documents: [{ id: 'd1', total: 1000 }],
      journalEntries: [{ id: 'j1', lines: [{ debit: 1000, credit: 0 }, { debit: 0, credit: 1000 }] }],
    });
    const r1 = await app.request('/api/v1/enterprise/disaster-recovery/verify', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ backupPayload: payload }),
    });
    const b1 = await r1.json();
    expect(b1.checks.checksumVerified).toBe('calculated_only');
    expect(b1.backupChecksum).toMatch(/^[a-f0-9]{64}$/);

    const r2 = await app.request('/api/v1/enterprise/disaster-recovery/verify', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ backupPayload: payload, expectedChecksum: b1.backupChecksum }),
    });
    const b2 = await r2.json();
    expect(b2.checks.checksumVerified).toBe(true);
  });

  it('BL-V4-008: configures KPI master rules cleanly & computes net DSE achievement and KG volume', async () => {
    const putRes = await app.request('/api/v1/distribution/kpi-config', {
      method: 'PUT',
      headers: h(),
      body: JSON.stringify({
        dgpMode: 'delivered_invoices',
        sbdMode: 'target_outlets',
        sbdTargetOutlets: 20,
        srnMode: 'net_deduct_from_dse',
        volumeUnit: 'kg',
        periodDays: 15,
      }),
    });
    expect(putRes.status).toBe(200);
    const kpiRes = await app.request('/api/v1/distribution/kpi?fromDate=2026-11-01&toDate=2026-11-30', { headers: h() });
    expect(kpiRes.status).toBe(200);
    const kpi = await kpiRes.json();
    expect(kpi.formulaConfirmationPending).toBeUndefined();
    expect(kpi.kpiConfig.volumeUnit).toBe('kg');
    expect(kpi.kpiConfig.sbdTargetOutlets).toBe(20);
    expect(kpi.metrics.volumeUnit).toBe('kg');
    expect(kpi.metrics.volumeTotal).toBeGreaterThan(0);
  });
});
