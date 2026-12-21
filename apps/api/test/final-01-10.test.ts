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
  insertPurchasePriceAdjustmentRel,
} from '../src/db-relational';
import { upsertPurchaseDocRel } from '../src/db-enterprise';
import { voidFinancialDocumentTx } from '../src/domain-services';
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

describe.skipIf(!runLive)('FINAL-01..FINAL-10 Verification Suite', () => {
  const pool = new Pool({ connectionString: DB_URL });
  const bizId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const superAdminId = crypto.randomUUID();
  const wh1Id = crypto.randomUUID();
  const wh2Id = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const vendorId = crypto.randomUUID();
  const arAccId = crypto.randomUUID();
  const apAccId = crypto.randomUUID();
  const salesAccId = crypto.randomUUID();
  const invAccId = crypto.randomUUID();
  const cogsAccId = crypto.randomUUID();
  const accrualAccId = crypto.randomUUID();
  let ownerToken = '';
  let superToken = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'final-01-10-test-secret-key-min-32-chars!';
    await memoryStore.hydrateFromDatabase(DB_URL);

    const pwHash = await hashPassword('TestPass#123');
    const biz: any = {
      id: bizId,
      name: 'FINAL-01-10 Synthetic Firm',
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
      name: 'F Owner',
      username: `fn_owner_${bizId.slice(0, 6)}`,
      email: `fn_owner_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'F SuperAdmin',
      username: `fn_sa_${bizId.slice(0, 6)}`,
      email: `fn_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const wh1: any = { id: wh1Id, businessId: bizId, code: 'MAIN', name: 'Main WH', isDefault: true, isActive: true };
    const wh2: any = { id: wh2Id, businessId: bizId, code: 'SUB', name: 'Sub WH', isDefault: false, isActive: true };
    const accs = [
      { id: crypto.randomUUID(), businessId: bizId, code: '1010', name: 'Cash', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1020', name: 'Bank', type: 'asset', isSystem: true, isActive: true },
      { id: arAccId, businessId: bizId, code: '1030', name: 'AR', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1050', name: 'Input CGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1051', name: 'Input SGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1052', name: 'Input IGST', type: 'asset', isSystem: true, isActive: true },
      { id: invAccId, businessId: bizId, code: '1060', name: 'Inventory', type: 'asset', isSystem: true, isActive: true },
      { id: accrualAccId, businessId: bizId, code: '1090', name: 'GRN Accrual', type: 'liability', isSystem: true, isActive: true },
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
      { id: customerId, businessId: bizId, kind: 'customer', name: 'F Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'F Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
    ];

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertBusinessRel(c, biz);
      await upsertWarehouseRel(c, wh1);
      await upsertWarehouseRel(c, wh2);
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
    memoryStore.warehouses.push(wh1, wh2);
    memoryStore.users.push(owner, superAdmin);
    memoryStore.accounts.push(...(accs as any));
    memoryStore.parties.push(...(parties as any));
    ownerToken = await signJwt({ sub: ownerId, businessId: bizId, role: 'owner' }, getJwtSecret(), 3600);
    superToken = await signJwt({ sub: superAdminId, businessId: bizId, role: 'super_admin' }, getJwtSecret(), 3600);
  }, 60000);

  afterAll(async () => {
    const c = await pool.connect();
    try {
      await c.query(`DELETE FROM purchase_price_adjustments WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM document_batch_allocations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_reservations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_movements WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM item_warehouse_stock WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_entries WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM purchase_documents WHERE business_id = $1`, [bizId]).catch(() => {});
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

  it('FINAL-01: GRN variance void after warehouse transfer creates NO artificial COGS adjustment', async () => {
    const itemId = crypto.randomUUID();
    const grnId = crypto.randomUUID();
    const billId = crypto.randomUUID();
    const item: any = { id: itemId, businessId: bizId, name: 'FN01 Item', unit: 'PCS', salePrice: 20000, purchasePrice: 10000, avgCost: 10400, gstRate: 0, trackStock: true, stockQty: 100, isActive: true, version: 1 };
    const iws1: any = { businessId: bizId, itemId, warehouseId: wh1Id, qty: 20 };
    const iws2: any = { businessId: bizId, itemId, warehouseId: wh2Id, qty: 80 };
    const grn: any = {
      id: grnId, businessId: bizId, docKind: 'grn', docNo: `GRN-FN01-${grnId.slice(0, 5)}`, docDate: '2026-12-10',
      partyId: vendorId, warehouseId: wh1Id, status: 'converted', approvalStatus: 'approved', subtotal: 1000000, taxTotal: 0, total: 1000000, version: 1,
      lines: [{ id: crypto.randomUUID(), itemId, description: 'FN01 Item', unit: 'PCS', qty: 100, rate: 10000, gstRate: 0, fulfilledQty: 100 }],
    };
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-10', narration: 'GRN Bill FN01', sourceType: 'purchase_bill', sourceId: billId, createdBy: ownerId,
        lines: [
          { accountId: accrualAccId, partyId: vendorId, debit: 1000000, credit: 0 },
          { accountId: invAccId, debit: 40000, credit: 0 },
          { accountId: apAccId, partyId: vendorId, debit: 0, credit: 1040000 },
        ],
      },
      true
    );
    const bill: any = {
      id: billId, businessId: bizId, warehouseId: wh1Id, sourceDocId: grnId, sourceDocKind: 'purchase_document',
      docType: 'purchase_bill', docNo: `BILL-FN01-${billId.slice(0, 5)}`, docDate: '2026-12-10',
      partyId: vendorId, placeOfSupply: '32', status: 'posted', subtotal: 1040000, taxTotal: 0, roundOff: 0, total: 1040000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), sourceLineId: grn.lines[0].id, itemId, description: 'FN01 Item', unit: 'PCS', qty: 100, rate: 10400, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 1040000 }],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws1);
      await upsertItemWarehouseStockRel(c, iws2);
      await upsertPurchaseDocRel(c, grn);
      await insertJournalEntryRel(c, je);
      await upsertDocumentRel(c, bill);
      await insertPurchasePriceAdjustmentRel(c, {
        businessId: bizId, documentId: billId, grnId, grnLineId: grn.lines[0].id, itemId,
        origValue: 1000000, billedValue: 1040000, invVariance: 40000, expenseVariance: 0, qtyAtBilling: 100, billedQty: 100, journalId: je.id,
      });
      // Transfer 80 units from WH1 -> WH2 (transfer_out processed before transfer_in)
      await insertStockMovementRel(c, {
        id: crypto.randomUUID(), businessId: bizId, itemId, warehouseId: wh1Id,
        movementType: 'transfer_out', qtyDelta: -80, unitCost: 10400, totalCost: 832000, balanceAfter: 20,
        movementDate: '2026-12-11', createdAt: new Date(Date.now() + 2000).toISOString(),
      });
      await insertStockMovementRel(c, {
        id: crypto.randomUUID(), businessId: bizId, itemId, warehouseId: wh2Id,
        movementType: 'transfer_in', qtyDelta: 80, unitCost: 10400, totalCost: 832000, balanceAfter: 100,
        movementDate: '2026-12-11', createdAt: new Date(Date.now() + 2500).toISOString(),
      });
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws1, iws2);
    memoryStore.enterprise.purchaseDocuments.push(grn);
    memoryStore.journalEntries.push(je);
    memoryStore.documents.push(bill);

    await memoryStore.runIsolatedTx((client, onCommit) =>
      voidFinancialDocumentTx({ client, doc: bill, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
    );

    // Must return cleanly to ₹100.00 (10000 paise) with ZERO reclass JE
    const itDb = await pool.query(`SELECT avg_cost FROM items WHERE id = $1`, [itemId]);
    expect(Number(itDb.rows[0].avg_cost)).toBe(10000);
    const reclassCnt = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM journal_entries WHERE source_type = 'purchase_bill_variance_reclass' AND source_id = $1`,
      [billId]
    );
    expect(reclassCnt.rows[0].cnt).toBe(0);
  }, 45000);

  it('FINAL-02: blocks independent date change on system-generated journal', async () => {
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-10', narration: 'Sys JE', sourceType: 'sales_invoice', sourceId: crypto.randomUUID(), createdBy: ownerId,
        lines: [
          { accountId: arAccId, partyId: customerId, debit: 5000, credit: 0 },
          { accountId: salesAccId, debit: 0, credit: 5000 },
        ],
      },
      true
    );
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await insertJournalEntryRel(c, je);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.journalEntries.push(je);

    const res = await app.request(`/api/v1/admin/transactions/journal/${je.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ date: '2026-12-15' }),
    });
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error?.code).toBe('SYSTEM_JOURNAL_DATE_LOCKED');
  }, 30000);

  it('FINAL-03 & FINAL-08: unchanged taxable draft promotes cleanly and void preserves document_lines', async () => {
    const docId = crypto.randomUUID();
    const lineId = crypto.randomUUID();
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: wh1Id, docType: 'sales_invoice', docNo: `FN08-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: customerId, placeOfSupply: '32', status: 'draft',
      subtotal: 100000, taxTotal: 18000, roundOff: 0, total: 118000, paidAmount: 0, version: 1,
      lines: [{ id: lineId, description: 'Taxable Svc', unit: 'PCS', qty: 1, rate: 100000, discount: 0, discountPercent: 0, gstRate: 18, cgst: 9000, sgst: 9000, igst: 0, lineTotal: 118000 }],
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

    // Unchanged amount sent during taxable draft promotion MUST succeed (FINAL-08)
    const prom = await app.request(`/api/v1/admin/transactions/document/${docId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ status: 'posted', amount: 118000 }),
    });
    expect(prom.status).toBe(200);

    // Void with stale cached lines MUST preserve the original DB document_lines row (FINAL-03)
    const staleDoc = { ...doc, status: 'posted', entryId: (await prom.json() as any).transaction.entryId, lines: [] };
    await memoryStore.runIsolatedTx((client, onCommit) =>
      voidFinancialDocumentTx({ client, doc: staleDoc, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
    );
    const dlCnt = await pool.query(`SELECT COUNT(*)::int AS cnt FROM document_lines WHERE document_id = $1`, [docId]);
    expect(dlCnt.rows[0].cnt).toBe(1);
  }, 45000);

  it('FINAL-09: batch delete reports exact deletedCount and skippedConcurrentCount', async () => {
    const d1Id = crypto.randomUUID();
    const d2Id = crypto.randomUUID();
    const mk = (id: string, no: string) => ({
      id, businessId: bizId, warehouseId: wh1Id, docType: 'sales_invoice', docNo: no,
      docDate: '2026-12-19', partyId: customerId, placeOfSupply: '32', status: 'draft',
      subtotal: 1000, taxTotal: 0, roundOff: 0, total: 1000, paidAmount: 0, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'D', unit: 'PCS', qty: 1, rate: 1000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 1000 }],
    });
    const d1: any = mk(d1Id, `FN09A-${d1Id.slice(0, 4)}`);
    const d2: any = mk(d2Id, `FN09B-${d2Id.slice(0, 4)}`);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertDocumentRel(c, d1);
      // d2 concurrently posted in DB while memory still shows draft
      await upsertDocumentRel(c, { ...d2, status: 'posted' });
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.documents.push(d1, d2);

    const res = await app.request('/api/v1/documents/batch-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ ids: [d1Id, d2Id] }),
    });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.deletedCount).toBe(1);
    expect(body.skippedConcurrentCount).toBe(1);
  }, 30000);

  it('FINAL-10: rejects duplicate explicit GRN line override request', async () => {
    const grnId = crypto.randomUUID();
    const glId = crypto.randomUUID();
    const grn: any = {
      id: grnId, businessId: bizId, docKind: 'grn', docNo: `GRN-FN10-${grnId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: vendorId, warehouseId: wh1Id, status: 'open', approvalStatus: 'approved', subtotal: 10000, taxTotal: 0, total: 10000, version: 1,
      lines: [{ id: glId, description: 'G', unit: 'PCS', qty: 10, rate: 1000, gstRate: 0, fulfilledQty: 0 }],
    };
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertPurchaseDocRel(c, grn);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.enterprise.purchaseDocuments.push(grn);

    const res = await app.request(`/api/v1/purchase-ops/documents/${grnId}/convert-to-bill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-business-id': bizId },
      body: JSON.stringify({
        docDate: '2026-12-19',
        lines: [
          { sourceLineId: glId, qty: 4, rate: 1000 },
          { sourceLineId: glId, qty: 4, rate: 1000 },
        ],
      }),
    });
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error?.code).toBe('DUPLICATE_SOURCE_LINE');
  }, 30000);
});
