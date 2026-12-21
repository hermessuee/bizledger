import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';
import { signJwt, getJwtSecret } from '../src/jwt';
import {
  computePurchaseVarianceReversal,
  aggregateStockMovementsForReversal,
  voidFinancialDocumentTx,
} from '../src/domain-services';
import {
  upsertBusinessRel,
  upsertUserRel,
  upsertAccountRel,
  upsertPartyRel,
  upsertWarehouseRel,
  upsertDocumentRel,
  insertJournalEntryRel,
} from '../src/db-relational';
import { upsertPurchaseDocRel } from '../src/db-enterprise';
import { MENU_KEYS } from '@bizledger/shared';

describe('RC-01 & RC-05 Pure Valuation & Movement Aggregation (No DB)', () => {
  it('RC01-A: partial sale (40) then full void restores full Rs 400 variance with zero COGS', () => {
    const res = computePurchaseVarianceReversal({
      invVariance: 40000,
      qtyAtBilling: 100,
      currentStockQty: 100,
      billDocId: 'bill-1',
      movements: [
        { movementType: 'sale', qtyDelta: -40, documentId: 'sale-1' },
        { movementType: 'void_reversal', qtyDelta: 40, documentId: 'sale-1' },
      ],
    });
    expect(res.revInvPart).toBe(40000);
    expect(res.consumedCogsPart).toBe(0);
    expect(res.remainingStock).toBe(100);
  });

  it('RC01-B: two sales (40, 30) then reverse FIRST sale (40) restores exact 16000', () => {
    const res = computePurchaseVarianceReversal({
      invVariance: 40000,
      qtyAtBilling: 100,
      currentStockQty: 70,
      billDocId: 'bill-1',
      movements: [
        { movementType: 'sale', qtyDelta: -40, documentId: 'sale-1' },
        { movementType: 'sale', qtyDelta: -30, documentId: 'sale-2' },
        { movementType: 'void_reversal', qtyDelta: 40, documentId: 'sale-1' },
      ],
    });
    expect(res.revInvPart).toBe(28000);
    expect(res.consumedCogsPart).toBe(12000);
    expect(res.remainingStock).toBe(70);
  });

  it('RC01-C: two sales (40, 30) then reverse SECOND sale (30) restores exact 12000', () => {
    const res = computePurchaseVarianceReversal({
      invVariance: 40000,
      qtyAtBilling: 100,
      currentStockQty: 60,
      billDocId: 'bill-1',
      movements: [
        { movementType: 'sale', qtyDelta: -40, documentId: 'sale-1' },
        { movementType: 'sale', qtyDelta: -30, documentId: 'sale-2' },
        { movementType: 'void_reversal', qtyDelta: 30, documentId: 'sale-2' },
      ],
    });
    expect(res.revInvPart).toBe(24000);
    expect(res.consumedCogsPart).toBe(16000);
    expect(res.remainingStock).toBe(60);
  });

  it('RC01-D: complete sell-out then replenishment leaves revInvPart=0 and consumedCogsPart=40000', () => {
    const res = computePurchaseVarianceReversal({
      invVariance: 40000,
      qtyAtBilling: 100,
      currentStockQty: 100,
      billDocId: 'bill-1',
      movements: [
        { movementType: 'sale', qtyDelta: -100, documentId: 'sale-1' },
        { movementType: 'purchase', qtyDelta: 100, documentId: 'po-2' },
      ],
    });
    expect(res.revInvPart).toBe(0);
    expect(res.consumedCogsPart).toBe(40000);
  });

  it('RC01-E: partial sale (50) then replenishment (50) keeps surviving variance at 20000', () => {
    const res = computePurchaseVarianceReversal({
      invVariance: 40000,
      qtyAtBilling: 100,
      currentStockQty: 100,
      billDocId: 'bill-1',
      movements: [
        { movementType: 'sale', qtyDelta: -50, documentId: 'sale-1' },
        { movementType: 'purchase', qtyDelta: 50, documentId: 'po-2' },
      ],
    });
    expect(res.revInvPart).toBe(20000);
    expect(res.consumedCogsPart).toBe(20000);
  });

  it('RC01-G: warehouse transfer_out/transfer_in does not consume variance', () => {
    const res = computePurchaseVarianceReversal({
      invVariance: 40000,
      qtyAtBilling: 100,
      currentStockQty: 100,
      billDocId: 'bill-1',
      movements: [
        { movementType: 'transfer_out', qtyDelta: -80, documentId: 'tr-1' },
        { movementType: 'transfer_in', qtyDelta: 80, documentId: 'tr-1' },
      ],
    });
    expect(res.revInvPart).toBe(40000);
    expect(res.consumedCogsPart).toBe(0);
  });

  it('RC01-J: downward purchase variance handles signed values cleanly', () => {
    const res = computePurchaseVarianceReversal({
      invVariance: -40000,
      qtyAtBilling: 100,
      currentStockQty: 60,
      billDocId: 'bill-1',
      movements: [{ movementType: 'sale', qtyDelta: -40, documentId: 'sale-1' }],
    });
    expect(res.revInvPart).toBe(-24000);
    expect(res.consumedCogsPart).toBe(-16000);
  });

  it('RC-05: aggregateStockMovementsForReversal sums exact totalCost for repeated item lines at different rates', () => {
    const agg = aggregateStockMovementsForReversal(
      [
        { itemId: 'i1', warehouseId: 'w1', qtyDelta: 10, unitCost: 10000, totalCost: 100000 },
        { itemId: 'i1', warehouseId: 'w1', qtyDelta: 10, unitCost: 20000, totalCost: 200000 },
      ],
      'w1'
    );
    const entry = agg.get('i1::w1')!;
    expect(entry.netDelta).toBe(20);
    expect(entry.netValue).toBe(300000);
    expect(entry.unitCost).toBe(15000);
  });

  it('RC-05: aggregateStockMovementsForReversal falls back to qtyDelta*unitCost when totalCost is null', () => {
    const agg = aggregateStockMovementsForReversal(
      [
        { itemId: 'i1', warehouseId: 'w1', qtyDelta: 3, unitCost: 3333, totalCost: null },
      ],
      'w1'
    );
    const entry = agg.get('i1::w1')!;
    expect(entry.netDelta).toBe(3);
    expect(entry.netValue).toBe(9999);
  });
});

