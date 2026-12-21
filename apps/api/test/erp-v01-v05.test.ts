import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';
import { signJwt, getJwtSecret } from '../src/jwt';
import {
  upsertBusinessRel,
  upsertUserRel,
  upsertAccountRel,
  upsertPartyRel,
  upsertWarehouseRel,
  upsertItemRel,
  upsertItemWarehouseStockRel,
} from '../src/db-relational';
import { MENU_KEYS } from '@bizledger/shared';

const rawDbUrl = process.env.DATABASE_URL || '';
const isSafeDevDb =
  rawDbUrl.length > 0 &&
  rawDbUrl.includes('ep-still-base-be03gl5x') &&
  !rawDbUrl.includes('ep-flat-term-betxfq9o');

describe.skipIf(!isSafeDevDb)('ERP-V01..V05 Permanent Fix End-to-End Live PostgreSQL Suite (dev-v4-hardening)', () => {
  let pool: Pool;
  const bizId = crypto.randomUUID();
  const whMainId = crypto.randomUUID();
  const whSecId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const superAdminId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const vendorId = crypto.randomUUID();
  let ownerToken = '';
  let superToken = '';

  const allPerms = Object.fromEntries(
    MENU_KEYS.map((k) => [k, { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true }])
  );

  const authHeaders = (token: string) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'x-business-id': bizId,
  });

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'erp-v01-v05-test-secret-min-32-chars!!';
    pool = new Pool({ connectionString: rawDbUrl });
    await memoryStore.hydrateFromDatabase(rawDbUrl);

    const biz: any = {
      id: bizId,
      name: `V-Test-${bizId.slice(0, 8)}`,
      stateCode: '32',
      gstRegistered: true,
      gstin: '32AAAAA0000A1Z5',
      fyStartMonth: 4,
      settings: { allowNegativeStock: false },
      status: 'active',
    };
    const whMain: any = { id: whMainId, businessId: bizId, name: 'Main WH', code: 'MAIN', isDefault: true, isActive: true };
    const whSec: any = { id: whSecId, businessId: bizId, name: 'Secondary WH', code: 'SEC', isDefault: false, isActive: true };
    const pwHash = await hashPassword('Test@12345');
    const owner: any = {
      id: ownerId,
      businessId: bizId,
      name: 'V Owner',
      username: `v_own_${bizId.slice(0, 6)}`,
      email: `v_own_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: allPerms,
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'V Super',
      username: `v_sa_${bizId.slice(0, 6)}`,
      email: `v_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: allPerms,
    };
    const accs = [
      { id: crypto.randomUUID(), businessId: bizId, code: '1010', name: 'Cash', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1020', name: 'Bank', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1030', name: 'AR', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1040', name: 'Cheques in Hand', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1050', name: 'Input CGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1051', name: 'Input SGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1052', name: 'Input IGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1060', name: 'Inventory', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1090', name: 'GRN Accrual', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2010', name: 'AP', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2030', name: 'Output CGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2031', name: 'Output SGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2032', name: 'Output IGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '4010', name: 'Sales', type: 'income', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5010', name: 'Purchases', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5050', name: 'Round Off', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5060', name: 'COGS', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5070', name: 'Inventory Adjustment', type: 'expense', isSystem: true, isActive: true },
    ];
    const parties = [
      { id: customerId, businessId: bizId, kind: 'customer', name: 'V Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'V Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
    ];

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertBusinessRel(c, biz);
      await upsertWarehouseRel(c, whMain);
      await upsertWarehouseRel(c, whSec);
      await upsertUserRel(c, owner);
      await upsertUserRel(c, superAdmin);
      for (const a of accs) await upsertAccountRel(c, a as any);
      for (const p of parties) await upsertPartyRel(c, p as any);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }

    memoryStore.businesses.push(biz);
    memoryStore.warehouses.push(whMain, whSec);
    memoryStore.users.push(owner, superAdmin);
    memoryStore.accounts.push(...(accs as any));
    memoryStore.parties.push(...(parties as any));
    ownerToken = await signJwt({ sub: ownerId, businessId: bizId, role: 'owner' }, getJwtSecret(), 3600);
    superToken = await signJwt({ sub: superAdminId, businessId: bizId, role: 'super_admin' }, getJwtSecret(), 3600);
  }, 120000);

  afterAll(async () => {
    const c = await pool.connect();
    try {
      await c.query(`DELETE FROM purchase_cost_allocations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_movements WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM item_warehouse_stock WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_entries WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM items WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM parties WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`UPDATE accounts SET parent_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM accounts WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM users WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM warehouses WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM businesses WHERE id = $1`, [bizId]).catch(() => {});
    } finally {
      c.release();
    }
    await pool.end();
  }, 30000);

  async function seedItem(name: string, sku: string, purchasePrice: number, salePrice: number) {
    const id = crypto.randomUUID();
    const item: any = {
      id,
      businessId: bizId,
      name,
      sku,
      unit: 'PCS',
      hsnSac: '1001',
      gstRate: 0,
      purchasePrice,
      salePrice,
      avgCost: 0,
      stockQty: 0,
      trackStock: true,
      isActive: true,
      version: 1,
    };
    const c = await pool.connect();
    try {
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, { businessId: bizId, itemId: id, warehouseId: whMainId, qty: 0 });
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push({ businessId: bizId, itemId: id, warehouseId: whMainId, qty: 0 });
    return item;
  }

  async function postMultiDoc(
    docType: 'purchase_bill' | 'sales_invoice',
    partyId: string,
    linesInput: Array<{ item: any; qty: number; rate: number }>,
    docDate = '2026-04-10'
  ) {
    const lines = linesInput.map((l) => {
      const lt = Math.round(l.qty * l.rate);
      return {
        itemId: l.item.id,
        description: l.item.name,
        qty: l.qty,
        rate: l.rate,
        discount: 0,
        gstRate: 0,
        cgst: 0,
        sgst: 0,
        igst: 0,
        lineTotal: lt,
        unit: 'PCS',
      };
    });
    const total = lines.reduce((s, l) => s + l.lineTotal, 0);
    const res = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({
        docType,
        docDate,
        partyId,
        warehouseId: whMainId,
        placeOfSupply: '32',
        subtotal: total,
        taxTotal: 0,
        roundOff: 0,
        total,
        lines,
      }),
    });
    const json: any = await res.json();
    expect(res.status, JSON.stringify(json)).toBe(201);
    const postRes = await app.request(`/api/v1/documents/${json.document.id}/post`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({}),
    });
    const pJson: any = await postRes.json();
    expect(postRes.status, JSON.stringify(pJson)).toBe(200);
    return pJson.document;
  }

  async function editMultiDoc(
    docId: string,
    linesInput: Array<{ item: any; qty: number; rate: number }>,
    docDate = '2026-04-10'
  ) {
    const lines = linesInput.map((l) => {
      const lt = Math.round(l.qty * l.rate);
      return {
        itemId: l.item.id,
        description: l.item.name,
        qty: l.qty,
        rate: l.rate,
        discount: 0,
        gstRate: 0,
        cgst: 0,
        sgst: 0,
        igst: 0,
        lineTotal: lt,
        unit: 'PCS',
      };
    });
    const total = lines.reduce((s, l) => s + l.lineTotal, 0);
    return app.request(`/api/v1/documents/${docId}`, {
      method: 'PUT',
      headers: authHeaders(superToken),
      body: JSON.stringify({ docDate, subtotal: total, taxTotal: 0, roundOff: 0, total, lines }),
    });
  }

  async function dbBalance(accountCode: string) {
    const r = await pool.query(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::bigint AS net
       FROM journal_lines jl
       JOIN journal_entries j ON j.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
       WHERE j.business_id = $1 AND j.is_void = false AND a.code = $2`,
      [bizId, accountCode]
    );
    return Number(r.rows[0].net);
  }

  it('V-01 & V-02 live: Two sales (40, 50) cancelled in reverse order after rate edit => exact Inv=11,000, COGS=0 (no -500)', async () => {
    const item = await seedItem('V01 Item', `V01-${Date.now()}`, 10000, 15000);
    const invBefore = await dbBalance('1060');
    const cogsBefore = await dbBalance('5060');

    const pb = await postMultiDoc('purchase_bill', vendorId, [{ item, qty: 100, rate: 10000 }]);
    const s1 = await postMultiDoc('sales_invoice', customerId, [{ item, qty: 40, rate: 15000 }]);
    const s2 = await postMultiDoc('sales_invoice', customerId, [{ item, qty: 50, rate: 15000 }]);

    expect((await editMultiDoc(pb.id, [{ item, qty: 100, rate: 11000 }])).status).toBe(200);

    // Cancel second sale first
    expect((await app.request(`/api/v1/documents/${s2.id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' })).status).toBe(200);
    expect((await dbBalance('1060')) - invBefore).toBe(660000); // Rs 6,600
    expect((await dbBalance('5060')) - cogsBefore).toBe(440000); // Rs 4,400

    // Cancel first sale next — MUST NOT over-restore to Rs 11,500 / -Rs 500!
    expect((await app.request(`/api/v1/documents/${s1.id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' })).status).toBe(200);
    expect((await dbBalance('1060')) - invBefore).toBe(1100000); // Rs 11,000
    expect((await dbBalance('5060')) - cogsBefore).toBe(0); // Rs 0!
    const chk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [item.id]);
    expect(Number(chk.rows[0].stock_qty)).toBe(100);
    expect(Number(chk.rows[0].avg_cost)).toBe(11000);
  }, 240000);

  it('V-03 live: Two products (90% vs 10% sold) with equal Rs 10 price increase allocate Rs 900 / Rs 100 exactly', async () => {
    const itemA = await seedItem('V03-A', `V03A-${Date.now()}`, 10000, 15000);
    const itemB = await seedItem('V03-B', `V03B-${Date.now()}`, 10000, 15000);
    const invBefore = await dbBalance('1060');
    const cogsBefore = await dbBalance('5060');

    const pb = await postMultiDoc('purchase_bill', vendorId, [
      { item: itemA, qty: 100, rate: 10000 },
      { item: itemB, qty: 100, rate: 10000 },
    ]);
    const sale = await postMultiDoc('sales_invoice', customerId, [
      { item: itemA, qty: 90, rate: 15000 },
      { item: itemB, qty: 10, rate: 15000 },
    ]);

    expect(
      (
        await editMultiDoc(pb.id, [
          { item: itemA, qty: 100, rate: 11000 },
          { item: itemB, qty: 100, rate: 11000 },
        ])
      ).status
    ).toBe(200);

    // Verify durable allocation table has EXACTLY 90000 for A and 10000 for B
    const pca = await pool.query(
      `SELECT item_id, allocated_paise, expense_account_code FROM purchase_cost_allocations WHERE purchase_doc_id = $1`,
      [pb.id]
    );
    const byIt = Object.fromEntries(pca.rows.map((r: any) => [r.item_id, Number(r.allocated_paise)]));
    expect(byIt[itemA.id]).toBe(90000); // Rs 900
    expect(byIt[itemB.id]).toBe(10000); // Rs 100

    expect((await app.request(`/api/v1/documents/${sale.id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' })).status).toBe(200);
    expect((await dbBalance('1060')) - invBefore).toBe(2200000);
    expect((await dbBalance('5060')) - cogsBefore).toBe(0);
    expect(Number((await pool.query(`SELECT avg_cost FROM items WHERE id = $1`, [itemA.id])).rows[0].avg_cost)).toBe(11000);
    expect(Number((await pool.query(`SELECT avg_cost FROM items WHERE id = $1`, [itemB.id])).rows[0].avg_cost)).toBe(11000);
  }, 240000);

  it('V-05 live: Edit sales invoice qty (90->80) after purchase correction restores exact Rs 110 avg_cost, Inv=2,200, COGS=8,800', async () => {
    const item = await seedItem('V05 Item', `V05-${Date.now()}`, 10000, 15000);
    const invBefore = await dbBalance('1060');
    const cogsBefore = await dbBalance('5060');

    const pb = await postMultiDoc('purchase_bill', vendorId, [{ item, qty: 100, rate: 10000 }]);
    const sale = await postMultiDoc('sales_invoice', customerId, [{ item, qty: 90, rate: 15000 }]);
    expect((await editMultiDoc(pb.id, [{ item, qty: 100, rate: 11000 }])).status).toBe(200);

    // Edit posted sales invoice from qty 90 -> qty 80
    expect((await editMultiDoc(sale.id, [{ item, qty: 80, rate: 15000 }])).status).toBe(200);

    const chk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [item.id]);
    expect(Number(chk.rows[0].stock_qty)).toBe(20);
    expect(Number(chk.rows[0].avg_cost)).toBe(11000); // Rs 110
    expect((await dbBalance('1060')) - invBefore).toBe(220000); // Rs 2,200
    expect((await dbBalance('5060')) - cogsBefore).toBe(880000); // Rs 8,800
  }, 240000);

  it('V-06 live: Negative adjustment on empty secondary warehouse is rejected with 400 INSUFFICIENT_STOCK', async () => {
    const item = await seedItem('V06 Item', `V06-${Date.now()}`, 10000, 15000);
    await postMultiDoc('purchase_bill', vendorId, [{ item, qty: 100, rate: 10000 }]);

    const adjRes = await app.request(`/api/v1/items/${item.id}/adjust-stock`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ qtyDelta: -10, warehouseId: whSecId, notes: 'V06 empty sec wh' }),
    });
    const aj: any = await adjRes.json();
    expect(adjRes.status).toBe(400);
    expect(aj?.error?.code).toBe('INSUFFICIENT_STOCK');
  }, 120000);

  it('V-08 live: Damaged stock (20 units) followed by purchase correction (100->110) posts Rs 200 to 5070, Rs 0 to 5060', async () => {
    const item = await seedItem('V08 Item', `V08-${Date.now()}`, 10000, 15000);
    const invBefore = await dbBalance('1060');
    const cogsBefore = await dbBalance('5060');
    const adjBefore = await dbBalance('5070');

    const pb = await postMultiDoc('purchase_bill', vendorId, [{ item, qty: 100, rate: 10000 }]);
    const adjRes = await app.request(`/api/v1/items/${item.id}/adjust-stock`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ qtyDelta: -20, warehouseId: whMainId, notes: 'V08 damage' }),
    });
    expect(adjRes.status).toBe(201);

    expect((await editMultiDoc(pb.id, [{ item, qty: 100, rate: 11000 }])).status).toBe(200);

    expect((await dbBalance('1060')) - invBefore).toBe(880000); // Rs 8,800
    expect((await dbBalance('5070')) - adjBefore).toBe(220000); // Rs 2,200 shrinkage!
    expect((await dbBalance('5060')) - cogsBefore).toBe(0); // Rs 0 COGS!
  }, 180000);
});
