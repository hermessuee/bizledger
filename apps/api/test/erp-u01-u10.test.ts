import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';
import { signJwt, getJwtSecret } from '../src/jwt';
import { computeSaleAttributableCogsAdjustment } from '../src/domain-services';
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

describe('ERP-U01..U04 Pure Per-Sale Variance Allocation (No DB)', () => {
  it('U-01: allocates partial variance strictly to matching sale document', () => {
    const res = computeSaleAttributableCogsAdjustment({
      billCogsNet: 90000, // Rs 900 across 90 sold units (40 + 50)
      billQtyAtPurchase: 100,
      billDocId: 'bill-1',
      saleDocId: 'sale-1',
      movements: [
        { movementType: 'sale', qtyDelta: -40, documentId: 'sale-1' },
        { movementType: 'sale', qtyDelta: -50, documentId: 'sale-2' },
      ],
    });
    expect(res).toBe(40000); // Rs 400
  });

  it('U-02: supports negative price variance (downward correction)', () => {
    const res = computeSaleAttributableCogsAdjustment({
      billCogsNet: -90000,
      billQtyAtPurchase: 100,
      billDocId: 'bill-1',
      saleDocId: 'sale-1',
      movements: [
        { movementType: 'sale', qtyDelta: -40, documentId: 'sale-1' },
        { movementType: 'sale', qtyDelta: -50, documentId: 'sale-2' },
      ],
    });
    expect(res).toBe(-40000);
  });

  it('U-03: cancelling sale-2 then sale-1 restores exact remaining variance on sale-1', () => {
    const s2 = computeSaleAttributableCogsAdjustment({
      billCogsNet: 90000,
      billQtyAtPurchase: 100,
      billDocId: 'bill-1',
      saleDocId: 'sale-2',
      movements: [
        { movementType: 'sale', qtyDelta: -40, documentId: 'sale-1' },
        { movementType: 'sale', qtyDelta: -50, documentId: 'sale-2' },
      ],
    });
    expect(s2).toBe(50000);
    const s1 = computeSaleAttributableCogsAdjustment({
      billCogsNet: 90000 - s2,
      billQtyAtPurchase: 100,
      billDocId: 'bill-1',
      saleDocId: 'sale-1',
      movements: [
        { movementType: 'sale', qtyDelta: -40, documentId: 'sale-1' },
        { movementType: 'sale', qtyDelta: -50, documentId: 'sale-2' },
        { movementType: 'void_reversal', qtyDelta: 50, documentId: 'sale-2' },
      ],
    });
    expect(s1).toBe(40000);
  });

  it('U-04: returns 0 when sale has zero consumption or billCogsNet is 0', () => {
    expect(
      computeSaleAttributableCogsAdjustment({
        billCogsNet: 0,
        billQtyAtPurchase: 100,
        billDocId: 'bill-1',
        saleDocId: 'sale-1',
        movements: [{ movementType: 'sale', qtyDelta: -90, documentId: 'sale-1' }],
      })
    ).toBe(0);
    expect(
      computeSaleAttributableCogsAdjustment({
        billCogsNet: 90000,
        billQtyAtPurchase: 100,
        billDocId: 'bill-1',
        saleDocId: 'other-sale',
        movements: [{ movementType: 'sale', qtyDelta: -90, documentId: 'sale-1' }],
      })
    ).toBe(0);
  });
});

const rawDbUrl = process.env.DATABASE_URL || '';
const isSafeDevDb =
  rawDbUrl.length > 0 &&
  rawDbUrl.includes('ep-still-base-be03gl5x') &&
  !rawDbUrl.includes('ep-flat-term-betxfq9o');