const DB_URL = process.env.DATABASE_URL || '';
const runLive = Boolean(DB_URL && DB_URL.includes('ep-still-base-be03gl5x'));

function makeFullPerms() {
  const perms: Record<string, any> = {};
  for (const k of MENU_KEYS) {
    perms[k] = { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true };
  }
  return perms;
}

describe.skipIf(!runLive)('RC-02..RC-09 Live PostgreSQL Integration Suite', () => {
  const pool = new Pool({ connectionString: DB_URL });
  const bizId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const superAdminId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const vendorId = crypto.randomUUID();
  const arAccId = crypto.randomUUID();
  const salesAccId = crypto.randomUUID();
  let ownerToken = '';
  let superToken = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'rc01-09-test-secret-key-min-32-chars!!';
    await memoryStore.hydrateFromDatabase(DB_URL);

    const pwHash = await hashPassword('TestPass#123');
    const biz: any = {
      id: bizId, name: 'RC Synthetic Firm', gstin: '32ABCDE1234F1Z5', stateCode: '32', address: 'Kochi',
      currency: 'INR', fyStartMonth: 4, settings: {}, status: 'active', enabledMenus: [...MENU_KEYS],
    };
    const owner: any = {
      id: ownerId, businessId: bizId, name: 'RC Owner', username: `rc_owner_${bizId.slice(0, 6)}`,
      email: `rc_owner_${bizId.slice(0, 6)}@test.local`, passwordHash: pwHash, role: 'owner', isActive: true, permissions: makeFullPerms(),
    };
    const superAdmin: any = {
      id: superAdminId, businessId: bizId, name: 'RC SA', username: `rc_sa_${bizId.slice(0, 6)}`,
      email: `rc_sa_${bizId.slice(0, 6)}@test.local`, passwordHash: pwHash, role: 'super_admin', isActive: true, permissions: makeFullPerms(),
    };
    const wh: any = { id: whId, businessId: bizId, code: 'MAIN', name: 'Main WH', isDefault: true, isActive: true };
    const accs = [
      { id: crypto.randomUUID(), businessId: bizId, code: '1010', name: 'Cash', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1020', name: 'Bank', type: 'asset', isSystem: true, isActive: true },
      { id: arAccId, businessId: bizId, code: '1030', name: 'AR', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1050', name: 'Input CGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1051', name: 'Input SGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1052', name: 'Input IGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1060', name: 'Inventory', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1090', name: 'GRN Accrual', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2010', name: 'AP', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2030', name: 'Output CGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2031', name: 'Output SGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2032', name: 'Output IGST', type: 'liability', isSystem: true, isActive: true },
      { id: salesAccId, businessId: bizId, code: '4010', name: 'Sales', type: 'income', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5010', name: 'Purchases', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5050', name: 'Round Off', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5060', name: 'COGS', type: 'expense', isSystem: true, isActive: true },
    ];
    const parties = [
      { id: customerId, businessId: bizId, kind: 'customer', name: 'RC Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'RC Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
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
      await c.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_entries WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM purchase_documents WHERE business_id = $1`, [bizId]).catch(() => {});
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

  it('RC-02: posted header total change without lines is rejected (400 FINANCIAL_HEADER_LOCKED)', async () => {
    const docId = crypto.randomUUID();
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'RC02 Inv', sourceType: 'sales_invoice', sourceId: docId, createdBy: ownerId,
        lines: [
          { accountId: arAccId, partyId: customerId, debit: 100000, credit: 0 },
          { accountId: salesAccId, debit: 0, credit: 100000 },
        ],
      },
      true
    );
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'sales_invoice', docNo: `RC02-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: customerId, placeOfSupply: '32', status: 'posted',
      subtotal: 100000, taxTotal: 0, roundOff: 0, total: 100000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'Svc', unit: 'PCS', qty: 1, rate: 100000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 100000 }],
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

    const res = await app.request(`/api/v1/documents/${docId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ total: 150000 }),
    });
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error?.code).toBe('FINANCIAL_HEADER_LOCKED');

    const dbDoc = await pool.query(`SELECT total FROM documents WHERE id = $1`, [docId]);
    expect(Number(dbDoc.rows[0].total)).toBe(100000);
  }, 45000);

  it('RC-03: generic posted edit of GRN-derived purchase bill is rejected (409 SOURCE_DOCUMENT_EDIT_LOCKED)', async () => {
    const grnId = crypto.randomUUID();
    const billId = crypto.randomUUID();
    const grn: any = {
      id: grnId, businessId: bizId, docKind: 'grn', docNo: `GRN-RC03-${grnId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: vendorId, warehouseId: whId, status: 'converted', approvalStatus: 'approved', subtotal: 10000, taxTotal: 0, total: 10000, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'G', unit: 'PCS', qty: 10, rate: 1000, gstRate: 0, fulfilledQty: 10 }],
    };
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'RC03 Bill', sourceType: 'purchase_bill', sourceId: billId, createdBy: ownerId,
        lines: [
          { accountId: arAccId, debit: 10000, credit: 0 },
          { accountId: salesAccId, debit: 0, credit: 10000 },
        ],
      },
      true
    );
    const bill: any = {
      id: billId, businessId: bizId, warehouseId: whId, sourceDocId: grnId, sourceDocKind: 'purchase_document',
      docType: 'purchase_bill', docNo: `BILL-RC03-${billId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: vendorId, placeOfSupply: '32', status: 'posted', subtotal: 10000, taxTotal: 0, roundOff: 0, total: 10000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'G', unit: 'PCS', qty: 10, rate: 1000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 10000 }],
    };
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertPurchaseDocRel(c, grn);
      await insertJournalEntryRel(c, je);
      await upsertDocumentRel(c, bill);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.enterprise.purchaseDocuments.push(grn);
    memoryStore.journalEntries.push(je);
    memoryStore.documents.push(bill);

    const res = await app.request(`/api/v1/documents/${billId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({
        total: 12000,
        subtotal: 12000,
        lines: [{ description: 'G', unit: 'PCS', qty: 10, rate: 1200, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 12000 }],
      }),
    });
    expect(res.status).toBe(409);
    const body: any = await res.json();
    expect(body.error?.code).toBe('SOURCE_DOCUMENT_EDIT_LOCKED');
  }, 45000);

  it('RC-06: system-generated journal narration-only edit preserves concurrent entry_date change', async () => {
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-10', narration: 'Old narr', sourceType: 'sales_invoice', sourceId: crypto.randomUUID(), createdBy: ownerId,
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

    // Simulate concurrent originating doc date update directly in PostgreSQL
    await pool.query(`UPDATE journal_entries SET entry_date = '2026-12-18' WHERE id = $1`, [je.id]);

    const res = await app.request(`/api/v1/admin/transactions/journal/${je.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ narration: 'Updated narr' }),
    });
    expect(res.status).toBe(200);
    const dbJ = await pool.query(`SELECT entry_date::text AS entry_date, narration FROM journal_entries WHERE id = $1`, [je.id]);
    expect(dbJ.rows[0].entry_date.slice(0, 10)).toBe('2026-12-18');
    expect(dbJ.rows[0].narration).toBe('Updated narr');
  }, 30000);

  it('RC-08: voidFinancialDocumentTx succeeds with authoritative DB lines even when cached doc.lines is empty', async () => {
    const docId = crypto.randomUUID();
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'RC08', sourceType: 'sales_invoice', sourceId: docId, createdBy: ownerId,
        lines: [
          { accountId: arAccId, partyId: customerId, debit: 9000, credit: 0 },
          { accountId: salesAccId, debit: 0, credit: 9000 },
        ],
      },
      true
    );
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'sales_invoice', docNo: `RC08-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: customerId, placeOfSupply: '32', status: 'posted',
      subtotal: 9000, taxTotal: 0, roundOff: 0, total: 9000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'Svc', unit: 'PCS', qty: 1, rate: 9000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 9000 }],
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

    const staleEmpty = { ...doc, lines: [] };
    await memoryStore.runIsolatedTx((client, onCommit) =>
      voidFinancialDocumentTx({ client, doc: staleEmpty, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
    );
    const dlCnt = await pool.query(`SELECT COUNT(*)::int AS cnt FROM document_lines WHERE document_id = $1`, [docId]);
    expect(dlCnt.rows[0].cnt).toBe(1);
    const dStatus = await pool.query(`SELECT status FROM documents WHERE id = $1`, [docId]);
    expect(dStatus.rows[0].status).toBe('void');
  }, 45000);

  it('RC-09: rejects zero qty with overrideConfirmed=true AND duplicate explicit GRN override', async () => {
    const grnId = crypto.randomUUID();
    const glId = crypto.randomUUID();
    const grn: any = {
      id: grnId, businessId: bizId, docKind: 'grn', docNo: `GRN-RC09-${grnId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: vendorId, warehouseId: whId, status: 'open', approvalStatus: 'approved', subtotal: 10000, taxTotal: 0, total: 10000, version: 1,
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

    const zeroQty = await app.request(`/api/v1/purchase-ops/documents/${grnId}/convert-to-bill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ docDate: '2026-12-19', overrideConfirmed: true, lines: [{ sourceLineId: glId, qty: 0, rate: 1000 }] }),
    });
    expect(zeroQty.status).toBe(400);
    expect(((await zeroQty.json()) as any).error?.code).toBe('INVALID_QUANTITY');

    const dupLine = await app.request(`/api/v1/purchase-ops/documents/${grnId}/convert-to-bill`, {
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
    expect(dupLine.status).toBe(400);
    expect(((await dupLine.json()) as any).error?.code).toBe('DUPLICATE_SOURCE_LINE');
  }, 120000);
});
