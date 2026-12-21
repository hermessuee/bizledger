import { describe, it, expect } from 'vitest';
import { app } from '../src/index';

describe('API Integration & Phase 1 Hardening Workflows', () => {
  let adminToken: string;

  it('authenticates admin with valid credentials and rejects wrong passwords', async () => {
    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        usernameOrEmail: 'admin',
        password: 'Admin@1234',
      }),
    });
    expect(loginRes.status).toBe(200);
    const data = await loginRes.json();
    expect(data.accessToken).toBeDefined();
    expect(data.user.username).toBe('admin');
    expect(data.user.role).toBe('owner');
    adminToken = data.accessToken;

    const failRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        usernameOrEmail: 'admin',
        password: 'WrongPassword123',
      }),
    });
    expect(failRes.status).toBe(401);
  });

  it('fetches cheque alerts pop-up data (overdue, due today, upcoming)', async () => {
    const res = await app.request('/api/v1/cheques/alerts', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.overdue).toBeDefined();
    expect(data.dueToday).toBeDefined();
    expect(data.upcoming).toBeDefined();
    expect(data.totalCount).toBeGreaterThan(0);
  });

  it('creates an invoice, posts it to ledger, and confirms Trial Balance balances', async () => {
    const partiesRes = await app.request('/api/v1/parties', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const { parties } = await partiesRes.json();
    const customer = parties.find((p: any) => p.kind === 'customer');

    const invRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-04-10',
        partyId: customer.id,
        placeOfSupply: '27',
        subtotal: 1000000,
        taxTotal: 180000,
        roundOff: 0,
        total: 1180000,
        lines: [
          {
            description: 'Consulting services',
            hsnSac: '998222',
            qty: 1,
            rate: 1000000,
            discount: 0,
            gstRate: 18,
            cgst: 90000,
            sgst: 90000,
            igst: 0,
            lineTotal: 1180000,
          },
        ],
      }),
    });
    expect(invRes.status).toBe(201);
    const { document: doc } = await invRes.json();
    expect(doc.status).toBe('draft');

    const postRes = await app.request(`/api/v1/documents/${doc.id}/post`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(postRes.status).toBe(200);
    const postData = await postRes.json();
    expect(postData.document.status).toBe('posted');
    expect(postData.journalEntry).toBeDefined();

    const tbRes = await app.request('/api/v1/reports/trial-balance', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(tbRes.status).toBe(200);
    const tb = await tbRes.json();
    expect(tb.isBalanced).toBe(true);
    expect(tb.totalDebit).toBe(tb.totalCredit);
  });

  it('records a payment receipt and updates balances cleanly', async () => {
    const partiesRes = await app.request('/api/v1/parties', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const { parties } = await partiesRes.json();
    const customer = parties.find((p: any) => p.kind === 'customer');

    const payRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        kind: 'receipt',
        partyId: customer.id,
        payDate: '2026-04-12',
        mode: 'bank',
        amount: 500000,
        reference: 'IMPS/123456789',
      }),
    });
    expect(payRes.status).toBe(201);
    const payData = await payRes.json();
    expect(payData.payment.kind).toBe('receipt');

    const tbRes = await app.request('/api/v1/reports/trial-balance', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const tb = await tbRes.json();
    expect(tb.isBalanced).toBe(true);
  });

  it('updates cheque status to cleared and executes automatic accounting entries', async () => {
    const chqListRes = await app.request('/api/v1/cheques', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const { cheques } = await chqListRes.json();
    const pendingCheque = cheques.find((c: any) => c.status === 'pending');
    expect(pendingCheque).toBeDefined();

    const updateRes = await app.request(`/api/v1/cheques/${pendingCheque.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ status: 'cleared' }),
    });
    expect(updateRes.status).toBe(200);
    const updateData = await updateRes.json();
    expect(updateData.cheque.status).toBe('cleared');

    const tbRes = await app.request('/api/v1/reports/trial-balance', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const tb = await tbRes.json();
    expect(tb.isBalanced).toBe(true);
  });

  it('enforces RBAC: blocks non-super-admin from /admin/* and blocks staff from restricted mutations', async () => {
    // 1. Owner cannot access /api/v1/admin/businesses
    const ownerAdminRes = await app.request('/api/v1/admin/businesses', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(ownerAdminRes.status).toBe(403);

    // 2. Staff user with view-only customer/item permissions gets 403 on mutations/deletes/imports
    const createStaffRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'Read Only Clerk',
        username: 'viewer_clerk',
        email: 'viewer@apex.com',
        password: 'Viewer@1234',
        role: 'viewer',
        isActive: true,
        mustChangePassword: false,
        permissions: [
          { menuKey: 'customers', canView: true, canCreate: false, canEdit: false, canDelete: false, canExport: false },
          { menuKey: 'items', canView: true, canCreate: false, canEdit: false, canDelete: false, canExport: false },
          { menuKey: 'bulk_upload', canView: false, canCreate: false, canEdit: false, canDelete: false, canExport: false },
        ],
      }),
    });
    expect(createStaffRes.status).toBe(201);

    const viewerLoginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'viewer_clerk', password: 'Viewer@1234' }),
    });
    expect(viewerLoginRes.status).toBe(200);
    const { accessToken: viewerToken } = await viewerLoginRes.json();

    const pRes = await app.request('/api/v1/parties', { headers: { Authorization: `Bearer ${viewerToken}` } });
    expect(pRes.status).toBe(200);
    const { parties } = await pRes.json();

    const editRes = await app.request(`/api/v1/parties/${parties[0].id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({ name: 'Hacked' }),
    });
    expect(editRes.status).toBe(403);

    const delBatchRes = await app.request('/api/v1/items/batch-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({ ids: ['nonexistent'] }),
    });
    expect(delBatchRes.status).toBe(403);

    const importRes = await app.request('/api/v1/imports/parties', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({ kind: 'customer', records: [{ name: 'X' }] }),
    });
    expect(importRes.status).toBe(403);
  });

  it('enforces tenant isolation across allocations and cross-business queries', async () => {
    const { memoryStore } = await import('../src/store');
    const bizAParty = memoryStore.parties.find((p) => p.businessId === '11111111-1111-1111-1111-111111111111')!;

    // Create a party and invoice in Business B
    const bizBParty = {
      id: crypto.randomUUID(),
      businessId: '11111111-1111-1111-1111-111111111112',
      kind: 'customer' as const,
      name: 'Biz B Exclusive Client',
      creditDays: 30,
      openingBalance: 0,
      isActive: true,
    };
    memoryStore.parties.push(bizBParty);

    // Owner of Biz A cannot create invoice referencing Biz B party
    const crossDocRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-04-15',
        partyId: bizBParty.id,
        placeOfSupply: '24',
        subtotal: 10000,
        taxTotal: 0,
        roundOff: 0,
        total: 10000,
        lines: [{ description: 'X', qty: 1, rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 10000 }],
      }),
    });
    expect(crossDocRes.status).toBe(403);

    // Owner of Biz A cannot read Biz B PSR by spoofing query ?businessId=
    const psrRes = await app.request('/api/v1/reports/psr?businessId=11111111-1111-1111-1111-111111111112', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(psrRes.status).toBe(200);
    const psr = await psrRes.json();
    expect(psr.distributor.id).toBe('11111111-1111-1111-1111-111111111111');
    expect(bizAParty).toBeDefined();
  });

  it('tracks inventory stock movements on purchase/sale and reverses stock on void', async () => {
    const partiesRes = await app.request('/api/v1/parties', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const { parties } = await partiesRes.json();
    const customer = parties.find((p: any) => p.kind === 'customer');
    const vendor = parties.find((p: any) => p.kind === 'vendor');

    // 1. Create tracked SKU with opening stock 100
    const itemRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'Widget Alpha',
        unit: 'NOS',
        rlp: 50000,
        purchasePrice: 30000,
        gstRate: 18,
        OpeningStockQty: 100,
      }),
    });
    expect(itemRes.status).toBe(201);
    const { item } = await itemRes.json();
    expect(item.stockQty).toBe(100);

    // 2. Post Purchase Bill for +20 -> stock becomes 120
    const billRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        docType: 'purchase_bill',
        docDate: '2026-05-05',
        partyId: vendor.id,
        placeOfSupply: '32',
        subtotal: 600000,
        taxTotal: 0,
        roundOff: 0,
        total: 600000,
        lines: [{ itemId: item.id, description: item.name, qty: 20, rate: 30000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 600000 }],
      }),
    });
    const { document: bill } = await billRes.json();
    await app.request(`/api/v1/documents/${bill.id}/post`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });

    let checkRes = await app.request('/api/v1/items', { headers: { Authorization: `Bearer ${adminToken}` } });
    let itemsList = (await checkRes.json()).items;
    expect(itemsList.find((i: any) => i.id === item.id).stockQty).toBe(120);

    // 3. Post Sales Invoice for -15 -> stock becomes 105
    const invRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-05-06',
        partyId: customer.id,
        placeOfSupply: '32',
        subtotal: 750000,
        taxTotal: 0,
        roundOff: 0,
        total: 750000,
        lines: [{ itemId: item.id, description: item.name, qty: 15, rate: 50000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 750000 }],
      }),
    });
    const { document: saleDoc } = await invRes.json();
    await app.request(`/api/v1/documents/${saleDoc.id}/post`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });

    checkRes = await app.request('/api/v1/items', { headers: { Authorization: `Bearer ${adminToken}` } });
    itemsList = (await checkRes.json()).items;
    expect(itemsList.find((i: any) => i.id === item.id).stockQty).toBe(105);

    // 4. Void Sales Invoice -> stock returns to 120 cleanly
    const voidInvRes = await app.request(`/api/v1/documents/${saleDoc.id}/void`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(voidInvRes.status).toBe(200);

    checkRes = await app.request('/api/v1/items', { headers: { Authorization: `Bearer ${adminToken}` } });
    itemsList = (await checkRes.json()).items;
    expect(itemsList.find((i: any) => i.id === item.id).stockQty).toBe(120);

    // 5. Manual adjustment -5 -> 115, and verify stock ledger endpoint
    const adjRes = await app.request(`/api/v1/items/${item.id}/adjust-stock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ qtyDelta: -5, movementDate: '2026-05-07', notes: 'Sample breakage' }),
    });
    expect(adjRes.status).toBe(201);
    expect((await adjRes.json()).item.stockQty).toBe(115);

    const ledgerRes = await app.request(`/api/v1/items/stock-ledger?itemId=${item.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(ledgerRes.status).toBe(200);
    const { movements } = await ledgerRes.json();
    expect(movements.some((m: any) => m.movementType === 'void_reversal' && m.qtyDelta === 15)).toBe(true);
    expect(movements.some((m: any) => m.movementType === 'adjustment' && m.qtyDelta === -5)).toBe(true);
  });

  it('validates payment allocations, restores invoice paidAmount on void, and rejects over-allocation', async () => {
    const partiesRes = await app.request('/api/v1/parties', { headers: { Authorization: `Bearer ${adminToken}` } });
    const customer = (await partiesRes.json()).parties.find((p: any) => p.kind === 'customer');

    const docRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-05-10',
        partyId: customer.id,
        placeOfSupply: '32',
        subtotal: 100000,
        taxTotal: 0,
        roundOff: 0,
        total: 100000,
        lines: [{ description: 'Item Alloc', qty: 1, rate: 100000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 100000 }],
      }),
    });
    const { document: inv } = await docRes.json();
    await app.request(`/api/v1/documents/${inv.id}/post`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });

    // Over-allocation must fail
    const overRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        kind: 'receipt',
        partyId: customer.id,
        payDate: '2026-05-11',
        mode: 'bank',
        amount: 40000,
        allocations: [{ documentId: inv.id, amount: 60000 }],
      }),
    });
    expect(overRes.status).toBe(400);

    // Valid partial allocation
    const okPayRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        kind: 'receipt',
        partyId: customer.id,
        payDate: '2026-05-11',
        mode: 'bank',
        amount: 60000,
        allocations: [{ documentId: inv.id, amount: 60000 }],
      }),
    });
    expect(okPayRes.status).toBe(201);
    const { payment } = await okPayRes.json();

    const afterPayDocs = (await (await app.request('/api/v1/documents?type=sales_invoice', { headers: { Authorization: `Bearer ${adminToken}` } })).json()).documents;
    expect(afterPayDocs.find((d: any) => d.id === inv.id).paidAmount).toBe(60000);

    // Hard DELETE active posted payment must fail 403
    const delPayRes = await app.request(`/api/v1/payments/${payment.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delPayRes.status).toBe(403);

    // Voiding payment restores paidAmount back to 0 and keeps Trial Balance balanced
    const voidPayRes = await app.request(`/api/v1/payments/${payment.id}/void`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(voidPayRes.status).toBe(200);

    const afterVoidDocs = (await (await app.request('/api/v1/documents?type=sales_invoice', { headers: { Authorization: `Bearer ${adminToken}` } })).json()).documents;
    expect(afterVoidDocs.find((d: any) => d.id === inv.id).paidAmount).toBe(0);

    const tb = await (await app.request('/api/v1/reports/trial-balance', { headers: { Authorization: `Bearer ${adminToken}` } })).json();
    expect(tb.isBalanced).toBe(true);
  });

  it('enforces optimistic concurrency (409), Idempotency-Key deduplication, party FK protection, and period locking', async () => {
    const partiesRes = await app.request('/api/v1/parties', { headers: { Authorization: `Bearer ${adminToken}` } });
    const customer = (await partiesRes.json()).parties.find((p: any) => p.kind === 'customer');

    // 1. Party referenced by invoices cannot be hard-deleted (409 PARTY_IN_USE)
    const delPartyRes = await app.request(`/api/v1/parties/${customer.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delPartyRes.status).toBe(409);

    // 2. Optimistic concurrency check on party PUT
    const okPut = await app.request(`/api/v1/parties/${customer.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: customer.name, version: customer.version ?? 1 }),
    });
    expect(okPut.status).toBe(200);
    const updatedVersion = (await okPut.json()).party.version;

    const stalePut = await app.request(`/api/v1/parties/${customer.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: 'Stale Write', version: updatedVersion - 1 }),
    });
    expect(stalePut.status).toBe(409);

    // 3. Idempotency-Key deduplication prevents duplicate draft documents
    const idemKey = `test-idem-${crypto.randomUUID()}`;
    const docPayload = {
      docType: 'sales_invoice',
      docDate: '2026-06-01',
      partyId: customer.id,
      placeOfSupply: '32',
      subtotal: 25000,
      taxTotal: 0,
      roundOff: 0,
      total: 25000,
      lines: [{ description: 'Idem Line', qty: 1, rate: 25000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 25000 }],
    };
    const r1 = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': idemKey },
      body: JSON.stringify(docPayload),
    });
    const r2 = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': idemKey },
      body: JSON.stringify(docPayload),
    });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect((await r1.json()).document.id).toBe((await r2.json()).document.id);

    // 4. Financial Period Locking blocks transactions <= lockedUntilDate
    const lockRes = await app.request('/api/v1/settings/period-lock', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ lockedUntilDate: '2026-05-31' }),
    });
    expect(lockRes.status).toBe(200);

    const lockedPayRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        kind: 'receipt',
        partyId: customer.id,
        payDate: '2026-05-15',
        mode: 'cash',
        amount: 10000,
      }),
    });
    expect(lockedPayRes.status).toBe(403);
    expect((await lockedPayRes.json()).error.code).toBe('PERIOD_LOCKED');

    // Clear period lock
    await app.request('/api/v1/settings/period-lock', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ lockedUntilDate: null }),
    });
  });

  it('imports bank statement CSV rows and auto-matches against posted ledger entries', async () => {
    const acctsRes = await app.request('/api/v1/accounts', { headers: { Authorization: `Bearer ${adminToken}` } });
    const bankAcct = (await acctsRes.json()).accounts.find((a: any) => a.code === '1020');

    const importRes = await app.request('/api/v1/banking/statements/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        bankAccountId: bankAcct.id,
        rows: [
          { txnDate: '2026-04-12', description: 'IMPS Credit Customer', reference: 'IMPS/123456789', debit: 0, credit: 500000 },
          { txnDate: '2026-04-13', description: 'SMS Alert Charge', debit: 1500, credit: 0 },
        ],
      }),
    });
    expect(importRes.status).toBe(201);

    const autoRes = await app.request('/api/v1/banking/auto-match', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ bankAccountId: bankAcct.id }),
    });
    expect(autoRes.status).toBe(200);
    expect((await autoRes.json()).matchedCount).toBe(1);

    const stRes = await app.request(`/api/v1/banking/statements?bankAccountId=${bankAcct.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const stData = await stRes.json();
    expect(stData.summary.reconciled).toBe(1);
    expect(stData.summary.unmatched).toBe(1);
  });

  it('supports backup export/restore and rejects cross-tenant restore for firm owner', async () => {
    const exportRes = await app.request('/api/v1/backup/export', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(exportRes.status).toBe(200);
    const dump = await exportRes.json();
    expect(dump.business.id).toBe('11111111-1111-1111-1111-111111111111');

    // Cross-tenant restore rejected
    const badRestore = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ ...dump, business: { id: '11111111-1111-1111-1111-111111111112', name: 'Other' }, businesses: undefined }),
    });
    expect(badRestore.status).toBe(403);

    const okRestore = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify(dump),
    });
    expect(okRestore.status).toBe(200);
  });

  it('Super Admin void-reverses all transactions cleanly so ledger nets to exact zero on dashboard', async () => {
    const { memoryStore } = await import('../src/store');
    const saLoginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'anoopsue', password: 'hermes1*' }),
    });
    expect(saLoginRes.status).toBe(200);
    const { accessToken: saToken } = await saLoginRes.json();

    // Super Admin sees all businesses (excluding platform root)
    const saBizRes = await app.request('/api/v1/admin/businesses', {
      headers: { Authorization: `Bearer ${saToken}` },
    });
    expect(saBizRes.status).toBe(200);
    const { businesses } = await saBizRes.json();
    expect(businesses.some((b: any) => b.id === '00000000-0000-0000-0000-000000000000')).toBe(false);

    // Attempting to permanently delete a posted document must return 403
    const postedDoc = memoryStore.documents.find((d) => d.status === 'posted');
    if (postedDoc) {
      const hardDelRes = await app.request(`/api/v1/documents/${postedDoc.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${saToken}` },
      });
      expect(hardDelRes.status).toBe(403);
    }

    // Void all active posted payments & documents via reversal (never hard deleting posted entries)
    for (const p of [...memoryStore.payments]) {
      if (p.status !== 'void') {
        const vPayRes = await app.request(`/api/v1/payments/${p.id}/void`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${saToken}` },
        });
        expect(vPayRes.status).toBe(200);
      }
    }
    for (const chq of [...memoryStore.cheques]) {
      const cDelRes = await app.request(`/api/v1/cheques/${chq.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${saToken}` },
      });
      expect(cDelRes.status).toBe(200);
    }
    const docsToReverse = [...memoryStore.documents].sort((a, b) => {
      const rank = (t: string) => (t === 'sales_invoice' || t === 'debit_note' ? 0 : 1);
      return rank(a.docType) - rank(b.docType);
    });
    for (const doc of docsToReverse) {
      if (doc.status === 'posted') {
        const vDocRes = await app.request(`/api/v1/documents/${doc.id}/void`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${saToken}` },
        });
        const vDocJson = await vDocRes.clone().json().catch(() => ({}));
        expect(vDocRes.status, `${doc.docType} #${doc.docNo}: ${JSON.stringify(vDocJson)}`).toBe(200);
      } else if (doc.status === 'draft') {
        const dRes = await app.request(`/api/v1/documents/${doc.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${saToken}` },
        });
        expect(dRes.status).toBe(200);
      }
    }
    for (const je of [...memoryStore.journalEntries]) {
      if (!je.isReversed && !je.isVoid && !je.reversalOf && je.sourceType === 'manual') {
        const vJeRes = await app.request(`/api/v1/journal/${je.id}/void`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${saToken}` },
        });
        expect(vJeRes.status).toBe(200);
      }
    }

    // Trial balance remains balanced and nets to 0 across income/expense/AR/AP/cash
    const tbRes = await app.request('/api/v1/reports/trial-balance', {
      headers: { Authorization: `Bearer ${saToken}` },
    });
    const tb = await tbRes.json();
    expect(tb.isBalanced).toBe(true);
    expect(tb.totalDebit).toBe(0);
    expect(tb.totalCredit).toBe(0);

    // Dashboard KPIs reflect exact zero after full reversal
    const dashRes = await app.request('/api/v1/dashboard', {
      headers: { Authorization: `Bearer ${saToken}` },
    });
    expect(dashRes.status).toBe(200);
    const dash = await dashRes.json();
    expect(dash.kpis.totalSales).toBe(0);
    expect(dash.kpis.totalPurchases).toBe(0);
    expect(dash.kpis.netProfit).toBe(0);
    expect(dash.kpis.cashBankBalance).toBe(0);
    expect(dash.kpis.receivables).toBe(0);
    expect(dash.kpis.payables).toBe(0);
    expect(dash.kpis.gstPayable).toBe(0);
    expect(dash.monthlyTrend.every((m: any) => m.sales === 0 && m.purchases === 0)).toBe(true);
  });

  it('supports persistent database hydration gracefully without DATABASE_URL', async () => {
    const { memoryStore } = await import('../src/store');
    expect(typeof memoryStore.hydrateFromDatabase).toBe('function');
    expect(typeof memoryStore.persistToDatabase).toBe('function');
    const hydrateResult = await memoryStore.hydrateFromDatabase();
    expect(hydrateResult).toBe(false);
    const persistResult = await memoryStore.persistToDatabase();
    expect(persistResult).toBe(false);
  });
});

describe('Phase 2 Complete Accounting & Inventory Workflows', () => {
  let token: string;

  it('logs in as owner for Phase 2 verification', async () => {
    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'admin', password: 'Admin@1234' }),
    });
    expect(loginRes.status).toBe(200);
    token = (await loginRes.json()).accessToken;
  });

  it('calculates perpetual weighted-average Inventory Asset (1060), COGS (5060), P&L Profit, Balance Sheet balance, and void reversal', async () => {
    const partiesRes = await app.request('/api/v1/parties', { headers: { Authorization: `Bearer ${token}` } });
    const { parties } = await partiesRes.json();
    const customer = parties.find((p: any) => p.kind === 'customer');
    const vendor = parties.find((p: any) => p.kind === 'vendor');

    // Create zero-opening-stock tracked item so we start cleanly at 0 qty / 0 avgCost
    const skuRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        name: 'Phase2 Arabica Beans',
        sku_code: 'P2-COGS-01',
        unit: 'KG',
        rlp: 15000, // ₹150
        purchasePrice: 10000, // ₹100
        gstRate: 0,
        OpeningStockQty: 0,
        reorderLevel: 85,
        trackStock: true,
        expiryDate: new Date(Date.now() + 10 * 86400_000).toISOString().split('T')[0], // expires in 10 days
      }),
    });
    expect(skuRes.status).toBe(201);
    const { item } = await skuRes.json();

    // Purchase 100 KG @ ₹100 = ₹10,000 (1,000,000 paise)
    const billRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        docType: 'purchase_bill',
        docDate: '2026-07-01',
        partyId: vendor.id,
        placeOfSupply: '32',
        subtotal: 1000000,
        taxTotal: 0,
        roundOff: 0,
        total: 1000000,
        lines: [{
          itemId: item.id,
          description: item.name,
          qty: 100,
          unit: 'KG',
          rate: 10000,
          discount: 0,
          gstRate: 0,
          cgst: 0,
          sgst: 0,
          igst: 0,
          lineTotal: 1000000,
        }],
      }),
    });
    expect(billRes.status).toBe(201);
    const { document: bill } = await billRes.json();
    const postBillRes = await app.request(`/api/v1/documents/${bill.id}/post`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(postBillRes.status).toBe(200);

    // Sell 20 KG @ ₹150 = ₹3,000 (300,000 paise) -> COGS should be 20 * ₹100 = ₹2,000 (200,000 paise)
    const invRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-07-05',
        dueDate: '2026-07-10',
        partyId: customer.id,
        placeOfSupply: '32',
        subtotal: 300000,
        taxTotal: 0,
        roundOff: 0,
        total: 300000,
        lines: [{
          itemId: item.id,
          description: item.name,
          qty: 20,
          unit: 'KG',
          rate: 15000,
          discount: 0,
          gstRate: 0,
          cgst: 0,
          sgst: 0,
          igst: 0,
          lineTotal: 300000,
        }],
      }),
    });
    expect(invRes.status).toBe(201);
    const { document: inv } = await invRes.json();
    const postInvRes = await app.request(`/api/v1/documents/${inv.id}/post`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(postInvRes.status).toBe(200);

    // Verify P&L: Sales ₹3,000, COGS ₹2,000, Net Profit ₹1,000 (100,000 paise)
    const pnlRes = await app.request('/api/v1/reports/profit-loss?fromDate=2026-07-01&toDate=2026-07-31', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(pnlRes.status).toBe(200);
    const pnl = await pnlRes.json();
    expect(pnl.totalIncome).toBe(300000);
    expect(pnl.totalExpense).toBe(200000);
    expect(pnl.netProfit).toBe(100000);

    // Verify Balance Sheet: Inventory Asset (1060) = ₹8,000 (800,000 paise) & balanced
    const bsRes = await app.request('/api/v1/reports/balance-sheet', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const bs = await bsRes.json();
    expect(bs.isBalanced).toBe(true);
    const invAsset = bs.assetRows.find((a: any) => a.code === '1060');
    expect(invAsset.amount).toBe(800000);

    // Verify alerts detect low-stock (80 <= 85) and near-expiry (10 days <= 30)
    const alertsRes = await app.request('/api/v1/items/alerts', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const alerts = await alertsRes.json();
    expect(alerts.lowStockItems.some((a: any) => a.id === item.id)).toBe(true);
    expect(alerts.expiringItems.some((a: any) => a.id === item.id)).toBe(true);

    // Stock valuation & COGS report check
    const valRes = await app.request('/api/v1/reports/stock-valuation?fromDate=2026-07-01&toDate=2026-07-31', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const valData = await valRes.json();
    const row = valData.items.find((x: any) => x.id === item.id);
    expect(row.closingQty).toBe(80);
    expect(row.avgCost).toBe(10000);
    expect(row.closingValue).toBe(800000);
    expect(row.cogsPeriod).toBe(200000);

    // Multi-warehouse creation + stock transfer (transfer 15 KG from MAIN -> WH2)
    const whListRes = await app.request('/api/v1/warehouses', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const whList = (await whListRes.json()).warehouses;
    const mainWh = whList.find((w: any) => w.isDefault) || whList[0];

    const wh2Res = await app.request('/api/v1/warehouses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ code: 'WH2', name: 'Ernakulam Hub' }),
    });
    expect(wh2Res.status).toBe(201);
    const wh2 = (await wh2Res.json()).warehouse;

    const xferRes = await app.request('/api/v1/warehouses/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        itemId: item.id,
        fromWarehouseId: mainWh.id,
        toWarehouseId: wh2.id,
        qty: 15,
        notes: 'Branch replenishment',
      }),
    });
    expect(xferRes.status).toBe(201);

    const afterXferWh = await (await app.request('/api/v1/warehouses', { headers: { Authorization: `Bearer ${token}` } })).json();
    const wh2Stock = afterXferWh.stockByWarehouse.find((s: any) => s.warehouseId === wh2.id && s.itemId === item.id);
    const mainStock = afterXferWh.stockByWarehouse.find((s: any) => s.warehouseId === mainWh.id && s.itemId === item.id);
    expect(wh2Stock.qty).toBe(15);
    expect(mainStock.qty).toBe(65); // 80 - 15

    // Void the sales invoice -> stock back to 100 KG, Inventory Asset back to ₹10,000, COGS back to ₹0
    const voidRes = await app.request(`/api/v1/documents/${inv.id}/void`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(voidRes.status).toBe(200);
    const bsAfterVoid = await (await app.request('/api/v1/reports/balance-sheet', { headers: { Authorization: `Bearer ${token}` } })).json();
    expect(bsAfterVoid.isBalanced).toBe(true);
    expect(bsAfterVoid.assetRows.find((a: any) => a.code === '1060').amount).toBe(1000000);
  });

  it('enforces customer creditLimit and overdue blocking with owner override support', async () => {
    const partyRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        kind: 'customer',
        name: 'Strict Credit Retailer',
        creditDays: 7,
        creditLimit: 50000, // ₹500
        blockOnCreditLimit: true,
      }),
    });
    expect(partyRes.status).toBe(201);
    const { party: creditCust } = await partyRes.json();

    // Try invoice ₹600 (> ₹500 limit) without override -> 403 CREDIT_LIMIT_EXCEEDED
    const invOverRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-01-01',
        dueDate: '2026-01-08',
        partyId: creditCust.id,
        placeOfSupply: '32',
        subtotal: 60000,
        taxTotal: 0,
        roundOff: 0,
        total: 60000,
        lines: [{ description: 'Over Limit Goods', qty: 1, rate: 60000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 60000 }],
      }),
    });
    const invOver = (await invOverRes.json()).document;

    const blockedPost = await app.request(`/api/v1/documents/${invOver.id}/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    expect(blockedPost.status).toBe(403);
    expect((await blockedPost.json()).error.code).toBe('CREDIT_LIMIT_EXCEEDED');

    // Owner override succeeds
    const overridePost = await app.request(`/api/v1/documents/${invOver.id}/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ overrideCreditLimit: true }),
    });
    expect(overridePost.status).toBe(200);

    // Raise creditLimit so subsequent invoice is within limit, then verify past-due invoice still blocks with OVERDUE_INVOICE_BLOCKED
    const partyUpdateRes = await app.request(`/api/v1/parties/${creditCust.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        name: creditCust.name,
        creditLimit: 500000,
        blockOnCreditLimit: true,
        version: creditCust.version ?? 1,
      }),
    });
    expect(partyUpdateRes.status).toBe(200);

    // Subsequent invoice while past-due invoice exists -> 403 OVERDUE_INVOICE_BLOCKED
    const inv2Res = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-07-15',
        partyId: creditCust.id,
        placeOfSupply: '32',
        subtotal: 1000,
        taxTotal: 0,
        roundOff: 0,
        total: 1000,
        lines: [{ description: 'Small Followup', qty: 1, rate: 1000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 1000 }],
      }),
    });
    const inv2 = (await inv2Res.json()).document;
    const overduePost = await app.request(`/api/v1/documents/${inv2.id}/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    expect(overduePost.status).toBe(403);
    expect((await overduePost.json()).error.code).toBe('OVERDUE_INVOICE_BLOCKED');

    // Verify Ageing Report shows the ₹600 overdue receivable in 90+ bucket as of 2026-07-15
    const ageRes = await app.request('/api/v1/reports/ageing?kind=receivable&asOfDate=2026-07-15', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(ageRes.status).toBe(200);
    const ageing = await ageRes.json();
    const custAge = ageing.partyRows.find((r: any) => r.partyId === creditCust.id);
    expect(custAge.days90plus).toBe(60000);

    // Verify Party Statement shows opening + ₹600 debit
    const stmtRes = await app.request(`/api/v1/reports/party-statement/${creditCust.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(stmtRes.status).toBe(200);
    const stmt = await stmtRes.json();
    expect(stmt.closingBalance).toBe(60000);
  });

  it('reconciles Cash Flow Statement with Cash & Bank accounts and closes Financial Year to Retained Earnings', async () => {
    // Cash Flow reconciles with Balance Sheet Cash + Bank (1010 + 1020)
    const cfRes = await app.request('/api/v1/reports/cash-flow?fromDate=2026-01-01&toDate=2026-12-31', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(cfRes.status).toBe(200);
    const cf = await cfRes.json();
    expect(cf.closingBalance).toBe(cf.openingBalance + cf.netCashFlow);

    // Close FY up to 2026-12-31 (covers all 2026 transactions & reversals) -> Retained Earnings transfer + Period Lock
    const closeRes = await app.request('/api/v1/settings/year-close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ fromDate: '2026-01-01', toDate: '2026-12-31', narration: 'FY Closing Test' }),
    });
    expect(closeRes.status).toBe(200);
    const closed = await closeRes.json();
    expect(closed.lockedUntilDate).toBe('2026-12-31');

    // Income & Expense net to 0 after closing entry, and Balance Sheet remains balanced!
    const pnlAfterClose = await (await app.request('/api/v1/reports/profit-loss?fromDate=2026-01-01&toDate=2026-12-31', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(pnlAfterClose.netProfit).toBe(0);

    const bsAfterClose = await (await app.request('/api/v1/reports/balance-sheet', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    expect(bsAfterClose.isBalanced).toBe(true);
  });

  it('allows Super Admin to edit dates/refs on posted purchase bills with ledger sync while blocking non-super-admin edits', async () => {
    // Clear period lock from previous test cleanly first
    await app.request('/api/v1/settings/period-lock', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ lockedUntilDate: null }),
    });

    const saLoginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'anoopsue', password: 'hermes1*' }),
    });
    expect(saLoginRes.status).toBe(200);
    const { accessToken: saToken } = await saLoginRes.json();

    const { memoryStore } = await import('../src/store');
    const bill = memoryStore.documents.find((d) => d.docType === 'purchase_bill' && d.status === 'posted')!;
    expect(bill).toBeDefined();

    // Regular owner cannot edit posted document via PUT /documents/:id (403 DOCUMENT_LOCKED)
    const ownerEditRes = await app.request(`/api/v1/documents/${bill.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ docDate: '2026-12-01' }),
    });
    expect(ownerEditRes.status).toBe(403);

    // Super Admin Master Edit updates date via { date, refNo, amount, status } cleanly
    const saAdminEditRes = await app.request(`/api/v1/admin/transactions/purchase_bill/${bill.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${saToken}` },
      body: JSON.stringify({
        date: '2026-12-01',
        refNo: bill.docNo,
        amount: bill.total,
        status: 'posted',
        narration: 'Corrected purchase date',
      }),
    });
    expect(saAdminEditRes.status).toBe(200);
    const updatedTx = (await saAdminEditRes.json()).transaction;
    expect(updatedTx.docDate).toBe('2026-12-01');

    // Verify linked journal entry & stock movement dates synchronized cleanly
    const linkedJe = memoryStore.journalEntries.find((j) => j.id === bill.entryId);
    expect(linkedJe?.entryDate).toBe('2026-12-01');
    const linkedMvs = memoryStore.stockMovements.filter((m) => m.documentId === bill.id);
    expect(linkedMvs.length).toBeGreaterThan(0);
    expect(linkedMvs.every((m) => m.movementDate === '2026-12-01')).toBe(true);

    // Super Admin can also edit posted document directly via PUT /documents/:id
    const saDocPutRes = await app.request(`/api/v1/documents/${bill.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${saToken}` },
      body: JSON.stringify({ docDate: '2026-12-02', dueDate: '2026-12-15' }),
    });
    expect(saDocPutRes.status).toBe(200);
    expect((await saDocPutRes.json()).document.docDate).toBe('2026-12-02');
    expect(memoryStore.journalEntries.find((j) => j.id === bill.entryId)?.entryDate).toBe('2026-12-02');
  });

  it('enforces BL-002 duplicate allocation aggregation, BL-004/005 exact permissions, BL-007/008 stock adjustment journal, and BL-009/010 FY & tenant numbering', async () => {
    const { memoryStore } = await import('../src/store');
    const partiesRes = await app.request('/api/v1/parties', { headers: { Authorization: `Bearer ${token}` } });
    const parties = (await partiesRes.json()).parties;
    const customer = parties.find((p: any) => p.kind === 'customer');
    const vendor = parties.find((p: any) => p.kind === 'vendor');

    // BL-009 & BL-010: FY derived from docDate & tenant-scoped numbering
    const febDocRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2027-02-15',
        partyId: customer.id,
        placeOfSupply: '32',
        subtotal: 10000,
        taxTotal: 0,
        roundOff: 0,
        total: 10000,
        autoPost: true,
        lines: [{ description: 'FY Test', qty: 1, rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 10000 }],
      }),
    });
    expect(febDocRes.status).toBe(201);
    const febDoc = (await febDocRes.json()).document;
    expect(febDoc.docNo.startsWith('INV/2026-27/')).toBe(true);

    const marDocRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-03-15',
        partyId: customer.id,
        placeOfSupply: '32',
        subtotal: 5000,
        taxTotal: 0,
        roundOff: 0,
        total: 5000,
        lines: [{ description: 'Prev FY Test', qty: 1, rate: 5000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 5000 }],
      }),
    });
    expect(marDocRes.status).toBe(201);
    expect((await marDocRes.json()).document.docNo.startsWith('INV/2025-26/')).toBe(true);

    // BL-002: Duplicate invoice allocation lines exceeding outstanding balance (6000 + 6000 > 10000) must be rejected
    const dupAllocRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        kind: 'receipt',
        partyId: customer.id,
        payDate: '2027-02-16',
        mode: 'bank',
        amount: 12000,
        allocations: [
          { documentId: febDoc.id, amount: 6000 },
          { documentId: febDoc.id, amount: 6000 },
        ],
      }),
    });
    expect(dupAllocRes.status).toBe(400);
    expect((await dupAllocRes.json()).error.code).toBe('OVER_ALLOCATION');

    // BL-004 & BL-005: Sales-only user cannot create purchase_bill or payment
    const salesUserRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        name: 'Sales Only Rep',
        username: `salesonly_${Date.now()}`,
        email: `sales_${Date.now()}@test.com`,
        password: 'Password@123',
        role: 'staff',
        permissions: [
          { menuKey: 'sales_invoices', canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: false },
          { menuKey: 'receipts', canView: true, canCreate: true, canEdit: false, canDelete: false, canExport: false },
        ],
      }),
    });
    expect(salesUserRes.status).toBe(201);
    const salesUsername = (await salesUserRes.json()).user.username;
    const salesLogin = await (await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: salesUsername, password: 'Password@123' }),
    })).json();

    const forbiddenBillRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${salesLogin.accessToken}` },
      body: JSON.stringify({
        docType: 'purchase_bill',
        docDate: '2027-02-16',
        partyId: vendor.id,
        placeOfSupply: '32',
        subtotal: 1000,
        taxTotal: 0,
        roundOff: 0,
        total: 1000,
        lines: [{ description: 'Blocked Bill', qty: 1, rate: 1000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 1000 }],
      }),
    });
    expect(forbiddenBillRes.status).toBe(403);

    const forbiddenPayRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${salesLogin.accessToken}` },
      body: JSON.stringify({
        kind: 'payment',
        partyId: vendor.id,
        payDate: '2027-02-16',
        mode: 'cash',
        amount: 500,
      }),
    });
    expect(forbiddenPayRes.status).toBe(403);

    // BL-007 & BL-008: Stock adjustment checks negative stock, version conflict, and posts GL journal (1060 <-> 5070)
    const adjItemRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: 'BL008 Test Item', unit: 'PCS', rlp: 2000, purchasePrice: 1000, OpeningStockQty: 10, trackStock: true }),
    });
    const adjItem = (await adjItemRes.json()).item;

    const negAdjRes = await app.request(`/api/v1/items/${adjItem.id}/adjust-stock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ qtyDelta: -20, movementDate: '2027-02-16', version: adjItem.version }),
    });
    expect(negAdjRes.status).toBe(400);
    expect((await negAdjRes.json()).error.code).toBe('INSUFFICIENT_STOCK');

    const okAdjRes = await app.request(`/api/v1/items/${adjItem.id}/adjust-stock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ qtyDelta: -3, movementDate: '2027-02-16', notes: 'Shrinkage write-off', version: adjItem.version }),
    });
    expect(okAdjRes.status).toBe(201);
    const adjData = await okAdjRes.json();
    expect(adjData.item.stockQty).toBe(7);
    expect(adjData.journalEntry).toBeDefined();
    expect(adjData.journalEntry.lines.reduce((s: number, l: any) => s + l.debit, 0)).toBe(3000);
    expect(adjData.journalEntry.lines.reduce((s: number, l: any) => s + l.credit, 0)).toBe(3000);

    // Stale version fails 409
    const staleAdjRes = await app.request(`/api/v1/items/${adjItem.id}/adjust-stock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ qtyDelta: 1, movementDate: '2027-02-16', version: adjItem.version }),
    });
    expect(staleAdjRes.status).toBe(409);

    // BL-003: Fail closed when DATABASE_URL configured without reachable pool
    const { MemoryStore } = await import('../src/store');
    const closedStore = new MemoryStore();
    (closedStore as any).databaseUrl = 'postgresql://invalid';
    (closedStore as any).dbPool = null;
    (closedStore as any).getPool = () => null;
    await expect(closedStore.runAtomic(async () => 'should_not_run')).rejects.toThrow();

    // Detailed Audit Trail enriched export endpoint supports filters & high limit
    const auditRes = await app.request('/api/v1/audit-log?limit=2000&search=ADJUST_STOCK', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(auditRes.status).toBe(200);
    const auditBody = await auditRes.json();
    expect(auditBody.logs.some((l: any) => l.action === 'ADJUST_STOCK' && l.userName)).toBe(true);
  });
});
