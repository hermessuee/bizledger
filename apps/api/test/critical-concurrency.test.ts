import { describe, it, expect, beforeAll } from 'vitest';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';

const DB_URL = process.env.DEV_PHASE1_DATABASE_URL || process.env.DEV_V3_DATABASE_URL || process.env.DATABASE_URL || '';

async function createFirm(tag: string) {
  const ts = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const res = await app.request('/api/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      businessName: `CR06 ${tag} ${ts}`,
      stateCode: '32',
      ownerName: 'Concurrency Owner',
      email: `cr06_${ts}@example.com`,
      username: `cr06_${tag}_${ts}`,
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

describe('CR-06: Concurrency, Rollback Isolation, Revision Gap & Idempotency Safety', () => {
  let firm: Awaited<ReturnType<typeof createFirm>>;
  let custId = '';
  let vendId = '';
  let whId = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'codex-audit-secret-key-min-32-characters!!';
    if (DB_URL) await memoryStore.hydrateFromDatabase(DB_URL);
    firm = await createFirm('conc');
    whId = memoryStore.getDefaultWarehouse(firm.businessId).id;

    custId = (
      await (
        await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ kind: 'customer', name: 'Conc Cust' }),
        })
      ).json()
    ).party.id;

    vendId = (
      await (
        await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ kind: 'vendor', name: 'Conc Vend' }),
        })
      ).json()
    ).party.id;
  }, 60000);

  it('Concurrent limited-stock sales: one succeeds, one fails cleanly; DB rehydration matches', async () => {
    const item = (
      await (
        await app.request('/api/v1/items', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({
            name: 'Limited Item',
            unit: 'PCS',
            salePrice: 10000,
            purchasePrice: 5000,
            gstRate: 0,
            trackStock: true,
            stockQty: 10,
          }),
        })
      ).json()
    ).item;

    const makeSale = (docNo: string) =>
      app.request('/api/v1/documents', {
        method: 'POST',
        headers: firm.hdrs,
        body: JSON.stringify({
          docType: 'sales_invoice',
          docNo,
          docDate: '2026-10-15',
          partyId: custId,
          warehouseId: whId,
          placeOfSupply: '32',
          subtotal: 70000,
          taxTotal: 0,
          roundOff: 0,
          total: 70000,
          autoPost: true,
          lines: [
            { itemId: item.id, description: 'Limited Item', qty: 7, unit: 'PCS', rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 70000 },
          ],
        }),
      });

    const [r1, r2] = await Promise.all([makeSale(`CONC-S1-${Date.now()}`), makeSale(`CONC-S2-${Date.now()}`)]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 400]);
    expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(3);

    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(3);
    }
  });

  it('Failed transaction alongside successful transaction does not truncate or lose committed entries', async () => {
    const item = (
      await (
        await app.request('/api/v1/items', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({
            name: 'Parallel Rollback Item',
            unit: 'PCS',
            salePrice: 10000,
            purchasePrice: 5000,
            gstRate: 0,
            trackStock: true,
            stockQty: 20,
          }),
        })
      ).json()
    ).item;

    const okSale = app.request('/api/v1/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docNo: `PAR-OK-${Date.now()}`,
        docDate: '2026-10-15',
        partyId: custId,
        warehouseId: whId,
        placeOfSupply: '32',
        subtotal: 50000,
        taxTotal: 0,
        roundOff: 0,
        total: 50000,
        autoPost: true,
        lines: [{ itemId: item.id, description: 'Parallel Rollback Item', qty: 5, unit: 'PCS', rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 50000 }],
      }),
    });

    const badSale = app.request('/api/v1/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docNo: `PAR-FAIL-${Date.now()}`,
        docDate: '2026-10-15',
        partyId: custId,
        warehouseId: whId,
        placeOfSupply: '32',
        subtotal: 250000,
        taxTotal: 0,
        roundOff: 0,
        total: 250000,
        autoPost: true,
        lines: [{ itemId: item.id, description: 'Parallel Rollback Item', qty: 25, unit: 'PCS', rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 250000 }],
      }),
    });

    const [resOk, resBad] = await Promise.all([okSale, badSale]);
    expect(resOk.status).toBe(201);
    expect(resBad.status).toBe(400);
    const okDoc = (await resOk.json()).document;
    expect(memoryStore.documents.some((d) => d.id === okDoc.id)).toBe(true);
    expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(15);

    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      expect(memoryStore.documents.some((d) => d.id === okDoc.id)).toBe(true);
      expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(15);
    }
  });

  it('Idempotency key hashes query string + company scope & reuses safe cached response only cleanly', async () => {
    const key = `query-idem-${Date.now()}`;
    const bodyStr = JSON.stringify({ kind: 'customer', name: `Query Scoped ${Date.now()}` });

    const r1 = await app.request('/api/v1/parties?source=a', {
      method: 'POST',
      headers: { ...firm.hdrs, 'Idempotency-Key': key },
      body: bodyStr,
    });
    expect(r1.status).toBe(201);
    const d1 = await r1.json();

    // Same key & query replays identically
    const rReplay = await app.request('/api/v1/parties?source=a', {
      method: 'POST',
      headers: { ...firm.hdrs, 'Idempotency-Key': key },
      body: bodyStr,
    });
    expect(rReplay.status).toBe(201);
    expect((await rReplay.json()).party.id).toBe(d1.party.id);

    // Same key & body but DIFFERENT query string must fail 409 mismatch
    const rDiffQuery = await app.request('/api/v1/parties?source=b', {
      method: 'POST',
      headers: { ...firm.hdrs, 'Idempotency-Key': key },
      body: bodyStr,
    });
    expect(rDiffQuery.status).toBe(409);
  });

  if (DB_URL) {
    it('Multi-instance DB revision jump forces re-sync instead of blindly adopting unhydrated revision', async () => {
      const pool = new Pool({ connectionString: DB_URL });
      try {
        const beforeRev = (memoryStore as any).lastRevision || 0;
        // Simulate another API instance bumping DB revision by inserting a party & incrementing store_sync_state directly in SQL
        const extPartyId = crypto.randomUUID();
        await pool.query(
          `INSERT INTO parties (id, business_id, kind, name, is_active, version) VALUES ($1, $2, 'customer', 'External Instance Party', true, 1)`,
          [extPartyId, firm.businessId]
        );
        await pool.query(`UPDATE store_sync_state SET revision = revision + 1 WHERE key = 'main'`);

        // Our instance executes a mutation via API — revision gap (> +1 or mismatched) triggers full hydrateFromDatabase
        const p2Res = await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ kind: 'customer', name: 'Local Trigger Party' }),
        });
        expect(p2Res.status).toBe(201);
        expect(memoryStore.parties.some((p) => p.id === extPartyId)).toBe(true);
        expect((memoryStore as any).lastRevision).toBeGreaterThan(beforeRev);
      } finally {
        await pool.end();
      }
    });
  }
});
