import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';
import { signJwt, getJwtSecret } from '../src/jwt';
import { computeReversedAvgCost, voidFinancialDocumentTx } from '../src/domain-services';
import {
  upsertBusinessRel,
  upsertUserRel,
  upsertAccountRel,
  upsertPartyRel,
  upsertWarehouseRel,
  upsertItemRel,
  upsertItemWarehouseStockRel,
  upsertDocumentRel,
  insertPaymentRel,
} from '../src/db-relational';
import { MENU_KEYS } from '@bizledger/shared';

describe('ST-01 Pure Weighted-Average Cost Reversal (No DB)', () => {
  it('ST-T01: voiding sale after higher-cost replenishment blends back exact original value (Rs 137.50)', () => {
    // 100 @ 100 -> Sell 40 @ 100 (4000) -> Buy 60 @ 200 (120 @ 150 = 18000) -> Void sale (+40 worth 4000)
    const nextAvg = computeReversedAvgCost({
      docType: 'sales_invoice',
      prevQty: 120,
      revDelta: 40,
      prevAvgCost: 15000,
      purchasePrice: 20000,
      exactRevVal: 400000,
    });
    expect(nextAvg).toBe(13750); // Rs 137.50 -> 160 * 137.50 = Rs 22,000
  });

  it('ST-T02: voiding sale after lower-cost replenishment blends back exact original value (Rs 162.50)', () => {
    // 100 @ 200 -> Sell 40 @ 200 (8000) -> Buy 60 @ 100 (120 @ 150 = 18000) -> Void sale (+40 worth 8000)
    const nextAvg = computeReversedAvgCost({
      docType: 'sales_invoice',
      prevQty: 120,
      revDelta: 40,
      prevAvgCost: 15000,
      purchasePrice: 10000,
      exactRevVal: 800000,
    });
    expect(nextAvg).toBe(16250); // Rs 162.50 -> 160 * 162.50 = Rs 26,000
  });

  it('ST-T03: complete sell-out then replenishment then void sale returns weighted average (Rs 133.33)', () => {
    // 100 @ 100 -> Sell 100 (10000) -> Buy 50 @ 200 (50 @ 200 = 10000) -> Void sale (+100 worth 10000)
    const nextAvg = computeReversedAvgCost({
      docType: 'sales_invoice',
      prevQty: 50,
      revDelta: 100,
      prevAvgCost: 20000,
      purchasePrice: 20000,
      exactRevVal: 1000000,
    });
    expect(nextAvg).toBe(13333);
  });

  it('ST-T04: reversing purchase bill subtracts exact purchase value from inventory', () => {
    // 10 @ 100 + 10 @ 200 = 20 @ 150 (3000) -> Void second purchase (-10 worth 2000)
    const nextAvg = computeReversedAvgCost({
      docType: 'purchase_bill',
      prevQty: 20,
      revDelta: -10,
      prevAvgCost: 15000,
      purchasePrice: 20000,
      exactRevVal: 200000,
    });
    expect(nextAvg).toBe(10000);
  });

  it('ST-T05: reversing sale when prevQty <= 0 safely returns restored movement unit cost', () => {
    const nextAvg = computeReversedAvgCost({
      docType: 'sales_invoice',
      prevQty: -10,
      revDelta: 40,
      prevAvgCost: 15000,
      purchasePrice: 12000,
      exactRevVal: 400000,
    });
    expect(nextAvg).toBe(10000);
  });
});

const rawDbUrl = process.env.DATABASE_URL || '';
const isSafeDevDb =
  rawDbUrl.length > 0 &&
  !rawDbUrl.includes('ep-flat-term-betxfq9o') &&
  !rawDbUrl.includes('br-purple-night-bep8owab');

