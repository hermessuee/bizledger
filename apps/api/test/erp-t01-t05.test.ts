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

describe.skipIf(!isSafeDevDb)('ERP-T01 to ERP-T05 Live PostgreSQL Regression (dev-v4-hardening)', () => {
  let pool: Pool;
  const bizId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const superAdminId = crypto.randomUUID();
  const staffId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const vendorId = crypto.randomUUID();
  let ownerToken = '';
  let superToken = '';
  let staffToken = '';

  const allPerms = Object.fromEntries(
    MENU_KEYS.map((k) => [k, { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true }])
  );

  const authHeaders = (token: string, extra?: Record<string, string>) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'x-business-id': bizId,
    ...(extra || {}),
  });

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'erp-t01-t05-test-secret-min-32-chars!!';
    pool = new Pool({ connectionString: rawDbUrl });
    await memoryStore.hydrateFromDatabase(rawDbUrl);

    const biz: any = {
      id: bizId,
      name: `T-Test-${bizId.slice(0, 8)}`,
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
      name: 'T Owner',
      username: `t_own_${bizId.slice(0, 6)}`,
      email: `t_own_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: allPerms,
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'T Super',
      username: `t_sa_${bizId.slice(0, 6)}`,
      email: `t_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: allPerms,
    };
    const staff: any = {
      id: staffId,
      businessId: bizId,
      name: 'T Staff',
      username: `t_stf_${bizId.slice(0, 6)}`,
      email: `t_stf_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'accountant',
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
    ];
    const parties = [
      { id: customerId, businessId: bizId, kind: 'customer', name: 'T Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'T Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
    ];

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertBusinessRel(c, biz);
      await upsertWarehouseRel(c, wh);
      await upsertUserRel(c, owner);
      await upsertUserRel(c, superAdmin);
      await upsertUserRel(c, staff);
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
    memoryStore.users.push(owner, superAdmin, staff);
    memoryStore.accounts.push(...(accs as any));
    memoryStore.parties.push(...(parties as any));
    ownerToken = await signJwt({ sub: ownerId, businessId: bizId, role: 'owner' }, getJwtSecret(), 3600);
    superToken = await signJwt({ sub: superAdminId, businessId: bizId, role: 'super_admin' }, getJwtSecret(), 3600);
    staffToken = await signJwt({ sub: staffId, businessId: bizId, role: 'accountant' }, getJwtSecret(), 3600);
  }, 120000);

  afterAll(async () => {
    const c = await pool.connect();
    try {
      await c.query(`DELETE FROM idempotency_keys WHERE business_id LIKE $1`, [`${bizId}:%`]).catch(() => {});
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

  async function postDoc(docType: 'purchase_bill' | 'sales_invoice', partyId: string, item: any, qty: number, rate: number, docDate = '2026-04-10') {
    const lineTotal = Math.round(qty * rate);
    const res = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({
        docType,
        docDate,
        partyId,
        warehouseId: whId,
        placeOfSupply: '32',
        subtotal: lineTotal,
        taxTotal: 0,
        roundOff: 0,
        total: lineTotal,
        lines: [
          {
            itemId: item.id,
            description: item.name,
            qty,
            rate,
            discount: 0,
            gstRate: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            lineTotal,
            unit: 'PCS',
          },
        ],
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

  async function editDoc(docId: string, item: any, qty: number, rate: number, docDate = '2026-04-10') {
    const total = Math.round(qty * rate);
    return app.request(`/api/v1/documents/${docId}`, {
      method: 'PUT',
      headers: authHeaders(superToken),
      body: JSON.stringify({
        docDate,
        subtotal: total,
        taxTotal: 0,
        roundOff: 0,
        total,
        lines: [
          {
            itemId: item.id,
            description: item.name,
            qty,
            rate,
            discount: 0,
            gstRate: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            lineTotal: total,
            unit: 'PCS',
          },
        ],
      }),
    });
  }

  async function dbBalance(accountCode: string, throughDate?: string) {
    const r = await pool.query(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::bigint AS net
       FROM journal_lines jl
       JOIN journal_entries j ON j.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
       WHERE j.business_id = $1 AND j.is_void = false AND a.code = $2
         ${throughDate ? 'AND j.entry_date <= $3' : ''}`,
      throughDate ? [bizId, accountCode, throughDate] : [bizId, accountCode]
    );
    return Number(r.rows[0].net);
  }

  it('T-01 & T-07 live: Purchase(Apr 10)->Sale(90)->Rate 110(Apr 10)->Void Sale restores Inv=Rs 11,000, COGS=0, and April AP=Rs 11,000', async () => {
    const item = await seedItem('T01 Item', `T01-${Date.now()}`, 10000, 15000);
    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000, '2026-04-10');
    const sale = await postDoc('sales_invoice', customerId, item, 90, 15000, '2026-04-12');

    const e1 = await editDoc(pb.id, item, 100, 11000, '2026-04-10');
    expect(e1.status).toBe(200);

    // T-07: April closing AP balance must be Rs 11,000 Cr (-1,100,000), NOT Rs 21,000 Cr
    expect(await dbBalance('2010', '2026-04-30')).toBe(-1100000);

    // T-01: Void sale restores full Rs 11,000 Inventory and 0 COGS
    const vRes = await app.request(`/api/v1/documents/${sale.id}/void`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({}),
    });
    expect(vRes.status).toBe(200);

    const itChk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [item.id]);
    expect(Number(itChk.rows[0].stock_qty)).toBe(100);
    expect(Number(itChk.rows[0].avg_cost)).toBe(11000);
    expect(await dbBalance('1060')).toBe(1100000); // Rs 11,000
    expect(await dbBalance('5060')).toBe(0); // Rs 0 residual COGS!
  }, 180000);

  it('T-03 live: Purchase A -> sell 100 -> Purchase B@200 -> void Purchase A rejected 409 CONSUMED_PURCHASE_VOID_LOCKED', async () => {
    const item = await seedItem('T03 Item', `T03-${Date.now()}`, 10000, 15000);
    const pbA = await postDoc('purchase_bill', vendorId, item, 100, 10000, '2026-04-10');
    await postDoc('sales_invoice', customerId, item, 100, 15000, '2026-04-11');
    await postDoc('purchase_bill', vendorId, item, 100, 20000, '2026-04-12');

    const vRes = await app.request(`/api/v1/documents/${pbA.id}/void`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({}),
    });
    const vj: any = await vRes.json();
    expect(vRes.status).toBe(409);
    expect(vj?.error?.code).toBe('CONSUMED_PURCHASE_VOID_LOCKED');

    const itChk = await pool.query(`SELECT stock_qty FROM items WHERE id = $1`, [item.id]);
    expect(Number(itChk.rows[0].stock_qty)).toBe(100);
  }, 180000);

  it('T-04 live: Repeated purchase qty edits (100->90->80->100) without any sale all succeed', async () => {
    const item = await seedItem('T04 Item', `T04-${Date.now()}`, 10000, 15000);
    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000, '2026-04-10');

    expect((await editDoc(pb.id, item, 90, 10000, '2026-04-10')).status).toBe(200);
    expect((await editDoc(pb.id, item, 80, 10000, '2026-04-10')).status).toBe(200);
    expect((await editDoc(pb.id, item, 100, 10000, '2026-04-10')).status).toBe(200);

    const itChk = await pool.query(`SELECT stock_qty FROM items WHERE id = $1`, [item.id]);
    expect(Number(itChk.rows[0].stock_qty)).toBe(100);
  }, 180000);

  it('T-06 live: Real /reverse-grn idempotency replay enforces exact edit||delete policy matrix', async () => {
    const grnId = crypto.randomUUID();
    const kRev = `t06-${crypto.randomUUID()}`;
    const emptyBody = '{}';
    const path = `/api/v1/purchase-ops/documents/${grnId}/reverse-grn`;
    const reqHash = crypto.createHash('sha256').update(`POST:${path}:${bizId}:${emptyBody}`).digest('hex');

    await pool.query(
      `INSERT INTO idempotency_keys (business_id, idempotency_key, user_id, request_hash, status, tx_committed, method, path, status_code, response_body, updated_at)
       VALUES ($1, $2, $3, $4, 'completed', true, 'POST', $5, 200, '{"ok":true}'::jsonb, now())`,
      [`${bizId}:${staffId}`, `POST:${path}:${kRev}`, staffId, reqHash, path]
    );

    const setPerms = async (edit: boolean, del: boolean, create: boolean) => {
      const p = {
        ...allPerms,
        purchase_orders: { ...allPerms.purchase_orders, canCreate: create, canEdit: edit, canDelete: del },
      };
      await pool.query(`UPDATE users SET permissions = $1::jsonb WHERE id = $2`, [JSON.stringify(p), staffId]);
    };

    const call = () =>
      app.request(path, { method: 'POST', headers: authHeaders(staffToken, { 'Idempotency-Key': kRev }), body: emptyBody });

    await setPerms(false, false, true);
    expect((await call()).status).toBe(403);
    await setPerms(false, false, false);
    expect((await call()).status).toBe(403);
    await setPerms(true, false, false);
    expect((await call()).status).toBe(200);
    await setPerms(false, true, false);
    expect((await call()).status).toBe(200);
  }, 60000);
});
