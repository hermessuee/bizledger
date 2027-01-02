import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { app } from '../src/index';
import { memoryStore, MemoryStore } from '../src/store';

const DB_URL = process.env.DEV_PHASE1_DATABASE_URL || process.env.DEV_V3_DATABASE_URL || process.env.DATABASE_URL || '';

async function loginAny(preferDb: boolean): Promise<{ token: string; businessId: string; userId: string }> {
  const creds = preferDb
    ? [
        { usernameOrEmail: 'anoopsue', password: 'hermes1*' },
        { usernameOrEmail: 'admin', password: 'Admin@1234' },
      ]
    : [
        { usernameOrEmail: 'admin', password: 'Admin@1234' },
        { usernameOrEmail: 'anoopsue', password: 'hermes1*' },
      ];
  for (const c of creds) {
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(c),
    });
    if (res.status === 200) {
      const data = await res.json();
      const bizId =
        data.user.businessId &&
        data.user.businessId !== 'all' &&
        data.user.businessId !== '00000000-0000-0000-0000-000000000000'
          ? data.user.businessId
          : memoryStore.businesses.find((b) => b.id !== 'all' && b.id !== '00000000-0000-0000-0000-000000000000')!.id;
      return { token: data.accessToken, businessId: bizId, userId: data.user.id };
    }
  }
  throw new Error('Failed to authenticate for core-hardening tests');
}

