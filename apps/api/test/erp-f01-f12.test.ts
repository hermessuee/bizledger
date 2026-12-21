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
  insertPaymentRel,
  upsertChequeRel,
  insertStockMovementRel,
  insertPurchasePriceAdjustmentRel,
} from '../src/db-relational';
import { upsertSalesDocRel, upsertPurchaseDocRel } from '../src/db-enterprise';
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

describe.skipIf(!runLive)('ERP-F01..ERP-F12 Complete Bug-Class Verification Suite', () => {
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
  const accrualAccId = crypto.randomUUID();
  const bankAccId = crypto.randomUUID();
  let ownerToken = '';
  let superToken = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'erp-f01-f12-test-secret-key-min-32-chars!';
    await memoryStore.hydrateFromDatabase(DB_URL);

    const pwHash = await hashPassword('TestPass#123');
    const biz: any = {
      id: bizId,
      name: 'ERP-F01-12 Synthetic Firm',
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
      name: 'EF Owner',
      username: `ef_owner_${bizId.slice(0, 6)}`,
      email: `ef_owner_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'EF SuperAdmin',
      username: `ef_sa_${bizId.slice(0, 6)}`,
      email: `ef_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const wh: any = { id: whId, businessId: bizId, code: 'MAIN', name: 'Main WH', isDefault: true, isActive: true };
    const accs = [
      { id: crypto.randomUUID(), businessId: bizId, code: '1010', name: 'Cash', type: 'asset', isSystem: true, isActive: true },
      { id: bankAccId, businessId: bizId, code: '1020', name: 'Bank', type: 'asset', isSystem: true, isActive: true },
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
      { id: customerId, businessId: bizId, kind: 'customer', name: 'EF Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'EF Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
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
      await c.query(`DELETE FROM purchase_price_adjustments WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM document_batch_allocations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_reservations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_movements WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM item_warehouse_stock WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM payments_received_paid WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM payments_received_paid WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM cheques WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_entries WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM sales_documents WHERE business_id = $1`, [bizId]).catch(() => {});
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

  it('ERP-F01 & ERP-F12: concurrently posted document cannot be permanently deleted by admin or normal route', async () => {
    const docId = crypto.randomUUID();
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'F01 Inv', sourceType: 'sales_invoice', sourceId: docId, createdBy: ownerId,
        lines: [
          { accountId: arAccId, partyId: customerId, debit: 50000, credit: 0 },
          { accountId: salesAccId, debit: 0, credit: 50000 },
        ],
      },
      true
    );
    // Memory thinks it is STILL 'draft', while PostgreSQL says 'posted'
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'sales_invoice', docNo: `F01-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: customerId, placeOfSupply: '32', status: 'draft',
      subtotal: 50000, taxTotal: 0, roundOff: 0, total: 50000, paidAmount: 0, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'Svc', unit: 'PCS', qty: 1, rate: 50000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 50000 }],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await insertJournalEntryRel(c, je);
      await upsertDocumentRel(c, { ...doc, status: 'posted', entryId: je.id });
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.journalEntries.push(je);
    memoryStore.documents.push(doc);

    // Normal delete route MUST return 409 CONCURRENT_MODIFICATION (and NOT remove doc from DB)
    const normDel = await app.request(`/api/v1/documents/${docId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerToken}`, 'x-business-id': bizId },
    });
    expect(normDel.status).toBe(409);

    const dbCheck = await pool.query(`SELECT status FROM documents WHERE id = $1`, [docId]);
    expect(dbCheck.rows[0].status).toBe('posted');

    // Admin delete MUST void (NOT permanently delete) because DB lock sees status='posted'
    const admDel = await app.request(`/api/v1/admin/transactions/document/${docId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
    });
    expect(admDel.status).toBe(200);
    const admBody: any = await admDel.json();
    expect(admBody.voided).toBe(true);
    const dbAfter = await pool.query(`SELECT status FROM documents WHERE id = $1`, [docId]);
    expect(dbAfter.rows[0].status).toBe('void');
  }, 45000);

  it('ERP-F02: admin payment metadata edit persists pay_date & reference in PostgreSQL and syncs JE date', async () => {
    const payId = crypto.randomUUID();
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-10', narration: 'Receipt', sourceType: 'receipt', sourceId: payId, createdBy: ownerId,
        lines: [
          { accountId: bankAccId, debit: 25000, credit: 0 },
          { accountId: arAccId, partyId: customerId, debit: 0, credit: 25000 },
        ],
      },
      true
    );
    const pay: any = {
      id: payId, businessId: bizId, kind: 'receipt', partyId: customerId, payDate: '2026-12-10',
      mode: 'bank', bankAccountId: bankAccId, amount: 25000, reference: 'REF001', entryId: je.id,
      status: 'posted', allocations: [], createdBy: ownerId, version: 1,
    };
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await insertJournalEntryRel(c, je);
      await insertPaymentRel(c, pay);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.journalEntries.push(je);
    memoryStore.payments.push(pay);

    const res = await app.request(`/api/v1/admin/transactions/receipt/${payId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ payDate: '2026-12-15', reference: 'REF002' }),
    });
    expect(res.status).toBe(200);

    const pDb = await pool.query(`SELECT pay_date::text AS pay_date, reference, mode FROM payments_received_paid WHERE id = $1`, [payId]);
    expect(pDb.rows[0].pay_date.slice(0, 10)).toBe('2026-12-15');
    expect(pDb.rows[0].reference).toBe('REF002');
    const jDb = await pool.query(`SELECT entry_date::text AS entry_date FROM journal_entries WHERE id = $1`, [je.id]);
    expect(jDb.rows[0].entry_date.slice(0, 10)).toBe('2026-12-15');

    // Mode switch between bank and cash MUST be rejected
    const badMode = await app.request(`/api/v1/admin/transactions/receipt/${payId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ mode: 'cash' }),
    });
    expect(badMode.status).toBe(400);
  }, 30000);

  it('ERP-F11: admin cheque metadata edit persists cheque_no, cheque_date, bank_name, remarks', async () => {
    const chqId = crypto.randomUUID();
    const chq: any = {
      id: chqId, businessId: bizId, direction: 'received', partyId: customerId, chequeNo: '111111',
      bankName: 'Old Bank', amount: 30000, chequeDate: '2026-12-10', txnDate: '2026-12-10', status: 'pending', version: 1,
    };
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertChequeRel(c, chq);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.cheques.push(chq);

    const res = await app.request(`/api/v1/admin/transactions/cheque/${chqId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ chequeNo: '222222', chequeDate: '2026-12-20', bankName: 'New Bank', remarks: 'Updated note' }),
    });
    expect(res.status).toBe(200);

    const cDb = await pool.query(`SELECT cheque_no, cheque_date::text AS cheque_date, bank_name, remarks, status FROM cheques WHERE id = $1`, [chqId]);
    expect(cDb.rows[0].cheque_no).toBe('222222');
    expect(cDb.rows[0].cheque_date.slice(0, 10)).toBe('2026-12-20');
    expect(cDb.rows[0].bank_name).toBe('New Bank');
    expect(cDb.rows[0].remarks).toBe('Updated note');
    expect(cDb.rows[0].status).toBe('pending');
  }, 30000);

  it('ERP-F03: GRN variance void after complete sell-out & replenishment leaves NEW stock at ₹120', async () => {
    const itemId = crypto.randomUUID();
    const grnId = crypto.randomUUID();
    const billId = crypto.randomUUID();
    const item: any = { id: itemId, businessId: bizId, name: 'F03 Item', unit: 'PCS', salePrice: 20000, purchasePrice: 12000, avgCost: 12000, gstRate: 0, trackStock: true, stockQty: 100, isActive: true, version: 1 };
    const iws: any = { businessId: bizId, itemId, warehouseId: whId, qty: 100 };
    const grn: any = {
      id: grnId, businessId: bizId, docKind: 'grn', docNo: `GRN-F03-${grnId.slice(0, 5)}`, docDate: '2026-12-10',
      partyId: vendorId, warehouseId: whId, status: 'converted', approvalStatus: 'approved', subtotal: 1000000, taxTotal: 0, total: 1000000, version: 1,
      lines: [{ id: crypto.randomUUID(), itemId, description: 'F03 Item', unit: 'PCS', qty: 100, rate: 10000, gstRate: 0, fulfilledQty: 100 }],
    };
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-10', narration: 'GRN Bill F03', sourceType: 'purchase_bill', sourceId: billId, createdBy: ownerId,
        lines: [
          { accountId: accrualAccId, partyId: vendorId, debit: 1000000, credit: 0 },
          { accountId: invAccId, debit: 40000, credit: 0 },
          { accountId: apAccId, partyId: vendorId, debit: 0, credit: 1040000 },
        ],
      },
      true
    );
    const bill: any = {
      id: billId, businessId: bizId, warehouseId: whId, sourceDocId: grnId, sourceDocKind: 'purchase_document',
      docType: 'purchase_bill', docNo: `BILL-F03-${billId.slice(0, 5)}`, docDate: '2026-12-10',
      partyId: vendorId, placeOfSupply: '32', status: 'posted', subtotal: 1040000, taxTotal: 0, roundOff: 0, total: 1040000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), sourceLineId: grn.lines[0].id, itemId, description: 'F03 Item', unit: 'PCS', qty: 100, rate: 10400, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 1040000 }],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws);
      await upsertPurchaseDocRel(c, grn);
      await insertJournalEntryRel(c, je);
      await upsertDocumentRel(c, bill);
      await insertPurchasePriceAdjustmentRel(c, {
        businessId: bizId, documentId: billId, grnId, grnLineId: grn.lines[0].id, itemId,
        origValue: 1000000, billedValue: 1040000, invVariance: 40000, expenseVariance: 0, qtyAtBilling: 100, billedQty: 100, journalId: je.id,
      });
      // Subsequent complete sell-out (-100) then replenishment (+100 @ 12000)
      await insertStockMovementRel(c, {
        id: crypto.randomUUID(), businessId: bizId, itemId, warehouseId: whId,
        movementType: 'sale', qtyDelta: -100, unitCost: 10400, totalCost: 1040000, balanceAfter: 0,
        movementDate: '2026-12-11', createdAt: new Date(Date.now() + 2000).toISOString(),
      });
      await insertStockMovementRel(c, {
        id: crypto.randomUUID(), businessId: bizId, itemId, warehouseId: whId,
        movementType: 'purchase', qtyDelta: 100, unitCost: 12000, totalCost: 1200000, balanceAfter: 100,
        movementDate: '2026-12-12', createdAt: new Date(Date.now() + 4000).toISOString(),
      });
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws);
    memoryStore.enterprise.purchaseDocuments.push(grn);
    memoryStore.journalEntries.push(je);
    memoryStore.documents.push(bill);

    await memoryStore.runIsolatedTx((client, onCommit) =>
      voidFinancialDocumentTx({ client, doc: bill, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
    );

    // New replenished stock MUST stay at ₹120.00 (12000 paise) — NOT reduced to ₹116.00!
    const itDb = await pool.query(`SELECT avg_cost FROM items WHERE id = $1`, [itemId]);
    expect(Number(itDb.rows[0].avg_cost)).toBe(12000);
  }, 45000);

  it('ERP-F04: concurrent void of two invoices from the same sales order restores fulfillment to 0', async () => {
    const soId = crypto.randomUUID();
    const solId = crypto.randomUUID();
    const invAId = crypto.randomUUID();
    const invBId = crypto.randomUUID();
    const so: any = {
      id: soId, businessId: bizId, warehouseId: whId, docKind: 'sales_order', docNo: `SO-F04-${soId.slice(0, 5)}`, docDate: '2026-12-10',
      partyId: customerId, status: 'converted', approvalStatus: 'approved', subtotal: 100000, taxTotal: 0, total: 100000, version: 1,
      lines: [{ id: solId, description: 'Svc', unit: 'PCS', qty: 100, rate: 1000, discountPercent: 0, gstRate: 0, fulfilledQty: 100 }],
    };
    const mkInv = (invId: string, qty: number, no: string) => {
      const je: any = memoryStore.createJournalEntry(
        {
          businessId: bizId, entryDate: '2026-12-11', narration: no, sourceType: 'sales_invoice', sourceId: invId, createdBy: ownerId,
          lines: [
            { accountId: arAccId, partyId: customerId, debit: qty * 1000, credit: 0 },
            { accountId: salesAccId, debit: 0, credit: qty * 1000 },
          ],
        },
        true
      );
      const doc: any = {
        id: invId, businessId: bizId, warehouseId: whId, sourceDocId: soId, docType: 'sales_invoice', docNo: no,
        docDate: '2026-12-11', partyId: customerId, placeOfSupply: '32', status: 'posted',
        subtotal: qty * 1000, taxTotal: 0, roundOff: 0, total: qty * 1000, paidAmount: 0, entryId: je.id, version: 1,
        lines: [{ id: crypto.randomUUID(), sourceLineId: solId, description: 'Svc', unit: 'PCS', qty, rate: 1000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: qty * 1000 }],
      };
      return { je, doc };
    };
    const a = mkInv(invAId, 40, `F04A-${invAId.slice(0, 4)}`);
    const b = mkInv(invBId, 60, `F04B-${invBId.slice(0, 4)}`);

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertSalesDocRel(c, so);
      await insertJournalEntryRel(c, a.je);
      await upsertDocumentRel(c, a.doc);
      await insertJournalEntryRel(c, b.je);
      await upsertDocumentRel(c, b.doc);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.enterprise.salesDocuments.push(so);
    memoryStore.journalEntries.push(a.je, b.je);
    memoryStore.documents.push(a.doc, b.doc);

    await Promise.all([
      memoryStore.runIsolatedTx((client, onCommit) =>
        voidFinancialDocumentTx({ client, doc: a.doc, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
      ),
      memoryStore.runIsolatedTx((client, onCommit) =>
        voidFinancialDocumentTx({ client, doc: b.doc, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
      ),
    ]);

    const soDb = await pool.query(`SELECT status, lines FROM sales_documents WHERE id = $1`, [soId]);
    expect(soDb.rows[0].status).toBe('open');
    expect(Number(soDb.rows[0].lines[0].fulfilledQty)).toBe(0);
  }, 45000);

  it('ERP-F05: rejects header amount override during admin draft promotion of taxable draft', async () => {
    const docId = crypto.randomUUID();
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'sales_invoice', docNo: `F05-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: customerId, placeOfSupply: '32', status: 'draft',
      subtotal: 100000, taxTotal: 18000, roundOff: 0, total: 118000, paidAmount: 0, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'Taxable', unit: 'PCS', qty: 1, rate: 100000, discount: 0, discountPercent: 0, gstRate: 18, cgst: 9000, sgst: 9000, igst: 0, lineTotal: 118000 }],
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
      body: JSON.stringify({ status: 'posted', amount: 138000 }),
    });
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error?.code).toBe('AMOUNT_RECALC_REQUIRED');
  }, 30000);
});
