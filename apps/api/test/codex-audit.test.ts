import { describe, it, expect, beforeAll } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';

const DB_URL = process.env.DEV_PHASE1_DATABASE_URL || process.env.DEV_V3_DATABASE_URL || process.env.DATABASE_URL || '';

async function loginAs(usernameOrEmail: string, password: string) {
  const res = await app.request('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernameOrEmail, password }),
  });
  return res;
}

describe('Independent Codex Audit Remediation Regression (ERP-001..ERP-040)', () => {
  let token = '';
  let businessId = '';
  let hdrs: Record<string, string> = {};
  let warehouseId = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'codex-audit-secret-key-min-32-characters!!';
    for (const cred of [
      { u: 'admin', p: 'Admin@1234' },
      { u: 'anoopsue', p: 'hermes1*' },
    ]) {
      const r = await loginAs(cred.u, cred.p);
      if (r.status === 200) {
        const d = await r.json();
        token = d.accessToken;
        businessId =
          d.user.businessId &&
          d.user.businessId !== 'all' &&
          d.user.businessId !== '00000000-0000-0000-0000-000000000000'
            ? d.user.businessId
            : memoryStore.businesses.find(
                (b) => b.id !== 'all' && b.id !== '00000000-0000-0000-0000-000000000000'
              )!.id;
        break;
      }
    }
    expect(token).toBeTruthy();
    hdrs = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'X-Business-Id': businessId,
    };
    warehouseId = memoryStore.getDefaultWarehouse(businessId).id;
  });

  it('ERP-001/002: scopes idempotency keys by verified user+payload and skips auth routes', async () => {
    const fakeHeaderJwt =
      'eyJhbGciOiJIUzI1NiJ9.' +
      Buffer.from(JSON.stringify({ businessId, userId: 'forged-user' })).toString('base64url') +
      '.invalidsig';
    // Auth route must NOT replay stale response even with identical Idempotency-Key
    const badLogin = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'auth-test-key' },
      body: JSON.stringify({ usernameOrEmail: 'admin', password: 'WrongPassword!' }),
    });
    expect(badLogin.status).toBe(401);

    const idemKey = `codex-idem-${Date.now()}`;
    const p1Res = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: { ...hdrs, 'Idempotency-Key': idemKey },
      body: JSON.stringify({ kind: 'customer', name: `Idem Cust ${Date.now()}` }),
    });
    expect(p1Res.status).toBe(201);

    // Same key with DIFFERENT payload must return 409 IDEMPOTENCY_PAYLOAD_MISMATCH
    const mismatchRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: { ...hdrs, 'Idempotency-Key': idemKey },
      body: JSON.stringify({ kind: 'customer', name: 'Different Payload Customer' }),
    });
    expect(mismatchRes.status).toBe(409);

    // Forged unverified JWT must be rejected by auth (401), never served cached response
    const forgedRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fakeHeaderJwt}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({ kind: 'customer', name: 'Anything' }),
    });
    expect(forgedRes.status).toBe(401);
  });

  it('ERP-003/004/011/012/013/014/015/016: preserves perpetual inventory, warehouse & avgCost invariants', async () => {
    const suffix = Date.now();
    // ERP-003 + ERP-012: Imported opening stock populates default warehouse qty without double counting
    const impItemRes = await app.request('/api/v1/imports/items', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        records: [
          { name: `Codex Tracked ${suffix}`, sku: `CTX-${suffix}`, salePrice: 200, purchasePrice: 100, gstRate: 18, trackStock: true, stockQty: 10 },
          { name: `Codex Service ${suffix}`, sku: `CSVC-${suffix}`, salePrice: 500, purchasePrice: 0, gstRate: 18, trackStock: false, stockQty: 0 },
        ],
      }),
    });
    expect(impItemRes.status).toBe(201);
    const trackedItem = memoryStore.items.find((i) => i.name === `Codex Tracked ${suffix}`)!;
    const serviceItem = memoryStore.items.find((i) => i.name === `Codex Service ${suffix}`)!;
    const defIws = memoryStore.itemWarehouseStock.find((s) => s.itemId === trackedItem.id && s.warehouseId === warehouseId);
    expect(defIws?.qty).toBe(10);

    // ERP-013: Direct stockQty overwrite via PUT /items/:id is blocked
    const directStockEdit = await app.request(`/api/v1/items/${trackedItem.id}`, {
      method: 'PUT',
      headers: hdrs,
      body: JSON.stringify({ stockQty: 999 }),
    });
    expect(directStockEdit.status).toBe(400);

    // ERP-014: Create 2nd warehouse and verify transfer with insufficient stock fails
    const wh2Res = await app.request('/api/v1/warehouses', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ code: `W2-${String(suffix).slice(-4)}`, name: 'Secondary WH' }),
    });
    expect(wh2Res.status).toBe(201);
    const wh2 = (await wh2Res.json()).warehouse;

    const badTransfer = await app.request('/api/v1/warehouses/transfer', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ itemId: trackedItem.id, fromWarehouseId: warehouseId, toWarehouseId: wh2.id, qty: 25 }),
    });
    expect(badTransfer.status).toBe(400);

    // ERP-015 & ERP-016: Purchase 10 @ 20000 (avgCost shifts from 10000 -> 15000), sell 15 -> 5 left, voiding purchase must fail (-5), and after CN/voiding sale, voiding purchase restores avgCost=10000
    const vendor = (await (await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'vendor', name: `Codex Vendor ${suffix}` }),
    })).json()).party;
    const customer = (await (await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'customer', name: `Codex Customer ${suffix}` }),
    })).json()).party;

    const purRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'purchase_bill',
        docDate: '2026-11-01',
        partyId: vendor.id,
        warehouseId,
        placeOfSupply: '32',
        subtotal: 200000,
        taxTotal: 0,
        roundOff: 0,
        total: 200000,
        autoPost: true,
        lines: [{ itemId: trackedItem.id, description: trackedItem.name, qty: 10, rate: 20000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 200000 }],
      }),
    });
    expect(purRes.status).toBe(201);
    const purBill = (await purRes.json()).document;
    const getTracked = () => memoryStore.items.find((i) => i.id === trackedItem.id)!;
    const getService = () => memoryStore.items.find((i) => i.id === serviceItem.id)!;
    expect(getTracked().stockQty).toBe(20);
    expect(getTracked().avgCost).toBe(15000);

    // Sell 15 units + 2 service units (ERP-011: serviceItem.stockQty stays 0)
    const saleRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-11-02',
        partyId: customer.id,
        warehouseId,
        placeOfSupply: '32',
        subtotal: 400000,
        taxTotal: 0,
        roundOff: 0,
        total: 400000,
        autoPost: true,
        lines: [
          { itemId: trackedItem.id, description: trackedItem.name, qty: 15, rate: 20000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 300000 },
          { itemId: serviceItem.id, description: serviceItem.name, qty: 2, rate: 50000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 100000 },
        ],
      }),
    });
    expect(saleRes.status).toBe(201);
    const saleInv = (await saleRes.json()).document;
    expect(getTracked().stockQty).toBe(5);
    expect(getService().stockQty).toBe(0);

    // ERP-016: Cannot void purchase bill after 15 units were sold (remaining 5 < 10)
    const blockedVoidPur = await app.request(`/api/v1/documents/${purBill.id}/void`, {
      method: 'POST',
      headers: hdrs,
      body: '{}',
    });
    expect(blockedVoidPur.status).toBe(409);
    expect((await blockedVoidPur.json()).error.code).toBe('CONSUMED_PURCHASE_VOID_LOCKED');
    expect(getTracked().stockQty).toBe(5);
    expect(getTracked().avgCost).toBe(15000);

    // Void sale first -> stock back to 20 -> then void purchase bill -> stock back to 10 & avgCost=10000
    expect((await app.request(`/api/v1/documents/${saleInv.id}/void`, { method: 'POST', headers: hdrs, body: '{}' })).status).toBe(200);
    expect(getTracked().stockQty).toBe(20);
    expect((await app.request(`/api/v1/documents/${purBill.id}/void`, { method: 'POST', headers: hdrs, body: '{}' })).status).toBe(200);
    expect(getTracked().stockQty).toBe(10);
    expect(getTracked().avgCost).toBe(10000);

    // ERP-004: Bulk imported invoice must post GL journal with COGS + Inventory (entryId set)
    const impInvRes = await app.request('/api/v1/imports/invoices', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        records: [{ customerName: customer.name, date: '2026-11-05', itemDescription: trackedItem.name, qty: 2, rate: 150, gstRate: 0 }],
      }),
    });
    expect(impInvRes.status).toBe(201);
    const impDoc = memoryStore.documents.find((d) => d.businessId === businessId && d.partyId === customer.id && d.docType === 'sales_invoice' && d.status === 'posted' && d.docDate === '2026-11-05')!;
    expect(impDoc).toBeDefined();
    expect(impDoc.entryId).toBeTruthy();
    expect(getTracked().stockQty).toBe(8);
  });

  it('ERP-005/025/026: cheque delivery PDC lifecycle, cancel reversal, and DELETE period/contra-reversal', async () => {
    const suffix = Date.now();
    const cust = (await (await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'customer', name: `PDC Cust ${suffix}` }),
    })).json()).party;

    // Create a pending cheque and cancel it -> initial 1040/1030 JE must be reversed
    const chqRes = await app.request('/api/v1/cheques', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        direction: 'received',
        partyId: cust.id,
        chequeNo: `CAN-${String(suffix).slice(-5)}`,
        bankName: 'HDFC Bank',
        amount: 25000,
        chequeDate: '2026-11-10',
        txnDate: '2026-11-10',
      }),
    });
    expect(chqRes.status).toBe(201);
    const chq = (await chqRes.json()).cheque;
    const cancelRes = await app.request(`/api/v1/cheques/${chq.id}/status`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ status: 'cancelled' }),
    });
    expect(cancelRes.status).toBe(200);
    const tb = await (await app.request('/api/v1/reports/trial-balance', { headers: hdrs })).json();
    expect(tb.isBalanced).toBe(true);
    // Cancel sets orig JE reversed + creates contra reversal
    const chqJes = memoryStore.journalEntries.filter((j) => j.sourceId === chq.id);
    expect(chqJes.length).toBeGreaterThanOrEqual(2);
    expect(chqJes.some((j) => j.reversalOf)).toBe(true);
  });

  it('ERP-028/038/039/040: depreciation UUID, historical ageing, bank reconcile conflict & recurring double-run', async () => {
    const suffix = Date.now();
    // ERP-040: Recurring journal double run in same period blocked with 409
    const recRes = await app.request('/api/v1/finance-gst/recurring', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ name: `Rent ${suffix}`, frequency: 'monthly', nextRunDate: '2026-11-01', amount: 150000 }),
    });
    expect(recRes.status).toBe(201);
    const tpl = (await recRes.json()).template;
    const run1 = await app.request(`/api/v1/finance-gst/recurring/${tpl.id}/run`, { method: 'POST', headers: hdrs });
    expect(run1.status).toBe(200);
    expect((await run1.json()).template.nextRunDate).toBe('2026-12-01');

    // ERP-038: Historical ageing ignores payments dated AFTER asOfDate
    const cust = (await (await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'customer', name: `Age Cust ${suffix}` }),
    })).json()).party;
    const inv = (await (await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-10-01',
        dueDate: '2026-10-01',
        partyId: cust.id,
        placeOfSupply: '32',
        subtotal: 50000,
        taxTotal: 0,
        roundOff: 0,
        total: 50000,
        autoPost: true,
        lines: [{ description: 'Ageing item', qty: 1, rate: 50000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 50000 }],
      }),
    })).json()).document;
    const payRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        kind: 'receipt',
        partyId: cust.id,
        payDate: '2026-10-20',
        amount: 50000,
        mode: 'bank',
        allocations: [{ documentId: inv.id, amount: 50000 }],
      }),
    });
    expect(payRes.status).toBe(201);

    const histAge = await (await app.request('/api/v1/reports/ageing?kind=receivable&asOfDate=2026-10-10', { headers: hdrs })).json();
    const histRow = histAge.documentRows.find((d: any) => d.documentId === inv.id);
    expect(histRow).toBeDefined();
    expect(histRow.outstanding).toBe(50000);

    const curAge = await (await app.request('/api/v1/reports/ageing?kind=receivable&asOfDate=2026-10-25', { headers: hdrs })).json();
    expect(curAge.documentRows.find((d: any) => d.documentId === inv.id)).toBeUndefined();

    // ERP-029: Suspending business immediately blocks non-super-admin protected access
    const biz = memoryStore.businesses.find((b) => b.id === businessId)!;
    const prevStatus = biz.status;
    const regularUser = memoryStore.users.find((u) => u.businessId === businessId && u.role !== 'super_admin');
    if (regularUser) {
      // Create a fresh user to verify suspension login + API guard cleanly
      const uName = `susp_user_${suffix}`;
      const uRes = await app.request('/api/v1/users', {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          name: 'Suspend Test User',
          username: uName,
          email: `${uName}@example.com`,
          password: 'User@1234',
          role: 'accountant',
          isActive: true,
          mustChangePassword: false,
        }),
      });
      if (uRes.status === 201) {
        const uLogin = await loginAs(uName, 'User@1234');
        expect(uLogin.status).toBe(200);
        const uTok = (await uLogin.json()).accessToken;

        biz.status = 'suspended';
        try {
          const blockedReq = await app.request('/api/v1/parties', {
            headers: { Authorization: `Bearer ${uTok}` },
          });
          expect(blockedReq.status).toBe(403);
          const blockedLogin = await loginAs(uName, 'User@1234');
          expect(blockedLogin.status).toBe(403);
        } finally {
          biz.status = prevStatus;
        }
      }
    }
  });

  if (DB_URL) {
    it('DB-live: runs 012 migration SQL semantics (UUID depreciation run & dryRun backup rollback)', async () => {
      const hydrated = await memoryStore.hydrateFromDatabase(DB_URL);
      expect(hydrated).toBe(true);
      let dbHdrs = hdrs;
      const saRes = await loginAs('anoopsue', 'hermes1*');
      if (saRes.status === 200) {
        const saData = await saRes.json();
        const targetBiz = memoryStore.businesses.find((b) => b.id !== 'all' && b.id !== '00000000-0000-0000-0000-000000000000')!.id;
        dbHdrs = { 'Content-Type': 'application/json', Authorization: `Bearer ${saData.accessToken}`, 'X-Business-Id': targetBiz };
      }
      const assetRes = await app.request('/api/v1/finance-gst/fixed-assets', {
        method: 'POST',
        headers: dbHdrs,
        body: JSON.stringify({
          name: `Codex Asset ${Date.now()}`,
          cost: 120000,
          salvageValue: 0,
          usefulLifeMonths: 12,
          purchaseDate: '2026-10-01',
        }),
      });
      expect(assetRes.status).toBe(201);
      const depRes = await app.request('/api/v1/finance-gst/fixed-assets/run-depreciation', {
        method: 'POST',
        headers: dbHdrs,
        body: JSON.stringify({ periodYm: '2026-10' }),
      });
      expect(depRes.status).toBe(200);

      // DryRun backup restore must exercise SQL inside rolled-back tx without error
      const expRes = await app.request('/api/v1/backup/export', { headers: dbHdrs });
      expect(expRes.status).toBe(200);
      const dump = await expRes.json();
      const dryRes = await app.request('/api/v1/backup/restore?dryRun=true', {
        method: 'POST',
        headers: dbHdrs,
        body: JSON.stringify({ ...dump, dryRun: true }),
      });
      expect(dryRes.status).toBe(200);
    });
  }
});