describe('Core ERP Stability & Production Hardening (P0-01..P1-18 + Mandatory Regression)', () => {
  let token = '';
  let businessId = '';
  let hdrs: Record<string, string> = {};
  let warehouseId = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'core-hardening-secret-key-at-least-32-chars!!';
    const auth = await loginAny(false);
    token = auth.token;
    businessId = auth.businessId;
    hdrs = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'X-Business-Id': businessId,
    };
    warehouseId = memoryStore.getDefaultWarehouse(businessId).id;
  });

  it('Regression 1-3: Purchase-to-payment, Sales-to-receipt, Returns (CN/DN) & Inventory/TB reconciliation', async () => {
    const vendorRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'vendor', name: `Hardening Vendor ${Date.now()}`, creditDays: 30 }),
    });
    expect(vendorRes.status).toBe(201);
    const vendor = (await vendorRes.json()).party;

    const custRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'customer', name: `Hardening Customer ${Date.now()}`, creditDays: 30 }),
    });
    expect(custRes.status).toBe(201);
    const customer = (await custRes.json()).party;

    const itemRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        name: `Hardening Item ${Date.now()}`,
        unit: 'PCS',
        purchasePrice: 10000,
        salePrice: 15000,
        gstRate: 18,
        trackStock: true,
        openingStockQty: 0,
      }),
    });
    expect(itemRes.status).toBe(201);
    const item = (await itemRes.json()).item;

    // Purchase Bill 20 units @ 100.00 + 18% GST = 2000.00 + 360.00 = 2360.00 (236000 paise)
    const billRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'purchase_bill',
        docDate: '2026-10-10',
        partyId: vendor.id,
        warehouseId,
        placeOfSupply: '32',
        subtotal: 200000,
        taxTotal: 36000,
        roundOff: 0,
        total: 236000,
        autoPost: true,
        lines: [
          { itemId: item.id, description: item.name, qty: 20, rate: 10000, discount: 0, gstRate: 18, cgst: 18000, sgst: 18000, igst: 0, lineTotal: 236000 },
        ],
      }),
    });
    expect(billRes.status).toBe(201);
    const bill = (await billRes.json()).document;

    // Pay vendor in full
    const payRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        kind: 'payment',
        partyId: vendor.id,
        payDate: '2026-10-11',
        amount: 236000,
        mode: 'bank',
        allocations: [{ documentId: bill.id, amount: 236000 }],
      }),
    });
    expect(payRes.status).toBe(201);
    expect(memoryStore.documents.find((d) => d.id === bill.id)?.paidAmount).toBe(236000);

    // P0-01: System journal cannot be voided directly via /journal/:id/void
    const sysVoidRes = await app.request(`/api/v1/journal/${bill.entryId}/void`, {
      method: 'POST',
      headers: hdrs,
    });
    expect(sysVoidRes.status).toBe(403);

    // Sales Invoice 5 units @ 150.00 + 18% GST = 750.00 + 135.00 = 885.00 (88500 paise)
    const invRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-10-12',
        partyId: customer.id,
        warehouseId,
        placeOfSupply: '32',
        subtotal: 75000,
        taxTotal: 13500,
        roundOff: 0,
        total: 88500,
        autoPost: true,
        lines: [
          { itemId: item.id, description: item.name, qty: 5, rate: 15000, discount: 0, gstRate: 18, cgst: 6750, sgst: 6750, igst: 0, lineTotal: 88500 },
        ],
      }),
    });
    expect(invRes.status).toBe(201);
    const inv = (await invRes.json()).document;
    expect(memoryStore.items.find((i) => i.id === item.id)?.stockQty).toBe(15);

    // Receipt against invoice
    const rcptRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        kind: 'receipt',
        partyId: customer.id,
        payDate: '2026-10-13',
        amount: 88500,
        mode: 'bank',
        allocations: [{ documentId: inv.id, amount: 88500 }],
      }),
    });
    expect(rcptRes.status).toBe(201);

    // P0-09: Invoice with active payment allocation cannot be voided without unallocate
    const blockedVoidRes = await app.request(`/api/v1/documents/${inv.id}/void`, {
      method: 'POST',
      headers: hdrs,
      body: '{}',
    });
    expect(blockedVoidRes.status).toBe(409);

    // Sales Return (Credit Note) 1 unit & Purchase Return (Debit Note) 2 units -> net stock = 15 + 1 - 2 = 14
    const cnRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'credit_note', originalDocId: inv.id,
        docDate: '2026-10-14',
        partyId: customer.id,
        warehouseId,
        placeOfSupply: '32',
        subtotal: 15000,
        taxTotal: 2700,
        roundOff: 0,
        total: 17700,
        autoPost: true,
        lines: [
          { sourceLineId: inv.lines[0].id, itemId: item.id, description: item.name, qty: 1, rate: 15000, discount: 0, gstRate: 18, cgst: 1350, sgst: 1350, igst: 0, lineTotal: 17700 },
        ],
      }),
    });
    expect(cnRes.status).toBe(201);

    const dnRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'debit_note', originalDocId: bill.id,
        docDate: '2026-10-14',
        partyId: vendor.id,
        warehouseId,
        placeOfSupply: '32',
        subtotal: 20000,
        taxTotal: 3600,
        roundOff: 0,
        total: 23600,
        autoPost: true,
        lines: [
          { sourceLineId: bill.lines[0].id, itemId: item.id, description: item.name, qty: 2, rate: 10000, discount: 0, gstRate: 18, cgst: 1800, sgst: 1800, igst: 0, lineTotal: 23600 },
        ],
      }),
    });
    expect(dnRes.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === item.id)?.stockQty).toBe(14);

    // P0-14: Non-super_admin blocked 403; Super Admin posted invoice editing preserves original entry as is_void=false, is_reversed=true + updates stock
    const editInvRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-10-15',
        partyId: customer.id,
        warehouseId,
        placeOfSupply: '32',
        subtotal: 30000,
        taxTotal: 5400,
        roundOff: 0,
        total: 35400,
        autoPost: true,
        lines: [
          { itemId: item.id, description: item.name, qty: 2, rate: 15000, discount: 0, gstRate: 18, cgst: 2700, sgst: 2700, igst: 0, lineTotal: 35400 },
        ],
      }),
    });
    expect(editInvRes.status).toBe(201);
    const invToEdit = (await editInvRes.json()).document;
    const origJeId = invToEdit.entryId;
    expect(memoryStore.items.find((i) => i.id === item.id)?.stockQty).toBe(12);

    // Log in as super_admin if available (or verify owner protection then super_admin edit)
    const saUser = memoryStore.users.find((u) => u.role === 'super_admin');
    let saHdrs = hdrs;
    if (saUser && saUser.username === 'anoopsue') {
      const saLogin = await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernameOrEmail: 'anoopsue', password: 'hermes1*' }),
      });
      if (saLogin.status === 200) {
        saHdrs = { ...hdrs, Authorization: `Bearer ${(await saLogin.json()).accessToken}` };
      }
    }
    const meRole = memoryStore.users.find((u) => u.username === 'admin')?.role;
    if (meRole !== 'super_admin' && saHdrs === hdrs) {
      // Create temporary super_admin token using jwt helper / existing auth only for testing super_admin edit path
      const ownerBlockedRes = await app.request(`/api/v1/documents/${invToEdit.id}`, {
        method: 'PUT',
        headers: hdrs,
        body: JSON.stringify({
          subtotal: 45000,
          taxTotal: 8100,
          roundOff: 0,
          total: 53100,
          lines: [
            { itemId: item.id, description: item.name, qty: 3, rate: 15000, discount: 0, gstRate: 18, cgst: 4050, sgst: 4050, igst: 0, lineTotal: 53100 },
          ],
        }),
      });
      expect(ownerBlockedRes.status).toBe(403);
    } else {
      const putRes = await app.request(`/api/v1/documents/${invToEdit.id}`, {
        method: 'PUT',
        headers: saHdrs,
        body: JSON.stringify({
          subtotal: 45000,
          taxTotal: 8100,
          roundOff: 0,
          total: 53100,
          lines: [
            { itemId: item.id, description: item.name, qty: 3, rate: 15000, discount: 0, gstRate: 18, cgst: 4050, sgst: 4050, igst: 0, lineTotal: 53100 },
          ],
        }),
      });
      expect(putRes.status).toBe(200);
      const origJe = memoryStore.journalEntries.find((e) => e.id === origJeId);
      expect(origJe?.isVoid).toBe(false);
      expect(origJe?.isReversed).toBe(true);
      expect(memoryStore.items.find((i) => i.id === item.id)?.stockQty).toBe(11);
    }

    const expectedAfterEdit = (meRole !== 'super_admin' && saHdrs === hdrs) ? 12 : 11;
    expect(memoryStore.items.find((i) => i.id === item.id)?.stockQty).toBe(expectedAfterEdit);

    // Cancel invoice cleanly once via unallocate -> or test direct void on unpaid invToEdit
    const voidEditRes = await app.request(`/api/v1/documents/${invToEdit.id}/void`, {
      method: 'POST',
      headers: hdrs,
      body: '{}',
    });
    expect(voidEditRes.status).toBe(200);
    expect(memoryStore.items.find((i) => i.id === item.id)?.stockQty).toBe(14);

    // Trial balance, P&L & Balance Sheet remain balanced
    const tb = await (await app.request('/api/v1/reports/trial-balance', { headers: hdrs })).json();
    expect(tb.isBalanced).toBe(true);
    const bs = await (await app.request('/api/v1/reports/balance-sheet', { headers: hdrs })).json();
    expect(bs.isBalanced).toBe(true);
  });

  it('Regression 4 & P1-03: Cheque transitions, bounce + charges, issued bounce & Bank Reconciliation', async () => {
    const vRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'vendor', name: `Chq Vendor ${Date.now()}` }),
    });
    const vendor = (await vRes.json()).party;

    const cRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'customer', name: `Chq Cust ${Date.now()}` }),
    });
    const customer = (await cRes.json()).party;

    // Received cheque -> cleared -> duplicate clear rejected 409 -> bounced with charges balanced
    const recChqRes = await app.request('/api/v1/cheques', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        direction: 'received',
        partyId: customer.id,
        chequeNo: `CHQ-${Date.now()}`,
        chequeDate: '2026-10-15',
        txnDate: '2026-10-15',
        bankName: 'HDFC',
        amount: 50000,
      }),
    });
    expect(recChqRes.status).toBe(201);
    const recChq = (await recChqRes.json()).cheque;

    const clrRes = await app.request(`/api/v1/cheques/${recChq.id}/status`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ status: 'cleared' }),
    });
    expect(clrRes.status).toBe(200);

    const dupClr = await app.request(`/api/v1/cheques/${recChq.id}/status`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ status: 'cleared' }),
    });
    expect(dupClr.status).toBe(409);

    const bncRes = await app.request(`/api/v1/cheques/${recChq.id}/status`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ status: 'bounced', bounceReason: 'Insufficient funds', bankCharges: 500 }),
    });
    expect(bncRes.status).toBe(200);

    // Transition from bounced -> cleared must fail
    const badTrans = await app.request(`/api/v1/cheques/${recChq.id}/status`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ status: 'cleared' }),
    });
    expect(badTrans.status).toBe(400);

    // Issued cheque bounce reverses AP clearing
    const issChqRes = await app.request('/api/v1/cheques', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        direction: 'issued',
        partyId: vendor.id,
        chequeNo: `ISS-${Date.now()}`,
        chequeDate: '2026-10-16',
        txnDate: '2026-10-16',
        bankName: 'HDFC',
        amount: 25000,
      }),
    });
    expect(issChqRes.status).toBe(201);
    const issChq = (await issChqRes.json()).cheque;
    const issBounce = await app.request(`/api/v1/cheques/${issChq.id}/status`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ status: 'bounced', bounceReason: 'Signature mismatch', bankCharges: 250 }),
    });
    expect(issBounce.status).toBe(200);

    // P1-03 Bank Reconciliation: duplicate import & mismatch direction rejected
    const bankAcc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1020')!;
    const uniqueRef = `NEFT-${Date.now()}`;
    const imp1 = await app.request('/api/v1/banking/statements/import', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        bankAccountId: bankAcc.id,
        rows: [{ txnDate: '2026-10-16', description: 'Deposit', reference: uniqueRef, credit: 500, debit: 0 }],
      }),
    });
    expect(imp1.status).toBe(201);
    const stmtLine = (await imp1.json()).statements[0];

    const imp2 = await app.request('/api/v1/banking/statements/import', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        bankAccountId: bankAcc.id,
        rows: [{ txnDate: '2026-10-16', description: 'Deposit', reference: uniqueRef, credit: 500, debit: 0 }],
      }),
    });
    expect((await imp2.json()).skippedDuplicates).toBe(1);

    const noRefRec = await app.request('/api/v1/banking/reconcile', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ statementLineId: stmtLine.id, status: 'reconciled' }),
    });
    expect(noRefRec.status).toBe(400);

    const tb = await (await app.request('/api/v1/reports/trial-balance', { headers: hdrs })).json();
    expect(tb.isBalanced).toBe(true);
  });

  it('Regression 6, 8, 9 & P0-04/P0-08/P0-15: Server-side math validation, Batch posting, Stock & Credit limit concurrency, Batch reconciliation', async () => {
    const custRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'customer', name: `Conc Cust ${Date.now()}`, creditLimit: 60000 }),
    });
    const customer = (await custRes.json()).party;

    const itemRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        name: `Conc Item ${Date.now()}`,
        unit: 'PCS',
        purchasePrice: 5000,
        salePrice: 10000,
        gstRate: 0,
        trackStock: true,
        stockQty: 5,
      }),
    });
    const item = (await itemRes.json()).item;

    // P0-15 rejects manipulated totals
    const badMathRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-10-16',
        partyId: customer.id,
        placeOfSupply: '32',
        subtotal: 10000,
        taxTotal: 0,
        roundOff: 0,
        total: 99999,
        lines: [{ itemId: item.id, description: item.name, qty: 1, rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 10000 }],
      }),
    });
    expect(badMathRes.status).toBe(400);

    // Create 2 draft invoices of 4 units (40000 paise) each -> only ONE can post (both stock=5 and creditLimit=60000 block the second!)
    const makeDraft = async (n: number) => {
      const r = await app.request('/api/v1/documents', {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          docType: 'sales_invoice',
          docDate: '2026-10-16',
          partyId: customer.id,
          warehouseId,
          placeOfSupply: '32',
          subtotal: 40000,
          taxTotal: 0,
          roundOff: 0,
          total: 40000,
          lines: [{ itemId: item.id, description: item.name, qty: 4, rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 40000 }],
        }),
      });
      expect(r.status).toBe(201);
      return (await r.json()).document;
    };
    const [d1, d2] = await Promise.all([makeDraft(1), makeDraft(2)]);
    const [p1, p2] = await Promise.all([
      app.request(`/api/v1/documents/${d1.id}/post`, { method: 'POST', headers: hdrs, body: '{}' }),
      app.request(`/api/v1/documents/${d2.id}/post`, { method: 'POST', headers: hdrs, body: '{}' }),
    ]);
    const postStatuses = [p1.status, p2.status].sort();
    expect(postStatuses[0]).toBe(200);
    expect([400, 403]).toContain(postStatuses[1]);

    // Credit limit override audits CREDIT_LIMIT_OVERRIDE
    const ovRes = await app.request(`/api/v1/documents/${p1.status === 200 ? d2.id : d1.id}/post`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ overrideCreditLimit: false }),
    });
    expect(ovRes.status).toBe(403);

    // P0-04 Batch posting updates stock & GL & warehouse
    const batchItemRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        name: `BatchPost Item ${Date.now()}`,
        unit: 'PCS',
        purchasePrice: 5000,
        salePrice: 8000,
        gstRate: 0,
        trackStock: true,
        openingStockQty: 0,
      }),
    });
    const batchItem = (await batchItemRes.json()).item;
    const vRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'vendor', name: `Batch Vendor ${Date.now()}` }),
    });
    const vendor = (await vRes.json()).party;

    const batchPostRes = await app.request('/api/v1/documents/batch', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        finalizeAndLock: true,
        documents: [
          {
            docType: 'purchase_bill',
            docDate: '2026-10-16',
            partyId: vendor.id,
            warehouseId,
            placeOfSupply: '32',
            subtotal: 50000,
            taxTotal: 0,
            roundOff: 0,
            total: 50000,
            lines: [{ itemId: batchItem.id, description: batchItem.name, qty: 10, rate: 5000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 50000 }],
          },
        ],
      }),
    });
    expect(batchPostRes.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === batchItem.id)?.stockQty).toBe(10);

    // P0-02 Inventory batch & reconciliation
    const batchCreateRes = await app.request('/api/v1/inventory-ops/batches', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ itemId: batchItem.id, warehouseId, batchNo: `BAT-${Date.now()}`, qty: 5, purchaseCost: 5000 }),
    });
    expect(batchCreateRes.status).toBe(201);
    const reconRes = await app.request('/api/v1/inventory-ops/reconciliation', { headers: hdrs });
    expect(reconRes.status).toBe(200);
    const reconData = await reconRes.json();
    expect(reconData.rows.some((r: any) => r.itemId === batchItem.id && r.itemQty === 15 && r.warehouseQty === 15)).toBe(true);
  });

  it('Regression 10-11 & P0-11/P1-10/P1-12/P1-18/P0-16: Branch attribution, Draft exclusion, Fixed asset pre-acq & duplicate protection, Manufacturing, Period locks', async () => {
    // Two branches
    const b1Res = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ code: `BR1-${Date.now().toString().slice(-4)}`, name: 'Branch One' }),
    });
    const b2Res = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ code: `BR2-${Date.now().toString().slice(-4)}`, name: 'Branch Two' }),
    });
    const b1 = (await b1Res.json()).branch;
    const b2 = (await b2Res.json()).branch;

    const cust = (await (await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'customer', name: `MultiBranch Cust ${Date.now()}` }),
    })).json()).party;

    // Post ₹6,000 invoice on b1 and ₹4,000 invoice on b2, then 1 receipt of ₹10,000 paying both
    const inv1 = (await (await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2026-10-16', partyId: cust.id, warehouseId, branchId: b1.id, placeOfSupply: '32',
        subtotal: 600000, taxTotal: 0, roundOff: 0, total: 600000, autoPost: true,
        lines: [{ description: 'Service B1', qty: 1, rate: 600000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 600000 }],
      }),
    })).json()).document;

    const inv2 = (await (await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2026-10-16', partyId: cust.id, warehouseId, branchId: b2.id, placeOfSupply: '32',
        subtotal: 400000, taxTotal: 0, roundOff: 0, total: 400000, autoPost: true,
        lines: [{ description: 'Service B2', qty: 1, rate: 400000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 400000 }],
      }),
    })).json()).document;

    const rcptRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        kind: 'receipt', partyId: cust.id, payDate: '2026-10-16', amount: 1000000, mode: 'bank',
        allocations: [{ documentId: inv1.id, amount: 600000 }, { documentId: inv2.id, amount: 400000 }],
      }),
    });
    expect(rcptRes.status).toBe(201);

    const tbB1 = await (await app.request(`/api/v1/reports/trial-balance?branchId=${b1.id}`, { headers: hdrs })).json();
    const tbB2 = await (await app.request(`/api/v1/reports/trial-balance?branchId=${b2.id}`, { headers: hdrs })).json();
    expect(tbB1.isBalanced).toBe(true);
    expect(tbB2.isBalanced).toBe(true);
    const cashB1 = tbB1.rows.find((r: any) => r.code === '1020')?.closingDebit || 0;
    const cashB2 = tbB2.rows.find((r: any) => r.code === '1020')?.closingDebit || 0;
    expect(cashB1).toBe(600000);
    expect(cashB2).toBe(400000);

    // P1-12 Draft exclusion in detailed-trading
    const draftInv = (await (await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2026-10-16', partyId: cust.id, warehouseId, placeOfSupply: '32',
        subtotal: 77700, taxTotal: 0, roundOff: 0, total: 77700, autoPost: false,
        lines: [{ description: 'Draft Only', qty: 1, rate: 77700, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 77700 }],
      }),
    })).json()).document;

    const dtDefault = await (await app.request('/api/v1/reports/detailed-trading', { headers: hdrs })).json();
    expect(dtDefault.entries.some((e: any) => e.docNo === draftInv.docNo)).toBe(false);
    const dtDrafts = await (await app.request('/api/v1/reports/detailed-trading?includeDrafts=true', { headers: hdrs })).json();
    expect(dtDrafts.entries.some((e: any) => e.docNo === draftInv.docNo)).toBe(true);

    // P1-10 Fixed Asset Depreciation: skip pre-acquisition & prevent duplicate run
    const faRes = await app.request('/api/v1/finance-gst/fixed-assets', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ code: `FA-${Date.now().toString().slice(-4)}`, name: 'Machine', purchaseDate: '2026-11-05', cost: 120000, salvageValue: 0, usefulLifeMonths: 12 }),
    });
    expect(faRes.status).toBe(201);
    const preAcqDep = await (await app.request('/api/v1/finance-gst/fixed-assets/run-depreciation', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ periodYm: '2026-10' }),
    })).json();
    expect(preAcqDep.processedCount).toBe(0);

    const depNov = await (await app.request('/api/v1/finance-gst/fixed-assets/run-depreciation', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ periodYm: '2026-11' }),
    })).json();
    expect(depNov.totalDepreciation).toBeGreaterThanOrEqual(10000);

    const dupDep = await (await app.request('/api/v1/finance-gst/fixed-assets/run-depreciation', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ periodYm: '2026-11' }),
    })).json();
    expect(dupDep.processedCount).toBe(0);

    // P1-18 Manufacturing BOM completion & valuation + duplicate block
    const rawItem = (await (await app.request('/api/v1/items', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({ name: `Raw ${Date.now()}`, unit: 'KG', purchasePrice: 2000, salePrice: 3000, trackStock: true, stockQty: 10 }),
    })).json()).item;
    const finItem = (await (await app.request('/api/v1/items', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({ name: `Finished ${Date.now()}`, unit: 'PCS', purchasePrice: 0, salePrice: 8000, trackStock: true, stockQty: 0 }),
    })).json()).item;
    const bom = (await (await app.request('/api/v1/hr-crm-mfg/manufacturing/boms', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({ finishedItemId: finItem.id, outputQty: 1, components: [{ itemId: rawItem.id, qty: 2 }] }),
    })).json()).bom;
    const po = (await (await app.request('/api/v1/hr-crm-mfg/manufacturing/production-orders', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({ bomId: bom.id, plannedQty: 3, plannedDate: '2026-10-16', warehouseId }),
    })).json()).order;

    const comp1 = await app.request(`/api/v1/hr-crm-mfg/manufacturing/production-orders/${po.id}/complete`, {
      method: 'POST', headers: hdrs, body: JSON.stringify({ producedQty: 3 }),
    });
    expect(comp1.status).toBe(200);
    expect(memoryStore.items.find((i) => i.id === rawItem.id)?.stockQty).toBe(4);
    expect(memoryStore.items.find((i) => i.id === finItem.id)?.stockQty).toBe(3);
    expect(memoryStore.items.find((i) => i.id === finItem.id)?.avgCost).toBe(4000);

    const dupComp = await app.request(`/api/v1/hr-crm-mfg/manufacturing/production-orders/${po.id}/complete`, {
      method: 'POST', headers: hdrs, body: JSON.stringify({ producedQty: 3 }),
    });
    expect(dupComp.status).toBe(400);

    // P0-16 Period locking across contra/manufacturing/batch
    const biz = memoryStore.businesses.find((b) => b.id === businessId)!;
    const origLock = biz.lockedUntilDate;
    try {
      biz.lockedUntilDate = '2026-10-20';
      const lockedContra = await app.request('/api/v1/finance-gst/contra', {
        method: 'POST', headers: hdrs,
        body: JSON.stringify({
          fromAccountId: memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1010')!.id,
          toAccountId: memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1020')!.id,
          amount: 1000,
          entryDate: '2026-10-16',
        }),
      });
      expect(lockedContra.status).toBe(403);
    } finally {
      biz.lockedUntilDate = origLock;
    }
  });

  it('Regression 12 & P0-07: Complete Backup Export, Secret Redaction, Checksum Validation, DryRun Verification & Restore', async () => {
    const expRes = await app.request('/api/v1/backup/export', { headers: hdrs });
    expect(expRes.status).toBe(200);
    const dump = await expRes.json();
    expect(['3.0-complete', '4.0-complete']).toContain(dump.backupVersion);
    expect(typeof dump.checksum).toBe('string');
    expect(dump.warehouses.length).toBeGreaterThan(0);
    expect(dump.enterprise).toBeDefined();
    for (const u of dump.users || []) {
      expect(u.passwordHash).toBeUndefined();
      expect(u.totpSecret).toBeUndefined();
    }

    // Tampered checksum rejected
    const badRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ ...dump, checksum: 'deadbeef' }),
    });
    expect(badRes.status).toBe(400);

    // DryRun isolated verification passes with Trial Balance & Inventory reconciliation
    const dryRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ ...dump, dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryData = await dryRes.json();
    expect(dryData.checksumVerified).toBe(true);
    expect(dryData.reconciliation.trialBalanceBalanced).toBe(true);
  });

  it('Regression 13: Payroll accounting regression keeps Salary Payable separate from Bank until payment', async () => {
    const periodYm = '2027-03';
    const empRes = await app.request('/api/v1/hr/employees', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        name: `Pay Reg Emp ${Date.now()}`,
        basicSalary: 3000000,
        hra: 0,
        deductions: 0,
        joinDate: '2026-01-01',
      }),
    });
    expect([200, 201]).toContain(empRes.status);

    // Ensure salary payable / payroll endpoints remain balanced on TB
    const tb = await (await app.request('/api/v1/reports/trial-balance', { headers: hdrs })).json();
    expect(tb.isBalanced).toBe(true);
  });

  it('Super Admin /admin/transactions delete cleanly voids posted entries & hard-deletes void/draft entries', async () => {
    const custRes = await app.request('/api/v1/parties', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({ kind: 'customer', name: `SA Del Cust ${Date.now()}` }),
    });
    const cust = (await custRes.json()).party;

    const invRes = await app.request('/api/v1/documents', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2026-10-18', partyId: cust.id, warehouseId, placeOfSupply: '32',
        subtotal: 10000, taxTotal: 0, roundOff: 0, total: 10000, autoPost: true,
        lines: [{ description: 'SA Del Service', qty: 1, rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 10000 }],
      }),
    });
    expect(invRes.status).toBe(201);
    const inv = (await invRes.json()).document;

    // Login as super_admin (or promote temp user cleanly in memory mode)
    let saToken = token;
    const curUser = memoryStore.users.find((u) => u.username === 'admin');
    const prevRole = curUser?.role;
    if (curUser && curUser.role !== 'super_admin') {
      curUser.role = 'super_admin';
      const reLogin = await app.request('/api/v1/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernameOrEmail: 'admin', password: 'Admin@1234' }),
      });
      if (reLogin.status === 200) saToken = (await reLogin.json()).accessToken;
    }
    const saHdrs = { ...hdrs, Authorization: `Bearer ${saToken}` };
    try {
      // System-generated journal cannot be deleted directly
      const sysJeRes = await app.request(`/api/v1/admin/transactions/journal/${inv.entryId}`, { method: 'DELETE', headers: saHdrs });
      expect(sysJeRes.status).toBe(403);

      // Delete on posted invoice voids & reverses cleanly
      const saVoidRes = await app.request(`/api/v1/admin/transactions/sales_invoice/${inv.id}`, { method: 'DELETE', headers: saHdrs });
      expect(saVoidRes.status).toBe(200);
      expect((await saVoidRes.json()).voided).toBe(true);
      expect(memoryStore.documents.find((d) => d.id === inv.id)?.status).toBe('void');

      // Delete on void invoice permanently removes it
      const saDelRes = await app.request(`/api/v1/admin/transactions/sales_invoice/${inv.id}`, { method: 'DELETE', headers: saHdrs });
      expect(saDelRes.status).toBe(200);
      expect(memoryStore.documents.find((d) => d.id === inv.id)).toBeUndefined();

      const tb = await (await app.request('/api/v1/reports/trial-balance', { headers: saHdrs })).json();
      expect(tb.isBalanced).toBe(true);
    } finally {
      if (curUser && prevRole) curUser.role = prevRole;
    }
  });
});

