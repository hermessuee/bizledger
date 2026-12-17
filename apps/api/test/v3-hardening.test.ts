import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import workerEntry, { app } from '../src/index';
import { memoryStore, MemoryStore } from '../src/store';
import { generateTotpToken } from '../src/enterprise-utils';

describe('Version 3 Security, Concurrency, Accounting & Reliability Hardening (BL-V3-001..016)', () => {
  let ownerToken: string;
  let businessId: string;
  let branchAId: string;
  let branchBId: string;
  let branchAUserToken: string;
  let restrictedGstViewerToken: string;
  let staffOnlyCustomerToken: string;
  let customerId: string;
  let vendorId: string;
  let weightedItemId: string;
  let cashAccId: string;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-v3-hardening-secret-key-at-least-32-chars!!';

    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'admin', password: 'Admin@1234' }),
    });
    const loginData = await loginRes.json();
    ownerToken = loginData.accessToken;
    businessId = loginData.user.businessId;

    const parties = memoryStore.parties.filter((p) => p.businessId === businessId);
    customerId = parties.find((p) => p.kind === 'customer')!.id;
    vendorId = parties.find((p) => p.kind === 'vendor')!.id;
    cashAccId = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1010')!.id;

    // Create two branches A & B
    const bARes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ code: 'V3-BR-A', name: 'V3 Branch A' }),
    });
    branchAId = (await bARes.json()).branch.id;

    const bBRes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ code: 'V3-BR-B', name: 'V3 Branch B' }),
    });
    branchBId = (await bBRes.json()).branch.id;

    // Branch A pinned accountant
    const uARes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: 'Branch A Clerk',
        email: `branch_a_${Date.now()}@test.in`,
        username: `branch_a_${Date.now()}`,
        password: 'Password@123',
        role: 'accountant',
        permissions: [
          { menuKey: 'sales_orders', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: true },
          { menuKey: 'sales_invoices', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: true },
          { menuKey: 'purchase_orders', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: true },
          { menuKey: 'distribution', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: true },
        ],
      }),
    });
    const uA = (await uARes.json()).user;
    await app.request(`/api/v1/enterprise/users/${uA.id}/assign-branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ branchId: branchAId }),
    });
    branchAUserToken = (
      await (
        await app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usernameOrEmail: uA.username, password: 'Password@123' }),
        })
      ).json()
    ).accessToken;

    // GST viewer-only user (cannot create GST records or reconcile)
    const gstViewRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: 'GST View Only',
        email: `gst_view_${Date.now()}@test.in`,
        username: `gst_view_${Date.now()}`,
        password: 'Password@123',
        role: 'viewer',
        permissions: [{ menuKey: 'gst', canView: true, canCreate: false, canEdit: false, canDelete: false, canExport: false }],
      }),
    });
    const gstUser = (await gstViewRes.json()).user;
    restrictedGstViewerToken = (
      await (
        await app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usernameOrEmail: gstUser.username, password: 'Password@123' }),
        })
      ).json()
    ).accessToken;

    // Staff with customers perm ONLY (must NOT access Payroll)
    const custStaffRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: 'Customer Staff',
        email: `cust_staff_${Date.now()}@test.in`,
        username: `cust_staff_${Date.now()}`,
        password: 'Password@123',
        role: 'staff',
        permissions: [{ menuKey: 'customers', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: false }],
      }),
    });
    const custStaff = (await custStaffRes.json()).user;
    staffOnlyCustomerToken = (
      await (
        await app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usernameOrEmail: custStaff.username, password: 'Password@123' }),
        })
      ).json()
    ).accessToken;

    // Create item with unitWeightKg & valid HSN
    const itRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: 'V3 Weighted Flour 25KG Bag',
        unit: 'BAG',
        hsnCode: '11010000',
        rlp: 100000,
        purchasePrice: 80000,
        gstRate: 5,
        OpeningStockQty: 200,
        unitWeightKg: 25,
      }),
    });
    weightedItemId = (await itRes.json()).item.id;
  });

  afterAll(() => {
    vi.restoreAllMocks();
    delete process.env.GST_GSP_API_URL;
    delete process.env.GST_GSP_CLIENT_ID;
    delete process.env.GST_GSP_CLIENT_SECRET;
  });

  const authHeaders = (tok = ownerToken) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${tok}`,
  });

  it('BL-V3-002: Fail-closed runAtomic blocks writes when DB URL is configured outside test without pool/hydration', async () => {
    const tempStore = new MemoryStore();
    tempStore.setDatabaseUrl('postgres://invalid:invalid@127.0.0.1:5432/nonexistent');
    (tempStore as any).dbPool = null;
    await expect(tempStore.runAtomic(async () => 'should-fail')).rejects.toMatchObject({
      status: 503,
      code: 'DATABASE_UNAVAILABLE',
    });
  });

  it('BL-V3-003: Enforces exact write permissions on GST compliance & blocks staff from Payroll', async () => {
    const viewOnlyPost = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: authHeaders(restrictedGstViewerToken),
      body: JSON.stringify({ recordType: 'tds', taxAmount: 10000 }),
    });
    expect(viewOnlyPost.status).toBe(403);

    const viewOnlyReconcile = await app.request('/api/v1/finance-gst/gst/gstr-2b/reconcile', {
      method: 'POST',
      headers: authHeaders(restrictedGstViewerToken),
      body: JSON.stringify({ portalRows: [] }),
    });
    expect(viewOnlyReconcile.status).toBe(403);

    const staffPayrollGet = await app.request('/api/v1/hr-crm-mfg/payroll', {
      headers: authHeaders(staffOnlyCustomerToken),
    });
    expect(staffPayrollGet.status).toBe(403);
  });

  it('BL-V3-008: Strict branch isolation prevents cross-branch query override & access', async () => {
    // Owner creates Sales Order on Branch B
    const bOrderRes = await app.request('/api/v1/sales-ops/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        docKind: 'sales_order',
        branchId: branchBId,
        partyId: customerId,
        lines: [{ itemId: weightedItemId, qty: 2, rate: 100000 }],
      }),
    });
    expect(bOrderRes.status).toBe(201);
    const branchBOrderId = (await bOrderRes.json()).document.id;

    // Branch A user cannot override query ?branchId=branchBId -> 403
    const crossList = await app.request(`/api/v1/sales-ops/documents?branchId=${branchBId}`, {
      headers: authHeaders(branchAUserToken),
    });
    expect(crossList.status).toBe(403);

    // Branch A user normal list never returns Branch B order
    const ownList = await app.request('/api/v1/sales-ops/documents', {
      headers: authHeaders(branchAUserToken),
    });
    expect(ownList.status).toBe(200);
    const listIds = ((await ownList.json()).documents || []).map((d: any) => d.id);
    expect(listIds).not.toContain(branchBOrderId);

    // Branch A user cannot convert Branch B order -> 403
    const crossConvert = await app.request(`/api/v1/sales-ops/documents/${branchBOrderId}/convert-to-invoice`, {
      method: 'POST',
      headers: authHeaders(branchAUserToken),
      body: '{}',
    });
    expect(crossConvert.status).toBe(403);
  });

  it('BL-V3-001: Disables local fake IRN/EWB and integrates cleanly with real GSP HTTP responses', async () => {
    // Create and post a valid invoice with HSN >= 4 digits
    const invRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-11-15',
        partyId: customerId,
        placeOfSupply: '32',
        subtotal: 200000,
        taxTotal: 10000,
        roundOff: 0,
        total: 210000,
        autoPost: true,
        lines: [{ itemId: weightedItemId, description: 'Flour Bag', hsnSac: '11010000', qty: 2, rate: 100000, discount: 0, gstRate: 5, cgst: 5000, sgst: 5000, igst: 0, lineTotal: 210000 }],
      }),
    });
    expect(invRes.status).toBe(201);
    const inv = (await invRes.json()).document;

    // 1. Without GSP config -> 503 fail closed (NO simulated fake IRN stored!)
    const noCfgRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ recordType: 'einvoice', documentId: inv.id }),
    });
    expect(noCfgRes.status).toBe(503);
    expect((await noCfgRes.json()).error.code).toBe('GSP_PROVIDER_NOT_CONFIGURED');

    // 2. With GSP config + sandbox fetch mock -> verified IRN persisted
    process.env.GST_GSP_API_URL = 'https://gsp.sandbox.local';
    process.env.GST_GSP_CLIENT_ID = 'client-123';
    process.env.GST_GSP_CLIENT_SECRET = 'secret-456';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ irn: 'A'.repeat(64), ackNo: 'ACK998877', signedQrCode: 'SIGNED_QR', requestId: 'REQ-001' }), { status: 200 })
    );

    const gspOk = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ recordType: 'einvoice', documentId: inv.id }),
    });
    expect(gspOk.status).toBe(201);
    const gspRec = (await gspOk.json()).record;
    expect(gspRec.verificationStatus).toBe('verified');
    expect(gspRec.irn).toBe('A'.repeat(64));

    // Duplicate active IRN for same doc blocked (409)
    const dupIrn = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ recordType: 'einvoice', documentId: inv.id }),
    });
    expect(dupIrn.status).toBe(409);

    vi.restoreAllMocks();
    delete process.env.GST_GSP_API_URL;
    delete process.env.GST_GSP_CLIENT_ID;
    delete process.env.GST_GSP_CLIENT_SECRET;
  });

  it('BL-V3-009: 2FA secret encrypted at rest, hashed recovery codes, replay rejection & reauth disable', async () => {
    // Create dedicated 2FA user
    const uRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        name: 'TFA User',
        email: `tfa_${Date.now()}@test.in`,
        username: `tfa_${Date.now()}`,
        password: 'Password@123',
        role: 'accountant',
        permissions: [],
      }),
    });
    const tfaUser = (await uRes.json()).user;
    const tfaToken = (
      await (
        await app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usernameOrEmail: tfaUser.username, password: 'Password@123' }),
        })
      ).json()
    ).accessToken;

    const setupRes = await app.request('/api/v1/enterprise/2fa/setup', {
      method: 'POST',
      headers: authHeaders(tfaToken),
      body: JSON.stringify({ currentPassword: 'Password@123' }),
    });
    expect(setupRes.status).toBe(200);
    const { secret } = await setupRes.json();

    // Pending secret is encrypted in store and not enabled yet
    const storedUser = memoryStore.users.find((u) => u.id === tfaUser.id)!;
    expect(storedUser.totpEnabled).toBe(false);
    expect(storedUser.pendingTotpSecret).toContain('enc:v1:');

    const otp = await generateTotpToken(secret);
    const enRes = await app.request('/api/v1/enterprise/2fa/enable', {
      method: 'POST',
      headers: authHeaders(tfaToken),
      body: JSON.stringify({ code: otp }),
    });
    expect(enRes.status).toBe(200);
    const { recoveryCodes } = await enRes.json();
    expect(recoveryCodes.length).toBe(8);
    expect(storedUser.totpSecret).toContain('enc:v1:');
    expect(storedUser.recoveryCodes![0]).toMatch(/^sha256:/);

    // Same TOTP step replay rejected on login
    const replayLogin = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: tfaUser.username, password: 'Password@123', totpCode: otp }),
    });
    expect(replayLogin.status).toBe(401);
    expect((await replayLogin.json()).error.code).toBe('TOTP_REPLAYED');

    // Valid one-time recovery code works for login & consumes it
    const recLogin = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: tfaUser.username, password: 'Password@123', totpCode: recoveryCodes[0] }),
    });
    expect(recLogin.status).toBe(200);
    expect(storedUser.recoveryCodes!.length).toBe(7);

    // Disable requires password + valid OTP or recovery code
    const badDisable = await app.request('/api/v1/enterprise/2fa/disable', {
      method: 'POST',
      headers: authHeaders(tfaToken),
      body: JSON.stringify({ currentPassword: 'Password@123', code: recoveryCodes[0] }),
    });
    expect(badDisable.status).toBe(401);

    const goodDisable = await app.request('/api/v1/enterprise/2fa/disable', {
      method: 'POST',
      headers: authHeaders(tfaToken),
      body: JSON.stringify({ currentPassword: 'Password@123', code: recoveryCodes[1] }),
    });
    expect(goodDisable.status).toBe(200);
    expect(storedUser.totpEnabled).toBe(false);
  });

  it('BL-V3-010, BL-V3-013, BL-V3-014: Concurrent SO/GRN race protection, void restoration & Landed Cost Inventory/COGS GL split', async () => {
    // 1. Concurrent Sales Order conversion race (only 1 of 2 simultaneous full conversions may succeed!)
    const soRes = await app.request('/api/v1/sales-ops/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        docKind: 'sales_order',
        partyId: customerId,
        lines: [{ itemId: weightedItemId, qty: 10, rate: 100000 }],
      }),
    });
    const so = (await soRes.json()).document;

    const [convA, convB] = await Promise.all([
      app.request(`/api/v1/sales-ops/documents/${so.id}/convert-to-invoice`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ lines: [{ sourceLineId: so.lines[0].id, qty: 10 }] }),
      }),
      app.request(`/api/v1/sales-ops/documents/${so.id}/convert-to-invoice`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ lines: [{ sourceLineId: so.lines[0].id, qty: 10 }] }),
      }),
    ]);
    const statuses = [convA.status, convB.status].sort();
    expect(statuses).toEqual([201, 400]);

    const createdInv = convA.status === 201 ? (await convA.json()).invoice : (await convB.json()).invoice;

    // Voiding the converted invoice restores SO open qty!
    const voidRes = await app.request(`/api/v1/documents/${createdInv.id}/void`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    expect(voidRes.status).toBe(200);
    const updatedSo = memoryStore.enterprise.salesDocuments.find((d) => d.id === so.id)!;
    expect(updatedSo.status).toBe('open');
    expect(updatedSo.lines[0].fulfilledQty).toBe(0);

    // 2. Concurrent GRN race & reverse-grn + separate Landed Cost Adjustment
    const poRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        docKind: 'purchase_order',
        partyId: vendorId,
        lines: [{ itemId: weightedItemId, qty: 10, rate: 80000 }],
      }),
    });
    const po = (await poRes.json()).document;

    const [grnA, grnB] = await Promise.all([
      app.request('/api/v1/purchase-ops/documents', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ docKind: 'grn', partyId: vendorId, sourceDocId: po.id, lines: [{ itemId: weightedItemId, qty: 10, rate: 80000 }] }),
      }),
      app.request('/api/v1/purchase-ops/documents', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ docKind: 'grn', partyId: vendorId, sourceDocId: po.id, lines: [{ itemId: weightedItemId, qty: 10, rate: 80000 }] }),
      }),
    ]);
    expect([grnA.status, grnB.status].sort()).toEqual([201, 400]);
    const grn = grnA.status === 201 ? (await grnA.json()).document : (await grnB.json()).document;
    const origGrnSubtotal = grn.subtotal;

    // Landed Cost does NOT mutate GRN line rates/subtotal and creates balanced GL adjustment!
    const lcRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/landed-cost`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ amount: 15000, allocationBasis: 'weight' }),
    });
    expect(lcRes.status).toBe(200);
    const lcData = await lcRes.json();
    expect(lcData.document.subtotal).toBe(origGrnSubtotal);
    expect(lcData.adjustment.totalAmount).toBe(15000);
    expect(lcData.adjustment.inventoryAmount + lcData.adjustment.cogsAmount).toBe(15000);
    const lcJeSumDebit = lcData.journalEntry.lines.reduce((s: number, l: any) => s + l.debit, 0);
    const lcJeSumCredit = lcData.journalEntry.lines.reduce((s: number, l: any) => s + l.credit, 0);
    expect(lcJeSumDebit).toBe(lcJeSumCredit);

    // Reverse unbilled GRN restores PO open qty & reverses accrual
    const revGrnRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/reverse-grn`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    expect(revGrnRes.status).toBe(200);
    expect(memoryStore.enterprise.purchaseDocuments.find((d) => d.id === po.id)!.status).toBe('open');
  });

  it('BL-V3-005, BL-V3-006, BL-V3-016: Van weight capacity/return reconciliation, delivery AR receipt & posted-only KPI', async () => {
    const vehRes = await app.request('/api/v1/distribution/vehicles', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ regNo: 'KL-07-V3-7777', capacityKg: 300 }),
    });
    const vehicleId = (await vehRes.json()).vehicle.id;

    // 15 bags * 25 kg = 375 kg > 300 kg capacity -> REJECTED!
    const heavyRes = await app.request('/api/v1/distribution/van-loads', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ vehicleId, items: [{ itemId: weightedItemId, loadedQty: 15 }] }),
    });
    expect(heavyRes.status).toBe(400);
    expect((await heavyRes.json()).error.code).toBe('CAPACITY_EXCEEDED');

    // 10 bags * 25 kg = 250 kg <= 300 kg -> Allowed & deducts warehouse stock; settle returns 3 bags
    const stockBeforeLoad = memoryStore.items.find((i) => i.id === weightedItemId)!.stockQty;
    const vlRes = await app.request('/api/v1/distribution/van-loads', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ vehicleId, items: [{ itemId: weightedItemId, loadedQty: 10 }] }),
    });
    expect(vlRes.status).toBe(201);
    const vanLoad = (await vlRes.json()).vanLoad;
    expect(vanLoad.measuredWeightKg).toBe(250);
    expect(memoryStore.items.find((i) => i.id === weightedItemId)!.stockQty).toBe(stockBeforeLoad - 10);

    const settleRes = await app.request(`/api/v1/distribution/van-loads/${vanLoad.id}/settle`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ items: [{ itemId: weightedItemId, deliveredQty: 7, returnedQty: 3, damagedQty: 0 }] }),
    });
    expect(settleRes.status).toBe(200);
    expect(memoryStore.items.find((i) => i.id === weightedItemId)!.stockQty).toBe(stockBeforeLoad - 7);

    // Delivery cash+UPI creates real AR receipt reducing paidAmount + PDC cheque stays pending + idempotency prevents double post
    const invRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-11-18',
        partyId: customerId,
        placeOfSupply: '32',
        subtotal: 100000,
        taxTotal: 0,
        roundOff: 0,
        total: 100000,
        autoPost: true,
        lines: [{ description: 'Delivery Test', qty: 1, rate: 100000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 100000 }],
      }),
    });
    const delInv = (await invRes.json()).document;

    const delKey = `del-${Date.now()}`;
    const del1 = await app.request('/api/v1/distribution/deliveries', {
      method: 'POST',
      headers: { ...authHeaders(), 'Idempotency-Key': delKey },
      body: JSON.stringify({
        documentId: delInv.id,
        vanLoadId: vanLoad.id,
        vehicleId,
        collectedCash: 30000,
        collectedUpi: 20000,
        collectedCheque: 30000,
        chequeNo: 'CHQ-V3-01',
      }),
    });
    expect(del1.status).toBe(201);
    const d1Json = await del1.json();
    expect(d1Json.receipts.length).toBe(2);
    expect(d1Json.cheque.status).toBe('pending');
    expect(memoryStore.documents.find((d) => d.id === delInv.id)!.paidAmount).toBe(50000);

    // Duplicate delivery submission with same body idempotencyKey does NOT double receipt
    const delKeyBody = `del-body-${Date.now()}`;
    const delWithKey = await app.request('/api/v1/distribution/deliveries', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        documentId: delInv.id,
        idempotencyKey: delKeyBody,
        collectedCash: 10000,
      }),
    });
    expect(delWithKey.status).toBe(201);
    const del2 = await app.request('/api/v1/distribution/deliveries', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        documentId: delInv.id,
        idempotencyKey: delKeyBody,
        collectedCash: 10000,
      }),
    });
    expect(del2.status).toBe(200);
    expect((await del2.json()).idempotentReplay).toBe(true);
    expect(memoryStore.documents.find((d) => d.id === delInv.id)!.paidAmount).toBe(60000);

    // BL-V3-016: Draft invoices MUST NOT be counted in /kpi
    const kpiBefore = (await (await app.request('/api/v1/distribution/kpi?fromDate=2026-11-01&toDate=2026-11-30', { headers: authHeaders() })).json()).metrics;
    await app.request('/api/v1/documents', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-11-19',
        partyId: customerId,
        placeOfSupply: '32',
        subtotal: 500000,
        taxTotal: 0,
        roundOff: 0,
        total: 500000,
        autoPost: false,
        lines: [{ description: 'Draft Only', qty: 1, rate: 500000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 500000 }],
      }),
    });
    const kpiAfter = (await (await app.request('/api/v1/distribution/kpi?fromDate=2026-11-01&toDate=2026-11-30', { headers: authHeaders() })).json()).metrics;
    expect(kpiAfter.totalSales).toBe(kpiBefore.totalSales);
  });

  it('BL-V3-011 & BL-V3-004: Company-aware non-April FY calculation & hardened scheduled cron escaping + HTTP verification', async () => {
    const biz = memoryStore.businesses.find((b) => b.id === businessId)!;
    const origFyMonth = biz.fyStartMonth;
    biz.fyStartMonth = 1; // Jan-Dec calendar FY
    expect(memoryStore.getCompanyFinancialYear(businessId, '2026-02-15')).toBe('2026');
    biz.fyStartMonth = 7; // July start
    expect(memoryStore.getCompanyFinancialYear(businessId, '2026-06-15')).toBe('2025-26');
    biz.fyStartMonth = origFyMonth;

    // Cron checks res.ok and escapes HTML safely without failing when mocked email succeeds
    memoryStore.cheques.push({
      id: crypto.randomUUID(),
      businessId,
      direction: 'received',
      partyId: customerId,
      chequeNo: '<script>alert(1)</script>',
      bankName: 'HDFC',
      bankAccountId: cashAccId,
      amount: 10000,
      chequeDate: new Date().toISOString().split('T')[0],
      txnDate: new Date().toISOString().split('T')[0],
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'resend-msg-123' }), { status: 200 })
    );
    await workerEntry.scheduled({} as any, { RESEND_API_KEY: 're_test_key' } as any, {} as any);
    expect(fetchSpy).toHaveBeenCalled();
    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body || '{}'));
    expect(sentBody.html).not.toContain('<script>');
    expect(sentBody.html).toContain('&lt;script&gt;');
  });
});

