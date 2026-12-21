import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';
import { signJwt, getJwtSecret } from '../src/jwt';
import { computePurchasePriceCorrection, voidFinancialDocumentTx } from '../src/domain-services';
import {
  upsertBusinessRel,
  upsertUserRel,
  upsertAccountRel,
  upsertPartyRel,
  upsertWarehouseRel,
  upsertItemRel,
  upsertItemWarehouseStockRel,
} from '../src/db-relational';
import { upsertSalesDocRel } from '../src/db-enterprise';
import { MENU_KEYS } from '@bizledger/shared';

describe('ERP-R01 Pure Consumption-Aware Purchase Correction (No DB)', () => {
  it('R-T01: Purchase 100 @ Rs 100, sell 90, correct to Rs 110 => invDelta=+100, cogsDelta=+900, avg=Rs 110', () => {
    const res = computePurchasePriceCorrection({
      oldValue: 1000000, // Rs 10,000
      newValue: 1100000, // Rs 11,000
      qtyAtPurchase: 100,
      currentStockQty: 10,
      currentAvgCost: 10000, // Rs 100
      billDocId: 'bill-1',
      movements: [{ movementType: 'sale', qtyDelta: -90, documentId: 'sale-1' }],
    });
    expect(res.variance).toBe(100000);
    expect(res.invDelta).toBe(10000);
    expect(res.cogsDelta).toBe(90000);
    expect(res.nextAvgCost).toBe(11000);
  });

  it('R-T02: Downward correction after partial consumption (Rs 100 -> Rs 90 after selling 90)', () => {
    const res = computePurchasePriceCorrection({
      oldValue: 1000000,
      newValue: 900000,
      qtyAtPurchase: 100,
      currentStockQty: 10,
      currentAvgCost: 10000,
      billDocId: 'bill-1',
      movements: [{ movementType: 'sale', qtyDelta: -90, documentId: 'sale-1' }],
    });
    expect(res.variance).toBe(-100000);
    expect(res.invDelta).toBe(-10000);
    expect(res.cogsDelta).toBe(-90000);
    expect(res.nextAvgCost).toBe(9000);
  });

  it('R-T03: Complete consumption (100 bought, 100 sold) puts 100% of variance into COGS', () => {
    const res = computePurchasePriceCorrection({
      oldValue: 1000000,
      newValue: 1100000,
      qtyAtPurchase: 100,
      currentStockQty: 0,
      currentAvgCost: 10000,
      billDocId: 'bill-1',
      movements: [{ movementType: 'sale', qtyDelta: -100, documentId: 'sale-1' }],
    });
    expect(res.invDelta).toBe(0);
    expect(res.cogsDelta).toBe(100000);
  });

  it('R-T04: Purchase correction after sale + replenishment preserves invariant invDelta + cogsDelta === variance', () => {
    const res = computePurchasePriceCorrection({
      oldValue: 1000000,
      newValue: 1200000,
      qtyAtPurchase: 100,
      currentStockQty: 80,
      currentAvgCost: 13750,
      billDocId: 'bill-1',
      movements: [
        { movementType: 'sale', qtyDelta: -80, documentId: 'sale-1' },
        { movementType: 'purchase', qtyDelta: 60, documentId: 'bill-2' },
      ],
    });
    expect(res.invDelta + res.cogsDelta).toBe(200000);
    expect(res.invDelta).toBe(40000); // 20 of original 100 survived
    expect(res.cogsDelta).toBe(160000); // 80 of original 100 consumed
  });
});

const rawDbUrl = process.env.DATABASE_URL || '';
const isSafeDevDb =
  rawDbUrl.length > 0 &&
  rawDbUrl.includes('ep-still-base-be03gl5x') &&
  !rawDbUrl.includes('ep-flat-term-betxfq9o');

