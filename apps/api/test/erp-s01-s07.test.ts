import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';
import { signJwt, getJwtSecret } from '../src/jwt';
import { postFinancialDocumentTx } from '../src/domain-services';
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

describe.skipIf(!isSafeDevDb)('ERP-S01 to ERP-S07 Live PostgreSQL Regression (dev-v4-hardening)', () => {
  let pool: Pool;
  const bizId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const wh2Id = crypto.randomUUID();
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
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'erp-s01-s07-test-secret-min-32-chars!!';
    pool = new Pool({ connectionString: rawDbUrl });
    await memoryStore.hydrateFromDatabase(rawDbUrl);

    const biz: any = {
      id: bizId,
      name: `S-Test-${bizId.slice(0, 8)}`,
      stateCode: '32',
      gstRegistered: true,
      gstin: '32AAAAA0000A1Z5',
      fyStartMonth: 4,
      settings: { allowNegativeStock: false },
      status: 'active',
    };
    const wh: any = { id: whId, businessId: bizId, name: 'Main WH', code: 'MAIN', isDefault: true, isActive: true };
    const wh2: any = { id: wh2Id, businessId: bizId, name: 'Alt WH', code: 'ALT', isDefault: false, isActive: true };
    const pwHash = await hashPassword('Test@12345');
    const owner: any = {
      id: ownerId,
      businessId: bizId,
      name: 'S Owner',
      username: `s_own_${bizId.slice(0, 6)}`,
      email: `s_own_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: allPerms,
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'S Super',
      username: `s_sa_${bizId.slice(0, 6)}`,
      email: `s_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: allPerms,
    };
    const staff: any = {
      id: staffId,
      businessId: bizId,
      name: 'S Staff',
      username: `s_stf_${bizId.slice(0, 6)}`,
      email: `s_stf_${bizId.slice(0, 6)}@test.local`,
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
      { id: customerId, businessId: bizId, kind: 'customer', name: 'S Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'S Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
    ];

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertBusinessRel(c, biz);
      await upsertWarehouseRel(c, wh);
      await upsertWarehouseRel(c, wh2);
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
    memoryStore.warehouses.push(wh, wh2);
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

  async function createDraft(docType: 'purchase_bill' | 'sales_invoice', partyId: string, item: any, qty: number, rate: number, docDate = '2026-04-01') {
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
    return json.document;
  }

  async function postDoc(docType: 'purchase_bill' | 'sales_invoice', partyId: string, item: any, qty: number, rate: number, docDate = '2026-04-01') {
    const created = await createDraft(docType, partyId, item, qty, rate, docDate);
    const postRes = await app.request(`/api/v1/documents/${created.id}/post`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({}),
    });
    const pJson: any = await postRes.json();
    expect(postRes.status, JSON.stringify(pJson)).toBe(200);
    return pJson.document;
  }

  async function editRate(docId: string, item: any, qty: number, newRate: number, warehouseId = whId) {
    const total = Math.round(qty * newRate);
    return app.request(`/api/v1/documents/${docId}`, {
      method: 'PUT',
      headers: authHeaders(superToken),
      body: JSON.stringify({
        docDate: '2026-04-01',
        warehouseId,
        subtotal: total,
        taxTotal: 0,
        roundOff: 0,
        total,
        lines: [
          {
            itemId: item.id,
            description: item.name,
            qty,
            rate: newRate,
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

  function memBalance(accountCode: string) {
    const acc = memoryStore.accounts.find((a) => a.businessId === bizId && a.code === accountCode)!;
    let bal = 0;
    for (const j of memoryStore.journalEntries) {
      if (j.businessId !== bizId || j.isVoid) continue;
      for (const l of j.lines || []) {
        if (l.accountId === acc.id) bal += Number(l.debit || 0) - Number(l.credit || 0);
      }
    }
    return bal;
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

  it('S-T01, S-T04, S-T05 & S-T09 live: Repeated purchase corrections (100->110->120->100), single memory JE, and warehouse lock', async () => {
    const item = await seedItem('ST01S Item', `STS01-${Date.now()}`, 10000, 15000);
    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000, '2026-04-01');
    await postDoc('sales_invoice', customerId, item, 90, 15000, '2026-04-02');

    // S-T09: Changing warehouse during consumed purchase correction is rejected
    const whErrRes = await editRate(pb.id, item, 100, 11000, wh2Id);
    const whErrJson: any = await whErrRes.json();
    expect(whErrRes.status).toBe(409);
    expect(whErrJson?.error?.code).toBe('WAREHOUSE_LOCKED_CONSUMED_PURCHASE');

    // Correction 1: Rs 100 -> Rs 110
    const r1 = await editRate(pb.id, item, 100, 11000);
    expect(r1.status).toBe(200);
    const r1Json: any = await r1.json();
    // S-T01: EXACTLY 1 replacement journal entry in memoryStore (no duplicate!)
    const memHits1 = memoryStore.journalEntries.filter((j) => j.id === r1Json.document.entryId);
    expect(memHits1.length).toBe(1);
    expect(await dbBalance('1060')).toBe(110000);
    expect(await dbBalance('5060')).toBe(990000);
    expect(memBalance('1060')).toBe(110000);
    expect(memBalance('5060')).toBe(990000);

    // Correction 2 (S-T04): Rs 110 -> Rs 120
    const r2 = await editRate(pb.id, item, 100, 12000);
    expect(r2.status).toBe(200);
    expect(await dbBalance('1060')).toBe(120000); // Rs 1,200
    expect(await dbBalance('5060')).toBe(1080000); // Rs 10,800
    expect(memBalance('1060')).toBe(120000);
    expect(memBalance('5060')).toBe(1080000);

    // Correction 3 (S-T05): Rs 120 -> Rs 100
    const r3 = await editRate(pb.id, item, 100, 10000);
    expect(r3.status).toBe(200);
    expect(await dbBalance('1060')).toBe(100000); // Rs 1,000
    expect(await dbBalance('5060')).toBe(900000); // Rs 9,000
    expect(memBalance('1060')).toBe(100000);
    expect(memBalance('5060')).toBe(900000);
  }, 240000);

  it('S-T06 live: Complete sell-out then equal replenishment (100->sell 100->buy 100@200->edit 1st to 110) allocates 100% to COGS', async () => {
    const item = await seedItem('ST06S Item', `STS06-${Date.now()}`, 10000, 15000);
    const pb1 = await postDoc('purchase_bill', vendorId, item, 100, 10000, '2026-04-01');
    await postDoc('sales_invoice', customerId, item, 100, 15000, '2026-04-02');
    await postDoc('purchase_bill', vendorId, item, 100, 20000, '2026-04-03');

    const invBefore = await dbBalance('1060');
    const cogsBefore = await dbBalance('5060');
    const res = await editRate(pb1.id, item, 100, 11000);
    expect(res.status).toBe(200);

    expect(await dbBalance('1060')).toBe(invBefore); // No fake inventory inflation!
    expect(await dbBalance('5060')).toBe(cogsBefore + 100000); // Rs 1,000 variance to COGS
    const chk = await pool.query(`SELECT avg_cost FROM items WHERE id = $1`, [item.id]);
    expect(Number(chk.rows[0].avg_cost)).toBe(20000); // New stock keeps Rs 200 cost
  }, 180000);

  it('S-T11 & S-T12 live: Idempotency replay for sales reserve and GRN reverse enforces exact route policies', async () => {
    const restrictedPerms = {
      ...allPerms,
      sales_orders: { ...allPerms.sales_orders, canCreate: true, canEdit: false },
      inventory_ops: { ...allPerms.inventory_ops, canEdit: false },
      purchase_orders: { ...allPerms.purchase_orders, canCreate: true, canEdit: false, canDelete: false },
    };
    await pool.query(`UPDATE users SET permissions = $1::jsonb WHERE id = $2`, [JSON.stringify(restrictedPerms), staffId]);

    const soId = crypto.randomUUID();
    const grnId = crypto.randomUUID();
    const kRes = `st11-${crypto.randomUUID()}`;
    const kRev = `st12-${crypto.randomUUID()}`;
    const emptyBody = '{}';
    const hRes = crypto.createHash('sha256').update(`POST:/api/v1/sales-ops/documents/${soId}/reserve:${bizId}:${emptyBody}`).digest('hex');
    const hRev = crypto.createHash('sha256').update(`POST:/api/v1/purchase-ops/documents/${grnId}/reverse-grn:${bizId}:${emptyBody}`).digest('hex');

    await pool.query(
      `INSERT INTO idempotency_keys (business_id, idempotency_key, user_id, request_hash, status, tx_committed, method, path, status_code, response_body, updated_at)
       VALUES
         ($1, $2, $3, $4, 'completed', true, 'POST', $5, 200, '{"ok":true}'::jsonb, now()),
         ($1, $6, $3, $7, 'completed', true, 'POST', $8, 200, '{"ok":true}'::jsonb, now())`,
      [
        `${bizId}:${staffId}`,
        `POST:/api/v1/sales-ops/documents/${soId}/reserve:${kRes}`,
        staffId,
        hRes,
        `/api/v1/sales-ops/documents/${soId}/reserve`,
        `POST:/api/v1/purchase-ops/documents/${grnId}/reverse-grn:${kRev}`,
        hRev,
        `/api/v1/purchase-ops/documents/${grnId}/reverse-grn`,
      ]
    );

    const rRes = await app.request(`/api/v1/sales-ops/documents/${soId}/reserve`, {
      method: 'POST',
      headers: authHeaders(staffToken, { 'Idempotency-Key': kRes }),
      body: emptyBody,
    });
    expect(rRes.status).toBe(403);

    const rRev = await app.request(`/api/v1/purchase-ops/documents/${grnId}/reverse-grn`, {
      method: 'POST',
      headers: authHeaders(staffToken, { 'Idempotency-Key': kRev }),
      body: emptyBody,
    });
    expect(rRev.status).toBe(403);
  }, 60000);

  it('S-T13 live: Promoting draft with 0 DB document_lines throws 409 MISSING_DOCUMENT_LINES', async () => {
    const item = await seedItem('ST13S Item', `STS13-${Date.now()}`, 10000, 15000);
    const draft = await createDraft('sales_invoice', customerId, item, 1, 10000, '2026-04-02');
    const c = await pool.connect();
    try {
      await c.query(`DELETE FROM document_lines WHERE document_id = $1`, [draft.id]);
      await c.query('BEGIN');
      await expect(
        postFinancialDocumentTx({
          client: c,
          doc: { ...draft },
          user: { id: ownerId, role: 'owner' },
          onCommit: () => {},
        })
      ).rejects.toMatchObject({ status: 409, code: 'MISSING_DOCUMENT_LINES' });
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  }, 60000);
});