const LIVE_V3_DB_URL = process.env.DEV_V3_DATABASE_URL || process.env.DEV_PHASE1_DATABASE_URL;

describe.runIf(Boolean(LIVE_V3_DB_URL))('Live Neon PostgreSQL (dev-v3-hardening) V3 Migration 005 & Concurrency Tests', () => {
  afterAll(async () => {
    await memoryStore.getPool()?.end().catch(() => {});
  });

  it('verifies migration 005 DR check persistence, row-locked concurrent SO conversion, landed_cost_adjustments, and cleans up', async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase1-dev-test-secret-key-at-least-32-chars!!';
    const hydrated = await memoryStore.hydrateFromDatabase(LIVE_V3_DB_URL);
    expect(hydrated).toBe(true);

    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'anoopsue', password: 'hermes1*' }),
    });
    expect(loginRes.status).toBe(200);
    const saToken = (await loginRes.json()).accessToken;

    const biz = memoryStore.businesses.find((b) => b.id !== '00000000-0000-0000-0000-000000000000')!;
    const customer = memoryStore.parties.find((p) => p.businessId === biz.id && p.kind === 'customer')!;
    const vendor = memoryStore.parties.find((p) => p.businessId === biz.id && p.kind === 'vendor')!;
    const h = { 'Content-Type': 'application/json', Authorization: `Bearer ${saToken}`, 'X-Business-Id': biz.id };

    // 1. Honest DR Verification against live Neon DB (calculated_only without expectedChecksum, true when checksum provided)
    const drRes = await app.request('/api/v1/enterprise/disaster-recovery/verify', {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ backupPayload: 'v3-live-probe' }),
    });
    const drBody = await drRes.json();
    expect(drBody.checks.dbConnected).toBe(true);
    expect(drBody.checks.migration005Applied).toBe(true);
    expect(drBody.checks.rollbackWriteTest).toBe('passed');
    expect(drBody.checks.checksumVerified).toBe('calculated_only');
    expect(['passed', 'failed']).toContain(drBody.status);

    // 2. Create test item with unitWeightKg & verify DB round-trip
    const itemRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: h,
      body: JSON.stringify({
        name: `LIVE_V3_${Date.now()}`,
        unit: 'KG',
        hsnCode: '10063020',
        rlp: 50000,
        purchasePrice: 40000,
        OpeningStockQty: 50,
        unitWeightKg: 10,
      }),
    });
    expect(itemRes.status).toBe(201);
    const testItem = (await itemRes.json()).item;

    let soId: string | null = null;
    let invId: string | null = null;
    let grnId: string | null = null;
    let adjId: string | null = null;
    try {
      // 3. Create SO and fire concurrent FOR UPDATE conversions in Postgres
      const soRes = await app.request('/api/v1/sales-ops/documents', {
        method: 'POST',
        headers: h,
        body: JSON.stringify({ docKind: 'sales_order', partyId: customer.id, lines: [{ itemId: testItem.id, qty: 4, rate: 50000 }] }),
      });
      expect(soRes.status).toBe(201);
      const so = (await soRes.json()).document;
      soId = so.id;
      if (so.approvalStatus === 'pending') {
        await app.request(`/api/v1/sales-ops/documents/${so.id}/approve`, { method: 'POST', headers: h, body: '{}' });
      }

      const [c1, c2] = await Promise.all([
        app.request(`/api/v1/sales-ops/documents/${so.id}/convert-to-invoice`, { method: 'POST', headers: h, body: '{}' }),
        app.request(`/api/v1/sales-ops/documents/${so.id}/convert-to-invoice`, { method: 'POST', headers: h, body: '{}' }),
      ]);
      expect([c1.status, c2.status].sort()).toEqual([201, 400]);
      const inv = c1.status === 201 ? (await c1.json()).invoice : (await c2.json()).invoice;
      invId = inv.id;

      // 4. Create GRN + immutable Landed Cost adjustment
      const grnRes = await app.request('/api/v1/purchase-ops/documents', {
        method: 'POST',
        headers: h,
        body: JSON.stringify({ docKind: 'grn', partyId: vendor.id, lines: [{ itemId: testItem.id, qty: 5, rate: 40000 }] }),
      });
      expect(grnRes.status).toBe(201);
      const grn = (await grnRes.json()).document;
      grnId = grn.id;

      const lcRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/landed-cost`, {
        method: 'POST',
        headers: h,
        body: JSON.stringify({ amount: 5000, allocationBasis: 'weight' }),
      });
      expect(lcRes.status).toBe(200);
      const lcBody = await lcRes.json();
      adjId = lcBody.adjustment.id;

      // Reload into fresh MemoryStore to confirm DB persistence of migration 005 entities
      const reloadStore = new MemoryStore();
      try {
        let ok = await reloadStore.hydrateFromDatabase(LIVE_V3_DB_URL);
        if (!ok) ok = await reloadStore.hydrateFromDatabase(LIVE_V3_DB_URL);
        expect(ok).toBe(true);
        expect(reloadStore.items.find((i) => i.id === testItem.id)?.unitWeightKg).toBe(10);
        expect(reloadStore.enterprise.landedCostAdjustments.some((a) => a.id === lcBody.adjustment.id)).toBe(true);
        expect(reloadStore.enterprise.drVerificationLogs.some((l) => l.id === drBody.id)).toBe(true);
      } finally {
        await reloadStore.getPool()?.end().catch(() => {});
      }
    } finally {
      const pool = memoryStore.getPool();
      if (pool) {
        await pool.query(`DELETE FROM dr_verification_logs WHERE id = $1`, [drBody.id]).catch(() => {});
        if (adjId) await pool.query(`DELETE FROM landed_cost_adjustments WHERE id = $1`, [adjId]).catch(() => {});
        await pool.query(`DELETE FROM stock_movements WHERE item_id = $1`, [testItem.id]).catch(() => {});
        if (invId) {
          await pool.query(`DELETE FROM document_lines WHERE document_id = $1`, [invId]).catch(() => {});
          await pool.query(`DELETE FROM documents WHERE id = $1`, [invId]).catch(() => {});
        }
        const jeSrcIds = [invId, grnId, adjId].filter(Boolean);
        if (jeSrcIds.length > 0) {
          await pool.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE source_id = ANY($1::uuid[]))`, [jeSrcIds]).catch(() => {});
          await pool.query(`DELETE FROM journal_entries WHERE source_id = ANY($1::uuid[])`, [jeSrcIds]).catch(() => {});
        }
        if (grnId) await pool.query(`DELETE FROM purchase_documents WHERE id = $1`, [grnId]).catch(() => {});
        if (soId) await pool.query(`DELETE FROM sales_documents WHERE id = $1`, [soId]).catch(() => {});
        await pool.query(`DELETE FROM item_warehouse_stock WHERE item_id = $1`, [testItem.id]).catch(() => {});
        await pool.query(`DELETE FROM items WHERE id = $1`, [testItem.id]).catch(() => {});
      }
    }
  }, 120000);
});