describe.skipIf(!isSafeDevDb)('ERP-R01 to ERP-R07 Live PostgreSQL Regression (dev-v4-hardening)', () => {
  let pool: Pool;
  const bizId = crypto.randomUUID();
  const otherBizId = crypto.randomUUID();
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
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'erp-r01-r07-test-secret-min-32-chars!!';
    pool = new Pool({ connectionString: rawDbUrl });
    await memoryStore.hydrateFromDatabase(rawDbUrl);

    const biz: any = {
      id: bizId,
      name: `R-Test-${bizId.slice(0, 8)}`,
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
      name: 'R Owner',
      username: `r_own_${bizId.slice(0, 6)}`,
      email: `r_own_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: allPerms,
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'R Super',
      username: `r_sa_${bizId.slice(0, 6)}`,
      email: `r_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: allPerms,
    };
    const staff: any = {
      id: staffId,
      businessId: bizId,
      name: 'R Staff',
      username: `r_stf_${bizId.slice(0, 6)}`,
      email: `r_stf_${bizId.slice(0, 6)}@test.local`,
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
      { id: customerId, businessId: bizId, kind: 'customer', name: 'R Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'R Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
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
      await c.query(`DELETE FROM gst_compliance_records WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM idempotency_keys WHERE business_id LIKE $1`, [`${bizId}:%`]).catch(() => {});
      await c.query(`DELETE FROM stock_movements WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM item_warehouse_stock WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM sales_documents WHERE business_id = $1`, [bizId]).catch(() => {});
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

  it('R-T01 live: Purchase 100 @ Rs 100, sell 90, edit rate to Rs 110 => Inventory GL = Rs 1,100, COGS GL = Rs 9,900, avg_cost = Rs 110', async () => {
    const item = await seedItem('RT01 Item', `RT01-${Date.now()}`, 10000, 15000);
    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000, '2026-04-01');
    await postDoc('sales_invoice', customerId, item, 90, 15000, '2026-04-02');

    const editRes = await app.request(`/api/v1/documents/${pb.id}`, {
      method: 'PUT',
      headers: authHeaders(superToken),
      body: JSON.stringify({
        docDate: '2026-04-01',
        subtotal: 1100000,
        taxTotal: 0,
        roundOff: 0,
        total: 1100000,
        lines: [
          {
            itemId: item.id,
            description: item.name,
            qty: 100,
            rate: 11000,
            discount: 0,
            gstRate: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            lineTotal: 1100000,
            unit: 'PCS',
          },
        ],
      }),
    });
    const ej: any = await editRes.json();
    expect(editRes.status, JSON.stringify(ej)).toBe(200);

    const itChk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [item.id]);
    expect(Number(itChk.rows[0].stock_qty)).toBe(10);
    expect(Number(itChk.rows[0].avg_cost)).toBe(11000);

    const glRes = await pool.query(
      `SELECT a.code, COALESCE(SUM(jl.debit - jl.credit), 0) AS net_bal
       FROM journal_lines jl
       JOIN journal_entries j ON j.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
       WHERE j.business_id = $1 AND j.is_void = false AND a.code IN ('1060', '5060', '2010')
       GROUP BY a.code`,
      [bizId]
    );
    const byCode = Object.fromEntries(glRes.rows.map((r: any) => [r.code, Number(r.net_bal)]));
    expect(byCode['1060']).toBe(110000); // Rs 1,100
    expect(byCode['5060']).toBe(990000); // Rs 9,900
    expect(byCode['2010']).toBe(-1100000); // Rs 11,000 Cr
  }, 180000);

  it('R-T05 live: Draft edit containing another businessId is rejected with 400 BUSINESS_IMMUTABLE', async () => {
    const item = await seedItem('RT05 Item', `RT05-${Date.now()}`, 10000, 15000);
    const draft = await createDraft('sales_invoice', customerId, item, 1, 10000, '2026-04-02');
    const editRes = await app.request(`/api/v1/documents/${draft.id}`, {
      method: 'PUT',
      headers: authHeaders(superToken),
      body: JSON.stringify({ businessId: otherBizId, docDate: '2026-04-03' }),
    });
    const ej: any = await editRes.json();
    expect(editRes.status).toBe(400);
    expect(ej?.error?.code).toBe('BUSINESS_IMMUTABLE');

    const chk = await pool.query(`SELECT business_id FROM documents WHERE id = $1`, [draft.id]);
    expect(chk.rows[0].business_id).toBe(bizId);
  }, 60000);

  it('R-T07 live: Active E-Invoice IRN in DB (not in memoryStore) blocks financial edit with 409 E_INVOICE_LOCKED', async () => {
    const item = await seedItem('RT07 Item', `RT07-${Date.now()}`, 10000, 15000);
    await postDoc('purchase_bill', vendorId, item, 10, 10000, '2026-04-01');
    const inv = await postDoc('sales_invoice', customerId, item, 2, 10000, '2026-04-02');

    // Insert active IRN directly into PostgreSQL without updating memoryStore
    await pool.query(
      `INSERT INTO gst_compliance_records (id, business_id, document_id, record_type, irn, status, created_at)
       VALUES ($1, $2, $3, 'einvoice', 'IRN-DB-ONLY-123456', 'generated', now())`,
      [crypto.randomUUID(), bizId, inv.id]
    );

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
    expect(ej?.error?.code).toBe('E_INVOICE_LOCKED');
  }, 120000);

  it('R-T08 live: Voiding invoice when source order exists but explicit source_line_id is missing throws 409 MISSING_SOURCE_LINE', async () => {
    const item = await seedItem('RT08 Item', `RT08-${Date.now()}`, 10000, 15000);
    await postDoc('purchase_bill', vendorId, item, 10, 10000, '2026-04-01');
    const inv = await postDoc('sales_invoice', customerId, item, 2, 10000, '2026-04-02');

    const sdId = crypto.randomUUID();
    const sd: any = {
      id: sdId,
      businessId: bizId,
      docKind: 'sales_order',
      docNo: `SO-RT08-${Date.now()}`,
      docDate: '2026-04-01',
      partyId: customerId,
      status: 'open',
      approvalStatus: 'approved',
      lines: [{ id: crypto.randomUUID(), itemId: item.id, description: item.name, qty: 2, fulfilledQty: 2, rate: 10000 }],
      subtotal: 20000,
      taxTotal: 0,
      total: 20000,
      version: 1,
    };
    const c = await pool.connect();
    try {
      await upsertSalesDocRel(c, sd);
      await c.query(`UPDATE documents SET source_doc_id = $1, source_doc_kind = 'sales_document' WHERE id = $2`, [sdId, inv.id]);
      await c.query(`UPDATE document_lines SET source_line_id = $1 WHERE document_id = $2`, [crypto.randomUUID(), inv.id]);
      await c.query('BEGIN');
      await expect(
        voidFinancialDocumentTx({
          client: c,
          doc: { ...inv },
          user: { id: superAdminId, role: 'super_admin' },
          unallocateAction: 'block',
          onCommit: () => {},
        })
      ).rejects.toMatchObject({ status: 409, code: 'MISSING_SOURCE_LINE' });
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  }, 120000);

  it('R-T11 & R-T12 live: Idempotency replay for purchase approve and landed-cost reverse enforces purchase_orders.edit', async () => {
    // Give staff purchase_orders.create=true, edit=false, enterprise_admin.edit=false
    const restrictedPerms = {
      ...allPerms,
      purchase_orders: { ...allPerms.purchase_orders, canCreate: true, canEdit: false },
      enterprise_admin: { ...allPerms.enterprise_admin, canEdit: false },
    };
    await pool.query(`UPDATE users SET permissions = $1::jsonb WHERE id = $2`, [JSON.stringify(restrictedPerms), staffId]);

    const poId = crypto.randomUUID();
    const adjId = crypto.randomUUID();
    const kApprove = `rt11-${crypto.randomUUID()}`;
    const kReverse = `rt12-${crypto.randomUUID()}`;
    const emptyBody = '{}';

    const hApprove = crypto
      .createHash('sha256')
      .update(`POST:/api/v1/purchase-ops/documents/${poId}/approve:${bizId}:${emptyBody}`)
      .digest('hex');
    const hReverse = crypto
      .createHash('sha256')
      .update(`POST:/api/v1/purchase-ops/landed-cost/${adjId}/reverse:${bizId}:${emptyBody}`)
      .digest('hex');

    await pool.query(
      `INSERT INTO idempotency_keys (business_id, idempotency_key, user_id, request_hash, status, tx_committed, method, path, status_code, response_body, updated_at)
       VALUES
         ($1, $2, $3, $4, 'completed', true, 'POST', $5, 200, '{"ok":true}'::jsonb, now()),
         ($1, $6, $3, $7, 'completed', true, 'POST', $8, 200, '{"ok":true}'::jsonb, now())`,
      [
        `${bizId}:${staffId}`,
        `POST:/api/v1/purchase-ops/documents/${poId}/approve:${kApprove}`,
        staffId,
        hApprove,
        `/api/v1/purchase-ops/documents/${poId}/approve`,
        `POST:/api/v1/purchase-ops/landed-cost/${adjId}/reverse:${kReverse}`,
        hReverse,
        `/api/v1/purchase-ops/landed-cost/${adjId}/reverse`,
      ]
    );

    const resApprove = await app.request(`/api/v1/purchase-ops/documents/${poId}/approve`, {
      method: 'POST',
      headers: authHeaders(staffToken, { 'Idempotency-Key': kApprove }),
      body: emptyBody,
    });
    expect(resApprove.status).toBe(403);

    const resReverse = await app.request(`/api/v1/purchase-ops/landed-cost/${adjId}/reverse`, {
      method: 'POST',
      headers: authHeaders(staffToken, { 'Idempotency-Key': kReverse }),
      body: emptyBody,
    });
    expect(resReverse.status).toBe(403);
  }, 60000);

  it('R-T13 live: Voiding posted invoice with missing DB document_lines throws 409 MISSING_DOCUMENT_LINES', async () => {
    const item = await seedItem('RT13 Item', `RT13-${Date.now()}`, 10000, 15000);
    await postDoc('purchase_bill', vendorId, item, 10, 10000, '2026-04-01');
    const inv = await postDoc('sales_invoice', customerId, item, 2, 10000, '2026-04-02');

    const c = await pool.connect();
    try {
      await c.query(`DELETE FROM document_lines WHERE document_id = $1`, [inv.id]);
      await c.query('BEGIN');
      await expect(
        voidFinancialDocumentTx({
          client: c,
          doc: { ...inv },
          user: { id: superAdminId, role: 'super_admin' },
          unallocateAction: 'block',
          onCommit: () => {},
        })
      ).rejects.toMatchObject({ status: 409, code: 'MISSING_DOCUMENT_LINES' });
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  }, 120000);
});
