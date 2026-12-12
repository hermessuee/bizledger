import { describe, it, expect, afterAll } from 'vitest';
import { app } from '../src/index';
import { MemoryStore, memoryStore } from '../src/store';

const DEV_DB_URL = process.env.DEV_PHASE1_DATABASE_URL;

describe.runIf(Boolean(DEV_DB_URL))('Live Neon PostgreSQL (dev-phase1) Relational Integration', () => {
  afterAll(async () => {
    await memoryStore.getPool()?.end().catch(() => {});
  });
  it('hydrates relational data, executes atomic persisted transactions, enforces concurrency, and survives fresh store reload', async () => {
    process.env.JWT_SECRET = 'phase1-dev-test-secret-key-at-least-32-chars!!';

    // 1. Hydrate singleton store directly from dev-phase1 Neon PostgreSQL
    const ok = await memoryStore.hydrateFromDatabase(DEV_DB_URL);
    expect(ok).toBe(true);
    expect(memoryStore.businesses.length).toBeGreaterThanOrEqual(2);
    expect(memoryStore.parties.length).toBeGreaterThan(0);

    // 2. Authenticate Super Admin against live DB hash
    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'anoopsue', password: 'hermes1*' }),
    });
    expect(loginRes.status).toBe(200);
    const { accessToken: saToken } = await loginRes.json();

    const targetBiz = memoryStore.businesses.find((b) => b.id !== '00000000-0000-0000-0000-000000000000')!;
    const bizHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${saToken}`,
      'X-Business-Id': targetBiz.id,
    };

    // 3. Create item in DB + verify persistence in a brand-new MemoryStore hydration
    const skuName = `SMOKE_TEST_SKU_${Date.now()}`;
    const itemRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: bizHeaders,
      body: JSON.stringify({ name: skuName, unit: 'KG', rlp: 12000, OpeningStockQty: 50 }),
    });
    expect(itemRes.status).toBe(201);
    const { item: createdItem } = await itemRes.json();

    const freshStore1 = new MemoryStore();
    try {
      await freshStore1.hydrateFromDatabase(DEV_DB_URL);
      const reloadedItem = freshStore1.items.find((i) => i.id === createdItem.id);
      expect(reloadedItem).toBeDefined();
      expect(reloadedItem?.stockQty).toBe(50);
    } finally {
      await freshStore1.getPool()?.end().catch(() => {});
    }

    // 4. Test atomic rollback: deliberately throw inside runAtomic and verify nothing changed in Postgres
    let threw = false;
    try {
      await memoryStore.runAtomic(async (client) => {
        if (client) {
          await client.query(`UPDATE items SET stock_qty = 99999 WHERE id = $1`, [createdItem.id]);
        }
        throw new Error('SIMULATED_TX_FAILURE');
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);

    const freshStore2 = new MemoryStore();
    try {
      await freshStore2.hydrateFromDatabase(DEV_DB_URL);
      expect(freshStore2.items.find((i) => i.id === createdItem.id)?.stockQty).toBe(50);
    } finally {
      await freshStore2.getPool()?.end().catch(() => {});
    }

    // 5. Optimistic concurrency check on DB-backed item
    const putOk = await app.request(`/api/v1/items/${createdItem.id}`, {
      method: 'PUT',
      headers: bizHeaders,
      body: JSON.stringify({ name: skuName, version: createdItem.version ?? 1 }),
    });
    expect(putOk.status).toBe(200);
    const nextVer = (await putOk.json()).item.version;

    const putStale = await app.request(`/api/v1/items/${createdItem.id}`, {
      method: 'PUT',
      headers: bizHeaders,
      body: JSON.stringify({ name: 'Stale', version: nextVer - 1 }),
    });
    expect(putStale.status).toBe(409);

    // 6. Verify DB-backed audit log pagination works directly against PostgreSQL
    const auditRes = await app.request('/api/v1/audit-log?limit=10&offset=0', {
      headers: { Authorization: `Bearer ${saToken}`, 'X-Business-Id': targetBiz.id },
    });
    expect(auditRes.status).toBe(200);
    const auditData = await auditRes.json();
    expect(auditData.total).toBeGreaterThan(0);
    expect(Array.isArray(auditData.logs)).toBe(true);

    // 7. Verify Phase 2 relational warehouse & party credit control persistence on dev-phase1
    const whRes = await app.request('/api/v1/warehouses', {
      headers: { Authorization: `Bearer ${saToken}`, 'X-Business-Id': targetBiz.id },
    });
    expect(whRes.status).toBe(200);
    const whData = await whRes.json();
    expect(Array.isArray(whData.warehouses)).toBe(true);
    expect(whData.warehouses.length).toBeGreaterThanOrEqual(1);

    // 8. Verify Enterprise Phases 2–7 relational persistence on dev-phase1 + reload cleanly
    const brRes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: bizHeaders,
      body: JSON.stringify({ code: `BR-LIVE-${Date.now().toString().slice(-4)}`, name: 'Live Smoke Branch' }),
    });
    expect(brRes.status).toBe(201);
    const createdBranchId = (await brRes.json()).branch.id;

    const ccRes = await app.request('/api/v1/finance-gst/cost-centres', {
      method: 'POST',
      headers: bizHeaders,
      body: JSON.stringify({ code: `CC-LIVE-${Date.now().toString().slice(-4)}`, name: 'Live Cost Centre' }),
    });
    expect(ccRes.status).toBe(201);
    const createdCcId = (await ccRes.json()).costCentre.id;

    const freshStore3 = new MemoryStore();
    try {
      await freshStore3.hydrateFromDatabase(DEV_DB_URL);
      expect(freshStore3.enterprise.branches.some((b) => b.id === createdBranchId)).toBe(true);
      expect(freshStore3.enterprise.costCentres.some((c) => c.id === createdCcId)).toBe(true);
    } finally {
      await freshStore3.getPool()?.end().catch(() => {});
    }

    // 9. Clean up the smoke-test branch, cost centre, and item cleanly from Postgres & memory
    await memoryStore.runAtomic(async (client) => {
      if (client) {
        await client.query(`DELETE FROM branches WHERE id = $1`, [createdBranchId]);
        await client.query(`DELETE FROM cost_centres WHERE id = $1`, [createdCcId]);
      }
    });
    const delItemRes = await app.request(`/api/v1/items/${createdItem.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${saToken}`, 'X-Business-Id': targetBiz.id },
    });
    expect(delItemRes.status).toBe(200);
  }, 240000);
});