describe.skipIf(!isSafeDevDb)('ERP-U05..U10 Live PostgreSQL Regression (dev-v4-hardening)', () => {
  let pool: Pool;
  const bizId = crypto.randomUUID();
  const whId = crypto.randomUUID();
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
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'erp-u01-u10-test-secret-min-32-chars!!';
    pool = new Pool({ connectionString: rawDbUrl });
    await memoryStore.hydrateFromDatabase(rawDbUrl);

    const biz: any = {
      id: bizId,
      name: `U-Test-${bizId.slice(0, 8)}`,
      stateCode: '32',
      gstRegistered: true,
      gstin: '32AAAAA0000A1Z5',
      fyStartMonth: 4,
      settings: { allowNegativeStock: false },
      status: 'active',
    };
    const wh: any = { id: whId, businessId: bizId, name: 'Main WH', code: 'MAIN', isDefault: true, isActive: true };
    const pwHash = await hashPassword('Test@12345');
    const owner: any = {
      id: ownerId,
      businessId: bizId,
      name: 'U Owner',
      username: `u_own_${bizId.slice(0, 6)}`,
      email: `u_own_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: allPerms,
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'U Super',
      username: `u_sa_${bizId.slice(0, 6)}`,
      email: `u_sa_${bizId.slice(0, 6)}@test.local`,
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
      { id: customerId, businessId: bizId, kind: 'customer', name: 'U Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'U Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
    ];

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertBusinessRel(c, biz);
      await upsertWarehouseRel(c, wh);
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
    memoryStore.warehouses.push(wh);
    memoryStore.users.push(owner, superAdmin);
    memoryStore.accounts.push(...(accs as any));
    memoryStore.parties.push(...(parties as any));
    ownerToken = await signJwt({ sub: ownerId, businessId: bizId, role: 'owner' }, getJwtSecret(), 3600);
    superToken = await signJwt({ sub: superAdminId, businessId: bizId, role: 'super_admin' }, getJwtSecret(), 3600);
  }, 120000);

  afterAll(async () => {
    const c = await pool.connect();
    try {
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
      await upsertItemWarehouseStockRel(c, { businessId: bizId, itemId: id, warehouseId: whId, qty: 0 });
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push({ businessId: bizId, itemId: id, warehouseId: whId, qty: 0 });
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
        warehouseId: whId,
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
      body: JSON.stringify({
        docDate,
        subtotal: total,
        taxTotal: 0,
        roundOff: 0,
        total,
        lines,
      }),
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

  it('U-05 live: Multi-item bill corrects ONLY Item A -> voiding multi-item sale does NOT contaminate Item B avg_cost', async () => {
    const itemA = await seedItem('U05-A', `U05A-${Date.now()}`, 10000, 15000);
    const itemB = await seedItem('U05-B', `U05B-${Date.now()}`, 5000, 8000);
    const pb = await postMultiDoc('purchase_bill', vendorId, [
      { item: itemA, qty: 100, rate: 10000 },
      { item: itemB, qty: 100, rate: 5000 },
    ]);
    const sale = await postMultiDoc('sales_invoice', customerId, [
      { item: itemA, qty: 90, rate: 15000 },
      { item: itemB, qty: 90, rate: 8000 },
    ]);

    const er = await editMultiDoc(pb.id, [
      { item: itemA, qty: 100, rate: 11000 }, // +1000 total (+100 inv, +900 COGS)
      { item: itemB, qty: 100, rate: 5000 }, // UNCHANGED!
    ]);
    expect(er.status).toBe(200);

    const vr = await app.request(`/api/v1/documents/${sale.id}/void`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({}),
    });
    expect(vr.status).toBe(200);

    const aChk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [itemA.id]);
    const bChk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [itemB.id]);
    expect(Number(aChk.rows[0].stock_qty)).toBe(100);
    expect(Number(aChk.rows[0].avg_cost)).toBe(11000); // Rs 110
    expect(Number(bChk.rows[0].stock_qty)).toBe(100);
    expect(Number(bChk.rows[0].avg_cost)).toBe(5000); // Rs 50 — NOT contaminated!
  }, 240000);

  it('U-08 & U-09 live: Negative manual stock adjustment uses authoritative locked DB avg_cost & blocks purchase void', async () => {
    const item = await seedItem('U08 Item', `U08-${Date.now()}`, 10000, 15000);
    const pb = await postMultiDoc('purchase_bill', vendorId, [{ item, qty: 20, rate: 10000 }]);

    // U-09: Update avg_cost directly in DB (simulating concurrent price update) while memoryStore holds stale 10000
    await pool.query(`UPDATE items SET avg_cost = 15000 WHERE id = $1`, [item.id]);
    const adjBefore5070 = await dbBalance('5070');

    const adjRes = await app.request(`/api/v1/items/${item.id}/adjust-stock`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ qtyDelta: -5, warehouseId: whId, notes: 'U08 shrinkage' }),
    });
    expect(adjRes.status).toBe(201);

    // 5 * Rs 150 = Rs 750 (75000 paise), NOT 5 * Rs 100 = Rs 500!
    expect(await dbBalance('5070') - adjBefore5070).toBe(75000);

    // U-08: Voiding purchase_bill after negative manual adjustment consumed 5 of 20 units must fail 409
    const vRes = await app.request(`/api/v1/documents/${pb.id}/void`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({}),
    });
    const vj: any = await vRes.json();
    expect(vRes.status).toBe(409);
    expect(vj?.error?.code).toBe('CONSUMED_PURCHASE_VOID_LOCKED');
  }, 180000);

  it('U-10 live: All journal entries balance and item stock matches warehouse sums', async () => {
    const jeBal = await pool.query(
      `SELECT COUNT(*)::int AS bad FROM (
         SELECT j.id FROM journal_entries j
         LEFT JOIN journal_lines jl ON jl.entry_id = j.id
         WHERE j.business_id = $1 AND j.is_void = false
         GROUP BY j.id
         HAVING COALESCE(SUM(jl.debit), 0) <> COALESCE(SUM(jl.credit), 0)
       ) x`,
      [bizId]
    );
    expect(jeBal.rows[0].bad).toBe(0);

    const whChk = await pool.query(
      `SELECT COUNT(*)::int AS bad FROM (
         SELECT i.id FROM items i
         LEFT JOIN item_warehouse_stock iws ON iws.item_id = i.id
         WHERE i.business_id = $1 AND i.track_stock = true
         GROUP BY i.id, i.stock_qty
         HAVING ABS(i.stock_qty - COALESCE(SUM(iws.qty), 0)) > 0.001
       ) x`,
      [bizId]
    );
    expect(whChk.rows[0].bad).toBe(0);
  }, 60000);
});
