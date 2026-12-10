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
    for (const doc of [...memoryStore.documents]) {
      if (doc.status === 'posted') {
        const vDocRes = await app.request(`/api/v1/documents/${doc.id}/void`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${saToken}` },
        });
        expect(vDocRes.status).toBe(200);
      } else if (doc.status === 'draft') {
        const dRes = await app.request(`/api/v1/documents/${doc.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${saToken}` },
        });
        expect(dRes.status).toBe(200);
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
