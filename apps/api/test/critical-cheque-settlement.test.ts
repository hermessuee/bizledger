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
      businessName: `CR07 ${tag} ${ts}`,
      stateCode: '32',
      ownerName: 'Settlement Owner',
      email: `cr07_${ts}@example.com`,
      username: `cr07_${tag}_${ts}`,
      password: 'Password@123',
    }),
  });
  expect(res.status).toBe(201);
  const data = await res.json();
  return {
    businessId: data.business.id as string,
    hdrs: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-Business-Id': data.business.id,
    } as Record<string, string>,
  };
}

describe('CR-07: Delivery Cheque Overcollection Block, Settlements, Bounce & Void Guards', () => {
  let firm: Awaited<ReturnType<typeof createFirm>>;
  let custId = '';
  let whId = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'codex-audit-secret-key-min-32-characters!!';
    if (DB_URL) await memoryStore.hydrateFromDatabase(DB_URL);
    firm = await createFirm('chq');
    whId = memoryStore.getDefaultWarehouse(firm.businessId).id;
    custId = (
      await (
        await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ kind: 'customer', name: 'CR07 Retailer' }),
        })
      ).json()
    ).party.id;
  }, 60000);

  async function postInvoice(amountPaise: number, docDate = '2026-10-15') {
    const r = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate,
        partyId: custId,
        warehouseId: whId,
        placeOfSupply: '32',
        subtotal: amountPaise,
        taxTotal: 0,
        roundOff: 0,
        total: amountPaise,
        autoPost: true,
        lines: [{ description: 'FMCG Goods', qty: 1, unit: 'BOX', rate: amountPaise, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: amountPaise }],
      }),
    });
    expect(r.status).toBe(201);
    return (await r.json()).document;
  }

  it('Full delivery cheque ₹10,000 -> blocks invoice void -> clears -> blocks repeat clear -> bounces post-clearance & restores AR', async () => {
    const inv = await postInvoice(1000000);
    const delRes = await app.request('/api/v1/distribution/deliveries', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        documentId: inv.id,
        collectedCheque: 1000000,
        chequeNo: `DL-FULL-${Date.now()}`,
        idempotencyKey: `del-full-${Date.now()}`,
      }),
    });
    expect(delRes.status).toBe(201);
    const chq = (await delRes.json()).cheque;
    expect(chq.status).toBe('pending');

    // Invoice void blocked while delivery cheque is pending
    const vBlocked1 = await app.request(`/api/v1/documents/${inv.id}/void`, { method: 'POST', headers: firm.hdrs, body: JSON.stringify({}) });
    expect(vBlocked1.status).toBe(409);

    // Clear cheque -> invoice paidAmount becomes 1000000
    const clrRes = await app.request(`/api/v1/cheques/${chq.id}/status`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ status: 'cleared' }),
    });
    expect(clrRes.status).toBe(200);
    expect(memoryStore.documents.find((d) => d.id === inv.id)!.paidAmount).toBe(1000000);

    // Repeat clear rejected 409
    const clrDup = await app.request(`/api/v1/cheques/${chq.id}/status`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ status: 'cleared' }),
    });
    expect(clrDup.status).toBe(409);

    // Invoice void STILL blocked after settled delivery cheque (CR-07 #9)
    const vBlocked2 = await app.request(`/api/v1/documents/${inv.id}/void`, { method: 'POST', headers: firm.hdrs, body: JSON.stringify({}) });
    expect(vBlocked2.status).toBe(409);

    // Bounce previously cleared cheque -> restores paidAmount = 0 and reopens AR
    const bncRes = await app.request(`/api/v1/cheques/${chq.id}/status`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ status: 'bounced', bounceReason: 'Payment stopped' }),
    });
    expect(bncRes.status).toBe(200);
    expect(memoryStore.documents.find((d) => d.id === inv.id)!.paidAmount).toBe(0);

    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      expect(memoryStore.documents.find((d) => d.id === inv.id)!.paidAmount).toBe(0);
      expect(memoryStore.cheques.find((c) => c.id === chq.id)!.status).toBe('bounced');
    }
  });

  it('Mixed Cash ₹3,000 + Cheque ₹7,000, concurrent overcollection blocked, & partial cheques reconcile cleanly', async () => {
    const inv = await postInvoice(1000000);
    const delMix = await app.request('/api/v1/distribution/deliveries', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        documentId: inv.id,
        collectionDate: '2026-10-16',
        collectedCash: 300000,
        collectedCheque: 700000,
        chequeNo: `MIX-${Date.now()}`,
        idempotencyKey: `del-mix-${Date.now()}`,
      }),
    });
    expect(delMix.status).toBe(201);
    const mixChq = (await delMix.json()).cheque;
    expect(memoryStore.documents.find((d) => d.id === inv.id)!.paidAmount).toBe(300000);

    // Payment receipt while ₹7,000 pending cheque covers remaining ₹7,000 MUST be rejected
    const recBlocked = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        kind: 'receipt',
        partyId: custId,
        payDate: '2026-10-16',
        mode: 'cash',
        amount: 200000,
        allocations: [{ documentId: inv.id, amount: 200000 }],
      }),
    });
    expect(recBlocked.status).toBeGreaterThanOrEqual(400);

    // Clear mixed cheque -> paidAmount becomes full 1000000
    expect((await app.request(`/api/v1/cheques/${mixChq.id}/status`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ status: 'cleared' }),
    })).status).toBe(200);
    expect(memoryStore.documents.find((d) => d.id === inv.id)!.paidAmount).toBe(1000000);

    // Concurrent two ₹7,000 delivery cheque collections against a fresh ₹10,000 invoice: one succeeds, one rejected!
    const inv2 = await postInvoice(1000000);
    const [d1, d2] = await Promise.all([
      app.request('/api/v1/distribution/deliveries', {
        method: 'POST',
        headers: firm.hdrs,
        body: JSON.stringify({
          documentId: inv2.id,
          collectedCheque: 700000,
          chequeNo: `CC1-${Date.now()}`,
          idempotencyKey: `cc1-${Date.now()}`,
        }),
      }),
      app.request('/api/v1/distribution/deliveries', {
        method: 'POST',
        headers: firm.hdrs,
        body: JSON.stringify({
          documentId: inv2.id,
          collectedCheque: 700000,
          chequeNo: `CC2-${Date.now()}`,
          idempotencyKey: `cc2-${Date.now()}`,
        }),
      }),
    ]);
    expect([d1.status, d2.status].sort()).toEqual([201, 400]);

    // Historical ageing on 2026-10-20 (after cash on 10-16, BEFORE cheque cleared today) shows 700000 pending
    const histAgeRes = await app.request('/api/v1/reports/ageing?kind=receivable&asOfDate=2026-10-20', { headers: firm.hdrs });
    expect(histAgeRes.status).toBe(200);
    const histAge = await histAgeRes.json();
    const histRow = histAge.documentRows.find((r: any) => r.documentId === inv.id);
    expect(histRow?.outstanding).toBe(700000);

    // Current ageing as of today (after cheque cleared) shows invoice fully settled
    const todayStr = new Date().toISOString().split('T')[0];
    const ageingRes = await app.request(`/api/v1/reports/ageing?kind=receivable&asOfDate=${todayStr}`, { headers: firm.hdrs });
    expect(ageingRes.status).toBe(200);
    const ageing = await ageingRes.json();
    expect(ageing.documentRows.find((r: any) => r.documentId === inv.id)).toBeUndefined();
  });
});
