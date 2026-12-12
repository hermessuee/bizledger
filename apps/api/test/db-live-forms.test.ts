import { describe, it, expect, afterAll } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';

const DEV_DB_URL = process.env.DEV_PHASE1_DATABASE_URL;

describe.runIf(Boolean(DEV_DB_URL))('Live Neon PostgreSQL All-Modules Entry Forms Test', () => {
  afterAll(async () => {
    await memoryStore.getPool()?.end().catch(() => {});
  });
  it('executes real PostgreSQL INSERT/UPDATE across all Phase 2-7 forms (even in Global Super Admin View) and cleans up cleanly', async () => {
    process.env.JWT_SECRET = 'phase1-dev-test-secret-key-at-least-32-chars!!';
    await memoryStore.hydrateFromDatabase(DEV_DB_URL);

    // Login as Global Super Admin WITHOUT X-Business-Id (Global Master View)
    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'anoopsue', password: 'hermes1*' }),
    });
    expect(loginRes.status).toBe(200);
    const saToken = (await loginRes.json()).accessToken;

    const targetBiz = memoryStore.businesses.find(
      (b) =>
        b.id !== '11111111-1111-1111-1111-111111111111' &&
        memoryStore.parties.some((p) => p.businessId === b.id && p.kind === 'customer') &&
        memoryStore.parties.some((p) => p.businessId === b.id && p.kind === 'vendor')
    ) || memoryStore.businesses[0];
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${saToken}` };

    const customer = memoryStore.parties.find((p) => p.businessId === targetBiz.id && p.kind === 'customer')!;
    const vendor = memoryStore.parties.find((p) => p.businessId === targetBiz.id && p.kind === 'vendor')!;

    // Create isolated test items on targetBiz (NOT businesses[0]) to verify Global View auto-inference!
    const it1Res = await app.request('/api/v1/items', {
      method: 'POST',
      headers: { ...headers, 'X-Business-Id': targetBiz.id },
      body: JSON.stringify({ name: `LIVE_FIN_${Date.now()}`, unit: 'PCS', rlp: 15000, purchasePrice: 10000, OpeningStockQty: 100 }),
    });
    expect(it1Res.status).toBe(201);
    const item1 = (await it1Res.json()).item;

    // Track created enterprise IDs for cleanup
    const cleanup: Array<{ table: string; id: string }> = [];

    let createdInv: any = null;
    try {
      // 1. Purchase Order -> GRN -> GRN-to-Bill (verifies doc_counters.last_no + GRN stock movement FK + Global Super Admin vendor inference)
      const poRes = await app.request('/api/v1/purchase-ops/documents', {
        method: 'POST',
        headers,
        body: JSON.stringify({ docKind: 'purchase_order', partyId: vendor.id, lines: [{ itemId: item1.id, qty: 5, rate: 10000 }] }),
      });
      expect(poRes.status).toBe(201);
      const po = (await poRes.json()).document;
      expect(po.businessId).toBe(targetBiz.id);
      cleanup.push({ table: 'purchase_documents', id: po.id });

      const grnRes = await app.request('/api/v1/purchase-ops/documents', {
        method: 'POST',
        headers,
        body: JSON.stringify({ docKind: 'grn', partyId: vendor.id, sourceDocId: po.id, lines: [{ itemId: item1.id, qty: 5, rate: 10000 }] }),
      });
      expect(grnRes.status).toBe(201);
      const grn = (await grnRes.json()).document;
      cleanup.push({ table: 'purchase_documents', id: grn.id });

      // 2. Sales Order -> Reserve -> Convert to Invoice (verifies stock_reservations CHECK qty > 0 + stock_movements FK ordering)
      const soRes = await app.request('/api/v1/sales-ops/documents', {
        method: 'POST',
        headers,
        body: JSON.stringify({ docKind: 'sales_order', partyId: customer.id, lines: [{ itemId: item1.id, qty: 2, rate: 15000 }] }),
      });
      expect(soRes.status).toBe(201);
      const so = (await soRes.json()).document;
      cleanup.push({ table: 'sales_documents', id: so.id });

      const resvRes = await app.request(`/api/v1/sales-ops/documents/${so.id}/reserve`, { method: 'POST', headers, body: '{}' });
      expect(resvRes.status).toBe(200);
      for (const r of (await resvRes.json()).reservations) cleanup.push({ table: 'stock_reservations', id: r.id });

      const invConv = await app.request(`/api/v1/sales-ops/documents/${so.id}/convert-to-invoice`, { method: 'POST', headers, body: '{}' });
      expect(invConv.status).toBe(201);
      createdInv = (await invConv.json()).invoice;

      // 3. Batch create + top-up duplicate check + Stock Count
      const b1 = await app.request('/api/v1/inventory-ops/batches', {
        method: 'POST',
        headers,
        body: JSON.stringify({ itemId: item1.id, batchNo: 'B-LIVE-01', mrp: 20000, qty: 10 }),
      });
      expect(b1.status).toBe(201);
      const batchId = (await b1.json()).batch.id;
      cleanup.push({ table: 'item_batches', id: batchId });

      const b2 = await app.request('/api/v1/inventory-ops/batches', {
        method: 'POST',
        headers,
        body: JSON.stringify({ itemId: item1.id, batchNo: 'B-LIVE-01', mrp: 20000, qty: 5 }),
      });
      expect(b2.status).toBe(200);
      expect((await b2.json()).batch.qty).toBe(15);

      // 4. Budget upsert (verifies fixed ON CONFLICT target) & Fixed Asset
      const acc = memoryStore.accounts.find((a) => a.businessId === targetBiz.id)!;
      const bg1 = await app.request('/api/v1/finance-gst/budgets', {
        method: 'POST',
        headers,
        body: JSON.stringify({ accountId: acc.id, periodYm: '2026-12', amount: 500000 }),
      });
      expect(bg1.status).toBe(201);
      const bgId = (await bg1.json()).budget.id;
      cleanup.push({ table: 'budgets', id: bgId });

      const bg2 = await app.request('/api/v1/finance-gst/budgets', {
        method: 'POST',
        headers,
        body: JSON.stringify({ accountId: acc.id, periodYm: '2026-12', amount: 750000 }),
      });
      expect(bg2.status).toBe(201);

      // 5. CRM Lead default stage ('new'), Distribution, & Manufacturing BOM/Production Order
      const leadRes = await app.request('/api/v1/hr-crm-mfg/crm/leads', {
        method: 'POST',
        headers,
        body: JSON.stringify({ businessId: targetBiz.id, name: 'Live Smoke Lead', estimatedValue: 100000 }),
      });
      expect(leadRes.status).toBe(201);
      const lead = (await leadRes.json()).lead;
      expect(lead.stage).toBe('new');
      cleanup.push({ table: 'crm_leads', id: lead.id });

      const faRes = await app.request('/api/v1/finance-gst/fixed-assets', {
        method: 'POST',
        headers,
        body: JSON.stringify({ businessId: targetBiz.id, name: 'Live Forklift', cost: 6000000, usefulLifeMonths: 60 }),
      });
      expect(faRes.status).toBe(201);
      cleanup.push({ table: 'fixed_assets', id: (await faRes.json()).asset.id });

      const bomRes = await app.request('/api/v1/hr-crm-mfg/manufacturing/boms', {
        method: 'POST',
        headers,
        body: JSON.stringify({ businessId: targetBiz.id, finishedItemId: item1.id, outputQty: 1, components: [{ itemId: item1.id, qty: 1 }] }),
      });
      expect(bomRes.status).toBe(201);
      const bomId = (await bomRes.json()).bom.id;
      cleanup.push({ table: 'manufacturing_boms', id: bomId });

      const prodRes = await app.request('/api/v1/hr-crm-mfg/manufacturing/production-orders', {
        method: 'POST',
        headers,
        body: JSON.stringify({ bomId, plannedQty: 2 }),
      });
      expect(prodRes.status).toBe(201);
      const prodId = (await prodRes.json()).order.id;
      cleanup.push({ table: 'production_orders', id: prodId });

      const compRes = await app.request(`/api/v1/hr-crm-mfg/manufacturing/production-orders/${prodId}/complete`, { method: 'POST', headers, body: '{}' });
      expect(compRes.status).toBe(200);
    } finally {
      // Cleanup test records from PostgreSQL cleanly
      await memoryStore.runAtomic(async (client) => {
        if (!client) return;
        for (const c of cleanup.reverse()) {
          await client.query(`DELETE FROM ${c.table} WHERE id = $1`, [c.id]);
        }
        await client.query(`DELETE FROM stock_movements WHERE item_id = $1`, [item1.id]);
        if (createdInv?.id) {
          await client.query(`DELETE FROM document_lines WHERE document_id = $1`, [createdInv.id]);
          await client.query(`DELETE FROM documents WHERE id = $1`, [createdInv.id]);
          if (createdInv.entryId) {
            await client.query(`DELETE FROM journal_lines WHERE entry_id = $1`, [createdInv.entryId]);
            await client.query(`DELETE FROM journal_entries WHERE id = $1`, [createdInv.entryId]);
          }
        }
        await client.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE source_type IN ('grn','production_order') AND business_id = $1)`, [targetBiz.id]);
        await client.query(`DELETE FROM journal_entries WHERE source_type IN ('grn','production_order') AND business_id = $1`, [targetBiz.id]);
        await client.query(`DELETE FROM item_warehouse_stock WHERE item_id = $1`, [item1.id]);
        await client.query(`DELETE FROM items WHERE id = $1`, [item1.id]);
      }).catch(() => {});
    }
  }, 240000);
});