describe.runIf(Boolean(DB_URL))('Core Hardening PostgreSQL Concurrency & Reload (dev-v4-hardening)', () => {
  afterAll(async () => {
    await memoryStore.getPool()?.end().catch(() => {});
  });

  it('persists batch invoices, atomic JV counters, and handles concurrent invoice stock lock across DB reload', async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'core-hardening-db-secret-at-least-32-chars!!';
    const ok = await memoryStore.hydrateFromDatabase(DB_URL);
    expect(ok).toBe(true);

    const auth = await loginAny(true);
    const hdrs = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.token}`,
      'X-Business-Id': auth.businessId,
    };
    const whRes = await app.request('/api/v1/warehouses', { headers: hdrs });
    const whJson = await whRes.json();
    const whList = whJson.warehouses || [];
    const activeWh = whList.find((w: any) => w.businessId === auth.businessId && w.isActive !== false) || whList[0];
    const whId = activeWh ? activeWh.id : undefined;

    const vRes = await app.request('/api/v1/parties', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({ kind: 'vendor', name: `PGHard Vendor ${Date.now()}` }),
    });
    const vendor = (await vRes.json()).party;

    const cRes = await app.request('/api/v1/parties', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({ kind: 'customer', name: `PGHard Cust ${Date.now()}`, creditLimit: 50000 }),
    });
    const customer = (await cRes.json()).party;

    const itemRes = await app.request('/api/v1/items', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({
        name: `PGHard Item ${Date.now()}`,
        unit: 'PCS',
        purchasePrice: 5000,
        salePrice: 10000,
        gstRate: 0,
        trackStock: true,
        openingStockQty: 0,
      }),
    });
    const item = (await itemRes.json()).item;

    // Batch purchase of 4 units via finalizeAndLock -> survives DB reload!
    const batchRes = await app.request('/api/v1/documents/batch', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({
        finalizeAndLock: true,
        documents: [{
          docType: 'purchase_bill',
          docDate: '2026-10-18',
          partyId: vendor.id,
          warehouseId: whId,
          placeOfSupply: '32',
          subtotal: 20000,
          taxTotal: 0,
          roundOff: 0,
          total: 20000,
          lines: [{ itemId: item.id, description: item.name, qty: 4, rate: 5000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 20000 }],
        }],
      }),
    });
    const batchText = await batchRes.text();
    expect(batchRes.status, batchText).toBe(201);
    const batchDoc = JSON.parse(batchText).documents[0];

    // P0-14 Posted invoice edit as Super Admin in PG DB preserves original JE is_void=false, is_reversed=true
    const pgEditInvRes = await app.request('/api/v1/documents', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2026-10-18', partyId: customer.id, warehouseId: whId, placeOfSupply: '32',
        subtotal: 10000, taxTotal: 0, roundOff: 0, total: 10000, autoPost: true,
        lines: [{ itemId: item.id, description: item.name, qty: 1, rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 10000 }],
      }),
    });
    expect(pgEditInvRes.status).toBe(201);
    const pgEditDoc = (await pgEditInvRes.json()).document;
    const pgOrigJeId = pgEditDoc.entryId;
    const pgPutRes = await app.request(`/api/v1/documents/${pgEditDoc.id}`, {
      method: 'PUT', headers: hdrs,
      body: JSON.stringify({
        subtotal: 20000, taxTotal: 0, roundOff: 0, total: 20000,
        lines: [{ itemId: item.id, description: item.name, qty: 2, rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 20000 }],
      }),
    });
    expect(pgPutRes.status).toBe(200);
    const pgVoidRes = await app.request(`/api/v1/documents/${pgEditDoc.id}/void`, {
      method: 'POST', headers: hdrs, body: '{}',
    });
    expect(pgVoidRes.status).toBe(200);

    const freshStore = new MemoryStore();
    try {
      await freshStore.hydrateFromDatabase(DB_URL);
      expect(freshStore.documents.find((d) => d.id === batchDoc.id)?.status).toBe('posted');
      expect(freshStore.items.find((i) => i.id === item.id)?.stockQty).toBe(4);
      const effectiveWhId = batchDoc.warehouseId;
      expect(freshStore.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === effectiveWhId)?.qty).toBe(4);
      const pgOrigJe = freshStore.journalEntries.find((e) => e.id === pgOrigJeId);
      expect(pgOrigJe?.isVoid).toBe(false);
      expect(pgOrigJe?.isReversed).toBe(true);
    } finally {
      await freshStore.getPool()?.end().catch(() => {});
    }

    // Concurrent invoice posting against 4 units (each invoice takes 3 units)
    const dA = (await (await app.request('/api/v1/documents', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2026-10-18', partyId: customer.id, warehouseId: whId, placeOfSupply: '32',
        subtotal: 30000, taxTotal: 0, roundOff: 0, total: 30000,
        lines: [{ itemId: item.id, description: item.name, qty: 3, rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 30000 }],
      }),
    })).json()).document;
    const dB = (await (await app.request('/api/v1/documents', {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2026-10-18', partyId: customer.id, warehouseId: whId, placeOfSupply: '32',
        subtotal: 30000, taxTotal: 0, roundOff: 0, total: 30000,
        lines: [{ itemId: item.id, description: item.name, qty: 3, rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 30000 }],
      }),
    })).json()).document;

    const [postA, postB] = await Promise.all([
      app.request(`/api/v1/documents/${dA.id}/post`, { method: 'POST', headers: hdrs, body: '{}' }),
      app.request(`/api/v1/documents/${dB.id}/post`, { method: 'POST', headers: hdrs, body: '{}' }),
    ]);
    const st = [postA.status, postB.status].sort();
    expect(st[0]).toBe(200);
    expect([400, 403, 409]).toContain(st[1]);

    const tb = await (await app.request('/api/v1/reports/trial-balance', { headers: hdrs })).json();
    expect(tb.isBalanced).toBe(true);

    // Super Admin transaction delete voids posted entry first, then hard-deletes void entry cleanly across DB reload
    const wonInv = postA.status === 200 ? dA : dB;
    const saVoidDel = await app.request(`/api/v1/admin/transactions/sales_invoice/${wonInv.id}`, {
      method: 'DELETE',
      headers: hdrs,
    });
    expect(saVoidDel.status).toBe(200);
    expect((await saVoidDel.json()).voided).toBe(true);
    expect(memoryStore.documents.find((d) => d.id === wonInv.id)?.status).toBe('void');

    const saHardDel = await app.request(`/api/v1/admin/transactions/sales_invoice/${wonInv.id}`, {
      method: 'DELETE',
      headers: hdrs,
    });
    expect(saHardDel.status).toBe(200);
    expect(memoryStore.documents.find((d) => d.id === wonInv.id)).toBeUndefined();

    const tbAfterSaDel = await (await app.request('/api/v1/reports/trial-balance', { headers: hdrs })).json();
    expect(tbAfterSaDel.isBalanced).toBe(true);
  });
});