describe.skipIf(!isSafeDevDb)('ST-01 to ST-08 Live PostgreSQL Regression (dev-v4-hardening)', () => {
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
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'st01-08-test-secret-key-min-32-chars!!';
    pool = new Pool({ connectionString: rawDbUrl });
    await memoryStore.hydrateFromDatabase(rawDbUrl);

    const biz: any = {
      id: bizId,
      name: `ST-Test-${bizId.slice(0, 8)}`,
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
      name: 'ST Owner',
      username: `st_own_${bizId.slice(0, 6)}`,
      email: `st_own_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: allPerms,
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'ST Super',
      username: `st_sa_${bizId.slice(0, 6)}`,
      email: `st_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: allPerms,
    };
    const staff: any = {
      id: staffId,
      businessId: bizId,
      name: 'ST Staff',
      username: `st_stf_${bizId.slice(0, 6)}`,
      email: `st_stf_${bizId.slice(0, 6)}@test.local`,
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
      { id: customerId, businessId: bizId, kind: 'customer', name: 'ST Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'ST Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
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
      await c.query(`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM payments_received_paid WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM payments_received_paid WHERE business_id = $1`, [bizId]).catch(() => {});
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
        status: 'posted',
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
    const created = json.document;
    const postRes = await app.request(`/api/v1/documents/${created.id}/post`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({}),
    });
    const pJson: any = await postRes.json();
    expect(postRes.status, JSON.stringify(pJson)).toBe(200);
    expect(pJson.document?.status).toBe('posted');
    return pJson.document;
  }

  it('ST-01 live: voiding sales invoice after higher-cost replenishment restores avg_cost = 13750 (Rs 137.50)', async () => {
    const item = await seedItem('ST01 Item', `ST01-${Date.now()}`, 10000, 15000);
    await postDoc('purchase_bill', vendorId, item, 100, 10000, '2026-04-01');
    const saleDoc = await postDoc('sales_invoice', customerId, item, 40, 15000, '2026-04-02');
    await postDoc('purchase_bill', vendorId, item, 60, 20000, '2026-04-03');

    const voidRes = await app.request(`/api/v1/documents/${saleDoc.id}/void`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({}),
    });
    expect(voidRes.status).toBe(200);

    const chk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [item.id]);
    expect(Number(chk.rows[0].stock_qty)).toBe(160);
    expect(Number(chk.rows[0].avg_cost)).toBe(13750);
  }, 180000);

  it('ST-02 live: editing purchase bill qty below consumed stock is rejected with 409 CONSUMED_PURCHASE_QTY_EDIT_LOCKED', async () => {
    const item = await seedItem('ST02 Item', `ST02-${Date.now()}`, 10000, 15000);
    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000, '2026-04-01');
    await postDoc('sales_invoice', customerId, item, 90, 15000, '2026-04-02');
    const jeBefore = await pool.query(`SELECT COUNT(*)::int AS cnt FROM journal_entries WHERE business_id = $1`, [bizId]);

    const editRes = await app.request(`/api/v1/documents/${pb.id}`, {
      method: 'PUT',
      headers: authHeaders(superToken),
      body: JSON.stringify({
        docDate: '2026-04-01',
        subtotal: 500000,
        taxTotal: 0,
        roundOff: 0,
        total: 500000,
        lines: [
          {
            itemId: item.id,
            description: item.name,
            qty: 50,
            rate: 10000,
            discount: 0,
            gstRate: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            lineTotal: 500000,
            unit: 'PCS',
          },
        ],
      }),
    });
    const ej: any = await editRes.json();
    expect(editRes.status).toBe(409);
    expect(ej?.error?.code).toBe('CONSUMED_PURCHASE_QTY_EDIT_LOCKED');

    const chk = await pool.query(`SELECT stock_qty FROM items WHERE id = $1`, [item.id]);
    expect(Number(chk.rows[0].stock_qty)).toBe(10);
    const jeAfter = await pool.query(`SELECT COUNT(*)::int AS cnt FROM journal_entries WHERE business_id = $1`, [bizId]);
    expect(jeAfter.rows[0].cnt).toBe(jeBefore.rows[0].cnt);
  }, 120000);

  it('ST-03 live: editing posted invoice after DB paid_amount/allocation change is rejected with 400 DOCUMENT_PAID', async () => {
    const item = await seedItem('ST03 Item', `ST03-${Date.now()}`, 10000, 15000);
    await postDoc('purchase_bill', vendorId, item, 10, 10000, '2026-04-01');
    const inv = await postDoc('sales_invoice', customerId, item, 5, 10000, '2026-04-02');

    // Simulate concurrent payment committed directly to PostgreSQL without updating memoryStore
    await pool.query(`UPDATE documents SET paid_amount = 20000 WHERE id = $1`, [inv.id]);

    const editRes = await app.request(`/api/v1/documents/${inv.id}`, {
      method: 'PUT',
      headers: authHeaders(superToken),
      body: JSON.stringify({
        docDate: '2026-04-02',
        subtotal: 60000,
        taxTotal: 0,
        roundOff: 0,
        total: 60000,
        lines: [
          {
            itemId: item.id,
            description: item.name,
            qty: 6,
            rate: 10000,
            discount: 0,
            gstRate: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            lineTotal: 60000,
            unit: 'PCS',
          },
        ],
      }),
    });
    const ej: any = await editRes.json();
    expect(editRes.status).toBe(400);
    expect(ej?.error?.code).toBe('DOCUMENT_PAID');
  }, 60000);

  it('ST-05 live: moving a posted invoice out of a locked financial period is rejected with 403 PERIOD_LOCKED', async () => {
    const item = await seedItem('ST05 Item', `ST05-${Date.now()}`, 10000, 15000);
    await postDoc('purchase_bill', vendorId, item, 10, 10000, '2026-03-20');
    const inv = await postDoc('sales_invoice', customerId, item, 2, 10000, '2026-03-25');

    const bizObj = memoryStore.businesses.find((b) => b.id === bizId)!;
    const prevLock = (bizObj as any).lockedUntilDate;
    (bizObj as any).lockedUntilDate = '2026-03-31';
    try {
      const editRes = await app.request(`/api/v1/documents/${inv.id}`, {
        method: 'PUT',
        headers: authHeaders(superToken),
        body: JSON.stringify({ docDate: '2026-04-05' }),
      });
      const ej: any = await editRes.json();
      expect(editRes.status).toBe(403);
      expect(ej?.error?.code).toBe('PERIOD_LOCKED');
    } finally {
      (bizObj as any).lockedUntilDate = prevLock;
    }
  }, 120000);

  it('ST-06 live: editing posted document with missing DB entry_id is rejected with 409 MISSING_ORIGINAL_JOURNAL', async () => {
    const item = await seedItem('ST06 Item', `ST06-${Date.now()}`, 10000, 15000);
    await postDoc('purchase_bill', vendorId, item, 10, 10000, '2026-04-01');
    const inv = await postDoc('sales_invoice', customerId, item, 2, 10000, '2026-04-02');
    await pool.query(`UPDATE documents SET entry_id = NULL WHERE id = $1`, [inv.id]);

    const editRes = await app.request(`/api/v1/documents/${inv.id}`, {
      method: 'PUT',
      headers: authHeaders(superToken),
      body: JSON.stringify({
        docDate: '2026-04-02',
        subtotal: 30000,
        taxTotal: 0,
        roundOff: 0,
        total: 30000,
        lines: [
          {
            itemId: item.id,
            description: item.name,
            qty: 3,
            rate: 10000,
            discount: 0,
            gstRate: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            lineTotal: 30000,
            unit: 'PCS',
          },
        ],
      }),
    });
    const ej: any = await editRes.json();
    expect(editRes.status).toBe(409);
    expect(ej?.error?.code).toBe('MISSING_ORIGINAL_JOURNAL');
  }, 60000);

  it('ST-07 live: idempotency replay ignores misleading body.kind and enforces DB payment kind permission', async () => {
    const payId = crypto.randomUUID();
    const pay: any = {
      id: payId,
      businessId: bizId,
      kind: 'payment',
      payNo: `PAY-ST07-${Date.now()}`,
      payDate: '2026-04-05',
      partyId: vendorId,
      mode: 'cash',
      amount: 1000,
      status: 'posted',
      allocations: [],
      version: 1,
    };
    const c = await pool.connect();
    try {
      await insertPaymentRel(c, pay);
    } finally {
      c.release();
    }
    memoryStore.payments.push(pay);

    const idemKey = `st07-key-${crypto.randomUUID()}`;
    const bodyPayload = JSON.stringify({ kind: 'receipt' }); // Misleading body kind!
    const reqHash = crypto
      .createHash('sha256')
      .update(`POST:/api/v1/payments/${payId}/void:${bizId}:${bodyPayload}`)
      .digest('hex');
    await pool.query(
      `INSERT INTO idempotency_keys (business_id, idempotency_key, user_id, request_hash, status, tx_committed, method, path, status_code, response_body, updated_at)
       VALUES ($1, $2, $3, $4, 'completed', true, 'POST', $5, 200, '{"ok":true}'::jsonb, now())`,
      [`${bizId}:${staffId}`, `POST:/api/v1/payments/${payId}/void:${idemKey}`, staffId, reqHash, `/api/v1/payments/${payId}/void`]
    );

    // Revoke payments.delete in DB while keeping receipts.delete=true
    const revokedPerms = {
      ...allPerms,
      payments: { ...allPerms.payments, canDelete: false },
      receipts: { ...allPerms.receipts, canDelete: true },
    };
    await pool.query(`UPDATE users SET permissions = $1::jsonb WHERE id = $2`, [JSON.stringify(revokedPerms), staffId]);

    const res = await app.request(`/api/v1/payments/${payId}/void`, {
      method: 'POST',
      headers: authHeaders(staffToken, { 'Idempotency-Key': idemKey }),
      body: bodyPayload,
    });
    expect(res.status).toBe(403);
  }, 60000);

  it('ST-08 live: voiding converted purchase bill with missing source GRN throws 409 MISSING_SOURCE_DOCUMENT', async () => {
    const item = await seedItem('ST08 Item', `ST08-${Date.now()}`, 10000, 15000);
    const pb = await postDoc('purchase_bill', vendorId, item, 5, 10000, '2026-04-02');
    const missingGrnId = crypto.randomUUID();
    await pool.query(
      `UPDATE documents SET source_doc_id = $1, source_doc_kind = 'purchase_document' WHERE id = $2`,
      [missingGrnId, pb.id]
    );

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await expect(
        voidFinancialDocumentTx({
          client: c,
          doc: { ...pb },
          user: { id: superAdminId, role: 'super_admin' },
          unallocateAction: 'block',
          onCommit: () => {},
        })
      ).rejects.toMatchObject({ status: 409, code: 'MISSING_SOURCE_DOCUMENT' });
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  }, 60000);
});
