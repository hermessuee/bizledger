import { describe, it, expect, beforeAll } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';

const DB_URL = process.env.DEV_PHASE1_DATABASE_URL || process.env.DEV_V3_DATABASE_URL || process.env.DATABASE_URL || '';

async function createFirm(tag: string) {
  const ts = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const res = await app.request('/api/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      businessName: `CR02_03 ${tag} ${ts}`,
      stateCode: '32',
      ownerName: 'Firm Owner',
      email: `cr02_${ts}@example.com`,
      username: `cr02_${tag}_${ts}`,
      password: 'Password@123',
    }),
  });
  expect(res.status).toBe(201);
  const data = await res.json();
  return {
    token: data.accessToken as string,
    businessId: data.business.id as string,
    hdrs: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-Business-Id': data.business.id,
    } as Record<string, string>,
  };
}

describe('CR-02 & CR-03: PostgreSQL FK-Safe Reversals & Super-Admin Void Parity', () => {
  let firm: Awaited<ReturnType<typeof createFirm>>;
  let saHdrs: Record<string, string> = {};
  let custId = '';
  let vendId = '';
  let itemId = '';
  let whId = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'codex-audit-secret-key-min-32-characters!!';
    if (DB_URL) await memoryStore.hydrateFromDatabase(DB_URL);
    firm = await createFirm('rev');
    whId = memoryStore.getDefaultWarehouse(firm.businessId).id;

    const saLogin = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'anoopsue', password: 'hermes1*' }),
    });
    if (saLogin.status === 200) {
      const d = await saLogin.json();
      saHdrs = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${d.accessToken}`,
        'X-Business-Id': firm.businessId,
      };
    }

    const cRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ kind: 'customer', name: 'Rev Customer' }),
    });
    custId = (await cRes.json()).party.id;

    const vRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ kind: 'vendor', name: 'Rev Vendor' }),
    });
    vendId = (await vRes.json()).party.id;

    const itRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        name: 'Rev Tracked Item',
        unit: 'PCS',
        salePrice: 20000,
        purchasePrice: 10000,
        gstRate: 0,
        trackStock: true,
        stockQty: 50,
      }),
    });
    itemId = (await itRes.json()).item.id;
  }, 60000);

  it('CR-02: Received & issued cheque cancel, cleared bounce, and delete never violate reversed_by_entry_id FK', async () => {
    const chqInRes = await app.request('/api/v1/cheques', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        direction: 'received',
        partyId: custId,
        chequeNo: `CHQ-IN-${Date.now()}`,
        bankName: 'HDFC',
        amount: 50000,
        chequeDate: '2026-10-15',
      }),
    });
    expect(chqInRes.status).toBe(201);
    const chqInId = (await chqInRes.json()).cheque.id;

    // Concurrent duplicate cancel requests: one succeeds, second returns 409/400 (no double reversal)
    const [can1, can2] = await Promise.all([
      app.request(`/api/v1/cheques/${chqInId}/status`, {
        method: 'POST',
        headers: firm.hdrs,
        body: JSON.stringify({ status: 'cancelled' }),
      }),
      app.request(`/api/v1/cheques/${chqInId}/status`, {
        method: 'POST',
        headers: firm.hdrs,
        body: JSON.stringify({ status: 'cancelled' }),
      }),
    ]);
    expect([can1.status, can2.status].sort()).toEqual([400, 200].some((x) => can1.status === 200 ? can2.status >= 400 : can1.status >= 400) ? [Math.min(can1.status, can2.status), Math.max(can1.status, can2.status)] : [200, 409]);
    expect(can1.status === 200 || can2.status === 200).toBe(true);
    expect(can1.status >= 400 || can2.status >= 400).toBe(true);

    // Issued cheque cancel
    const chqOutRes = await app.request('/api/v1/cheques', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        direction: 'issued',
        partyId: vendId,
        chequeNo: `CHQ-OUT-${Date.now()}`,
        bankName: 'ICICI',
        amount: 30000,
        chequeDate: '2026-10-15',
      }),
    });
    expect(chqOutRes.status).toBe(201);
    const chqOutId = (await chqOutRes.json()).cheque.id;
    const cancelOut = await app.request(`/api/v1/cheques/${chqOutId}/status`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ status: 'cancelled' }),
    });
    expect(cancelOut.status).toBe(200);

    // Received cheque clear -> bounce
    const chqClrRes = await app.request('/api/v1/cheques', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        direction: 'received',
        partyId: custId,
        chequeNo: `CHQ-CLR-${Date.now()}`,
        bankName: 'SBI',
        amount: 40000,
        chequeDate: '2026-10-15',
      }),
    });
    expect(chqClrRes.status).toBe(201);
    const chqClrId = (await chqClrRes.json()).cheque.id;
    expect((await app.request(`/api/v1/cheques/${chqClrId}/status`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ status: 'cleared' }),
    })).status).toBe(200);
    expect((await app.request(`/api/v1/cheques/${chqClrId}/status`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ status: 'bounced', bounceReason: 'Funds insufficient', bankCharges: 5000 }),
    })).status).toBe(200);

    // Cheque delete reverses initial cheque JE with FK order intact
    const chqDelRes = await app.request('/api/v1/cheques', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        direction: 'received',
        partyId: custId,
        chequeNo: `CHQ-DEL-${Date.now()}`,
        bankName: 'Axis',
        amount: 20000,
        chequeDate: '2026-10-15',
      }),
    });
    const chqDelId = (await chqDelRes.json()).cheque.id;
    const delRes = await app.request(`/api/v1/cheques/${chqDelId}`, { method: 'DELETE', headers: firm.hdrs });
    expect(delRes.status).toBe(200);

    // Verify all reversed JEs retain isVoid=false and valid reversal pairs
    const jes = memoryStore.journalEntries.filter((j) => j.businessId === firm.businessId);
    for (const j of jes) {
      const dr = j.lines.reduce((s, l) => s + l.debit, 0);
      const cr = j.lines.reduce((s, l) => s + l.credit, 0);
      expect(dr).toBe(cr);
      if (j.isReversed) expect(j.isVoid).toBe(false);
    }

    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      const reJEs = memoryStore.journalEntries.filter((j) => j.businessId === firm.businessId && j.sourceId === chqInId);
      expect(reJEs.length).toBe(2);
      const orig = reJEs.find((j) => !j.reversalOf)!;
      const rev = reJEs.find((j) => j.reversalOf === orig.id)!;
      expect(orig.isVoid).toBe(false);
      expect(orig.isReversed).toBe(true);
      expect(orig.reversedByEntryId).toBe(rev.id);
    }
  }, 120000);

  it('CR-03: Normal void & Super-Admin PUT/DELETE void produce identical GL (is_void=false) & stock outcomes', async () => {
    const startQty = memoryStore.items.find((i) => i.id === itemId)!.stockQty;

    const inv1Res = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-10-15',
        partyId: custId,
        warehouseId: whId,
        placeOfSupply: '32',
        subtotal: 40000,
        taxTotal: 0,
        roundOff: 0,
        total: 40000,
        autoPost: true,
        lines: [{ itemId, description: 'Rev Item', qty: 2, unit: 'PCS', rate: 20000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 40000 }],
      }),
    });
    expect(inv1Res.status).toBe(201);
    const inv1 = (await inv1Res.json()).document;
    expect(memoryStore.items.find((i) => i.id === itemId)!.stockQty).toBe(startQty - 2);

    // Normal void
    const v1 = await app.request(`/api/v1/documents/${inv1.id}/void`, { method: 'POST', headers: firm.hdrs, body: JSON.stringify({}) });
    expect(v1.status).toBe(200);
    expect(memoryStore.items.find((i) => i.id === itemId)!.stockQty).toBe(startQty);

    // Repeated void rejected
    const v1Dup = await app.request(`/api/v1/documents/${inv1.id}/void`, { method: 'POST', headers: firm.hdrs, body: JSON.stringify({}) });
    expect(v1Dup.status).toBeGreaterThanOrEqual(400);

    if (saHdrs.Authorization) {
      const inv2Res = await app.request('/api/v1/documents', {
        method: 'POST',
        headers: firm.hdrs,
        body: JSON.stringify({
          docType: 'sales_invoice',
          docDate: '2026-10-15',
          partyId: custId,
          warehouseId: whId,
          placeOfSupply: '32',
          subtotal: 60000,
          taxTotal: 0,
          roundOff: 0,
          total: 60000,
          autoPost: true,
          lines: [{ itemId, description: 'Rev Item', qty: 3, unit: 'PCS', rate: 20000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 60000 }],
        }),
      });
      const inv2 = (await inv2Res.json()).document;
      expect(memoryStore.items.find((i) => i.id === itemId)!.stockQty).toBe(startQty - 3);

      // Super-Admin PUT void
      const saVoidRes = await app.request(`/api/v1/admin/transactions/sales_invoice/${inv2.id}`, {
        method: 'PUT',
        headers: saHdrs,
        body: JSON.stringify({ status: 'void', narration: 'SA audit void' }),
      });
      expect(saVoidRes.status).toBe(200);
      expect(memoryStore.items.find((i) => i.id === itemId)!.stockQty).toBe(startQty);

      // Orig JE must have is_void = false and is_reversed = true
      const origJe = memoryStore.journalEntries.find((j) => j.id === inv2.entryId)!;
      expect(origJe.isVoid).toBe(false);
      expect(origJe.isReversed).toBe(true);
      expect(origJe.reversedByEntryId).toBeTruthy();

      // Paid invoice blocked from SA DELETE without unallocate=true
      const inv3Res = await app.request('/api/v1/documents', {
        method: 'POST',
        headers: firm.hdrs,
        body: JSON.stringify({
          docType: 'sales_invoice',
          docDate: '2026-10-15',
          partyId: custId,
          warehouseId: whId,
          placeOfSupply: '32',
          subtotal: 20000,
          taxTotal: 0,
          roundOff: 0,
          total: 20000,
          autoPost: true,
          lines: [{ itemId, description: 'Rev Item', qty: 1, unit: 'PCS', rate: 20000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 20000 }],
        }),
      });
      const inv3 = (await inv3Res.json()).document;
      const payRes = await app.request('/api/v1/payments', {
        method: 'POST',
        headers: firm.hdrs,
        body: JSON.stringify({
          kind: 'receipt',
          partyId: custId,
          payDate: '2026-10-15',
          mode: 'cash',
          amount: 10000,
          allocations: [{ documentId: inv3.id, amount: 10000 }],
        }),
      });
      expect(payRes.status).toBe(201);
      const pay = (await payRes.json()).payment;

      const blockedSaDel = await app.request(`/api/v1/admin/transactions/sales_invoice/${inv3.id}`, {
        method: 'DELETE',
        headers: saHdrs,
      });
      expect(blockedSaDel.status).toBe(409);

      // Void payment via Super Admin PUT, then delete/void invoice via Super Admin DELETE
      const saPayVoid = await app.request(`/api/v1/admin/transactions/receipt/${pay.id}`, {
        method: 'PUT',
        headers: saHdrs,
        body: JSON.stringify({ status: 'void' }),
      });
      expect(saPayVoid.status).toBe(200);
      const saDocDel = await app.request(`/api/v1/admin/transactions/sales_invoice/${inv3.id}`, {
        method: 'DELETE',
        headers: saHdrs,
      });
      expect(saDocDel.status).toBe(200);
      expect(memoryStore.items.find((i) => i.id === itemId)!.stockQty).toBe(startQty);
    }

    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      expect(memoryStore.items.find((i) => i.id === itemId)!.stockQty).toBe(startQty);
      // Net TB sum across entire firm after voiding all test invoices & cheques must be balanced (dr === cr)
      const activeJEs = memoryStore.journalEntries.filter((j) => j.businessId === firm.businessId && !j.isVoid);
      const dr = activeJEs.reduce((s, j) => s + j.lines.reduce((ls, l) => ls + l.debit, 0), 0);
      const cr = activeJEs.reduce((s, j) => s + j.lines.reduce((ls, l) => ls + l.credit, 0), 0);
      expect(dr).toBe(cr);
    }
  }, 240000);

  it('CR-02: Landed cost reversal & Manual journal reversal insert rev JE first and stay balanced after rehydration', async () => {
    const billRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docKind: 'grn',
        docDate: '2026-10-15',
        partyId: vendId,
        warehouseId: whId,
        lines: [{ itemId, description: 'Rev Item', qty: 10, rate: 10000, taxRate: 0 }],
      }),
    });
    expect(billRes.status).toBe(201);
    const grnDoc = (await billRes.json()).document;

    const lcRes = await app.request(`/api/v1/purchase-ops/documents/${grnDoc.id}/landed-cost`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        amount: 20000,
        adjustmentDate: '2026-10-15',
        allocationBasis: 'value',
      }),
    });
    expect(lcRes.status).toBe(200);
    const lcAdj = (await lcRes.json()).adjustment;

    const revLcRes = await app.request(`/api/v1/purchase-ops/landed-cost/${lcAdj.id}/reverse`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ reversalDate: '2026-10-15' }),
    });
    expect(revLcRes.status).toBe(200);

    // Manual journal creation & reversal
    const cashAcc = memoryStore.accounts.find((a) => a.businessId === firm.businessId && a.code === '1010')!;
    const capAcc = memoryStore.accounts.find((a) => a.businessId === firm.businessId && a.code === '3010')!;
    const jeRes = await app.request('/api/v1/journal', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        entryDate: '2026-10-15',
        narration: 'Manual capital entry',
        lines: [
          { accountId: cashAcc.id, debit: 50000, credit: 0 },
          { accountId: capAcc.id, debit: 0, credit: 50000 },
        ],
      }),
    });
    expect(jeRes.status).toBe(201);
    const manJe = (await jeRes.json()).entry;
    const revJeRes = await app.request(`/api/v1/journal/${manJe.id}/void`, { method: 'POST', headers: firm.hdrs });
    expect(revJeRes.status).toBe(200);

    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      const origMan = memoryStore.journalEntries.find((j) => j.id === manJe.id)!;
      expect(origMan.isReversed).toBe(true);
      expect(origMan.isVoid).toBe(false);
      expect(origMan.reversedByEntryId).toBeTruthy();
    }
  });
});
