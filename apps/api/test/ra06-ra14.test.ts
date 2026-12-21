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
  upsertItemRel,
  upsertWarehouseRel,
  upsertItemWarehouseStockRel,
  upsertDocumentRel,
  insertJournalEntryRel,
  insertStockMovementRel,
} from '../src/db-relational';
import { upsertSalesDocRel } from '../src/db-enterprise';
import { postFinancialDocumentTx, voidFinancialDocumentTx } from '../src/domain-services';
import { MENU_KEYS } from '@bizledger/shared';

const DB_URL = process.env.DATABASE_URL || '';
const runLive = Boolean(DB_URL && DB_URL.includes('ep-still-base-be03gl5x'));

function makeFullPerms() {
  const perms: Record<string, any> = {};
  for (const k of MENU_KEYS) {
    perms[k] = { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true };
  }
  return perms;
}

describe.skipIf(!runLive)('Phase 2 & 3 Regression Suite (RA-06..RA-14)', () => {
  const pool = new Pool({ connectionString: DB_URL });
  const bizId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const superAdminId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const vendorId = crypto.randomUUID();
  const arAccId = crypto.randomUUID();
  const apAccId = crypto.randomUUID();
  const salesAccId = crypto.randomUUID();
  const invAccId = crypto.randomUUID();
  const cogsAccId = crypto.randomUUID();
  let ownerToken = '';
  let superToken = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'ra06-14-test-secret-key-min-32-chars!!';
    await memoryStore.hydrateFromDatabase(DB_URL);

    const pwHash = await hashPassword('TestPass#123');
    const biz: any = {
      id: bizId,
      name: 'RA06-14 Synthetic Firm',
      gstin: '32ABCDE1234F1Z5',
      stateCode: '32',
      address: 'Kochi',
      currency: 'INR',
      fyStartMonth: 4,
      settings: {},
      status: 'active',
      enabledMenus: [...MENU_KEYS],
    };
    const owner: any = {
      id: ownerId,
      businessId: bizId,
      name: 'RA2 Owner',
      username: `ra2_owner_${bizId.slice(0, 6)}`,
      email: `ra2_owner_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'RA2 SuperAdmin',
      username: `ra2_sa_${bizId.slice(0, 6)}`,
      email: `ra2_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const wh: any = { id: whId, businessId: bizId, code: 'MAIN', name: 'Main WH', isDefault: true, isActive: true };
    const accs = [
      { id: crypto.randomUUID(), businessId: bizId, code: '1010', name: 'Cash', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1020', name: 'Bank', type: 'asset', isSystem: true, isActive: true },
      { id: arAccId, businessId: bizId, code: '1030', name: 'AR', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1050', name: 'Input CGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1051', name: 'Input SGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1052', name: 'Input IGST', type: 'asset', isSystem: true, isActive: true },
      { id: invAccId, businessId: bizId, code: '1060', name: 'Inventory', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1090', name: 'GRN Accrual', type: 'liability', isSystem: true, isActive: true },
      { id: apAccId, businessId: bizId, code: '2010', name: 'AP', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2030', name: 'Output CGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2031', name: 'Output SGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2032', name: 'Output IGST', type: 'liability', isSystem: true, isActive: true },
      { id: salesAccId, businessId: bizId, code: '4010', name: 'Sales', type: 'income', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5010', name: 'Purchases', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5050', name: 'Round Off', type: 'expense', isSystem: true, isActive: true },
      { id: cogsAccId, businessId: bizId, code: '5060', name: 'COGS', type: 'expense', isSystem: true, isActive: true },
    ];
    const parties = [
      { id: customerId, businessId: bizId, kind: 'customer', name: 'RA2 Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'RA2 Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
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
  }, 60000);

  afterAll(async () => {
    const c = await pool.connect();
    try {
      await c.query(`DELETE FROM document_batch_allocations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM purchase_price_adjustments WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_reservations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_movements WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM item_warehouse_stock WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_entries WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM sales_documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM items WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM parties WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`UPDATE accounts SET parent_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM accounts WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM users WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM warehouses WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM doc_counters WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM businesses WHERE id = $1`, [bizId]).catch(() => {});
    } finally {
      c.release();
    }
    await pool.end();
  }, 30000);

  it('RA-11: /api/health returns 200 ready=true with migration 015 verified', async () => {
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.ready).toBe(true);
    expect(body.migrations).toBe(true);
    expect(body.schema).toBe(true);
  }, 30000);

  it('RA-07: rejects arbitrary header amount edit on taxable draft document', async () => {
    const docId = crypto.randomUUID();
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'sales_invoice', docNo: `RA07-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: customerId, placeOfSupply: '32', status: 'draft',
      subtotal: 100000, taxTotal: 18000, roundOff: 0, total: 118000, paidAmount: 0, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'Taxable Item', unit: 'PCS', qty: 1, rate: 100000, discount: 0, discountPercent: 0, gstRate: 18, cgst: 9000, sgst: 9000, igst: 0, lineTotal: 118000 }],
    };
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertDocumentRel(c, doc);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.documents.push(doc);

    const res = await app.request(`/api/v1/admin/transactions/document/${docId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ amount: 138000 }),
    });
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error?.code).toBe('AMOUNT_RECALC_REQUIRED');
  }, 30000);

  it('RA-10: non-divisible purchase (3 units @ 10000 paise total) preserves exact total_cost=10000', async () => {
    const itemId = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const item: any = { id: itemId, businessId: bizId, name: 'RA10 Item', unit: 'PCS', salePrice: 10000, purchasePrice: 3333, avgCost: 3333, gstRate: 0, trackStock: true, stockQty: 0, isActive: true, version: 1 };
    const iws: any = { businessId: bizId, itemId, warehouseId: whId, qty: 0 };
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'purchase_bill', docNo: `RA10-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: vendorId, placeOfSupply: '32', status: 'draft',
      subtotal: 10000, taxTotal: 0, roundOff: 0, total: 10000, paidAmount: 0, version: 1,
      lines: [{ id: crypto.randomUUID(), itemId, description: 'Non-divisible', unit: 'PCS', qty: 3, rate: 3333.3333, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 10000 }],
    };
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws);
      await upsertDocumentRel(c, doc);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws);
    memoryStore.documents.push(doc);

    await memoryStore.runIsolatedTx((client, onCommit) =>
      postFinancialDocumentTx({ client, doc, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
    );

    const mvDb = await pool.query(`SELECT total_cost FROM stock_movements WHERE document_id = $1`, [docId]);
    expect(mvDb.rows.length).toBe(1);
    expect(Number(mvDb.rows[0].total_cost)).toBe(10000);
  }, 45000);

  it('RA-13: partial 6+4 sales conversion preserves and delivers the 1 promotional free unit', async () => {
    const itemId = crypto.randomUUID();
    const soId = crypto.randomUUID();
    const lineId = crypto.randomUUID();
    const item: any = { id: itemId, businessId: bizId, name: 'RA13 Item', unit: 'PCS', salePrice: 5000, purchasePrice: 3000, avgCost: 3000, gstRate: 0, trackStock: true, stockQty: 20, isActive: true, version: 1 };
    const iws: any = { businessId: bizId, itemId, warehouseId: whId, qty: 20 };
    const so: any = {
      id: soId, businessId: bizId, warehouseId: whId, docKind: 'sales_order', docNo: `SO-RA13-${soId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: customerId, status: 'open', approvalStatus: 'approved', subtotal: 50000, taxTotal: 0, total: 50000, version: 1,
      lines: [{ id: lineId, itemId, description: 'Promo 10+1', unit: 'PCS', qty: 10, freeQty: 1, rate: 5000, discountPercent: 0, gstRate: 0, fulfilledQty: 0 }],
    };
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws);
      await upsertSalesDocRel(c, so);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws);
    memoryStore.enterprise.salesDocuments.push(so);

    const r1 = await app.request(`/api/v1/sales-ops/documents/${soId}/convert-to-invoice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ docDate: '2026-12-19', lines: [{ sourceLineId: lineId, qty: 6 }] }),
    });
    expect(r1.status).toBe(201);
    const d1: any = await r1.json();

    const r2 = await app.request(`/api/v1/sales-ops/documents/${soId}/convert-to-invoice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ docDate: '2026-12-19', lines: [{ sourceLineId: lineId, qty: 4 }] }),
    });
    expect(r2.status).toBe(201);
    const d2: any = await r2.json();

    const totalFree = Number(d1.invoice.lines[0].freeQty || 0) + Number(d2.invoice.lines[0].freeQty || 0);
    expect(totalFree).toBe(1);
    const itDb = await pool.query(`SELECT stock_qty FROM items WHERE id = $1`, [itemId]);
    expect(Number(itDb.rows[0].stock_qty)).toBe(9); // 20 - 10 paid - 1 free
  }, 60000);

  it('RA-14: rejects voiding posted document when journal source_id or source_type is NULL', async () => {
    const docId = crypto.randomUUID();
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'Null Source JE', sourceType: 'sales_invoice', sourceId: docId, createdBy: ownerId,
        lines: [
          { accountId: arAccId, partyId: customerId, debit: 5000, credit: 0 },
          { accountId: salesAccId, debit: 0, credit: 5000 },
        ],
      },
      true
    );
    je.sourceId = null;
    je.sourceType = null;
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'sales_invoice', docNo: `RA14-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: customerId, placeOfSupply: '32', status: 'posted',
      subtotal: 5000, taxTotal: 0, roundOff: 0, total: 5000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'Svc', unit: 'PCS', qty: 1, rate: 5000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 5000 }],
    };
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await insertJournalEntryRel(c, je);
      await upsertDocumentRel(c, doc);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.journalEntries.push(je);
    memoryStore.documents.push(doc);

    await expect(
      memoryStore.runIsolatedTx((client, onCommit) =>
        voidFinancialDocumentTx({ client, doc, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
      )
    ).rejects.toThrow(/missing or mismatched source/i);
  }, 30000);
});
